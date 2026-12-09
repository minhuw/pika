import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { DaemonAgentHttpRequest, DaemonAgentHttpResponse } from "../../../host-context.ts";
import { resolveRepository } from "../../repository.ts";

export interface Recorded {
	method: string;
	path: string;
	query: URLSearchParams;
	body?: unknown;
	cwd?: string;
	resolveProjectScope?: boolean;
}
export interface Answer {
	status?: number;
	body?: unknown;
	delayMs?: number;
}
export type Route = Answer | ((request: Recorded) => Answer);

let nextPort = 42_000;

/** In-memory mock of `/api/node/agent/*` delivered over `DaemonIpcBridge.agentHttp` (zero real sockets). */
export class FakePika {
	url = "";
	features: string[] = ["relay", "agent"];
	authorized = true;
	readAccess = true;
	unreachable: string | undefined;
	readonly routes = new Map<string, Route>();
	readonly requests: Recorded[] = [];
	get agent() { return this.features.includes("agent"); }

	async start(base = ""): Promise<this> {
		this.url = `http://127.0.0.1:${nextPort++}${base}`;
		return this;
	}

	async stop(): Promise<void> {
		this.unreachable = `could not reach ${this.url}: server stopped`;
	}

	requestsTo(path: string): Recorded[] {
		return this.requests.filter((r) => r.path === path);
	}

	async handleAgentHttp<T = unknown>(req: DaemonAgentHttpRequest): Promise<DaemonAgentHttpResponse<T>> {
		if (req.signal?.aborted) {
			return { ok: false, status: 0, errorKind: "aborted", error: "aborted" };
		}
		if (this.unreachable) {
			return { ok: false, status: 0, errorKind: "network", error: `could not reach the pika server at ${this.url}: ${this.unreachable}.` };
		}
		const cleanPath = req.path.replace(/^\/+/, "");
		const query = new URLSearchParams();
		for (const [k, v] of Object.entries(req.query ?? {})) {
			if (v !== undefined) query.set(k, String(v));
		}
		let body = req.body !== undefined ? structuredClone(req.body) : undefined;
		let resolvedScopeKey: string | undefined;
		let resolvedProjectName: string | undefined;

		if (req.resolveProjectScope && req.cwd) {
			const info = await resolveRepository(req.cwd).catch(() => ({ project: undefined, repository: undefined }));
			resolvedScopeKey = info.repository
				? `repo:${info.repository}`
				: `local:node-test:${createHash("sha256").update(resolve(req.cwd)).digest("hex").slice(0, 16)}`;
			resolvedProjectName = info.project;
			if (req.method === "GET") {
				if (!query.has("scopeKey") && resolvedScopeKey) query.set("scopeKey", resolvedScopeKey);
				if (!query.has("projectName") && resolvedProjectName) query.set("projectName", resolvedProjectName);
			} else if (body && typeof body === "object" && !Array.isArray(body)) {
				const rec = body as Record<string, unknown>;
				if (!rec.scopeKey && resolvedScopeKey) rec.scopeKey = resolvedScopeKey;
				if (!rec.projectName && resolvedProjectName) rec.projectName = resolvedProjectName;
			}
		}

		const recorded: Recorded = {
			method: req.method,
			path: cleanPath,
			query,
			...(body !== undefined ? { body } : {}),
			...(req.cwd ? { cwd: req.cwd } : {}),
			...(req.resolveProjectScope ? { resolveProjectScope: true } : {}),
		};
		this.requests.push(recorded);

		if (!this.agent) {
			return { ok: false, status: 404, code: "not_found", body: { error: "not_found" } };
		}
		if (!this.authorized) {
			return { ok: false, status: 401, code: "unauthorized", body: { error: "unauthorized" } };
		}
		if (!this.readAccess) {
			return { ok: false, status: 403, code: "read_access_denied", body: { error: "read_access_denied" } };
		}

		const route = this.routes.get(`${recorded.method} ${recorded.path}`) ?? this.routes.get(recorded.path);
		const answer = typeof route === "function" ? route(recorded) : route;
		if (!answer) {
			return { ok: false, status: 404, code: "not_found", body: { error: "not_found" } };
		}
		if (answer.delayMs) {
			const limit = req.timeoutMs !== undefined && req.timeoutMs > 0 ? Math.min(answer.delayMs, req.timeoutMs) : answer.delayMs;
			const timedOut = req.timeoutMs !== undefined && req.timeoutMs > 0 && req.timeoutMs < answer.delayMs;
			const aborted = await new Promise<boolean>((resolveDelay) => {
				const onAbort = () => { clearTimeout(timer); resolveDelay(true); };
				const timer = setTimeout(() => { req.signal?.removeEventListener("abort", onAbort); resolveDelay(false); }, limit);
				req.signal?.addEventListener("abort", onAbort, { once: true });
			});
			if (aborted) return { ok: false, status: 0, errorKind: "aborted", error: "aborted" };
			if (timedOut) {
				const secs = Math.max(0.1, Math.round((req.timeoutMs! / 1000) * 10) / 10);
				return { ok: false, status: 0, errorKind: "timeout", error: `could not reach the pika server at ${this.url}: no answer within ${secs} s.` };
			}
		}
		if (req.signal?.aborted) {
			return { ok: false, status: 0, errorKind: "aborted", error: "aborted" };
		}
		const status = answer.status ?? 200;
		const payload = answer.body ?? {};
		if (status >= 200 && status < 300) {
			return {
				ok: true,
				status,
				data: payload as T,
				...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
				...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
			};
		}
		const obj = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
		return {
			ok: false,
			status,
			body: obj,
			...(typeof obj.error === "string" ? { code: obj.error } : {}),
		};
	}
}
