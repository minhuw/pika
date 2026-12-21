/**
 * The node's single multiplexed WebSocket to `/api/node/ws` (NODE.md §1, RFC-006 §3.2.A, Wave 2):
 * carries end-to-end encrypted channels (§3), sync pushes (`pending_deletes`, `settings_sync`,
 * `bot_sync`, `bot_webhook`), AND Relay/catalog/board/workspace frames over ONE connection.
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
	timing,
	toBase64Url,
	utf8Length,
	type Body,
	type ChannelCloseCode,
	type ClientRole,
	type NodeMessage,
	type NodeToServer,
	type NodeWelcome,
	type Rec,
} from "@pika/protocol/protocol";
import type { Daemon, Peer } from "./daemon.ts";
import { VERSION, type Paths } from "./paths.ts";
import type { RelayV2Client } from "./relay.ts";
import { addPending, Allowlist, loadConfig, onClientsChanged, type ServerConfig } from "./store.ts";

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
	phase: "hs1" | "hs3" | "open" | "closed" = "hs1";
	pending: NodePending | undefined;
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
	#magpieSyncInFlight: Promise<void> | undefined;
	#pendingMagpieRevision = 0;
	lastHubPongAt = Date.now();
	rttMs: number | undefined;
	state: LinkState = { state: "disabled", since: Date.now(), channels: 0 };
	onState: (state: LinkState) => void = () => {};

	constructor(options: { paths: Paths; daemon: Daemon; identity: Identity; log: (line: string) => void; relay?: RelayV2Client }) {
		this.#paths = options.paths;
		this.#daemon = options.daemon;
		this.#identity = options.identity;
		this.#log = options.log;
		if (options.relay) {
			this.setRelay(options.relay);
		}
		this.#allowlist = new Allowlist(options.paths);
		this.#unsubClientsChanged = onClientsChanged(options.paths.db, () => this.syncAllowlistNow());
	}

	/** Attaches the multiplexed Relay/catalog/board controller sharing this `/api/node/ws` connection. */
	setRelay(relay: RelayV2Client | undefined): void {
		this.#relay = relay;
		relay?.attachTransport((frame) => this.sendRaw(frame));
		if (relay && this.#welcome) {
			relay.onTransportOpen(this.#welcome);
		}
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

	/** Forces an immediate allowlist reload + channel eviction for removed clients (called on `clients.remove` or DB mutation). */
	syncAllowlistNow(removedFingerprint?: string): void {
		if (removedFingerprint) this.#daemon.onClientRevoked(removedFingerprint, "clients.remove");
		this.#allowlist.reload(true);
		this.#reconcileOpenChannels();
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
	}

	#drainDeletes(rawList: unknown): void {
		if (!Array.isArray(rawList)) return;
		const ids = rawList.filter((s): s is string => typeof s === "string" && s.length > 0);
		if (ids.length === 0) return;
		void this.#daemon.agents.drainPendingDeletes(ids).then(() => {
			this.sendRaw({ type: "pending_deletes_ack", sessionIds: ids });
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
			this.sendRaw({
				type: "hello",
				host: (hostname() || "localhost").slice(0, 255),
				version: VERSION,
				protocolVersions: [...PROTOCOL_VERSIONS],
				publicKey: toBase64Url(this.#identity.spki),
			});
		});
		ws.on("message", (data, binary) => {
			this.#alive();
			if (binary) return this.#fail(ws, 4400, "binary frame");
			this.#onFrame(data.toString());
		});
		ws.on("unexpected-response", (_request, response) => {
			this.#setState({ state: "offline", url, error: `HTTP ${response.statusCode}` });
			ws.terminate();
		});
		ws.on("error", (error) => {
			if (this.state.state !== "offline") this.#setState({ state: "offline", url, error: error.message });
		});
		ws.on("close", (code, reason) => {
			if (this.#ws !== ws) return;
			this.#ws = undefined;
			this.#welcome = undefined;
			this.#daemon.setTransportMaxFrameBytes(undefined);
			if (this.#dead) clearTimeout(this.#dead);
			if (this.#pingTimer) {
				clearInterval(this.#pingTimer);
				this.#pingTimer = undefined;
			}
			if (code === 4401) {
				this.#daemon.onHubRevoked();
			}
			this.#relay?.onTransportClose(code, reason.toString("utf8") || undefined);
			for (const channel of [...this.#channels.values()]) this.#drop(channel);
			const why =
				code === 4401
					? "credential revoked"
					: code === 4410
						? "replaced by a newer connection for this node"
						: `closed ${code}${reason.length ? ` ${reason}` : ""}`;
			this.#log(`server link: ${why}`);
			if (this.state.state !== "offline" || !this.state.error) this.#setState({ state: "offline", url, error: why });
			if (code === 4401 || code === 4410) this.#backoff = MAX_BACKOFF_MS;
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

	async #syncMagpieRevision(targetRevision: number): Promise<void> {
		this.#pendingMagpieRevision = Math.max(this.#pendingMagpieRevision, targetRevision);
		if (this.#magpieSyncInFlight) return;
		const run = (async () => {
			while (this.#pendingMagpieRevision > 0 && !this.#stopped) {
				const wanted = this.#pendingMagpieRevision;
				this.#pendingMagpieRevision = 0;
				try {
					const server = loadConfig(this.#paths).server;
					if (!server?.url || !server.credential) return;
					const stored = this.#daemon.models.readStoredMagpieSyncState();
					if (stored && stored.revision >= wanted && !stored.error) {
						continue;
					}
					const origin = server.url.replace(/\/+$/, "");
					const res = await fetch(`${origin}/api/node/sync/magpie`, {
						method: "GET",
						headers: { Authorization: `Bearer ${server.credential}` },
						signal: AbortSignal.timeout(10_000),
					});
					if (!res.ok) {
						this.#log(`magpie sync: pull failed HTTP ${res.status}`);
						continue;
					}
					const body = (await res.json()) as {
						revision?: number;
						configured?: boolean;
						cleared?: boolean;
						baseUrl?: string | null;
						apiKey?: string | null;
						updatedAt?: number | null;
					};
					const rev = typeof body.revision === "number" ? body.revision : wanted;
					const applied = await this.#daemon.models.applySyncedMagpie({
						revision: rev,
						configured: body.configured === true,
						cleared: body.cleared === true,
						baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : null,
						apiKey: typeof body.apiKey === "string" ? body.apiKey : null,
						updatedAt: typeof body.updatedAt === "number" ? body.updatedAt : null,
					});
					this.#log(
						`magpie sync: rev ${rev} applied (${applied.modelCount} models${applied.error ? `, note: ${applied.error}` : ""})`,
					);
					await fetch(`${origin}/api/node/sync/magpie/ack`, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${server.credential}`,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({
							revision: rev,
							modelCount: applied.modelCount,
							...(applied.effectiveBaseUrl ? { effectiveBaseUrl: applied.effectiveBaseUrl } : {}),
							...(applied.error ? { error: applied.error } : {}),
						}),
						signal: AbortSignal.timeout(10_000),
					}).catch(() => {});
				} catch (error) {
					this.#log(`magpie sync: error ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		})().finally(() => {
			this.#magpieSyncInFlight = undefined;
		});
		this.#magpieSyncInFlight = run;
		await run;
	}

	#onFrame(text: string): void {
		const ws = this.#ws!;
		const raw = parseJson(text);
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
				this.#setState({ state: "online", url: this.state.url, node: frame.node, nodeName: frame.nodeName });
				this.#relay?.onTransportOpen(frame);
				void this.#daemon.bots.syncFromServer();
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
				if (frame.scope === "magpie") void this.#syncMagpieRevision(frame.revision);
				return;
			case "bot_sync":
				void this.#daemon.bots.syncFromServer(frame.botId ? { botId: frame.botId } : {});
				return;
			case "bot_webhook":
				void this.#daemon.bots.handleWebhookDelivery(frame.delivery);
				return;
			default:
				// Multiplexed Relay/catalog/room/workspace/board frames on `/api/node/ws`.
				void this.#relay?.handleIncomingFrame(frame as unknown as Record<string, unknown>);
				return;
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
				const { session, clientFingerprint } = await finishNodeHandshake(channel.pending!, message);
				this.#reloadAllowlist(true);
				if (!this.#allowlist.has(clientFingerprint)) {
					const pending = channel.pending!;
					addPending(this.#paths, {
						fingerprint: clientFingerprint,
						publicKey: toBase64Url(pending.clientSpki),
						label: pending.label,
						at: Date.now(),
					});
					this.#log(
						`${channel.name}: client ${clientFingerprint.slice(0, 32)} (${pending.label || "no label"}) is not allowed; recorded as pending`,
					);
					this.sendRaw({
						type: "frame",
						channel: channel.id,
						body: { t: "hs_error", code: "client_not_allowed", fingerprint: clientFingerprint },
					});
					this.closeChannel(channel, "client_not_allowed");
					return;
				}
				clearTimeout(channel.timer);
				const label = channel.pending?.label;
				channel.pending = undefined;
				channel.session = session;
				channel.clientFingerprint = clientFingerprint;
				channel.clientLabel = label;
				channel.role = this.#allowlist.roleOf(clientFingerprint);
				channel.phase = "open";
				this.#log(`${channel.name}: open for client ${clientFingerprint.slice(0, 32)} (${channel.role})`);
				this.#daemon.addPeer(channel);
			} else if (channel.phase === "open" && message.t === "rec") {
				this.#checkAllowlist();
				if (channel.closed) return;
				const text = await channel.session!.open(message);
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

	#reloadAllowlist(force = false): boolean {
		const changed = this.#allowlist.reload(force);
		if (changed && this.#allowlist.error) this.#log(`allowlist unreadable, denying every client: ${this.#allowlist.error}`);
		return changed;
	}

	/** Removing a key closes that key's open channels at once and trips the 0 s RTC/Browser revocation fence. */
	#checkAllowlist(): void {
		if (this.#reloadAllowlist()) this.#reconcileOpenChannels();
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
		channel.phase = "closed";
		clearTimeout(channel.timer);
		channel.pending = undefined;
		channel.session = undefined;
		this.#channels.delete(channel.id);
		this.state = { ...this.state, channels: this.#channels.size };
		this.#daemon.removePeer(channel);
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
