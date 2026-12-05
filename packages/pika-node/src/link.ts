/**
 * The node's WebSocket to the pika server (NODE.md §1, RFC-006 §3.2.A `?v=2` client ping) and its
 * end-to-end channels (§3). The server only pairs channels and forwards bodies; every channel runs
 * the signed handshake, checks the allowlist (resolving `role: "admin" | "member"`), and then carries
 * inner messages as AES-GCM records into the `Daemon`.
 */
import { hostname } from "node:os";
import WebSocket from "ws";
import { answerHandshake, ChannelError, finishNodeHandshake, type Identity, type NodePending, type Session } from "@pika/protocol/crypto";
import {
	LIMITS,
	parseChannelBody,
	parseJson,
	parseServerToNode,
	PROTOCOL_VERSIONS,
	timing,
	toBase64Url,
	type Body,
	type ChannelCloseCode,
	type ClientRole,
	type NodeMessage,
	type NodeToServer,
	type NodeWelcome,
} from "@pika/protocol/protocol";
import type { Daemon, Peer } from "./daemon.ts";
import { VERSION, type Paths } from "./paths.ts";
import { addPending, Allowlist, loadConfig, type ServerConfig } from "./store.ts";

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
	timer: NodeJS.Timeout;

	constructor(link: Link, id: string, onTimeout: () => void) {
		this.#link = link;
		this.id = id;
		this.channelId = id;
		this.name = `channel ${id.slice(0, 8)}`;
		this.timer = setTimeout(onTimeout, timing.handshakeTimeoutMs);
	}

	get closed(): boolean {
		return this.phase === "closed";
	}

	/** Runs channel work strictly in frame order. */
	serial(work: () => Promise<void>): void {
		this.#tail = this.#tail.then(work, work);
	}

	send(message: NodeMessage): void {
		if (this.phase !== "open" || !this.session) return;
		const text = JSON.stringify(message);
		this.sealing += text.length;
		this.session.seal(text).then(
			(rec) => {
				this.sealing -= text.length;
				if (this.phase === "open") this.#link.sendRaw({ type: "frame", channel: this.id, body: rec });
			},
			(error: unknown) => {
				this.sealing -= text.length;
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
	#ws: WebSocket | undefined;
	#channels = new Map<string, Channel>();
	#welcome: NodeWelcome | undefined;
	#backoff = 1_000;
	#reconnect: NodeJS.Timeout | undefined;
	#dead: NodeJS.Timeout | undefined;
	#pingTimer: NodeJS.Timeout | undefined;
	#allowlistTimer: NodeJS.Timeout;
	#stopped = false;
	#lastPingSentAt = 0;
	#magpieSyncInFlight: Promise<void> | undefined;
	#pendingMagpieRevision = 0;
	lastHubPongAt = Date.now();
	rttMs: number | undefined;
	state: LinkState = { state: "disabled", since: Date.now(), channels: 0 };
	onState: (state: LinkState) => void = () => {};

	constructor(options: { paths: Paths; daemon: Daemon; identity: Identity; log: (line: string) => void }) {
		this.#paths = options.paths;
		this.#daemon = options.daemon;
		this.#identity = options.identity;
		this.#log = options.log;
		this.#allowlist = new Allowlist(options.paths);
		this.#allowlistTimer = setInterval(() => this.#checkAllowlist(), 1_000);
		this.#allowlistTimer.unref();
	}

	get node(): string | undefined {
		return this.#welcome?.node;
	}
	get nodeName(): string | undefined {
		return this.#welcome?.nodeName;
	}
	get bufferedAmount(): number {
		return this.#ws?.bufferedAmount ?? 0;
	}

	/** Forces an immediate allowlist reload + channel eviction for removed clients (called on `clients.remove`). */
	syncAllowlistNow(removedFingerprint?: string): void {
		if (removedFingerprint) {
			this.#daemon.onClientRevoked(removedFingerprint, "clients.remove");
		}
		this.#allowlist.reload();
		for (const channel of [...this.#channels.values()]) {
			if (channel.phase === "open") {
				const fp = channel.clientFingerprint!;
				if (!this.#allowlist.has(fp)) {
					this.#daemon.onClientRevoked(fp, "client_removed");
					this.closeChannel(channel, "client_removed");
				} else {
					channel.role = this.#allowlist.roleOf(fp);
				}
			}
		}
	}

	#setState(patch: Omit<LinkState, "since" | "channels">): void {
		this.state = { ...patch, since: Date.now(), channels: this.#channels.size };
		this.onState(this.state);
	}

	/** Connects to `/api/node/v1/connect?v=2` when `config.json` has a server, and keeps reconnecting with backoff. */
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
		const url = `${server.url.replace(/^http/, "ws")}/api/node/v1/connect?v=2`;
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
			if (this.#dead) clearTimeout(this.#dead);
			if (this.#pingTimer) {
				clearInterval(this.#pingTimer);
				this.#pingTimer = undefined;
			}
			if (code === 4401) {
				this.#daemon.onHubRevoked();
			}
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

	sendRaw(frame: NodeToServer | Record<string, unknown>): void {
		const ws = this.#ws;
		if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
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
					const res = await fetch(`${origin}/api/node-sync/v1/magpie`, {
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
					await fetch(`${origin}/api/node-sync/v1/magpie/ack`, {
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
		// Handle hub-pushed `pending_deletes` (RFC-004 §3.3.2) and `settings_sync` before strict NodeSocket parser
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			const rec = raw as Record<string, unknown>;
			if (rec.type === "pending_deletes" || rec.type === "pending_node_deletes") {
				const list = Array.isArray(rec.sessionIds)
					? rec.sessionIds.filter((s): s is string => typeof s === "string" && s.length > 0)
					: Array.isArray(rec.sessions)
						? rec.sessions.filter((s): s is string => typeof s === "string" && s.length > 0)
						: [];
				if (list.length > 0) {
					void this.#daemon.agents.drainPendingDeletes(list).then(() => {
						this.sendRaw({ type: "pending_deletes_ack", sessionIds: list });
					});
				}
				return;
			}
			if (rec.type === "settings_sync" && rec.scope === "magpie") {
				const rev = typeof rec.revision === "number" ? rec.revision : 1;
				void this.#syncMagpieRevision(rev);
				return;
			}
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
				this.#backoff = 1_000;
				this.lastHubPongAt = Date.now();
				this.#log(`server link: online as node ${frame.node} (${frame.nodeName})`);
				this.#setState({ state: "online", url: this.state.url, node: frame.node, nodeName: frame.nodeName });
				// Also drain any inline `pendingDeletes` carried on `welcome`
				const rawPending = (raw as { pendingDeletes?: unknown })?.pendingDeletes;
				if (Array.isArray(rawPending)) {
					const ids = rawPending.filter((s): s is string => typeof s === "string" && s.length > 0);
					if (ids.length > 0) {
						void this.#daemon.agents.drainPendingDeletes(ids).then(() => {
							this.sendRaw({ type: "pending_deletes_ack", sessionIds: ids });
						});
					}
				}
				return;
			}
			case "ping":
				this.lastHubPongAt = Date.now();
				return this.sendRaw({ type: "pong" });
			case "pong":
				this.lastHubPongAt = Date.now();
				if (this.#lastPingSentAt > 0) {
					this.rttMs = Math.max(0, this.lastHubPongAt - this.#lastPingSentAt);
				}
				return;
			case "open": {
				if (!this.#welcome) return this.#fail(ws, 4400, "open before welcome");
				if (this.#channels.has(frame.channel)) return;
				if (this.#channels.size >= MAX_CHANNELS) return this.sendRaw({ type: "close", channel: frame.channel, code: "too_many_channels" });
				const channel: Channel = new Channel(this, frame.channel, () => this.closeChannel(channel, "handshake_timeout"));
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
				this.#reloadAllowlist();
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

	#reloadAllowlist(): boolean {
		const changed = this.#allowlist.reload();
		if (changed && this.#allowlist.error) this.#log(`allowlist unreadable, denying every client: ${this.#allowlist.error}`);
		return changed;
	}

	/** Removing a key closes that key's open channels at once and trips the 0 s RTC/Browser revocation fence. */
	#checkAllowlist(): void {
		if (!this.#reloadAllowlist()) return;
		for (const channel of [...this.#channels.values()]) {
			if (channel.phase === "open") {
				const fp = channel.clientFingerprint!;
				if (!this.#allowlist.has(fp)) {
					this.#daemon.onClientRevoked(fp, "client_removed");
					this.closeChannel(channel, "client_removed");
				} else {
					channel.role = this.#allowlist.roleOf(fp);
				}
			}
		}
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
		clearInterval(this.#allowlistTimer);
		if (this.#pingTimer) clearInterval(this.#pingTimer);
		if (this.#reconnect) clearTimeout(this.#reconnect);
		if (this.#dead) clearTimeout(this.#dead);
		for (const channel of [...this.#channels.values()]) this.closeChannel(channel, "closed");
		this.#ws?.close(1001, "node shutting down");
	}
}
