import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { gunzipSync } from "node:zlib";
import { sha256 } from "../../blocks.ts";

export const TOKEN = "test-token";
export type Mode = "ok" | "hang" | "redirect" | "fail" | "unauthorized" | "page";
export interface PollAnswer { status: number; body: Record<string, unknown> }
export interface MockPairing {
	code: string; device: string; host?: string; pikaVersion?: string; ip?: string;
	requestedAt: number; expiresAt: number; state: "pending" | "approved" | "denied";
	keyHash?: string; match?: { id: string; by: "token" | "key" };
	approved?: { target: string; name: string; continued: boolean };
}
export interface MockDevice { name: string; token?: string; keyHash?: string; createdVia: "pairing" | "cli" }
export interface MockBind { authorization?: string; body: Record<string, unknown>; status: number }

interface StagedLineItem { stagedKey: string; rawBytes: number; sha256: string }
interface StreamItem { key: string; kind: string; offset: number; lines: string[]; stagedLines?: StagedLineItem[]; path?: string; meta?: unknown }
interface DocumentItem { key: string; kind: string; runId: string; content: string; sha256: string }
interface RequestItem { id: string; sessionId: string; seq: number; fidelity: string; skeleton: unknown; blocks: string[]; assistant?: { timestamp: number; responseId?: string }; [key: string]: unknown }
interface BatchBody {
	client?: { host?: string; pikaVersion?: string; piVersion?: string };
	streams?: StreamItem[]; documents?: DocumentItem[]; blobs?: { hash: string; data: string }[]; requests?: RequestItem[];
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LEGACY_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const KEY = /^[0-9a-f]{64}$/;

export const validName = (name: unknown): name is string => {
	if (typeof name !== "string") return false;
	const trimmed = name.trim();
	const length = [...trimmed].length;
	return length >= 1 && length <= 64 && !/[\p{Cc}\u2028\u2029]/u.test(trimmed);
};
const normalizeCode = (code: string) => code.toUpperCase().replace(/-/g, "");
const bearerOf = (auth?: string) => (auth?.startsWith("Bearer ") ? auth.slice(7) : undefined);

function reconstructPayload(skeleton: unknown, block: (hash: string) => string | undefined): unknown {
	const visit = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(visit);
		if (!value || typeof value !== "object") return value;
		const rec = value as Record<string, unknown>;
		if (typeof rec.$pika === "string") {
			const text = block(rec.$pika);
			if (text === undefined) throw new Error(`missing block ${rec.$pika}`);
			return rec.$type === "string" ? text : JSON.parse(text);
		}
		return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, visit(v)]));
	};
	return visit(skeleton);
}

/** In-memory ingest + pairing + relay board server implementing pika's HTTP contracts. */
export class MockIngest {
	readonly streams = new Map<string, { kind: string; data: Buffer; path?: string; meta?: unknown }>();
	readonly blobs = new Map<string, string>();
	readonly requests = new Map<string, RequestItem>();
	readonly documents = new Map<string, DocumentItem>();
	readonly documentUploads: DocumentItem[] = [];
	readonly requestReceipts = new Map<string, number>();
	readonly bodies: BatchBody[] = [];
	readonly sizes: number[] = [];
	readonly staged = new Map<string, Buffer>();
	readonly stagedSizes: number[] = [];
	readonly responses: number[] = [];
	readonly gaps: string[] = [];
	readonly conflicts: string[] = [];
	readonly headers: IncomingMessage["headers"][] = [];
	readonly tokens = new Set([TOKEN]);
	readonly devices = new Map<string, MockDevice>();
	readonly pairings = new Map<string, MockPairing>();
	readonly pairRequests: { path: string; body: Record<string, unknown>; authorization?: string }[] = [];
	readonly binds: MockBind[] = [];
	readonly boardUploads: { sessionId: string; body: Record<string, unknown>; authorization?: string; status: number }[] = [];
	readonly pairingIds: string[] = [];
	batchRequests = 0;
	stageLineRequests = 0;
	hangBinds = false;
	boardStatus = 200;
	hungBinds = 0;
	closedBinds = 0;
	legacyNames = false;
	pairing = true;
	pairInterval = 2;
	pairExpiresIn = 600;
	onPairingStart?: (code: string) => void;
	onPoll?: (answer: PollAnswer) => PollAnswer | Promise<PollAnswer>;
	mode: Mode = "ok";
	maxBody = 32 * 1024 * 1024;
	features?: string[];
	healthRequests = 0;
	port = 0;
	private readonly pairStarts: number[] = [];
	private readonly sockets = new Set<Socket>();
	private server?: Server;

	get url(): string { return `http://127.0.0.1:${this.port}/pika`; }

	async start(): Promise<this> {
		const server = createServer((req, res) => { void this.handle(req, res); });
		server.on("connection", (s) => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
		await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(this.port, "127.0.0.1", () => resolve()); });
		this.port = (server.address() as AddressInfo).port;
		this.server = server;
		return this;
	}

	async reserve(): Promise<this> { await this.start(); await this.stop(); return this; }

	async stop(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		if (!server) return;
		for (const s of this.sockets) s.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	data(key: string): string | undefined { return this.streams.get(key)?.data.toString("utf8"); }
	payload(id: string): unknown {
		const req = this.requests.get(id);
		if (!req) throw new Error(`no request ${id}`);
		return reconstructPayload(req.skeleton, (h) => this.blobs.get(h));
	}
	sessionRequests(sessionId: string): RequestItem[] {
		return [...this.requests.values()].filter((r) => r.sessionId === sessionId).sort((a, b) => a.seq - b.seq);
	}
	pendingPairings(): MockPairing[] {
		return [...this.pairings.values()].filter((p) => p.state === "pending" && p.expiresAt > Date.now()).sort((a, b) => b.requestedAt - a.requestedAt);
	}
	deviceId(name: string): string {
		const ids = [...this.devices].filter(([, d]) => d.name === name).map(([id]) => id);
		if (ids.length !== 1) throw new Error(`${ids.length} devices are called ${name}`);
		return ids[0]!;
	}
	deviceNamed(name: string): MockDevice { return this.devices.get(this.deviceId(name))!; }

	addDevice(name: string, options: { id?: string; keyHash?: string } = {}): { id: string; token: string } {
		const id = options.id ?? randomUUID();
		const token = `pika_${randomBytes(32).toString("hex")}`;
		this.devices.set(id, { name, token, createdVia: "cli", ...(options.keyHash ? { keyHash: options.keyHash } : {}) });
		this.tokens.add(token);
		return { id, token };
	}

	private findPending = (code: string) => this.pendingPairings().find((p) => normalizeCode(p.code) === normalizeCode(code));
	private tokenDevice = (token?: string) => (token === undefined ? undefined : [...this.devices].find(([, d]) => d.token === token)?.[0]);

	approve(code: string, options: { name?: string; continues?: string | null } = {}): 200 | 400 | 404 {
		const pairing = this.findPending(code);
		if (!pairing) return 404;
		const continues = options.continues === undefined ? pairing.match?.id ?? null : options.continues;
		if (continues !== null && !this.devices.has(continues)) return 404;
		const name = options.name ?? (continues !== null ? this.devices.get(continues)!.name : pairing.device);
		if (!validName(name)) return 400;
		const target = continues ?? (this.legacyNames ? name : randomUUID());
		pairing.state = "approved";
		pairing.approved = { target, name: name.trim(), continued: continues !== null || (this.legacyNames && this.devices.has(target)) };
		return 200;
	}

	deny(code: string): 204 | 404 {
		const pairing = this.findPending(code);
		if (!pairing) return 404;
		pairing.state = "denied";
		return 204;
	}

	expire(code: string): void {
		const pairing = [...this.pairings.values()].find((p) => normalizeCode(p.code) === normalizeCode(code));
		if (pairing) pairing.expiresAt = Date.now() - 1;
	}

	private send(res: ServerResponse, status: number, body?: unknown, record = true): void {
		if (record) this.responses.push(status);
		res.writeHead(status, body !== undefined ? { "content-type": "application/json" } : {});
		res.end(body !== undefined ? JSON.stringify(body) : undefined);
	}

	private bind(body: Record<string, unknown>, authorization: string | undefined, res: ServerResponse): void {
		if (this.hangBinds) { this.hungBinds++; res.on("close", () => { this.closedBinds++; }); return; }
		const answer = (status: number, json?: unknown) => {
			this.binds.push({ ...(authorization ? { authorization } : {}), body, status });
			this.send(res, status, json, false);
		};
		const id = this.tokenDevice(bearerOf(authorization));
		if (!id) return answer(401, { error: "unauthorized" });
		if (typeof body.key !== "string" || !KEY.test(body.key)) return answer(400, { error: "invalid_key" });
		const hash = sha256(body.key);
		const device = this.devices.get(id)!;
		if (device.keyHash === hash) return answer(204);
		if (!device.keyHash && ![...this.devices.values()].some((o) => o.keyHash === hash)) { device.keyHash = hash; return answer(204); }
		answer(409, { error: "key_conflict" });
	}

	private async pair(path: string, body: Record<string, unknown>, ip: string | undefined, authorization: string | undefined, res: ServerResponse): Promise<void> {
		if (path === "bind" && !this.legacyNames) return this.bind(body, authorization, res);
		this.pairRequests.push({ path, body, ...(authorization ? { authorization } : {}) });
		const now = Date.now();
		if (path === "start") {
			const { device, host, pikaVersion, key } = body;
			if (!validName(device) || (this.legacyNames && !LEGACY_NAME.test(device)) || (host !== undefined && (typeof host !== "string" || host.length > 255))) {
				return this.send(res, 400, { error: "invalid_device" });
			}
			if (key !== undefined && !this.legacyNames && (typeof key !== "string" || !KEY.test(key))) return this.send(res, 400, { error: "invalid_key" });
			for (const [id, p] of this.pairings) if (p.state === "pending" && p.expiresAt <= now) this.pairings.delete(id);
			if (this.pendingPairings().length >= 10) return this.send(res, 429, { error: "too_many_pairings" });
			while (this.pairStarts.length && this.pairStarts[0]! <= now - 10 * 60_000) this.pairStarts.shift();
			if (this.pairStarts.length >= 5) return this.send(res, 429, { error: "too_many_attempts", retryAfter: Math.ceil((this.pairStarts[0]! + 10 * 60_000 - now) / 1000) });
			this.pairStarts.push(now);
			let code: string;
			do {
				const chars = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
				code = `${chars.slice(0, 4)}-${chars.slice(4)}`;
			} while (this.findPending(code));
			const pairingId = randomBytes(32).toString("base64url");
			this.pairingIds.push(pairingId);
			const expiresAt = now + this.pairExpiresIn * 1000;
			const keyHash = typeof key === "string" && !this.legacyNames ? sha256(key) : undefined;
			const byToken = this.legacyNames ? undefined : this.tokenDevice(bearerOf(authorization));
			const byKey = keyHash === undefined ? undefined : [...this.devices].find(([, d]) => d.keyHash === keyHash)?.[0];
			const match = byToken ? { id: byToken, by: "token" as const } : byKey ? { id: byKey, by: "key" as const } : undefined;
			this.pairings.set(sha256(pairingId), {
				code, device: device.trim(), requestedAt: now, expiresAt, state: "pending", ip,
				...(typeof host === "string" ? { host } : {}), ...(typeof pikaVersion === "string" ? { pikaVersion } : {}),
				...(keyHash ? { keyHash } : {}), ...(match ? { match } : {}),
			});
			this.send(res, 200, { pairingId, code, expiresAt: new Date(expiresAt).toISOString(), expiresIn: this.pairExpiresIn, interval: this.pairInterval });
			this.onPairingStart?.(code);
			return;
		}
		if (path !== "poll") return this.send(res, 404, { error: "not found" });
		const answer = this.poll(body, now);
		const sent = this.onPoll ? await this.onPoll(answer) : answer;
		this.send(res, sent.status, sent.body);
	}

	private poll(body: Record<string, unknown>, now: number): PollAnswer {
		const id = typeof body.pairingId === "string" ? sha256(body.pairingId) : undefined;
		const pairing = id === undefined ? undefined : this.pairings.get(id);
		if (!id || !pairing) return { status: 404, body: { error: "unknown_pairing" } };
		if (pairing.state === "approved") {
			const { target, name, continued } = pairing.approved!;
			const token = `pika_${randomBytes(32).toString("hex")}`;
			const old = this.devices.get(target);
			if (old?.token) this.tokens.delete(old.token);
			const device: MockDevice = old ? Object.assign(old, { name, token }) : { name, token, createdVia: "pairing" };
			this.devices.set(target, device);
			this.tokens.add(token);
			if (pairing.keyHash) {
				for (const other of this.devices.values()) if (other.keyHash === pairing.keyHash) delete other.keyHash;
				device.keyHash = pairing.keyHash;
			}
			this.pairings.delete(id);
			return { status: 200, body: this.legacyNames ? { status: "approved", device: target, token } : { status: "approved", device: target, name, token, continued } };
		}
		if (pairing.state === "denied") { this.pairings.delete(id); return { status: 200, body: { status: "denied" } }; }
		if (pairing.expiresAt <= now) { this.pairings.delete(id); return { status: 200, body: { status: "expired" } }; }
		return { status: 200, body: { status: "pending" } };
	}

	private decodeAuthBody(req: IncomingMessage, chunks: Buffer[], res: ServerResponse): Buffer | undefined {
		const bearer = bearerOf(req.headers.authorization);
		if (this.mode === "unauthorized" || bearer === undefined || !this.tokens.has(bearer)) { this.send(res, 401, { error: "unauthorized" }); return undefined; }
		let raw = Buffer.concat(chunks);
		if (raw.length > this.maxBody) { this.send(res, 413, { error: "too_large" }); return undefined; }
		if (req.headers["content-encoding"] === "gzip") raw = gunzipSync(raw);
		if (raw.length > this.maxBody) { this.send(res, 413, { error: "too_large" }); return undefined; }
		return raw;
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		if (this.mode === "hang") return;
		const moved = req.url?.startsWith("/moved/");
		const path = moved ? req.url!.slice("/moved".length) : req.url;
		const isHealth = req.method === "GET" && path === "/pika/api/health";
		if (this.mode === "redirect" && !moved) {
			if (!isHealth) this.responses.push(307);
			res.writeHead(307, { location: `/moved${req.url ?? "/"}` });
			res.end();
			return;
		}
		if (this.mode === "fail") return this.send(res, 503, { error: "unavailable" }, !isHealth);
		if (this.mode === "page") {
			if (!isHealth) this.responses.push(200);
			res.writeHead(200, { "content-type": "text/html" });
			res.end("<html><body>Sign in</body></html>");
			return;
		}
		if (isHealth) {
			this.healthRequests++;
			return this.features === undefined
				? this.send(res, 404, { error: "not found" }, false)
				: this.send(res, 200, { ok: true, version: "0.19.0", basePath: "/pika", features: this.features }, false);
		}
		if (req.method === "POST" && this.pairing && path?.startsWith("/pika/api/pair/v1/")) {
			let body: unknown;
			try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* refused below */ }
			if (!body || typeof body !== "object" || Array.isArray(body)) return this.send(res, 400, { error: "invalid_json" });
			return this.pair(path.slice("/pika/api/pair/v1/".length), body as Record<string, unknown>, req.socket.remoteAddress, req.headers.authorization, res);
		}
		const board = req.method === "PUT" ? /^\/pika\/api\/relay\/v1\/boards\/([^/]+)$/.exec(path ?? "") : null;
		if (board) {
			const sessionId = decodeURIComponent(board[1]!);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
			this.boardUploads.push({ sessionId, body, authorization: req.headers.authorization, status: this.boardStatus });
			if (this.boardStatus !== 200) return this.send(res, this.boardStatus, { error: "test" });
			return this.send(res, 200, { sessionId, status: "stored", updatedAt: new Date(body.updatedAt as number).toISOString() });
		}
		if (req.method === "PUT" && path === "/pika/api/ingest/v1/stage-line") {
			this.stageLineRequests++;
			const raw = this.decodeAuthBody(req, chunks, res);
			if (!raw) return;
			const stagedKey = `u/mock/staging/${randomUUID()}`;
			const digest = createHash("sha256").update(raw).digest("hex");
			this.staged.set(stagedKey, raw);
			this.stagedSizes.push(raw.length);
			return this.send(res, 200, { stagedKey, rawBytes: raw.length, sha256: digest });
		}
		if (req.method !== "POST" || path !== "/pika/api/ingest/v1/batch") return this.send(res, 404, { error: "not found" });
		this.batchRequests++;
		const raw = this.decodeAuthBody(req, chunks, res);
		if (!raw) return;
		this.headers.push(req.headers);
		const body = JSON.parse(raw.toString("utf8")) as BatchBody;
		this.bodies.push(body);
		this.sizes.push(raw.length);

		const appends: { key: string; kind: string; tail: Buffer; item: StreamItem }[] = [];
		for (const item of body.streams ?? []) {
			const committed = this.streams.get(item.key)?.data ?? Buffer.alloc(0);
			if (item.offset > committed.length) { this.gaps.push(item.key); return this.send(res, 409, { error: "gap", key: item.key, length: committed.length }); }
			const parts: Buffer[] = [];
			if (item.lines.length) parts.push(Buffer.from(item.lines.map((l) => `${l}\n`).join(""), "utf8"));
			for (const staged of item.stagedLines ?? []) {
				const stagedRaw = this.staged.get(staged.stagedKey);
				if (!stagedRaw) return this.send(res, 404, { error: "staged_line_not_found" });
				if (stagedRaw.length !== staged.rawBytes || createHash("sha256").update(stagedRaw).digest("hex") !== staged.sha256) return this.send(res, 409, { error: "staged_line_mismatch" });
				parts.push(stagedRaw.length > 0 && stagedRaw[stagedRaw.length - 1] === 0x0a ? stagedRaw.subarray(0, -1) : stagedRaw, Buffer.from("\n"));
			}
			const bytes = parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0]! : Buffer.concat(parts);
			const overlap = Math.min(bytes.length, committed.length - item.offset);
			if (!bytes.subarray(0, overlap).equals(committed.subarray(item.offset, item.offset + overlap))) {
				this.conflicts.push(item.key);
				return this.send(res, 409, { error: "conflict", key: item.key, length: committed.length });
			}
			appends.push({ key: item.key, kind: item.kind, tail: bytes.subarray(overlap), item });
		}
		for (const { key, kind, tail, item } of appends) {
			const existing = this.streams.get(key);
			this.streams.set(key, { kind, data: Buffer.concat([existing?.data ?? Buffer.alloc(0), tail]), path: item.path, meta: item.meta });
		}
		for (const blob of body.blobs ?? []) {
			if (sha256(blob.data) !== blob.hash) return this.send(res, 400, { error: "bad blob hash" });
			this.blobs.set(blob.hash, blob.data);
		}
		for (const doc of body.documents ?? []) { this.documentUploads.push(doc); this.documents.set(doc.key, doc); }
		const missing = new Set<string>();
		for (const item of body.requests ?? []) {
			this.requestReceipts.set(item.id, (this.requestReceipts.get(item.id) ?? 0) + 1);
			if (!this.requests.has(item.id)) this.requests.set(item.id, item);
			for (const hash of item.blocks) if (!this.blobs.has(hash)) missing.add(hash);
		}
		const streams: Record<string, { length: number }> = {};
		for (const item of body.streams ?? []) streams[item.key] = { length: this.streams.get(item.key)!.data.length };
		this.send(res, 200, { streams, missingBlobs: [...missing] });
	}
}
