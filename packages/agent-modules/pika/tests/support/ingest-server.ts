import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { gunzipSync } from "node:zlib";

export const TOKEN = "test-token";
export type Mode = "ok" | "hang" | "redirect" | "fail" | "unauthorized" | "page";

interface StagedLineItem { stagedKey: string; rawBytes: number; sha256: string }
interface StreamItem { key: string; kind: string; offset: number; lines: string[]; stagedLines?: StagedLineItem[]; path?: string; meta?: unknown }
interface DocumentItem { key: string; kind: string; runId: string; content: string; sha256: string }
interface BatchBody {
	client?: { host?: string; pikaVersion?: string; piVersion?: string };
	streams?: StreamItem[]; documents?: DocumentItem[];
}

const bearerOf = (auth?: string) => (auth?.startsWith("Bearer ") ? auth.slice(7) : undefined);

/** In-memory ingest + relay board server implementing pika's HTTP contracts. */
export class MockIngest {
	readonly streams = new Map<string, { kind: string; data: Buffer; path?: string; meta?: unknown }>();
	readonly documents = new Map<string, DocumentItem>();
	readonly documentUploads: DocumentItem[] = [];
	readonly bodies: BatchBody[] = [];
	readonly sizes: number[] = [];
	readonly staged = new Map<string, Buffer>();
	readonly stagedSizes: number[] = [];
	readonly responses: number[] = [];
	readonly gaps: string[] = [];
	readonly conflicts: string[] = [];
	readonly headers: IncomingMessage["headers"][] = [];
	readonly tokens = new Set([TOKEN]);
	readonly boardUploads: { sessionId: string; body: Record<string, unknown>; authorization?: string; status: number }[] = [];
	batchRequests = 0;
	stageLineRequests = 0;
	boardStatus = 200;
	mode: Mode = "ok";
	maxBody = 32 * 1024 * 1024;
	port = 0;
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

	private send(res: ServerResponse, status: number, body?: unknown, record = true): void {
		if (record) this.responses.push(status);
		res.writeHead(status, body !== undefined ? { "content-type": "application/json" } : {});
		res.end(body !== undefined ? JSON.stringify(body) : undefined);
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
		if (this.mode === "redirect" && !moved) {
			this.responses.push(307);
			res.writeHead(307, { location: `/moved${req.url ?? "/"}` });
			res.end();
			return;
		}
		if (this.mode === "fail") return this.send(res, 503, { error: "unavailable" });
		if (this.mode === "page") {
			this.responses.push(200);
			res.writeHead(200, { "content-type": "text/html" });
			res.end("<html><body>Sign in</body></html>");
			return;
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
		for (const doc of body.documents ?? []) { this.documentUploads.push(doc); this.documents.set(doc.key, doc); }
		const streams: Record<string, { length: number }> = {};
		for (const item of body.streams ?? []) streams[item.key] = { length: this.streams.get(item.key)!.data.length };
		this.send(res, 200, { streams });
	}
}
