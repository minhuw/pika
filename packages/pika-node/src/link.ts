/**
 * The node's single multiplexed WebSocket to `/api/node/ws` (NODE.md §1, RFC-006 §3.2.A, Wave 2):
 * carries end-to-end encrypted channels (§3), sync pushes (`pending_deletes`, `settings_sync`),
 * AND Relay/catalog/board/workspace frames over ONE connection.
 */
import { hostname } from "node:os";
import WebSocket from "ws";
import { answerHandshake, ChannelError, finishNodeHandshake, type Identity, type NodePending, type Session } from "@pika/protocol/crypto";
import {
	LIMITS,
	maxInnerJsonForFrame,
	parseChannelBody,
	parseJson,
	parseServerToNode,
	PROTOCOL_VERSIONS,
	sanitizeClientLabel,
	timing,
	toBase64Url,
	utf8Length,
	type Body,
	type ChannelCloseCode,
	type ClientKey,
	type ClientRole,
	type NodeMessage,
	type NodeToServer,
	type NodeWelcome,
	type Rec,
} from "@pika/protocol/protocol";
import {
	CLOUD_AGENT_ATTACHMENT_RETRY_CLOSE_CODE,
	CLOUD_AGENT_CAPABILITY,
	CLOUD_AGENT_MAX_FRAME_BYTES,
	currentPairingGen,
	type CloudAgentResponseFrame,
} from "./cloud-agent.ts";
import type { ProviderSnapshotPayload } from "./models.ts";
import type { Daemon, Peer } from "./daemon.ts";
import { VERSION, type Paths } from "./paths.ts";
import type { RelayV2Client } from "./relay.ts";
import { addPending, Allowlist, loadConfig, onClientsChanged, upsertClient, type ServerConfig } from "./store.ts";

const MAX_CHANNELS = 64;
const MAX_BACKOFF_MS = 60_000;

export interface LinkState {
	state: "disabled" | "connecting" | "online" | "offline";
	url?: string;
	node?: string;
	nodeName?: string;
	since: number;
	error?: string;
	channels: number;
}

class Channel implements Peer {
	readonly id: string;
	readonly channelId: string;
	readonly name: string;
	phase: "hs1" | "hs3" | "awaiting_approval" | "open" | "closed" = "hs1";
	pending: NodePending | undefined;
	pairPid: string | undefined;
	session: Session | undefined;
	clientFingerprint: string | undefined;
	clientLabel: string | undefined;
	role: ClientRole = "member";
	sealing = 0;
	#tail: Promise<void> = Promise.resolve();
	#link: Link;
	#log: (line: string) => void;
	timer: NodeJS.Timeout;

	constructor(link: Link, id: string, onTimeout: () => void, log: (line: string) => void) {
		this.#link = link;
		this.#log = log;
		this.id = id;
		this.channelId = id;
		this.name = `channel ${id.slice(0, 8)}`;
		this.timer = setTimeout(onTimeout, timing.handshakeTimeoutMs);
	}

	get closed(): boolean {
		return this.phase === "closed";
	}

	maxInnerJsonBytes(): number {
		return this.#link.effectiveMaxInnerJson();
	}

	/** Runs channel work strictly in frame order. */
	serial(work: () => Promise<void>): void {
		this.#tail = this.#tail.then(work, work);
	}

	send(message: NodeMessage): void {
		if (this.phase !== "open" || !this.session) return;
		const maxBytes = this.#link.effectiveMaxInnerJson();
		let text = JSON.stringify(message);
		let bytes = utf8Length(text);
		if (bytes > maxBytes) {
			if (message.type === "reply") {
				this.#log(`${this.name}: reply ${message.id} exceeded max inner JSON (${bytes} > ${maxBytes} bytes); substituting too_large`);
				const fallback: NodeMessage = {
					type: "reply",
					id: message.id,
					error: {
						code: "too_large",
						message: `reply exceeds ${maxBytes} bytes (${bytes} bytes)`,
					},
				};
				text = JSON.stringify(fallback);
				bytes = utf8Length(text);
			} else {
				this.#log(`${this.name}: dropped oversized ${message.type} event (${bytes} > ${maxBytes} bytes)`);
				const terminalId = "terminalId" in message && typeof message.terminalId === "string" ? message.terminalId : undefined;
				const notice: NodeMessage = {
					type: "error",
					code: "too_large",
					message: `${message.type} event exceeds ${maxBytes} bytes (${bytes} bytes)`,
					...(terminalId ? { terminalId } : {}),
				};
				text = JSON.stringify(notice);
				bytes = utf8Length(text);
			}
			if (bytes > maxBytes) return;
		}
		this.sealing += bytes;
		this.session.seal(text).then(
			(rec) => {
				this.sealing -= bytes;
				if (this.phase === "open") this.#link.sendEncryptedFrame(this.id, rec);
			},
			(error: unknown) => {
				this.sealing -= bytes;
				this.#link.closeChannel(this, error instanceof ChannelError ? error.code : "protocol_error", (error as Error).message);
			},
		);
	}

	buffered(): number {
		return this.sealing + this.#link.bufferedAmount;
	}
}

export class Link {
	#paths: Paths;
	#daemon: Daemon;
	#identity: Identity;
	#allowlist: Allowlist;
	#log: (line: string) => void;
	#relay: RelayV2Client | undefined;
	#ws: WebSocket | undefined;
	#channels = new Map<string, Channel>();
	#welcome: NodeWelcome | undefined;
	#backoff = 1_000;
	#reconnect: NodeJS.Timeout | undefined;
	#dead: NodeJS.Timeout | undefined;
	#pingTimer: NodeJS.Timeout | undefined;
	#unsubClientsChanged: (() => void) | undefined;
	#stopped = false;
	#lastPingSentAt = 0;
	#providerSyncInFlight: Promise<boolean> | undefined;
	#pendingProviderSync: { revision: number; tenantId: string; pairingGen: number } | undefined;
	#fetchFn: typeof fetch;
	#cloudControlReady = false;
	#relayOpenedForWelcome: NodeWelcome | undefined;
	#legacyServer = false;
	#hardResetInFlight: Promise<void> | undefined;
	lastHubPongAt = Date.now();
	rttMs: number | undefined;
	state: LinkState = { state: "disabled", since: Date.now(), channels: 0 };
	onState: (state: LinkState) => void = () => {};

	constructor(options: {
		paths: Paths;
		daemon: Daemon;
		identity: Identity;
		log: (line: string) => void;
		relay?: RelayV2Client;
		fetchFn?: typeof fetch;
	}) {
		this.#fetchFn = options.fetchFn ?? globalThis.fetch;
		this.#paths = options.paths;
		this.#daemon = options.daemon;
		this.#identity = options.identity;
		this.#log = options.log;
		if (options.relay) {
			this.setRelay(options.relay);
		}
		this.#allowlist = new Allowlist(options.paths);
		this.#unsubClientsChanged = onClientsChanged(options.paths.db, () => this.#reloadAllowlist(false, true));
	}

	/** Attaches the multiplexed Relay/catalog/board controller sharing this `/api/node/ws` connection. */
	setRelay(relay: RelayV2Client | undefined): void {
		this.#relay = relay;
		relay?.attachTransport((frame) => this.sendRaw(frame));
		// P1-1: never publish the catalog before tenant validation. Relay only opens after
		// `#handleWelcomeCloudState` confirms tenant+pairingGen (or legacy-server tolerance).
	}

	get node(): string | undefined {
		return this.#welcome?.node;
	}
	get nodeName(): string | undefined {
		return this.#welcome?.nodeName;
	}
	get maxFrameBytes(): number | undefined {
		return this.#welcome?.limits.maxFrameBytes;
	}
	/** Effective pre-seal inner UTF-8 JSON ceiling derived from server `welcome.limits.maxFrameBytes`. */
	effectiveMaxInnerJson(): number {
		return maxInnerJsonForFrame(this.#welcome?.limits.maxFrameBytes);
	}
	get bufferedAmount(): number {
		return this.#ws?.bufferedAmount ?? 0;
	}
	get connected(): boolean {
		return this.#ws?.readyState === WebSocket.OPEN;
	}

	/** Forces an immediate allowlist reload + channel eviction for removed clients (called on `clients.remove` or DB mutation). */
	syncAllowlistNow(removedFingerprint?: string): void {
		if (removedFingerprint) this.#daemon.onClientRevoked(removedFingerprint, "clients.remove");
		this.#reloadAllowlist(true, false);
	}

	#reconcileOpenChannels(): void {
		for (const channel of [...this.#channels.values()]) {
			if (channel.phase !== "open") continue;
			const fp = channel.clientFingerprint!;
			if (!this.#allowlist.has(fp)) {
				this.#daemon.onClientRevoked(fp, "client_removed");
				this.closeChannel(channel, "client_removed");
			} else {
				channel.role = this.#allowlist.roleOf(fp);
			}
		}
		const cancelledPids = this.#daemon.pairTokens.cancelWhereCreatorNotIn((fp) => this.#allowlist.has(fp));
		for (const pid of cancelledPids) {
			this.rejectWaitingPair(pid, "client_removed");
			this.#daemon.broadcastPairEvent({ type: "clients.pair_resolved", pid, outcome: "cancelled" });
		}
	}

	#drainDeletes(rawList: unknown): void {
		if (!Array.isArray(rawList)) return;
		const ids = rawList.filter((s): s is string => typeof s === "string" && s.length > 0);
		if (ids.length === 0) return;
		// Ack ONLY roots the node actually deleted: a Bot-controlled lineage that still needs
		// an explicit Take over (or any other refused root) must stay pending on the hub so it
		// is redelivered after the owner takes over, instead of being silently dropped here.
		void this.#daemon.agents
			.drainPendingDeletes(ids)
			.then((results) => {
				const completedIds = results.filter((r) => r.deleted).map((r) => r.sessionId);
				if (completedIds.length > 0) {
					this.sendRaw({ type: "pending_deletes_ack", sessionIds: completedIds });
				}
			})
			.catch(() => {
				/* stay pending on the hub; the next reconnect redelivers */
			});
	}

	#setState(patch: Omit<LinkState, "since" | "channels">): void {
		this.state = { ...patch, since: Date.now(), channels: this.#channels.size };
		this.onState(this.state);
	}

	/** Connects to `/api/node/ws` when `config.json` has a server, and keeps reconnecting with backoff. */
	start(): void {
		if (this.#stopped) return;
		let server: ServerConfig | undefined;
		try {
			server = loadConfig(this.#paths).server;
		} catch (error) {
			this.#setState({ state: "offline", error: (error as Error).message });
			this.#schedule();
			return;
		}
		if (!server) {
			this.#setState({ state: "disabled" });
			// Check again later, so `pika-node server` / `join` takes effect without a restart.
			this.#reconnect = setTimeout(() => this.start(), 5_000);
			this.#reconnect.unref();
			return;
		}
		const url = `${server.url.replace(/^http/, "ws")}/api/node/ws`;
		this.#setState({ state: "connecting", url });
		const ws = new WebSocket(url, {
			headers: { Authorization: `Bearer ${server.credential}` },
			maxPayload: LIMITS.maxFrameBytes,
			handshakeTimeout: 10_000,
		});
		this.#ws = ws;
		ws.on("open", () => {
			this.lastHubPongAt = Date.now();
			this.#alive();
			this.#startPing(ws);
			let pairingGen = 1;
			try {
				pairingGen = currentPairingGen(loadConfig(this.#paths));
			} catch {
				pairingGen = 1;
			}
			this.sendRaw({
				type: "hello",
				host: (hostname() || "localhost").slice(0, 255),
				version: VERSION,
				protocolVersions: [...PROTOCOL_VERSIONS],
				publicKey: toBase64Url(this.#identity.spki),
				capabilities: [CLOUD_AGENT_CAPABILITY],
				pairingGen,
			} as unknown as Record<string, unknown>);
		});
		ws.on("message", (data, binary) => {
			this.#alive();
			if (binary) return this.#fail(ws, 4400, "binary frame");
			this.#onFrame(data.toString());
		});
		ws.on("unexpected-response", (_request, response) => {
			const status = response.statusCode ?? 0;
			let body = "";
			response.on("data", (chunk: Buffer | string) => {
				if (body.length < 4096) body += chunk.toString();
			});
			response.on("end", () => {
				let errorCode: string | undefined;
				try {
					const parsed = JSON.parse(body) as { error?: unknown };
					if (typeof parsed.error === "string") errorCode = parsed.error;
				} catch {
					/* non-JSON body */
				}
				this.#setState({ state: "offline", url, error: `HTTP ${status}${errorCode ? ` ${errorCode}` : ""}` });
				// RFC-015 §6.2: hard reset ONLY on confirmed HTTP 401 with Pika's distinct `node_revoked` error code;
				// generic proxy/unknown-token `401 unauthorized` never triggers a hard reset.
				if (status === 401 && errorCode === "node_revoked") {
					void this.#handleHardReset("node_revoked");
				}
				ws.terminate();
			});
			response.on("error", () => {
				this.#setState({ state: "offline", url, error: `HTTP ${status}` });
				ws.terminate();
			});
		});
		ws.on("error", (error) => {
			if (this.state.state !== "offline") this.#setState({ state: "offline", url, error: error.message });
		});
		ws.on("close", (code, reason) => {
			if (this.#ws !== ws) return;
			this.#ws = undefined;
			this.#welcome = undefined;
			// P1-7: reset per-socket readiness on close; a reconnect must re-prove control-ready.
			this.#relayOpenedForWelcome = undefined;
			this.#cloudControlReady = false;
			this.#legacyServer = false;
			this.#daemon.setCloudControlReady(false);
			this.#daemon.setTransportMaxFrameBytes(undefined);
			if (this.#dead) clearTimeout(this.#dead);
			if (this.#pingTimer) {
				clearInterval(this.#pingTimer);
				this.#pingTimer = undefined;
			}
			const closeReason = reason.toString("utf8");
			if (code === 4401) {
				this.#daemon.onHubRevoked();
			}
			this.#relay?.onTransportClose(code, closeReason || undefined);
			for (const channel of [...this.#channels.values()]) this.#drop(channel);
			const attachmentRetry = code === CLOUD_AGENT_ATTACHMENT_RETRY_CLOSE_CODE;
			const revoked = code === 4401 && /revoked/i.test(closeReason);
			if (revoked) void this.#handleHardReset(closeReason || "revoked");
			const why =
				code === 4401
					? "credential revoked"
					: code === 4410
						? "replaced by a newer connection for this node"
						: attachmentRetry
							? "attachment lost; retrying connection"
							: `closed ${code}${closeReason.length ? ` ${closeReason}` : ""}`;
			this.#log(`server link: ${why}`);
			if (this.state.state !== "offline" || !this.state.error) this.#setState({ state: "offline", url, error: why });
			if (attachmentRetry) {
				this.#backoff = 1_000;
			} else if (code === 4401 || code === 4410) {
				this.#backoff = MAX_BACKOFF_MS;
			}
			this.#schedule();
		});
	}

	#startPing(ws: WebSocket): void {
		if (this.#pingTimer) clearInterval(this.#pingTimer);
		// RFC-006 §3.2.A: send exact literal `{"type":"ping"}` every 20 s for Cloudflare DO WebSocket auto-response.
		this.#pingTimer = setInterval(() => {
			this.#checkAllowlist();
			if (ws.readyState === WebSocket.OPEN) {
				this.#lastPingSentAt = Date.now();
				ws.send('{"type":"ping"}');
			}
		}, timing.heartbeatMs);
		this.#pingTimer.unref();
	}

	#schedule(): void {
		if (this.#stopped) return;
		const delay = this.#backoff;
		this.#backoff = Math.min(MAX_BACKOFF_MS, this.#backoff * 2);
		this.#reconnect = setTimeout(() => this.start(), delay);
		this.#reconnect.unref();
	}

	#alive(): void {
		if (this.#dead) clearTimeout(this.#dead);
		const ws = this.#ws;
		this.#dead = setTimeout(() => {
			if (ws) {
				this.#log("server link silent; reconnecting");
				ws.terminate();
			}
		}, timing.deadAfterMs);
		this.#dead.unref();
	}

	#fail(ws: WebSocket, code: number, reason: string): void {
		this.#log(`server link: ${reason}`);
		ws.close(code, reason);
	}

	sendRaw(frame: NodeToServer | Record<string, unknown>): boolean {
		const ws = this.#ws;
		if (ws?.readyState !== WebSocket.OPEN) return false;
		ws.send(JSON.stringify(frame));
		return true;
	}

	/** Sends a sealed E2E record frame directly without allocating and re-stringifying a wrapper around `rec.ct`. */
	sendEncryptedFrame(channel: string, rec: Rec): boolean {
		const ws = this.#ws;
		if (ws?.readyState !== WebSocket.OPEN) return false;
		ws.send(`{"type":"frame","channel":${JSON.stringify(channel)},"body":{"t":"rec","n":${rec.n},"ct":"${rec.ct}"}}`);
		return true;
	}

	async #handleWelcomeCloudState(ws: WebSocket, raw: Record<string, unknown>): Promise<void> {
		this.#cloudControlReady = false;
		this.#legacyServer = false;
		const res = await this.#daemon.handleCloudWelcome(raw);
		if (this.#ws !== ws || ws.readyState !== WebSocket.OPEN) return;
		if (res.legacyServer) {
			this.#legacyServer = true;
			this.#log("server link: 0.10.0 legacy server welcome (no tenantId/pairingGen); keeping E2E relay with zero cloud-agent sync");
			this.#openRelayOnceValidated();
			return;
		}
		if (res.mismatch) {
			this.#log("server link: welcome tenantId mismatch; hard reset completed — Relay stays closed until a validated welcome");
			return;
		}
		this.#openRelayOnceValidated();
		const tenantId = res.tenantId ?? "";
		const pairingGen = res.pairingGen ?? 1;
		const snapshotRev = res.snapshotRev ?? 0;
		const synced = await this.#syncProviders(snapshotRev, tenantId, pairingGen, true);
		if (this.#ws !== ws || ws.readyState !== WebSocket.OPEN) return;
		// P1-7: control-ready requires a committed provider snapshot for THIS pairingGen.
		// A failed rev-0 sync must not silently pass; only an explicitly committed rev-0
		// snapshot (loaded=true at the welcome rev) counts.
		const committed = this.#daemon.models.readProviderSnapshotState();
		const snapshotCommitted = Boolean(
			committed &&
				committed.loaded &&
				committed.tenantId === tenantId &&
				committed.pairingGen === pairingGen &&
				committed.revision >= snapshotRev,
		);
		if (synced && snapshotCommitted) {
			this.#cloudControlReady = true;
			this.#daemon.setCloudControlReady(true, true);
			this.#log(`server link: cloud_agent_v1 control-ready (pairingGen ${pairingGen}, snapshotRev ${committed!.revision})`);
		} else {
			this.#daemon.setCloudControlReady(false, false);
			this.#log("server link: provider snapshot sync failed; staying pre-control-ready");
		}
	}

	/** Opens Relay/catalog publishing only after tenant validation (P1-1). Idempotent per welcome. */
	#openRelayOnceValidated(): void {
		if (this.#relayOpenedForWelcome === this.#welcome) return;
		this.#relayOpenedForWelcome = this.#welcome;
		this.#relay?.onTransportOpen(this.#welcome);
	}

	async #handleCloudAgentRequest(raw: Record<string, unknown>): Promise<void> {
		try {
			const response: CloudAgentResponseFrame = await this.#daemon.handleCloudAgentRequest(raw);
			this.sendRaw(response as unknown as Record<string, unknown>);
		} catch (error) {
			this.#log(`cloud_agent.req error: ${error instanceof Error ? error.message : String(error)}`);
			const opId = typeof raw.opId === "string" ? raw.opId : "";
			const connGen = typeof raw.connGen === "number" ? raw.connGen : 0;
			this.sendRaw({
				type: "cloud_agent.res",
				opId,
				connGen,
				ok: false,
				error: { code: "io", message: error instanceof Error ? error.message : String(error), retryable: true },
			});
		}
	}

	async #handleHardReset(reason: string): Promise<void> {
		if (this.#hardResetInFlight) return this.#hardResetInFlight;
		const run = this.#daemon.hardReset(reason).finally(() => {
			this.#hardResetInFlight = undefined;
		});
		this.#hardResetInFlight = run;
		await run;
	}

	async #syncProviders(
		targetRevision: number,
		tenantId: string,
		pairingGen: number,
		barrier = false,
	): Promise<boolean> {
		if (!tenantId || this.#legacyServer) return false;
		const stored = this.#daemon.models.readProviderSnapshotState();
		if (
			stored &&
			stored.loaded &&
			stored.tenantId === tenantId &&
			stored.pairingGen === pairingGen &&
			stored.revision >= targetRevision &&
			!barrier
		) {
			return true;
		}
		if (
			barrier &&
			stored &&
			stored.loaded &&
			stored.tenantId === tenantId &&
			stored.pairingGen === pairingGen &&
			stored.revision >= targetRevision
		) {
			this.#daemon.recordCommittedProviderSnapshot(tenantId, pairingGen, stored.revision);
			return true;
		}
		if (
			this.#pendingProviderSync &&
			this.#pendingProviderSync.tenantId === tenantId &&
			this.#pendingProviderSync.pairingGen === pairingGen
		) {
			this.#pendingProviderSync.revision = Math.max(this.#pendingProviderSync.revision, targetRevision);
		} else {
			this.#pendingProviderSync = { revision: targetRevision, tenantId, pairingGen };
		}
		if (this.#providerSyncInFlight) return await this.#providerSyncInFlight;
		const run = (async (): Promise<boolean> => {
			while (this.#pendingProviderSync) {
				const wanted = this.#pendingProviderSync;
				this.#pendingProviderSync = undefined;
				try {
					const server = loadConfig(this.#paths).server;
					if (!server?.url || !server.credential) return false;
					const origin = server.url.replace(/\/+$/, "");
					const res = await this.#fetchFn(`${origin}/api/node/sync/providers`, {
						method: "GET",
						headers: { Authorization: `Bearer ${server.credential}` },
						signal: AbortSignal.timeout(10_000),
					});
					if (!res.ok) {
						this.#log(`provider sync: pull failed HTTP ${res.status}`);
						return false;
					}
					const payload = (await res.json()) as Partial<ProviderSnapshotPayload>;
					if (
						payload.tenantId !== wanted.tenantId ||
						payload.pairingGen !== wanted.pairingGen ||
						payload.snapshotLoaded !== true ||
						typeof payload.snapshotRev !== "number" ||
						!Number.isSafeInteger(payload.snapshotRev) ||
						payload.snapshotRev < 0
					) {
						this.#log("provider sync: payload pairing/snapshot validation failed");
						return false;
					}
					const current = this.#daemon.models.readProviderSnapshotState();
					if (
						current &&
						current.tenantId === wanted.tenantId &&
						current.pairingGen === wanted.pairingGen &&
						payload.snapshotRev < current.revision
					) {
						this.#log(`provider sync: rejected lower same-gen snapshotRev ${payload.snapshotRev} < ${current.revision}`);
						continue;
					}
					const applied = await this.#daemon.models.applyProviderSnapshot(payload as ProviderSnapshotPayload);
					this.#daemon.recordCommittedProviderSnapshot(payload.tenantId, payload.pairingGen, applied.revision);
					await this.#fetchFn(`${origin}/api/node/sync/providers/ack`, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${server.credential}`,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({
							tenantId: payload.tenantId,
							pairingGen: payload.pairingGen,
							snapshotRev: payload.snapshotRev,
							providerCount: applied.providerCount,
							modelCount: applied.modelCount,
						}),
						signal: AbortSignal.timeout(10_000),
					}).catch(() => {});
					this.#log(`provider sync: rev ${applied.revision} applied (${applied.providerCount} providers, ${applied.modelCount} models)`);
				} catch (error) {
					this.#log(`provider sync: error ${error instanceof Error ? error.message : String(error)}`);
					return false;
				}
			}
			return true;
		})().finally(() => {
			this.#providerSyncInFlight = undefined;
		});
		this.#providerSyncInFlight = run;
		return await run;
	}

	#onFrame(text: string): void {
		const ws = this.#ws!;
		const raw = parseJson(text);
		const rawType = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).type : undefined;
		// RFC-015: branch `cloud_agent.*` / `bot_epoch_*` before the relay/64 KiB parser.
		if (rawType === "cloud_agent.req") {
			if (text.length > CLOUD_AGENT_MAX_FRAME_BYTES) {
				this.#log("server link: dropped oversized cloud_agent.req frame");
				return;
			}
			void this.#handleCloudAgentRequest(raw as Record<string, unknown>);
			return;
		}
		if (rawType === "cloud_agent.event_ack") {
			if (text.length > CLOUD_AGENT_MAX_FRAME_BYTES) {
				this.#log("server link: dropped oversized cloud_agent.event_ack frame");
				return;
			}
			this.#daemon.handleCloudAgentEventAck(raw as Record<string, unknown>);
			return;
		}
		if (rawType === "agent_question_answer") {
			if (text.length > CLOUD_AGENT_MAX_FRAME_BYTES) {
				this.#log("server link: dropped oversized agent_question_answer frame");
				return;
			}
			this.#daemon.handleAgentQuestionAnswer(raw as Record<string, unknown>);
			return;
		}
		if (rawType === "bot_epoch_sync") {
			this.#daemon.handleBotEpochSync(raw as Record<string, unknown>);
			return;
		}
		const parsed = parseServerToNode(raw);
		if (!parsed.ok) {
			if (parsed.reason === "invalid") this.#log(`server link: invalid ${parsed.type} frame ignored`);
			return;
		}
		const frame = parsed.message;
		switch (frame.type) {
			case "welcome": {
				this.#welcome = frame;
				this.#daemon.setTransportMaxFrameBytes(frame.limits.maxFrameBytes);
				this.#backoff = 1_000;
				this.lastHubPongAt = Date.now();
				this.#log(`server link: online as node ${frame.node} (${frame.nodeName})`);
				this.#setState({
					state: "online",
					url: this.state.url,
					node: frame.node,
					nodeName: frame.nodeName,
				});
				// P1-1: validate tenant & pairingGen FIRST (daemon-owned), then open Relay.
				// Opening on raw welcome leaked the previous account's catalog on re-pair/mismatch.
				void this.#handleWelcomeCloudState(ws, raw as Record<string, unknown>);
				return;
			}
			case "pong":
				this.lastHubPongAt = Date.now();
				if (this.#lastPingSentAt > 0) {
					this.rttMs = Math.max(0, this.lastHubPongAt - this.#lastPingSentAt);
				}
				return;
			case "open": {
				if (!this.#welcome) return this.#fail(ws, 4400, "open before welcome");
				if (this.#channels.has(frame.channel)) return;
				if (this.#channels.size >= MAX_CHANNELS) return void this.sendRaw({ type: "close", channel: frame.channel, code: "too_many_channels" });
				const channel: Channel = new Channel(this, frame.channel, () => this.closeChannel(channel, "handshake_timeout"), this.#log);
				this.#channels.set(frame.channel, channel);
				this.state = { ...this.state, channels: this.#channels.size };
				return;
			}
			case "close": {
				const channel = this.#channels.get(frame.channel);
				if (channel) this.#drop(channel);
				return;
			}
			case "frame": {
				const channel = this.#channels.get(frame.channel);
				if (!channel) return;
				channel.serial(() => this.#onBody(channel, frame.body));
				return;
			}
			case "pending_deletes":
				this.#drainDeletes(frame.sessionIds);
				return;
			case "settings_sync":
				if (frame.scope === "providers") {
					const state = this.#daemon.cloudControlState();
					if (this.#cloudControlReady && state.tenantId && state.pairingGen) {
						void this.#syncProviders(frame.revision, state.tenantId, state.pairingGen);
					}
					return;
				}
				return;
			default:
				// Multiplexed Relay/catalog/room/workspace/board frames on `/api/node/ws`.
				void this.#relay?.handleIncomingFrame(frame as unknown as Record<string, unknown>);
				return;
		}
	}

	/** Transitions a channel held in `awaiting_approval` for `pid` to `open` and sends encrypted `welcome`. */
	approveWaitingPair(pid: string, client: ClientKey): void {
		this.#reloadAllowlist(true);
		for (const channel of [...this.#channels.values()]) {
			if (channel.phase !== "awaiting_approval" || channel.pairPid !== pid) continue;
			if (!channel.session || channel.clientFingerprint !== client.fingerprint) continue;
			if (!this.#allowlist.has(client.fingerprint)) {
				this.sendRaw({ type: "frame", channel: channel.id, body: { t: "hs_error", code: "client_removed" } });
				this.closeChannel(channel, "client_removed");
				continue;
			}
			this.#openChannel(channel, channel.session, client.fingerprint, channel.clientLabel ?? client.label);
		}
	}

	/** Closes any channel held in `awaiting_approval` for `pid` with `code`. */
	rejectWaitingPair(pid: string, code: ChannelCloseCode, exclude?: Channel): void {
		for (const channel of [...this.#channels.values()]) {
			if (channel === exclude) continue;
			if (channel.phase !== "awaiting_approval" || channel.pairPid !== pid) continue;
			this.sendRaw({ type: "frame", channel: channel.id, body: { t: "hs_error", code } });
			this.closeChannel(channel, code);
		}
	}

	#openChannel(channel: Channel, session: Session, clientFingerprint: string, label: string | undefined): void {
		clearTimeout(channel.timer);
		channel.pending = undefined;
		channel.pairPid = undefined;
		channel.session = session;
		channel.clientFingerprint = clientFingerprint;
		channel.clientLabel = label;
		channel.role = this.#allowlist.roleOf(clientFingerprint);
		channel.phase = "open";
		this.#log(`${channel.name}: open for client ${clientFingerprint.slice(0, 32)} (${channel.role})`);
		this.#daemon.addPeer(channel);
	}

	#schedulePairWaitExpiry(channel: Channel, pid: string, expiresMono: number): void {
		clearTimeout(channel.timer);
		channel.timer = setTimeout(
			() => this.#onPairWaitExpired(channel, pid, expiresMono),
			Math.max(1, Math.ceil(expiresMono - performance.now())),
		);
		channel.timer.unref?.();
	}

	#onPairWaitExpired(channel: Channel, pid: string, expiresMono: number): void {
		if (channel.closed || channel.phase !== "awaiting_approval" || channel.pairPid !== pid) return;
		if (performance.now() < expiresMono) {
			// Node/libuv timers can fire <=1 ms before `performance.now()` reaches `expiresMono`.
			// Re-arm until the monotonic deadline has passed so `#drop()` cannot cancel the still-active token.
			this.#schedulePairWaitExpiry(channel, pid, expiresMono);
			return;
		}
		this.#daemon.pairTokens.expire(pid);
		const status = this.#daemon.pairTokens.getStatus(pid);
		if (status && (status.state === "waiting_approval" || status.state === "open")) {
			this.#schedulePairWaitExpiry(channel, pid, expiresMono);
			return;
		}
		this.sendRaw({ type: "frame", channel: channel.id, body: { t: "hs_error", code: "pair_token_expired" } });
		this.closeChannel(channel, "pair_token_expired");
		if (status?.state === "expired") {
			this.#daemon.broadcastPairEvent({ type: "clients.pair_resolved", pid, outcome: "expired" });
		}
	}

	async #onBody(channel: Channel, body: Body): Promise<void> {
		if (channel.closed) return;
		const parsed = parseChannelBody(body);
		if (!parsed.ok) {
			if (parsed.reason === "invalid") this.closeChannel(channel, "protocol_error", `invalid ${parsed.type}`);
			return;
		}
		const message = parsed.message;
		const ids = { channel: channel.id, node: this.#welcome!.node };
		try {
			if (channel.phase === "hs1" && message.t === "hs1") {
				const { hs2, pending } = await answerHandshake(this.#identity, ids, message);
				channel.pending = pending;
				channel.phase = "hs3";
				this.sendRaw({ type: "frame", channel: channel.id, body: hs2 });
			} else if (channel.phase === "hs3" && message.t === "hs3") {
				const pending = channel.pending!;
				const cleanLabel = sanitizeClientLabel(pending.label);
				const { session, clientFingerprint, th } = await finishNodeHandshake(pending, message);
				if (channel.closed) return;
				this.#reloadAllowlist(true);
				if (this.#allowlist.has(clientFingerprint)) {
					if (message.pair) this.#daemon.pairTokens.burn(message.pair.pid);
					this.#openChannel(channel, session, clientFingerprint, cleanLabel);
					return;
				}
				if (message.pair) {
					const result = await this.#daemon.pairTokens.consumeOrWait({
						pid: message.pair.pid,
						proof: message.pair.proof,
						th,
						clientFingerprint,
						clientPublicKey: toBase64Url(pending.clientSpki),
						clientLabel: cleanLabel,
						onAllow: (entry) => upsertClient(this.#paths, entry),
					});
					if (channel.closed) {
						if (result.kind === "waiting") {
							this.#daemon.pairTokens.cancel(result.pid);
						}
						return;
					}
					if (result.kind === "allowed") {
						this.#reloadAllowlist(true, true);
						if (!this.#allowlist.has(clientFingerprint)) {
							this.sendRaw({ type: "frame", channel: channel.id, body: { t: "hs_error", code: "client_removed" } });
							this.closeChannel(channel, "client_removed");
							return;
						}
						this.#openChannel(channel, session, clientFingerprint, cleanLabel);
						return;
					}
					if (result.kind === "waiting") {
						const liveStatus = this.#daemon.pairTokens.getStatus(result.pid);
						if (!liveStatus || liveStatus.state !== "waiting_approval") {
							const code: ChannelCloseCode = liveStatus?.state === "cancelled" ? "pair_token_conflict" : "pair_token_expired";
							this.sendRaw({ type: "frame", channel: channel.id, body: { t: "hs_error", code } });
							this.closeChannel(channel, code);
							return;
						}
						clearTimeout(channel.timer);
						channel.pending = undefined;
						channel.session = session;
						channel.clientFingerprint = clientFingerprint;
						channel.clientLabel = result.label;
						channel.pairPid = result.pid;
						channel.phase = "awaiting_approval";
						this.#schedulePairWaitExpiry(channel, result.pid, result.expiresMono);
						this.#log(`${channel.name}: awaiting approval for pair ${result.pid} (${result.label})`);
						// Send `hs_wait` strictly as an AES-256-GCM encrypted record of the verified session
						// (record n = 0; subsequent `welcome` after approval seals as n = 1 in strict order).
						// Carries node-drawn random `checkCode` and monotonic `remainingMs` (never a wall-clock date).
						const waitMsg = JSON.stringify({
							type: "hs_wait",
							pid: result.pid,
							checkCode: result.checkCode,
							remainingMs: result.remainingMs,
						});
						session.seal(waitMsg).then(
							(rec) => {
								if (channel.phase === "awaiting_approval" || channel.phase === "open") {
									this.sendEncryptedFrame(channel.id, rec);
								}
							},
							(error: unknown) => {
								this.closeChannel(channel, error instanceof ChannelError ? error.code : "protocol_error");
							},
						);
						this.#daemon.broadcastPairEvent({
							type: "clients.pair_requested",
							pid: result.pid,
							label: result.label,
							checkCode: result.checkCode,
							remainingMs: result.remainingMs,
						});
						return;
					}
					if (result.kind === "conflict") {
						this.rejectWaitingPair(result.pid, "pair_token_conflict", channel);
						this.sendRaw({ type: "frame", channel: channel.id, body: { t: "hs_error", code: "pair_token_conflict" } });
						this.closeChannel(channel, "pair_token_conflict");
						this.#daemon.broadcastPairEvent({ type: "clients.pair_resolved", pid: result.pid, outcome: "conflict" });
						return;
					}
					if (result.burnedWaiting) {
						this.rejectWaitingPair(message.pair.pid, "pair_token_conflict", channel);
						this.#daemon.broadcastPairEvent({ type: "clients.pair_resolved", pid: message.pair.pid, outcome: "conflict" });
					}
					this.sendRaw({ type: "frame", channel: channel.id, body: { t: "hs_error", code: result.code } });
					this.closeChannel(channel, result.code);
					return;
				}
				addPending(this.#paths, {
					fingerprint: clientFingerprint,
					publicKey: toBase64Url(pending.clientSpki),
					label: cleanLabel,
					at: Date.now(),
				});
				this.#daemon.broadcastClientsChanged();
				this.#log(
					`${channel.name}: client ${clientFingerprint.slice(0, 32)} (${cleanLabel}) is not allowed; recorded as pending`,
				);
				this.sendRaw({
					type: "frame",
					channel: channel.id,
					body: { t: "hs_error", code: "client_not_allowed", fingerprint: clientFingerprint },
				});
				this.closeChannel(channel, "client_not_allowed");
				return;
			} else if (channel.phase === "open" && message.t === "rec") {
				this.#checkAllowlist();
				if (channel.closed) return;
				const text = await channel.session!.open(message);
				this.#checkAllowlist();
				if (!channel.closed) this.#daemon.handle(channel, parseJson(text));
			} else {
				this.closeChannel(channel, "protocol_error", `unexpected ${message.t} during ${channel.phase}`);
			}
		} catch (error) {
			if (error instanceof ChannelError) {
				if (channel.phase !== "open") this.sendRaw({ type: "frame", channel: channel.id, body: { t: "hs_error", code: error.code } });
				this.closeChannel(channel, error.code, error.message);
			} else {
				this.#log(`${channel.name}: ${(error as Error).stack ?? error}`);
				this.closeChannel(channel, "protocol_error");
			}
		}
	}

	#reloadAllowlist(force = false, notifyPeers = true): boolean {
		const changed = this.#allowlist.reload(force);
		if (changed) {
			if (this.#allowlist.error) this.#log(`allowlist unreadable, denying every client: ${this.#allowlist.error}`);
			if (notifyPeers) this.#daemon.broadcastClientsChanged();
		}
		if (changed || force) this.#reconcileOpenChannels();
		return changed;
	}

	/** Removing a key closes that key's open channels at once and trips the 0 s RTC/Browser revocation fence. */
	#checkAllowlist(): void {
		this.#reloadAllowlist();
	}

	/** Ends a channel from this side and tells the server. */
	closeChannel(channel: Channel, code: ChannelCloseCode, reason?: string): void {
		if (channel.closed) return;
		if (code !== "closed") this.#log(`${channel.name}: closing with ${code}${reason ? ` (${reason})` : ""}`);
		const text = reason
			?.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
			.trim()
			.slice(0, 200);
		this.sendRaw({ type: "close", channel: channel.id, code, ...(text ? { reason: text } : {}) });
		this.#drop(channel);
	}

	/** Forgets a channel and its key material. */
	#drop(channel: Channel): void {
		if (channel.closed) return;
		const waitingPid = channel.phase === "awaiting_approval" ? channel.pairPid : undefined;
		channel.phase = "closed";
		clearTimeout(channel.timer);
		channel.pending = undefined;
		channel.pairPid = undefined;
		channel.session = undefined;
		this.#channels.delete(channel.id);
		this.state = { ...this.state, channels: this.#channels.size };
		this.#daemon.removePeer(channel);
		if (waitingPid) {
			const { changed } = this.#daemon.pairTokens.cancel(waitingPid);
			if (changed) {
				this.#daemon.broadcastPairEvent({ type: "clients.pair_resolved", pid: waitingPid, outcome: "cancelled" });
			}
		}
	}

	/** Reconnects with the freshly committed server config (daemon-owned switch, P1-1). */
	reconnectNow(): void {
		if (this.#reconnect) clearTimeout(this.#reconnect);
		this.#ws?.terminate();
		this.#backoff = 1_000;
		this.start();
	}

	stop(): void {
		this.#stopped = true;
		this.#unsubClientsChanged?.();
		this.#unsubClientsChanged = undefined;
		this.#allowlist.close();
		if (this.#pingTimer) clearInterval(this.#pingTimer);
		if (this.#reconnect) clearTimeout(this.#reconnect);
		if (this.#dead) clearTimeout(this.#dead);
		for (const channel of [...this.#channels.values()]) this.closeChannel(channel, "closed");
		this.#ws?.close(1001, "node shutting down");
	}
}
