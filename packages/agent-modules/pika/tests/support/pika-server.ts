import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

export const TOKEN = "pika_test_token";
export interface Recorded { method: string; path: string; query: URLSearchParams; authorization?: string; contentType?: string; body?: unknown }
export interface Answer { status?: number; body?: unknown; delayMs?: number }
export type Route = Answer | ((request: Recorded) => Answer);

/** In-memory pika agent API server checking bearer tokens, read access, and `/api/health` features. */
export class FakePika {
	private server?: Server;
	private readonly sockets = new Set<Socket>();
	url = "";
	features: string[] = ["relay", "agent"];
	readonly tokens = new Set([TOKEN]);
	readAccess = true;
	get agent() { return this.features.includes("agent"); }
	readonly routes = new Map<string, Route>();
	readonly requests: Recorded[] = [];

	async start(base = ""): Promise<this> {
		this.server = createServer((req, res) => { void this.handle(req, res, base); });
		this.server.on("connection", (s) => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
		await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}${base}`;
		return this;
	}

	async stop(): Promise<void> {
		for (const s of this.sockets) s.destroy();
		await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
	}

	requestsTo(path: string): Recorded[] { return this.requests.filter((r) => r.path === path); }

	private async handle(req: IncomingMessage, res: ServerResponse, base: string): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		const json = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const raw = Buffer.concat(chunks).toString("utf8");
		if (base && !url.pathname.startsWith(base)) return json(404, { error: "not_found" });
		const path = url.pathname.slice(base.length);
		if (path === "/api/health") return json(200, { ok: true, features: this.features });
		if (!path.startsWith("/api/agent/v1/") || !this.agent) return json(404, { error: "not_found" });
		const recorded: Recorded = {
			method: req.method ?? "GET", path: path.slice("/api/agent/v1/".length), query: url.searchParams,
			authorization: req.headers.authorization, contentType: req.headers["content-type"], ...(raw ? { body: JSON.parse(raw) as unknown } : {}),
		};
		this.requests.push(recorded);
		const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
		if (!token || !this.tokens.has(token)) return json(401, { error: "unauthorized" });
		if (!this.readAccess) return json(403, { error: "read_access_denied" });
		const route = this.routes.get(`${recorded.method} ${recorded.path}`) ?? this.routes.get(recorded.path);
		const answer = typeof route === "function" ? route(recorded) : route;
		if (!answer) return json(404, { error: "not_found" });
		if (answer.delayMs) await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
		if (!res.destroyed) json(answer.status ?? 200, answer.body ?? {});
	}
}
