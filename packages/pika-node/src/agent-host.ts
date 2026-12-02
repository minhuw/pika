/**
 * Isolated per-root-session `agent-host` worker process (RFC-004 §3.2, RFC-007 §3.4).
 *
 * Runs one root `AgentSession` lineage per Node child process:
 * - Disables `process.chdir` (`process.chdir.disabled === true`)
 * - Receives `{ url, token, spoolDir, nodeHome }` strictly over Node IPC into `Symbol.for("pi-pika.host-config")`
 * - Wires shared `fff` IPC backend (`Symbol.for("pi-extensions.fff.backend")`), `Symbol.for("pi-pika.relay-ipc")`,
 *   `Symbol.for("pi-pika.structured-ui")`, and live browser/desktop human lease registries
 * - Uses `DefaultResourceLoader({ noExtensions: true, noThemes: true })` with explicit
 *   `[createMcpExtension(), createCodemodeExtension(), createToolSearchExtension()]`, `ProjectTrustStore`,
 *   and `AGENT_RUNTIME_MODULES` (`./pika/index.ts` strictly last)
 * - Coalesces delta-only `message_update` & `bash_execution_update` events at `33 ms` and flushes synchronously
 *   before lifecycle barriers (`message_end`, `entry_appended`, `turn_end`, `extension_ui_request`, `host_exit`)
 * - Cleanly hibernates after `15 min` idle via `await runtime.dispose()`, keeping `kind: "service"` alive
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createCodemodeExtension,
	createEventBus,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	hasTrustRequiringProjectResources,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	type ExtensionFactory,
	type ExtensionUIContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { AGENT_PROMPTS, AGENT_RUNTIME_MODULES, AGENT_SKILLS } from "@pika/agent-modules/manifest";
import type {
	AgentCommand,
	AgentEventPayload,
	AgentUIResponse,
	DiffReviewPayload,
	FindingsPickerPayload,
	HerderReviewPayload,
	PendingAgentUIRequest,
} from "@pika/protocol/protocol";

export const IDLE_HIBERNATE_MS = 15 * 60_000;
export const DEFAULT_COALESCE_MS = 33;

const HOST_CONFIG_KEY = Symbol.for("pi-pika.host-config");
const FFF_SHARED_BACKEND_KEY = Symbol.for("pi-extensions.fff.backend");
const RELAY_IPC_KEY = Symbol.for("pi-pika.relay-ipc");
const STRUCTURED_UI_KEY = Symbol.for("pi-pika.structured-ui");
const BROWSER_HUMAN_LEASE_KEY = Symbol.for("pi-pika.browser-human-lease");
const DESKTOP_HUMAN_LEASE_KEY = Symbol.for("pi-pika.desktop-human-lease");
const SESSION_MODES_KEY = Symbol.for("pi-extensions.session-modes");

export const BARRIER_EVENT_TYPES = new Set(["message_end", "entry_appended", "turn_end", "extension_ui_request", "host_exit", "agent_end"]);

export interface HostConfigPayload {
	url?: string;
	token?: string;
	exclude?: string[];
	disabled?: boolean;
	spoolDir: string;
	nodeHome: string;
}

export interface WorkerInitMessage {
	type: "init";
	agentId: string;
	sessionId: string;
	rootSessionId: string;
	cwd: string;
	agentDir: string;
	sessionDir: string;
	sessionFile?: string;
	name?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	hostConfig: HostConfigPayload;
	browserLeases?: Record<string, unknown>;
	desktopLease?: unknown;
	idleHibernateMs?: number;
	coalesceMs?: number;
	readOnlyDream?: boolean;
	skipAgentModules?: boolean;
	injectFauxProvider?: boolean;
}

export type ParentToWorkerMessage =
	| WorkerInitMessage
	| { type: "command"; reqId: string; command: AgentCommand }
	| { type: "ui_response"; requestId: string; response: AgentUIResponse }
	| { type: "fff.reply"; callId: string; ok: boolean; value?: unknown; error?: string }
	| { type: "relay.frame"; handleId: string; frame: Record<string, unknown> }
	| { type: "relay.close"; handleId: string; code?: number; reason?: string }
	| { type: "relay.http_reply"; callId: string; ok: boolean; value?: unknown; error?: string }
	| { type: "lease.browser"; sessionId: string; lease: unknown }
	| { type: "lease.desktop"; lease: unknown }
	| { type: "stats.query"; reqId: string }
	| { type: "hibernate" }
	| { type: "shutdown" };

export type WorkerToParentMessage =
	| {
			type: "ready";
			sessionId: string;
			sessionFile?: string;
			leafId: string | null;
			provider?: string;
			model?: string;
			thinking?: string;
			tools: string[];
			chdirDisabled: boolean;
	  }
	| { type: "init_error"; message: string }
	| { type: "event"; event: AgentEventPayload; leafId?: string | null; rawSdkDeltas?: number; coalescedWsFrames?: number }
	| { type: "status"; runState: string; leafId: string | null; provider?: string; model?: string; thinking?: string }
	| { type: "command_reply"; reqId: string; ok: boolean; data?: Record<string, unknown>; code?: string; message?: string }
	| { type: "ui_request"; request: PendingAgentUIRequest }
	| { type: "fff.call"; callId: string; method: string; params: Record<string, unknown> }
	| { type: "relay.connect"; handleId: string; hello: Record<string, unknown> }
	| { type: "relay.send"; handleId: string; frame: Record<string, unknown> }
	| { type: "relay.disconnect"; handleId: string }
	| { type: "relay.http"; callId: string; options: Record<string, unknown> }
	| {
			type: "stats.reply";
			reqId: string;
			rssBytes: number;
			heapUsedBytes: number;
			rawSdkDeltas: number;
			coalescedWsFrames: number;
			activeOneShotProcesses: number;
			activeServiceProcesses: number;
	  }
	| { type: "hibernating" };

// ---------------------------------------------------------------------------------------------------------------
// Delta-only 33 ms coalescer (RFC-004 §3.2.3)

interface BufferedMessageDelta {
	kind: "message_update";
	agentId: string;
	messageId: string;
	contentIndex: number;
	deltaKind: string;
	delta: string;
}

interface BufferedBashDelta {
	kind: "bash_execution_update";
	agentId: string;
	toolCallId?: string;
	command?: string;
	stream?: "stdout" | "stderr";
	delta: string;
}

type BufferedDelta = BufferedMessageDelta | BufferedBashDelta;

/**
 * Coalesces consecutive `message_update` and `bash_execution_update` deltas over `windowMs` (33 ms default),
 * flushing synchronously before any lifecycle barrier (`message_end`, `entry_appended`, `turn_end`,
 * `extension_ui_request`, `host_exit`). Tracks `rawSdkDeltas` vs `coalescedWsFrames` for RFC-006 diagnostics.
 */
export class DeltaCoalescer {
	#windowMs: number;
	#emit: (event: AgentEventPayload) => void;
	#buffer: BufferedDelta | undefined;
	#timer: NodeJS.Timeout | undefined;
	rawSdkDeltas = 0;
	coalescedWsFrames = 0;

	constructor(emit: (event: AgentEventPayload) => void, windowMs = DEFAULT_COALESCE_MS) {
		this.#emit = emit;
		this.#windowMs = windowMs;
	}

	push(event: AgentEventPayload): void {
		if (event.type === "message_update") {
			this.rawSdkDeltas++;
			const agentId = String(event.agentId ?? "");
			const messageId = String(event.messageId ?? "msg");
			const contentIndex = typeof event.contentIndex === "number" ? event.contentIndex : 0;
			const deltaKind = String(event.kind ?? "text_delta");
			const delta = String(event.delta ?? "");
			if (
				this.#buffer?.kind === "message_update" &&
				this.#buffer.agentId === agentId &&
				this.#buffer.messageId === messageId &&
				this.#buffer.contentIndex === contentIndex &&
				this.#buffer.deltaKind === deltaKind
			) {
				this.#buffer.delta += delta;
				return;
			}
			this.flush();
			this.#buffer = { kind: "message_update", agentId, messageId, contentIndex, deltaKind, delta };
			this.#arm();
			return;
		}
		if (event.type === "bash_execution_update") {
			this.rawSdkDeltas++;
			const agentId = String(event.agentId ?? "");
			const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
			const command = typeof event.command === "string" ? event.command : undefined;
			const stream = event.stream === "stdout" || event.stream === "stderr" ? event.stream : undefined;
			const delta = String(event.delta ?? "");
			if (
				this.#buffer?.kind === "bash_execution_update" &&
				this.#buffer.agentId === agentId &&
				this.#buffer.toolCallId === toolCallId &&
				this.#buffer.command === command &&
				this.#buffer.stream === stream
			) {
				this.#buffer.delta += delta;
				return;
			}
			this.flush();
			this.#buffer = {
				kind: "bash_execution_update",
				agentId,
				...(toolCallId ? { toolCallId } : {}),
				...(command ? { command } : {}),
				...(stream ? { stream } : {}),
				delta,
			};
			this.#arm();
			return;
		}
		if (BARRIER_EVENT_TYPES.has(event.type)) {
			this.flush();
		}
		this.#emit(event);
	}

	flush(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		const buf = this.#buffer;
		if (!buf) return;
		this.#buffer = undefined;
		this.coalescedWsFrames++;
		if (buf.kind === "message_update") {
			this.#emit({
				type: "message_update",
				agentId: buf.agentId,
				messageId: buf.messageId,
				contentIndex: buf.contentIndex,
				kind: buf.deltaKind,
				delta: buf.delta,
			});
		} else {
			this.#emit({
				type: "bash_execution_update",
				agentId: buf.agentId,
				...(buf.toolCallId ? { toolCallId: buf.toolCallId } : {}),
				...(buf.command ? { command: buf.command } : {}),
				delta: buf.delta,
				...(buf.stream ? { stream: buf.stream } : {}),
			});
		}
	}

	#arm(): void {
		if (this.#timer) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.flush();
		}, this.#windowMs);
		this.#timer.unref();
	}

	dispose(): void {
		this.flush();
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Synthetic interrupted tool result repair (RFC-004 §3.3.1)

/**
 * Inspects a `SessionManager`'s current branch; if the trailing assistant message contains any unmatched
 * `toolCall` blocks (from a prior worker crash / `SIGKILL`), appends synthetic `toolResult` messages so the
 * next turn never replays tool side effects automatically and remains valid for every LLM provider.
 */
export function repairUnmatchedTrailingToolCalls(sessionManager: SessionManager): string[] {
	const branch = sessionManager.getBranch();
	const unmatched = new Map<string, string>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const msg = entry.message as unknown as Record<string, unknown>;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			unmatched.clear();
			for (const block of msg.content) {
				if (block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall") {
					const tc = block as { id?: unknown; name?: unknown };
					if (typeof tc.id === "string" && tc.id.length > 0) {
						unmatched.set(tc.id, typeof tc.name === "string" ? tc.name : "tool");
					}
				}
			}
		} else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
			unmatched.delete(msg.toolCallId);
		} else if (msg.role === "user") {
			unmatched.clear();
		}
	}
	const repaired: string[] = [];
	const now = Date.now();
	for (const [toolCallId, toolName] of unmatched.entries()) {
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName,
			content: [
				{
					type: "text",
					text: "Interrupted: agent host exited before this tool call finished. Do not assume it succeeded or failed without verifying state.",
				},
			],
			isError: true,
			timestamp: now,
		} as never);
		repaired.push(toolCallId);
	}
	return repaired;
}

/**
 * Installs `process.chdir` disabled guard per RFC-004 §3.2.2 (`process.chdir.disabled === true`).
 */
export function disableProcessChdir(): void {
	const disabled = Object.assign(
		(_dir: string): never => {
			throw new Error("chdir disabled");
		},
		{ disabled: true as const },
	);
	process.chdir = disabled as unknown as typeof process.chdir;
}

/** Resolves the `packages/agent-modules/` root directory and module paths with `./pika/index.ts` strictly last. */
export function resolveAgentModulePaths(): {
	modulesDir: string;
	extensionPaths: string[];
	skillPaths: string[];
	promptPaths: string[];
} {
	let modulesDir: string | undefined;
	try {
		const req = createRequire(import.meta.url);
		const candidate = dirname(req.resolve("@pika/agent-modules/manifest"));
		if (existsSync(resolve(candidate, "pika", "index.ts"))) {
			modulesDir = candidate;
		}
	} catch {
		// Fall back to relative monorepo / packaged sibling layout.
	}
	if (!modulesDir) {
		const here = dirname(fileURLToPath(import.meta.url));
		modulesDir = resolve(here, "..", "..", "agent-modules");
	}
	const extensionPaths = AGENT_RUNTIME_MODULES.map((rel) => resolve(modulesDir, rel));
	const last = extensionPaths.at(-1);
	if (!last || !last.endsWith(join("pika", "index.ts"))) {
		throw new Error("AGENT_RUNTIME_MODULES invariant violated: ./pika/index.ts must be strictly last");
	}
	const skillPaths = AGENT_SKILLS.map((rel) => resolve(modulesDir, rel)).filter((p) => existsSync(p));
	const promptPaths = AGENT_PROMPTS.map((rel) => resolve(modulesDir, rel)).filter((p) => existsSync(p));
	return { modulesDir, extensionPaths, skillPaths, promptPaths };
}

/** Projects a raw pi-coding-agent `AgentSessionEvent` to an RFC-004 wire `AgentEventPayload` (delta-only). */
export function projectSessionEvent(agentId: string, event: AgentSessionEvent): AgentEventPayload | undefined {
	if (event.type === "message_update") {
		const raw = event as unknown as {
			message?: { id?: string; timestamp?: number };
			assistantMessageEvent?: {
				type?: string;
				contentIndex?: number;
				delta?: string;
			};
		};
		const ame = raw.assistantMessageEvent;
		if (!ame || typeof ame.delta !== "string") return undefined;
		const messageId = typeof raw.message?.id === "string" && raw.message.id.length > 0 ? raw.message.id : `m${raw.message?.timestamp ?? 0}`;
		return {
			type: "message_update",
			agentId,
			messageId,
			contentIndex: typeof ame.contentIndex === "number" ? ame.contentIndex : 0,
			kind: typeof ame.type === "string" ? ame.type : "text_delta",
			delta: ame.delta,
		};
	}
	if (event.type === "bash_execution_update") {
		return {
			type: "bash_execution_update",
			agentId,
			...(typeof event.id === "string" ? { toolCallId: event.id } : {}),
			delta: event.delta,
		};
	}
	return {
		...(event as unknown as Record<string, unknown>),
		type: event.type,
		agentId,
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Worker main runtime (executed when spawned as child process)

function sendToParent(msg: WorkerToParentMessage): void {
	if (typeof process.send === "function" && process.connected) {
		try {
			process.send(msg);
		} catch {
			// Parent already disconnected.
		}
	}
}

function isRunningAsEntrypoint(): boolean {
	if (!process.argv[1]) return false;
	try {
		return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
	} catch {
		return false;
	}
}

async function runWorkerMain(): Promise<void> {
	disableProcessChdir();

	const pendingFff = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	const pendingRelayHttp = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	const relayHandles = new Map<
		string,
		{
			onFrame: (frame: string | Record<string, unknown>) => void;
			onClose?: (code?: number, reason?: string) => void;
		}
	>();
	const pendingUi = new Map<
		string,
		{
			method: PendingAgentUIRequest["method"];
			resolve: (response: AgentUIResponse) => void;
			timer?: NodeJS.Timeout;
		}
	>();

	let runtime: AgentSessionRuntime | undefined;
	let coalescer: DeltaCoalescer | undefined;
	let agentId = "";
	let idleHibernateMs = IDLE_HIBERNATE_MS;
	let idleTimer: NodeJS.Timeout | undefined;
	let activeOneShotProcesses = 0;
	let activeServiceProcesses = 0;
	let isBusy = false;
	let hibernating = false;
	let lastRunState = "idle";

	const browserLeases = new Map<string, unknown>();
	const g = globalThis as Record<PropertyKey, unknown>;

	const emitEvent = (event: AgentEventPayload, leafId?: string | null) => {
		sendToParent({
			type: "event",
			event,
			...(leafId !== undefined ? { leafId } : {}),
			...(coalescer ? { rawSdkDeltas: coalescer.rawSdkDeltas, coalescedWsFrames: coalescer.coalescedWsFrames } : {}),
		});
	};

	const emitStatus = (runState: string, session?: AgentSession) => {
		lastRunState = runState;
		sendToParent({
			type: "status",
			runState,
			leafId: session?.sessionManager.getLeafId() ?? null,
			...(session?.model?.provider ? { provider: session.model.provider } : {}),
			...(session?.model?.id ? { model: session.model.id } : {}),
			...(session?.thinkingLevel ? { thinking: session.thinkingLevel } : {}),
		});
	};

	const hasBlockingSessionMode = (): boolean => {
		const modesReg = g[SESSION_MODES_KEY] as
			| { get?: (id: string) => Set<string> | string[] | undefined }
			| Map<string, unknown>
			| undefined;
		if (!modesReg) return false;
		const sessionId = runtime?.session.sessionId;
		if (!sessionId) return false;
		const active =
			typeof (modesReg as { get?: unknown }).get === "function" ? (modesReg as Map<string, unknown>).get(sessionId) : undefined;
		if (!active) return false;
		const list = active instanceof Set ? [...active] : Array.isArray(active) ? active : [];
		return list.some((m) => m === "selfdrive" || m === "goal");
	};

	const canHibernateNow = (): boolean => {
		if (hibernating || !runtime) return false;
		if (isBusy || runtime.session.isStreaming) return false;
		if (pendingUi.size > 0) return false;
		if (activeOneShotProcesses > 0) return false;
		if (hasBlockingSessionMode()) return false;
		return true;
	};

	const performHibernate = async (): Promise<void> => {
		if (hibernating) return;
		hibernating = true;
		if (idleTimer) clearTimeout(idleTimer);
		coalescer?.flush();
		sendToParent({ type: "hibernating" });
		try {
			await runtime?.dispose();
		} catch (error) {
			process.stderr.write(`agent-host dispose error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
		}
		process.exit(0);
	};

	const resetIdleTimer = (): void => {
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = undefined;
		}
		if (hibernating || !Number.isFinite(idleHibernateMs) || idleHibernateMs <= 0) return;
		if (!canHibernateNow()) return;
		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			if (canHibernateNow()) {
				void performHibernate();
			} else {
				resetIdleTimer();
			}
		}, idleHibernateMs);
		idleTimer.unref();
	};

	const requestUi = (req: PendingAgentUIRequest, signal?: AbortSignal): Promise<AgentUIResponse> => {
		if (signal?.aborted) return Promise.resolve({ cancelled: true });
		return new Promise((resolvePromise) => {
			coalescer?.flush();
			const cleanup = (response: AgentUIResponse) => {
				const entry = pendingUi.get(req.id);
				if (!entry) return;
				pendingUi.delete(req.id);
				if (entry.timer) clearTimeout(entry.timer);
				if (pendingUi.size === 0 && runtime) {
					emitStatus(isBusy ? "running" : "idle", runtime.session);
					resetIdleTimer();
				}
				resolvePromise(response);
			};
			const timeoutMs = "timeout" in req && typeof req.timeout === "number" && req.timeout > 0 ? req.timeout : undefined;
			const timer = timeoutMs !== undefined ? setTimeout(() => cleanup({ cancelled: true }), timeoutMs) : undefined;
			timer?.unref();
			pendingUi.set(req.id, { method: req.method, resolve: cleanup, ...(timer ? { timer } : {}) });
			signal?.addEventListener("abort", () => cleanup({ cancelled: true }), { once: true });
			sendToParent({ type: "ui_request", request: req });
			coalescer?.push({ type: "extension_ui_request", agentId, request: req });
			if (runtime) {
				emitStatus(
					req.method === "confirm" || req.method === "diff_review" || req.method === "herder_review" ? "waiting_approval" : "waiting_input",
					runtime.session,
				);
			}
		});
	};

	const newReqId = (): string => `ui-${randomBytes(6).toString("hex")}`;

	const buildUiContext = (): ExtensionUIContext => {
		const ctx: Record<string, unknown> = {
			async select(title: string, options: string[], opts?: { timeout?: number; signal?: AbortSignal }) {
				const ans = await requestUi(
					{
						id: newReqId(),
						method: "select",
						title,
						options,
						...(opts?.timeout ? { timeout: opts.timeout } : {}),
						createdAt: Date.now(),
					},
					opts?.signal,
				);
				return "value" in ans ? ans.value : undefined;
			},
			async confirm(title: string, message: string, opts?: { timeout?: number; signal?: AbortSignal }) {
				const ans = await requestUi(
					{
						id: newReqId(),
						method: "confirm",
						title,
						message,
						...(opts?.timeout ? { timeout: opts.timeout } : {}),
						createdAt: Date.now(),
					},
					opts?.signal,
				);
				return "confirmed" in ans ? ans.confirmed : false;
			},
			async input(title: string, placeholder?: string, opts?: { timeout?: number; signal?: AbortSignal }) {
				const ans = await requestUi(
					{
						id: newReqId(),
						method: "input",
						title,
						...(placeholder !== undefined ? { placeholder } : {}),
						...(opts?.timeout ? { timeout: opts.timeout } : {}),
						createdAt: Date.now(),
					},
					opts?.signal,
				);
				return "value" in ans ? ans.value : undefined;
			},
			async editor(title: string, prefill?: string) {
				const ans = await requestUi({
					id: newReqId(),
					method: "editor",
					title,
					...(prefill !== undefined ? { prefill } : {}),
					createdAt: Date.now(),
				});
				return "value" in ans ? ans.value : undefined;
			},
			notify(message: string, type?: "info" | "warning" | "error") {
				emitEvent({ type: "notify", agentId, message, level: type ?? "info" });
			},
			setStatus() {},
			setWorkingMessage() {},
			setWidget() {},
			setFooter() {},
			setHeader() {},
			setTitle() {},
			onTerminalInput() {
				return () => {};
			},
			setEditorText() {},
			getEditorText() {
				return "";
			},
			pasteToEditor() {},
			setEditorComponent() {},
			addAutocompleteProvider() {},
			getToolsExpanded() {
				return false;
			},
			setToolsExpanded() {},
		};
		return ctx as unknown as ExtensionUIContext;
	};

	const initWorker = async (init: WorkerInitMessage): Promise<void> => {
		agentId = init.agentId;
		idleHibernateMs = init.idleHibernateMs ?? IDLE_HIBERNATE_MS;
		coalescer = new DeltaCoalescer(
			(ev) => emitEvent(ev, runtime?.session.sessionManager.getLeafId()),
			init.coalesceMs ?? DEFAULT_COALESCE_MS,
		);

		// 1. Strict IPC host-config injection (never ambient process.env)
		g[HOST_CONFIG_KEY] = init.hostConfig;

		// 2. Live human leases
		if (init.browserLeases && typeof init.browserLeases === "object") {
			for (const [k, v] of Object.entries(init.browserLeases)) {
				browserLeases.set(k, v);
			}
		}
		g[BROWSER_HUMAN_LEASE_KEY] = browserLeases;
		if (init.desktopLease !== undefined) {
			g[DESKTOP_HUMAN_LEASE_KEY] = init.desktopLease;
		}

		// 3. Shared daemon-owned `fff` IPC transport
		g[FFF_SHARED_BACKEND_KEY] = {
			call(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
				if (signal?.aborted) return Promise.reject(new Error("aborted"));
				const callId = `fff-${randomBytes(6).toString("hex")}`;
				return new Promise((resolvePromise, rejectPromise) => {
					const onAbort = () => {
						pendingFff.delete(callId);
						rejectPromise(new Error("aborted"));
					};
					signal?.addEventListener("abort", onAbort, { once: true });
					pendingFff.set(callId, {
						resolve: (value) => {
							signal?.removeEventListener("abort", onAbort);
							resolvePromise(value);
						},
						reject: (error) => {
							signal?.removeEventListener("abort", onAbort);
							rejectPromise(error);
						},
					});
					sendToParent({ type: "fff.call", callId, method, params });
				});
			},
			getPid: () => process.ppid,
		};

		// 4. Multiplexed Relay IPC bridge (zero direct Relay sockets)
		g[RELAY_IPC_KEY] = {
			connect(options: {
				hello: Record<string, unknown>;
				onFrame: (frame: string | Record<string, unknown>) => void;
				onClose?: (code?: number, reason?: string) => void;
			}) {
				const handleId = `rel-${randomBytes(6).toString("hex")}`;
				relayHandles.set(handleId, {
					onFrame: options.onFrame,
					...(options.onClose ? { onClose: options.onClose } : {}),
				});
				sendToParent({ type: "relay.connect", handleId, hello: options.hello });
				return {
					send(frame: Record<string, unknown>) {
						sendToParent({ type: "relay.send", handleId, frame });
						return true;
					},
					close() {
						relayHandles.delete(handleId);
						sendToParent({ type: "relay.disconnect", handleId });
					},
				};
			},
			fetch(options: Record<string, unknown>): Promise<unknown> {
				const callId = `rhttp-${randomBytes(6).toString("hex")}`;
				return new Promise((resolvePromise, rejectPromise) => {
					pendingRelayHttp.set(callId, { resolve: resolvePromise, reject: rejectPromise });
					sendToParent({ type: "relay.http", callId, options });
				});
			},
		};

		// 5. Structured UI bridge (`diff_review`, `findings_picker`, `herder_review`)
		g[STRUCTURED_UI_KEY] = {
			async request(kind: string, payload: unknown, options?: { signal?: AbortSignal }) {
				if (kind !== "diff_review" && kind !== "findings_picker" && kind !== "herder_review") {
					return undefined;
				}
				const reqId = newReqId();
				let req: PendingAgentUIRequest;
				if (kind === "diff_review") {
					const raw = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
					const diffPayload: DiffReviewPayload = {
						path: typeof raw.path === "string" ? raw.path : "",
						before: typeof raw.before === "string" ? raw.before : "",
						after: typeof raw.after === "string" ? raw.after : "",
						...(raw.tool === "edit" || raw.tool === "write" ? { tool: raw.tool } : {}),
						...(typeof raw.existed === "boolean" ? { existed: raw.existed } : {}),
						...(typeof raw.diff === "string" ? { diff: raw.diff } : {}),
					};
					req = {
						id: reqId,
						method: "diff_review",
						title: `Review ${diffPayload.path || "change"}`,
						payload: diffPayload,
						createdAt: Date.now(),
					};
				} else if (kind === "findings_picker") {
					const fp = (payload && typeof payload === "object" ? payload : { findings: [] }) as FindingsPickerPayload;
					req = { id: reqId, method: "findings_picker", title: fp.title ?? "Select findings", payload: fp, createdAt: Date.now() };
				} else {
					const hr = (payload && typeof payload === "object" ? payload : {}) as HerderReviewPayload;
					req = { id: reqId, method: "herder_review", title: hr.summary ?? "Herder review", payload: hr, createdAt: Date.now() };
				}
				return await requestUi(req, options?.signal);
			},
		};

		// 6. Per-session EventBus forwarding (`subagents:telemetry`, `herder:run`, `processes`)
		const eventBus = createEventBus();
		eventBus.on("subagents:telemetry", (data) => {
			const payload = data && typeof data === "object" ? (data as Record<string, unknown>) : { value: data };
			coalescer?.push({ type: "subagents_telemetry", agentId, payload });
		});
		eventBus.on("herder:run", (data) => {
			const payload = data && typeof data === "object" ? (data as Record<string, unknown>) : { value: data };
			const runId = typeof payload.runId === "string" && payload.runId ? payload.runId : "run";
			coalescer?.push({ type: "herder_run", agentId, runId, payload });
		});
		const onProcessesUpdate = (data: unknown) => {
			const list = Array.isArray(data)
				? data.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
				: data && typeof data === "object" && Array.isArray((data as { processes?: unknown }).processes)
					? (data as { processes: unknown[] }).processes.filter((item): item is Record<string, unknown> =>
							Boolean(item && typeof item === "object"),
						)
					: [];
			activeOneShotProcesses = list.filter((p) => p.kind !== "service" && p.running !== false && p.status !== "exited").length;
			activeServiceProcesses = list.filter((p) => p.kind === "service" && p.running !== false && p.status !== "exited").length;
			coalescer?.push({ type: "processes_state", agentId, processes: list });
			resetIdleTimer();
		};
		eventBus.on("processes", onProcessesUpdate);
		eventBus.on("processes:state", onProcessesUpdate);

		// 7. SDK ModelRuntime, ProjectTrustStore, DefaultResourceLoader (explicit built-ins + AGENT_RUNTIME_MODULES)
		const authPath = join(init.agentDir, "auth.json");
		const modelRuntime = await ModelRuntime.create({
			authPath,
			modelsPath: join(init.agentDir, "models.json"),
			refreshOnCreate: false,
		});
		const trustStore = new ProjectTrustStore(init.agentDir);
		const settingsManager = SettingsManager.create(init.cwd, init.agentDir);

		const modulePaths = init.skipAgentModules
			? { extensionPaths: [] as string[], skillPaths: [] as string[], promptPaths: [] as string[] }
			: resolveAgentModulePaths();

		const extraFactories: ExtensionFactory[] = [];
		if (init.injectFauxProvider) {
			const { fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");
			const faux = fauxProvider({ api: "pika-host-faux-api", provider: "pika-host-faux", models: [{ id: "test" }] });
			extraFactories.push((pi) => {
				pi.registerProvider(faux.provider);
			});
		}

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd: runtimeCwd,
			agentDir: runtimeAgentDir,
			sessionManager,
			sessionStartEvent,
		}) => {
			const builtinFactories: ExtensionFactory[] = [
				createMcpExtension(),
				createCodemodeExtension(),
				createToolSearchExtension(),
				...extraFactories,
			];
			const services = await createAgentSessionServices({
				cwd: runtimeCwd,
				agentDir: runtimeAgentDir,
				settingsManager,
				modelRuntime,
				resourceLoaderOptions: {
					eventBus,
					noExtensions: true,
					noThemes: true,
					additionalExtensionPaths: modulePaths.extensionPaths,
					additionalSkillPaths: modulePaths.skillPaths,
					additionalPromptTemplatePaths: modulePaths.promptPaths,
					extensionFactories: builtinFactories,
				},
			});

			// Resolve ProjectTrustStore decision via confirm card if project has trust-requiring resources
			if (hasTrustRequiringProjectResources(runtimeCwd)) {
				const existingTrust = trustStore.get(runtimeCwd);
				if (existingTrust === null) {
					const ans = await requestUi({
						id: newReqId(),
						method: "confirm",
						title: "Trust project resources?",
						message: `Allow project-local skills and configuration under ${runtimeCwd}?`,
						createdAt: Date.now(),
					});
					const trusted = "confirmed" in ans ? ans.confirmed : false;
					trustStore.set(runtimeCwd, trusted);
				}
			}

			const selectedModel =
				init.provider && init.model
					? modelRuntime.getModel(init.provider, init.model)
					: init.injectFauxProvider
						? modelRuntime.getModel("pika-host-faux", "test")
						: undefined;

			const created = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				...(selectedModel ? { model: selectedModel } : {}),
				...(init.thinking ? { thinkingLevel: init.thinking as never } : {}),
				...(init.readOnlyDream ? { tools: ["read", "grep", "find", "ls"] } : {}),
			});
			return { ...created, services, diagnostics: services.diagnostics };
		};

		let sessionManager: SessionManager;
		if (init.sessionFile && existsSync(init.sessionFile)) {
			sessionManager = SessionManager.open(init.sessionFile, init.sessionDir);
			// Repair any unmatched trailing toolCall from a prior crash (never auto-replay tool side effects)
			repairUnmatchedTrailingToolCalls(sessionManager);
		} else {
			sessionManager = SessionManager.create(init.cwd, init.sessionDir, { id: init.sessionId });
		}

		runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: init.cwd,
			agentDir: init.agentDir,
			sessionManager,
		});

		const uiContext = buildUiContext();
		let unsubSession: (() => void) | undefined;

		const bindSession = async (session: AgentSession): Promise<void> => {
			unsubSession?.();
			await session.bindExtensions({
				mode: "rpc",
				uiContext,
				onError: (err) => {
					process.stderr.write(`extension error: ${err.error}\n`);
				},
				commandContextActions: {
					waitForIdle: () => session.waitForIdle(),
					newSession: (opts) => runtime!.newSession(opts),
					fork: (entryId, opts) => runtime!.fork(entryId, opts),
					navigateTree: (targetId, opts) => session.navigateTree(targetId, opts),
					switchSession: (sessionPath, opts) => runtime!.switchSession(sessionPath, opts),
					reload: () => session.reload(),
				},
			});
			unsubSession = session.subscribe((event) => {
				if (event.type === "agent_start") {
					isBusy = true;
					if (idleTimer) {
						clearTimeout(idleTimer);
						idleTimer = undefined;
					}
					emitStatus("running", session);
				} else if (event.type === "agent_end" || event.type === "agent_settled") {
					isBusy = false;
					emitStatus(pendingUi.size > 0 ? lastRunState : "idle", session);
					resetIdleTimer();
				}
				const projected = projectSessionEvent(agentId, event);
				if (projected) {
					coalescer?.push(projected);
				}
			});
		};

		runtime.setRebindSession(bindSession);
		await bindSession(runtime.session);

		if (init.name) {
			runtime.session.sessionManager.appendSessionInfo(init.name);
		}

		const activeTools = runtime.session.getAllTools().map((t) => t.name);
		sendToParent({
			type: "ready",
			sessionId: runtime.session.sessionId,
			...(runtime.session.sessionFile ? { sessionFile: runtime.session.sessionFile } : {}),
			leafId: runtime.session.sessionManager.getLeafId(),
			...(runtime.session.model?.provider ? { provider: runtime.session.model.provider } : {}),
			...(runtime.session.model?.id ? { model: runtime.session.model.id } : {}),
			...(runtime.session.thinkingLevel ? { thinking: runtime.session.thinkingLevel } : {}),
			tools: activeTools,
			chdirDisabled: Boolean((process.chdir as unknown as { disabled?: boolean }).disabled),
		});
		resetIdleTimer();
	};

	const executeCommand = async (reqId: string, command: AgentCommand): Promise<void> => {
		if (!runtime) {
			sendToParent({ type: "command_reply", reqId, ok: false, code: "io", message: "worker not initialized" });
			return;
		}
		const session = runtime.session;
		try {
			switch (command.type) {
				case "prompt": {
					// Ensure any unmatched trailing toolCall from a prior crash is closed with a synthetic interrupted result
					repairUnmatchedTrailingToolCalls(session.sessionManager);
					isBusy = true;
					emitStatus("running", session);
					await session.prompt(command.message, {
						...(command.images ? { images: command.images } : {}),
						...(command.streamingBehavior ? { streamingBehavior: command.streamingBehavior } : {}),
					});
					sendToParent({ type: "command_reply", reqId, ok: true, data: { leafId: session.sessionManager.getLeafId() } });
					return;
				}
				case "steer": {
					await session.steer(command.message, command.images);
					sendToParent({ type: "command_reply", reqId, ok: true });
					return;
				}
				case "follow_up": {
					await session.followUp(command.message, command.images);
					sendToParent({ type: "command_reply", reqId, ok: true });
					return;
				}
				case "abort": {
					await session.abort();
					isBusy = false;
					emitStatus("idle", session);
					resetIdleTimer();
					sendToParent({ type: "command_reply", reqId, ok: true });
					return;
				}
				case "set_model": {
					const found = runtime.services.modelRuntime.getModel(command.provider, command.modelId);
					if (!found) {
						sendToParent({
							type: "command_reply",
							reqId,
							ok: false,
							code: "not_found",
							message: `model ${command.provider}/${command.modelId} not found`,
						});
						return;
					}
					await session.setModel(found);
					emitStatus(lastRunState, session);
					sendToParent({ type: "command_reply", reqId, ok: true, data: { provider: found.provider, model: found.id } });
					return;
				}
				case "set_thinking_level": {
					session.setThinkingLevel(command.level as never);
					emitStatus(lastRunState, session);
					sendToParent({ type: "command_reply", reqId, ok: true, data: { thinking: session.thinkingLevel } });
					return;
				}
				case "compact": {
					const result = await session.compact(command.customInstructions);
					sendToParent({
						type: "command_reply",
						reqId,
						ok: true,
						data: { summary: result.summary, firstKeptEntryId: result.firstKeptEntryId },
					});
					return;
				}
				case "new_session": {
					const res = await runtime.newSession(command.parentSession ? { parentSession: command.parentSession } : undefined);
					sendToParent({
						type: "command_reply",
						reqId,
						ok: true,
						data: {
							cancelled: res.cancelled,
							sessionId: runtime.session.sessionId,
							...(runtime.session.sessionFile ? { sessionFile: runtime.session.sessionFile } : {}),
							leafId: runtime.session.sessionManager.getLeafId(),
						},
					});
					return;
				}
				case "fork": {
					const res = await runtime.fork(command.entryId);
					sendToParent({
						type: "command_reply",
						reqId,
						ok: true,
						data: {
							cancelled: res.cancelled,
							...(res.selectedText ? { selectedText: res.selectedText } : {}),
							sessionId: runtime.session.sessionId,
							...(runtime.session.sessionFile ? { sessionFile: runtime.session.sessionFile } : {}),
							leafId: runtime.session.sessionManager.getLeafId(),
						},
					});
					return;
				}
				case "navigate_tree": {
					const res = await session.navigateTree(command.targetId, {
						...(command.summarize !== undefined ? { summarize: command.summarize } : {}),
						...(command.customInstructions !== undefined ? { customInstructions: command.customInstructions } : {}),
						...(command.replaceInstructions !== undefined ? { replaceInstructions: command.replaceInstructions } : {}),
						...(command.label !== undefined ? { label: command.label } : {}),
					});
					sendToParent({
						type: "command_reply",
						reqId,
						ok: true,
						data: {
							cancelled: res.cancelled,
							aborted: res.aborted ?? false,
							leafId: session.sessionManager.getLeafId(),
						},
					});
					return;
				}
			}
		} catch (error) {
			sendToParent({
				type: "command_reply",
				reqId,
				ok: false,
				code: "io",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	};

	process.on("message", (msg: ParentToWorkerMessage) => {
		if (!msg || typeof msg !== "object") return;
		switch (msg.type) {
			case "init":
				void initWorker(msg).catch((error) => {
					sendToParent({
						type: "init_error",
						message: error instanceof Error ? (error.stack ?? error.message) : String(error),
					});
					process.exit(1);
				});
				return;
			case "command":
				void executeCommand(msg.reqId, msg.command);
				return;
			case "ui_response": {
				const pending = pendingUi.get(msg.requestId);
				if (pending) pending.resolve(msg.response);
				return;
			}
			case "fff.reply": {
				const pending = pendingFff.get(msg.callId);
				if (!pending) return;
				pendingFff.delete(msg.callId);
				if (msg.ok) pending.resolve(msg.value);
				else pending.reject(new Error(msg.error ?? "fff call failed"));
				return;
			}
			case "relay.frame": {
				relayHandles.get(msg.handleId)?.onFrame(msg.frame);
				return;
			}
			case "relay.close": {
				const handle = relayHandles.get(msg.handleId);
				relayHandles.delete(msg.handleId);
				handle?.onClose?.(msg.code, msg.reason);
				return;
			}
			case "relay.http_reply": {
				const pending = pendingRelayHttp.get(msg.callId);
				if (!pending) return;
				pendingRelayHttp.delete(msg.callId);
				if (msg.ok) pending.resolve(msg.value);
				else pending.reject(new Error(msg.error ?? "relay http call failed"));
				return;
			}
			case "lease.browser": {
				if (msg.lease === undefined || msg.lease === null) browserLeases.delete(msg.sessionId);
				else browserLeases.set(msg.sessionId, msg.lease);
				return;
			}
			case "lease.desktop": {
				if (msg.lease === undefined || msg.lease === null) delete g[DESKTOP_HUMAN_LEASE_KEY];
				else g[DESKTOP_HUMAN_LEASE_KEY] = msg.lease;
				return;
			}
			case "stats.query": {
				const mem = process.memoryUsage();
				sendToParent({
					type: "stats.reply",
					reqId: msg.reqId,
					rssBytes: mem.rss,
					heapUsedBytes: mem.heapUsed,
					rawSdkDeltas: coalescer?.rawSdkDeltas ?? 0,
					coalescedWsFrames: coalescer?.coalescedWsFrames ?? 0,
					activeOneShotProcesses,
					activeServiceProcesses,
				});
				return;
			}
			case "hibernate":
			case "shutdown":
				void performHibernate();
				return;
		}
	});

	process.on("disconnect", () => {
		void performHibernate();
	});
}

if (isRunningAsEntrypoint()) {
	void runWorkerMain();
}

/** Helper to read the header of a session JSONL file without opening/mutating it via SessionManager. */
export function readSessionFileHeader(
	filePath: string,
): { id: string; cwd?: string; parentSession?: string; timestamp?: string } | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const content = readFileSync(filePath, "utf8");
		const nl = content.indexOf("\n");
		const firstLine = (nl >= 0 ? content.slice(0, nl) : content).trim();
		if (!firstLine) return undefined;
		const parsed = JSON.parse(firstLine) as Record<string, unknown>;
		if (parsed.type !== "session" || typeof parsed.id !== "string" || !parsed.id) return undefined;
		return {
			id: parsed.id,
			...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
			...(typeof parsed.parentSession === "string" ? { parentSession: parsed.parentSession } : {}),
			...(typeof parsed.timestamp === "string" ? { timestamp: parsed.timestamp } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Helper exported for tests: validates `DefaultResourceLoader({ noExtensions: true, noThemes: true })` built-in wiring. */
export async function probeHeadlessBuiltins(cwd: string, agentDir: string): Promise<string[]> {
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noThemes: true,
		noSkills: true,
		noPromptTemplates: true,
		noContextFiles: true,
		extensionFactories: [createMcpExtension(), createCodemodeExtension(), createToolSearchExtension()],
	});
	await loader.reload();
	const exts = loader.getExtensions().extensions;
	const names: string[] = [];
	for (const ext of exts) {
		for (const toolName of ext.tools.keys()) names.push(toolName);
		for (const cmdName of ext.commands.keys()) names.push(`/${cmdName}`);
	}
	return names;
}

export type { SessionEntry };
