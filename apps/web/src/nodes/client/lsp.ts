/**
 * Browser-side E2E LSP transport client (`NodeLspClient`, RFC-011 §4.1.1 #4 & §4.3.2):
 * - Independent `expiryController` per RPC (`15 s` default; `35 s` for `lsp.restart`) aborting
 *   `NodeChannel.requestCancelable` with `"lsp_transport_timeout"` so `#requests` never leaks.
 * - Separated `callerSignal` abort (rejects caller immediately + sends `lsp.cancel({ requestId })`)
 *   while keeping `expiryController` armed until daemon settlement.
 * - Send-bound `<= 1.0 MiB` pre-WebSocket outer byte scheduler whose credits release STRICTLY
 *   in `sendPromise.catch(() => {}).finally(...)` (or channel close), never on premature RPC expiry.
 * - Concurrency caps (`<= 8` in-flight `lsp.request`, `<= 1` unacked `lsp.change` per binding; `lsp.close` bypasses).
 * - Runtime reply validation via `@pika/protocol` `parseLspReply` & `parseLspMethodResult`.
 */
import { type NodeChannel, NodeRequestError } from "../channel";
import {
	LSP_LIMITS,
	type LspCatalogEntry,
	type LspChangeResult,
	type LspConfigSetResult,
	type LspInstallCancelResult,
	type LspInstallResult,
	type LspMethodResults,
	type LspOpenResult,
	type LspReadTargetResult,
	type LspRequestMethod,
	type LspRequestReply,
	type LspRequestType,
	type LspRestartResult,
	type LspRootTrustStatus,
	type LspSaveResult,
	type LspServerStatus,
	type LspStatusResult,
	type LspTrustRootResult,
	type LspUninstallResult,
	type NodeEvent,
	parseLspMethodResult,
	parseLspReply,
	type Requests,
	type Results,
	utf8Length,
} from "../contract";

export type LspStateEvent = Extract<NodeEvent, { type: "lsp.state" }>;
export type LspDiagnosticsEvent = Extract<NodeEvent, { type: "lsp.diagnostics" }>;
export type LspDocStateEvent = Extract<NodeEvent, { type: "lsp.doc_state" }>;

export interface LspClientChannelLike {
	readonly state: { kind: string; welcome?: { capabilities?: readonly string[] } };
	requestCancelable<K extends LspRequestType>(
		type: K,
		params: Requests[K],
		signal?: AbortSignal,
	): { requestId: string; promise: Promise<Results[K]>; sendPromise: Promise<void> };
	notify(notice: Extract<import("../contract").Notice, { type: "lsp.focus" | "lsp.cancel" }>): Promise<void>;
	onEvent(listener: (event: NodeEvent) => void): () => void;
	onState?(listener: (state: { kind: string }) => void): () => void;
}

export interface NodeLspClientOptions {
	defaultTimeoutMs?: number;
	restartTimeoutMs?: number;
	maxOutboundBytes?: number;
	maxInFlightRequests?: number;
}

export interface LspInstallProgress {
	phase: string;
	bytesDone?: number;
	bytesTotal?: number;
	percent?: number;
}

export interface NodeLspSnapshot {
	supported: boolean;
	connected: boolean;
	provisioningSupported: boolean;
	supportedMethods: readonly string[];
	policy: string;
	idleMinutes: number;
	maxServers: number;
	servers: readonly LspServerStatus[];
	catalog: readonly LspCatalogEntry[];
	installProgress: ReadonlyMap<string, LspInstallProgress>;
	rootTrust?: LspRootTrustStatus;
}

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const RESTART_RPC_TIMEOUT_MS = 35_000;
const MAX_OUTBOUND_BYTES = 1024 * 1024; // 1.0 MiB
const MAX_INFLIGHT_REQUESTS = 8;

const ADMIN_RECONCILE_TYPES = new Set<LspRequestType>([
	"lsp.trust_root",
	"lsp.config_set",
	"lsp.install",
	"lsp.install_cancel",
	"lsp.uninstall",
	"lsp.restart",
]);

function makeAbortError(message = "The request was aborted"): Error {
	if (typeof DOMException === "function") {
		const domErr = new DOMException(message, "AbortError");
		if (domErr instanceof Error) return domErr;
	}
	const err = new Error(message);
	err.name = "AbortError";
	return err;
}

function makeTransportTimeoutError(): Error {
	return makeAbortError("lsp_transport_timeout");
}

function isAbortErrorLike(error: unknown): error is { name: string; message: string } {
	return (
		typeof error === "object" &&
		error !== null &&
		"name" in error &&
		(error as { name?: unknown }).name === "AbortError" &&
		"message" in error &&
		typeof (error as { message?: unknown }).message === "string"
	);
}

export function isLspTransportTimeoutError(error: unknown): boolean {
	return isAbortErrorLike(error) && error.message === "lsp_transport_timeout";
}

export function isLspCallerAbortError(error: unknown): boolean {
	return isAbortErrorLike(error) && error.message !== "lsp_transport_timeout";
}

/**
 * Per-node LSP RPC client and reactive server-status store.
 * Automatically stays dormant (zero RPCs sent) whenever the connected node lacks `"lsp"` capability.
 */
export class NodeLspClient {
	readonly nodeId: string;
	#channel: LspClientChannelLike | undefined;
	#unsubEvent: (() => void) | undefined;
	#unsubState: (() => void) | undefined;
	#defaultTimeoutMs: number;
	#restartTimeoutMs: number;
	#maxOutboundBytes: number;
	#maxInFlightRequests: number;

	// Send-bound pre-WebSocket outbound byte scheduler (`<= 1.0 MiB`)
	#channelEpoch = 0;
	#outboundBytesInFlight = 0;
	#outboundWaiters: Array<{ bytes: number; grant: () => void; reject: (err: Error) => void }> = [];

	// Concurrency gates
	#inFlightLspRequests = 0;
	#inFlightChangeByBinding = new Set<string>();

	// Coalesced `lsp.focus` microtask map
	#pendingFocusByBinding = new Map<string, { bindingId: string; projectRoot?: string; filePath?: string; visible: boolean }>();
	#focusFlushScheduled = false;

	// Event subscribers & snapshot state
	#stateListeners = new Set<(event: LspStateEvent) => void>();
	#diagListeners = new Set<(event: LspDiagnosticsEvent) => void>();
	#docStateListeners = new Set<(event: LspDocStateEvent) => void>();
	#reconnectListeners = new Set<() => void>();
	#storeListeners = new Set<() => void>();

	#supported = false;
	#connected = false;
	#provisioningSupported = false;
	#supportedMethods: string[] = [];
	#policy = "prompt";
	#idleMinutes = 15;
	#maxServers = 2;
	#serversByKey = new Map<string, LspServerStatus>();
	#catalog: LspCatalogEntry[] = [];
	#installProgress = new Map<string, LspInstallProgress>();
	#rootTrust: LspRootTrustStatus | undefined;
	#snapshot: NodeLspSnapshot;

	constructor(nodeId: string, channel?: NodeChannel | LspClientChannelLike, options: NodeLspClientOptions = {}) {
		this.nodeId = nodeId;
		this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
		this.#restartTimeoutMs = options.restartTimeoutMs ?? RESTART_RPC_TIMEOUT_MS;
		this.#maxOutboundBytes = options.maxOutboundBytes ?? MAX_OUTBOUND_BYTES;
		this.#maxInFlightRequests = options.maxInFlightRequests ?? MAX_INFLIGHT_REQUESTS;
		this.#snapshot = this.#buildSnapshot();
		if (channel) this.setChannel(channel);
	}

	get channel(): LspClientChannelLike | undefined {
		return this.#channel;
	}

	get supported(): boolean {
		return this.#supported;
	}

	get connected(): boolean {
		return this.#connected;
	}

	get outboundBytesInFlight(): number {
		return this.#outboundBytesInFlight;
	}

	get inFlightRequestCount(): number {
		return this.#inFlightLspRequests;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#storeListeners.add(listener);
		return () => this.#storeListeners.delete(listener);
	};

	getSnapshot = (): NodeLspSnapshot => this.#snapshot;

	onStateEvent(listener: (event: LspStateEvent) => void): () => void {
		this.#stateListeners.add(listener);
		return () => this.#stateListeners.delete(listener);
	}

	onDiagnosticsEvent(listener: (event: LspDiagnosticsEvent) => void): () => void {
		this.#diagListeners.add(listener);
		return () => this.#diagListeners.delete(listener);
	}

	onDocStateEvent(listener: (event: LspDocStateEvent) => void): () => void {
		this.#docStateListeners.add(listener);
		return () => this.#docStateListeners.delete(listener);
	}

	onReconnect(listener: () => void): () => void {
		this.#reconnectListeners.add(listener);
		return () => this.#reconnectListeners.delete(listener);
	}

	setChannel(channel: NodeChannel | LspClientChannelLike | undefined): void {
		if (this.#channel === channel) {
			this.#refreshChannelState();
			return;
		}
		const prevChannel = this.#channel;
		const prevConnected = this.#connected;
		const prevSupported = this.#supported;
		const hadRuntimeState = this.#serversByKey.size > 0 || this.#installProgress.size > 0;
		this.#detachChannel(false);
		this.#channel = channel;
		if (channel) {
			this.#unsubEvent = channel.onEvent((event) => this.#onNodeEvent(event));
			this.#unsubState = channel.onState?.(() => this.#refreshChannelState());
			this.#refreshChannelState(prevConnected, prevSupported, hadRuntimeState, Boolean(prevChannel));
		} else if (prevConnected || prevSupported || hadRuntimeState) {
			this.#emitStore();
		}
	}

	dispose(): void {
		this.#detachChannel(false);
		this.#stateListeners.clear();
		this.#diagListeners.clear();
		this.#docStateListeners.clear();
		this.#reconnectListeners.clear();
		this.#storeListeners.clear();
	}

	#detachChannel(emit = true): void {
		this.#unsubEvent?.();
		this.#unsubEvent = undefined;
		this.#unsubState?.();
		this.#unsubState = undefined;
		this.#channel = undefined;
		this.#resetOnDisconnect(emit);
	}

	#resetOnDisconnect(emit = true): void {
		const changed = this.#connected || this.#supported || this.#serversByKey.size > 0 || this.#installProgress.size > 0;
		this.#connected = false;
		this.#supported = false;
		// Advance channel epoch so late `sendPromise` settlements from the old channel cannot subtract from a new channel's budget!
		this.#channelEpoch++;
		this.#outboundBytesInFlight = 0;
		for (const w of this.#outboundWaiters.splice(0)) {
			w.reject(new Error("LSP channel closed"));
		}
		this.#inFlightLspRequests = 0;
		this.#inFlightChangeByBinding.clear();
		this.#pendingFocusByBinding.clear();
		this.#serversByKey.clear();
		this.#installProgress.clear();
		if (emit && changed) {
			this.#emitStore();
		}
	}

	#refreshChannelState(
		prevConnected = this.#connected,
		prevSupported = this.#supported,
		forceEmit = false,
		channelSwapped = false,
	): void {
		const ch = this.#channel;
		const wasReady = prevConnected && prevSupported;
		const isReady = ch?.state.kind === "ready";
		const caps = ch?.state.welcome?.capabilities ?? [];
		const supported = isReady && caps.includes("lsp");
		this.#connected = Boolean(isReady);
		this.#supported = supported;
		if (!isReady && prevConnected) {
			this.#channelEpoch++;
			this.#outboundBytesInFlight = 0;
			for (const w of this.#outboundWaiters.splice(0)) {
				w.reject(new Error("LSP channel closed"));
			}
			this.#inFlightLspRequests = 0;
			this.#inFlightChangeByBinding.clear();
			this.#serversByKey.clear();
			this.#installProgress.clear();
		}
		if (prevConnected === this.#connected && prevSupported === this.#supported && !forceEmit && !channelSwapped) {
			return;
		}
		this.#emitStore();
		if (supported && (!wasReady || channelSwapped)) {
			for (const listener of [...this.#reconnectListeners]) listener();
		}
	}

	#onNodeEvent(event: NodeEvent): void {
		if (event.type === "lsp.state") {
			const key = `${event.serverId}\0${event.projectRoot ?? ""}`;
			const existing = this.#serversByKey.get(key);
			const next: LspServerStatus = {
				serverId: event.serverId,
				...(event.projectRoot ? { projectRoot: event.projectRoot } : existing?.projectRoot ? { projectRoot: existing.projectRoot } : {}),
				state: event.state,
				...(event.source ? { source: event.source } : existing?.source ? { source: existing.source } : {}),
				...(event.version ? { version: event.version } : existing?.version ? { version: existing.version } : {}),
				...(event.sdkVersion ? { sdkVersion: event.sdkVersion } : existing?.sdkVersion ? { sdkVersion: existing.sdkVersion } : {}),
				openDocs: event.openDocs ?? existing?.openDocs ?? 0,
				...(event.pid ? { pid: event.pid } : existing?.pid && event.state === "ready" ? { pid: existing.pid } : {}),
				...(event.error ? { error: event.error } : {}),
				...(event.completionTriggerCharacters
					? { completionTriggerCharacters: event.completionTriggerCharacters }
					: existing?.completionTriggerCharacters
						? { completionTriggerCharacters: existing.completionTriggerCharacters }
						: {}),
				...(event.signatureTriggerCharacters
					? { signatureTriggerCharacters: event.signatureTriggerCharacters }
					: existing?.signatureTriggerCharacters
						? { signatureTriggerCharacters: existing.signatureTriggerCharacters }
						: {}),
			};
			this.#serversByKey.set(key, next);
			if (event.state === "installing") {
				const p = event.progress;
				const pct =
					p?.bytesTotal !== undefined && p.bytesTotal > 0 && p.bytesDone !== undefined
						? Math.max(0, Math.min(100, Math.round((p.bytesDone / p.bytesTotal) * 100)))
						: undefined;
				this.#installProgress.set(event.serverId, {
					phase: p?.phase ?? "installing",
					...(p?.bytesDone !== undefined ? { bytesDone: p.bytesDone } : {}),
					...(p?.bytesTotal !== undefined ? { bytesTotal: p.bytesTotal } : {}),
					...(pct !== undefined ? { percent: pct } : {}),
				});
			} else {
				this.#installProgress.delete(event.serverId);
			}
			this.#emitStore();
			for (const listener of [...this.#stateListeners]) listener(event);
		} else if (event.type === "lsp.diagnostics") {
			for (const listener of [...this.#diagListeners]) listener(event);
		} else if (event.type === "lsp.doc_state") {
			for (const listener of [...this.#docStateListeners]) listener(event);
		}
	}

	#buildSnapshot(): NodeLspSnapshot {
		return {
			supported: this.#supported,
			connected: this.#connected,
			provisioningSupported: this.#provisioningSupported,
			supportedMethods: [...this.#supportedMethods],
			policy: this.#policy,
			idleMinutes: this.#idleMinutes,
			maxServers: this.#maxServers,
			servers: [...this.#serversByKey.values()],
			catalog: [...this.#catalog],
			installProgress: new Map(this.#installProgress),
			...(this.#rootTrust ? { rootTrust: this.#rootTrust } : {}),
		};
	}

	#emitStore(): void {
		this.#snapshot = this.#buildSnapshot();
		for (const listener of [...this.#storeListeners]) listener();
	}

	/** Charges an external preview `fs.read` or arbitrary payload against the shared `<= 1.0 MiB` outbound byte budget. */
	async chargeOutboundBytes<T>(estimatedBytes: number, run: () => Promise<T>): Promise<T> {
		const release = await this.#acquireOutboundBytes(Math.max(0, estimatedBytes));
		try {
			return await run();
		} finally {
			release();
		}
	}

	async #acquireOutboundBytes(bytes: number, signal?: AbortSignal): Promise<() => void> {
		const charge = Math.max(0, Math.min(bytes, this.#maxOutboundBytes));
		if (signal?.aborted) {
			throw makeAbortError();
		}
		if (this.#outboundBytesInFlight + charge > this.#maxOutboundBytes && this.#outboundBytesInFlight > 0) {
			await new Promise<void>((resolveWait, rejectWait) => {
				const entry = {
					bytes: charge,
					grant: () => {
						signal?.removeEventListener("abort", onAbort);
						resolveWait();
					},
					reject: (err: Error) => {
						signal?.removeEventListener("abort", onAbort);
						rejectWait(err);
					},
				};
				const onAbort = () => {
					const idx = this.#outboundWaiters.indexOf(entry);
					if (idx >= 0) this.#outboundWaiters.splice(idx, 1);
					rejectWait(makeAbortError());
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				this.#outboundWaiters.push(entry);
			});
		}
		const epoch = this.#channelEpoch;
		this.#outboundBytesInFlight += charge;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (this.#channelEpoch !== epoch) return;
			this.#outboundBytesInFlight = Math.max(0, this.#outboundBytesInFlight - charge);
			this.#drainOutboundWaiters();
		};
	}

	#drainOutboundWaiters(): void {
		while (this.#outboundWaiters.length > 0) {
			const head = this.#outboundWaiters[0]!;
			if (this.#outboundBytesInFlight + head.bytes > this.#maxOutboundBytes && this.#outboundBytesInFlight > 0) {
				break;
			}
			this.#outboundWaiters.shift();
			head.grant();
		}
	}

	/**
	 * Core transport wrapper covering ALL 13 `lsp.*` request RPCs:
	 * - Independent `expiryController` (aborts with `"lsp_transport_timeout"` to evict `NodeChannel.#requests`).
	 * - Separated `callerSignal` abort (rejects caller immediately + emits `lsp.cancel({ requestId })`).
	 * - Releases `<= 1.0 MiB` outbound byte credits STRICTLY on `sendPromise` settlement (never premature expiry!).
	 * - Runtime-validates every reply via `parseLspReply`.
	 */
	async #callRpc<K extends LspRequestType>(
		type: K,
		params: Requests[K],
		options: {
			callerSignal?: AbortSignal;
			timeoutMs?: number;
			bypassRequestQuota?: boolean;
			onExpired?: () => void;
		} = {},
	): Promise<Results[K]> {
		const channel = this.#channel;
		if (!channel || !this.#supported) {
			throw new NodeRequestError({ code: "unsupported", message: "LSP is not supported on this node" });
		}
		if (options.callerSignal?.aborted) {
			throw makeAbortError();
		}
		const estimatedBytes = utf8Length(JSON.stringify({ type, id: "r000000", ...params })) + 96;
		const releaseBytes = await this.#acquireOutboundBytes(estimatedBytes, options.callerSignal);

		// Re-check channel & caller abort after byte wait
		if (this.#channel !== channel || !this.#supported) {
			releaseBytes();
			throw new NodeRequestError({ code: "exited", message: "LSP channel disconnected" });
		}
		if (options.callerSignal?.aborted) {
			releaseBytes();
			throw makeAbortError();
		}

		const timeoutMs = options.timeoutMs ?? (type === "lsp.restart" ? this.#restartTimeoutMs : this.#defaultTimeoutMs);
		const expiryController = new AbortController();
		let expired = false;

		const { requestId, promise: transportPromise, sendPromise } = channel.requestCancelable(
			type,
			params,
			expiryController.signal,
		);

		// CRITICAL INVARIANT: Release outbound byte budget STRICTLY when `sendPromise` settles (zero unhandledRejection)!
		void sendPromise.catch(() => {}).finally(() => {
			releaseBytes();
		});

		const timer = setTimeout(() => {
			expired = true;
			expiryController.abort("lsp_transport_timeout");
			options.onExpired?.();
			if (ADMIN_RECONCILE_TYPES.has(type)) {
				void this.status().catch(() => {});
			}
		}, timeoutMs);

		const settledTransport = transportPromise.finally(() => {
			clearTimeout(timer);
		});

		// Separate caller abort from transport expiry: reject caller immediately & send `lsp.cancel({ requestId })`,
		// while keeping `expiryController` armed until daemon settlement!
		if (options.callerSignal) {
			const callerSignal = options.callerSignal;
			const rawResult = await new Promise<Results[K]>((resolveCaller, rejectCaller) => {
				let callerSettled = false;
				const onCallerAbort = () => {
					if (callerSettled) return;
					callerSettled = true;
					this.cancel(requestId);
					rejectCaller(makeAbortError());
				};
				callerSignal.addEventListener("abort", onCallerAbort, { once: true });
				void settledTransport.then(
					(value) => {
						callerSignal.removeEventListener("abort", onCallerAbort);
						if (!callerSettled) {
							callerSettled = true;
							resolveCaller(value);
						}
					},
					(err) => {
						callerSignal.removeEventListener("abort", onCallerAbort);
						if (!callerSettled) {
							callerSettled = true;
							rejectCaller(expired ? makeTransportTimeoutError() : err);
						}
					},
				);
			});
			const validated = parseLspReply(type, rawResult);
			if (!validated.ok) {
				throw new NodeRequestError({ code: "invalid", message: `invalid ${type} reply from node` }, requestId);
			}
			return validated.value;
		}

		let rawResult: Results[K];
		try {
			rawResult = await settledTransport;
		} catch (err) {
			throw expired ? makeTransportTimeoutError() : err;
		}
		const validated = parseLspReply(type, rawResult);
		if (!validated.ok) {
			throw new NodeRequestError({ code: "invalid", message: `invalid ${type} reply from node` }, requestId);
		}
		return validated.value;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Typed Public RPC Methods (All 13 Requests + 2 Notices)

	async status(rootPath?: string): Promise<LspStatusResult> {
		const res = await this.#callRpc("lsp.status", rootPath ? { rootPath } : {});
		this.#provisioningSupported = res.provisioningSupported;
		this.#supportedMethods = [...res.supportedMethods];
		this.#policy = res.policy;
		this.#catalog = [...res.catalog];
		if (rootPath && res.rootTrust) {
			this.#rootTrust = res.rootTrust;
		}
		if (!rootPath) {
			this.#serversByKey.clear();
		}
		for (const srv of res.servers) {
			this.#serversByKey.set(`${srv.serverId}\0${srv.projectRoot ?? ""}`, srv);
		}
		this.#emitStore();
		return res;
	}

	async open(params: Requests["lsp.open"]): Promise<LspOpenResult> {
		return await this.#callRpc("lsp.open", params, {
			onExpired: () => {
				// Auto-dispatch one fire-and-forget bounded 15 s `lsp.close({ bindingId })` to clean up late daemon subscriber!
				void this.close({ bindingId: params.bindingId }).catch(() => {});
			},
		});
	}

	async change(params: Requests["lsp.change"]): Promise<LspChangeResult> {
		if (this.#inFlightChangeByBinding.has(params.bindingId)) {
			throw new NodeRequestError({ code: "busy", message: `lsp.change already in flight for ${params.bindingId}` });
		}
		this.#inFlightChangeByBinding.add(params.bindingId);
		try {
			return await this.#callRpc("lsp.change", params);
		} finally {
			this.#inFlightChangeByBinding.delete(params.bindingId);
		}
	}

	async save(params: Requests["lsp.save"]): Promise<LspSaveResult> {
		return await this.#callRpc("lsp.save", params);
	}

	async close(params: Requests["lsp.close"]): Promise<Record<string, never>> {
		return await this.#callRpc("lsp.close", params, { bypassRequestQuota: true });
	}

	async request<M extends LspRequestMethod>(
		params: Omit<Requests["lsp.request"], "method"> & { method: M },
		callerSignal?: AbortSignal,
	): Promise<{ ok: true; result: LspMethodResults[M]; truncated?: boolean } | { ok: false; reason: string }> {
		if (this.#inFlightLspRequests >= this.#maxInFlightRequests) {
			return { ok: false, reason: "busy" };
		}
		// Cumulatively trim `codeAction.context.diagnostics` until <= 16 items AND serialized `lsp.request <= 64 KiB`
		const boundedParams = this.#trimRequestParamsTo64KiB(params);
		this.#inFlightLspRequests++;
		try {
			const reply: LspRequestReply = await this.#callRpc("lsp.request", boundedParams, { callerSignal });
			if (!reply.ok) return reply;
			const parsed = parseLspMethodResult(params.method, reply.result);
			if (!parsed.ok) {
				return { ok: false, reason: "invalid_server_result" };
			}
			return {
				ok: true,
				result: parsed.value,
				...(reply.truncated ? { truncated: true } : {}),
			};
		} finally {
			this.#inFlightLspRequests = Math.max(0, this.#inFlightLspRequests - 1);
		}
	}

	#trimRequestParamsTo64KiB(params: Requests["lsp.request"]): Requests["lsp.request"] {
		if (params.method !== "codeAction" || !params.context || typeof params.context !== "object") {
			return params;
		}
		const ctx = params.context as { only?: string[]; diagnostics?: unknown[] };
		if (!Array.isArray(ctx.diagnostics) || ctx.diagnostics.length === 0) return params;
		const diags = ctx.diagnostics.slice(0, 16);
		while (diags.length > 0) {
			const candidate: Requests["lsp.request"] = {
				...params,
				context: { ...ctx, diagnostics: diags },
			};
			if (utf8Length(JSON.stringify({ type: "lsp.request", id: "r000000", ...candidate })) <= LSP_LIMITS.maxRequestJsonBytes) {
				return candidate;
			}
			diags.pop();
		}
		return { ...params, context: { ...ctx, diagnostics: [] } };
	}

	async readTarget(params: Requests["lsp.read_target"], callerSignal?: AbortSignal): Promise<LspReadTargetResult> {
		return await this.#callRpc("lsp.read_target", params, { callerSignal });
	}

	async restart(params: Requests["lsp.restart"]): Promise<LspRestartResult> {
		return await this.#callRpc("lsp.restart", params, { timeoutMs: this.#restartTimeoutMs });
	}

	async trustRoot(params: Requests["lsp.trust_root"]): Promise<LspTrustRootResult> {
		return await this.#callRpc("lsp.trust_root", params);
	}

	async configSet(params: Requests["lsp.config_set"]): Promise<LspConfigSetResult> {
		const res = await this.#callRpc("lsp.config_set", params);
		this.#policy = res.policy;
		this.#idleMinutes = res.idleMinutes;
		this.#maxServers = res.maxServers;
		this.#emitStore();
		return res;
	}

	async install(serverId: string): Promise<LspInstallResult> {
		return await this.#callRpc("lsp.install", { serverId });
	}

	async installCancel(serverId: string): Promise<LspInstallCancelResult> {
		return await this.#callRpc("lsp.install_cancel", { serverId });
	}

	async uninstall(serverId: string, forceClearQuarantine?: boolean): Promise<LspUninstallResult> {
		return await this.#callRpc("lsp.uninstall", {
			serverId,
			...(forceClearQuarantine ? { forceClearQuarantine: true } : {}),
		});
	}

	/** Coalesced `lsp.focus` notice (per-binding microtask coalescing). */
	focus(params: { bindingId: string; projectRoot?: string; filePath?: string; visible: boolean }): void {
		if (!this.#channel || !this.#supported) return;
		this.#pendingFocusByBinding.set(params.bindingId, params);
		if (this.#focusFlushScheduled) return;
		this.#focusFlushScheduled = true;
		queueMicrotask(() => {
			this.#focusFlushScheduled = false;
			if (!this.#channel || !this.#supported) {
				this.#pendingFocusByBinding.clear();
				return;
			}
			for (const entry of this.#pendingFocusByBinding.values()) {
				void this.#channel.notify({ type: "lsp.focus", ...entry }).catch(() => {});
			}
			this.#pendingFocusByBinding.clear();
		});
	}

	/** Immediate `lsp.cancel` notice. */
	cancel(requestId: string): void {
		if (!this.#channel || !this.#supported) return;
		void this.#channel.notify({ type: "lsp.cancel", requestId }).catch(() => {});
	}
}
