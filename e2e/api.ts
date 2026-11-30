import { randomBytes } from "node:crypto";
import { freePort, pkcePair } from "./util.ts";

export interface ReadApiOptions {
	bearerToken?: string;
	origin?: string;
}

export interface HealthResponse {
	ok: boolean;
	version: string;
	basePath: string;
	features: string[];
	revision?: string;
}

/** A client for pika's read API that signs in with the password, as the web UI does, or uses a Bearer pko_ token. */
export class ReadApi {
	readonly base: string;
	private readonly password: string;
	private readonly bearerToken?: string;
	private readonly origin?: string;
	private cookie = "";

	constructor(base: string, password = "", options: ReadApiOptions = {}) {
		this.base = base.replace(/\/+$/, "");
		this.password = password;
		this.bearerToken = options.bearerToken;
		this.origin = options.origin;
	}

	static withBearer(base: string, token: string, options: Omit<ReadApiOptions, "bearerToken"> = {}): ReadApi {
		return new ReadApi(base, "", { ...options, bearerToken: token });
	}

	forUser(user = "default"): ReadApi {
		const root = this.base.replace(/\/u\/[^/]+$/, "");
		const nextBase = user === "default" ? root : `${root}/u/${encodeURIComponent(user)}`;
		const next = new ReadApi(nextBase, this.password, {
			bearerToken: this.bearerToken,
			origin: this.origin,
		});
		return next;
	}

	get authCookie(): string {
		return this.cookie;
	}

	private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
		const headers: Record<string, string> = { ...extra };
		if (this.cookie) headers.cookie = this.cookie;
		if (this.bearerToken) headers.authorization = `Bearer ${this.bearerToken}`;
		if (this.origin) headers.origin = this.origin;
		return headers;
	}

	async login(): Promise<void> {
		const response = await fetch(`${this.base}/api/v1/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ password: this.password }),
		});
		if (response.status !== 200) throw new Error(`login answered ${response.status}`);
		const set = response.headers.get("set-cookie") ?? "";
		this.cookie = set.split(";")[0] ?? "";
		if (!this.cookie) throw new Error("login set no cookie");
	}

	async raw(path: string, init: RequestInit = {}): Promise<Response> {
		const extraHeaders = (init.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers))
			? (init.headers as Record<string, string>)
			: {};
		return fetch(`${this.base}/api/v1/${path}`, {
			...init,
			headers: this.authHeaders(extraHeaders),
		});
	}

	/** The JSON body, or undefined for 404. */
	async get<T>(path: string): Promise<T | undefined> {
		const response = await this.raw(path);
		if (response.status === 404) return undefined;
		if (response.status !== 200) throw new Error(`GET ${path} answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
		return await response.json() as T;
	}

	/** POSTs a JSON body; returns the status and the parsed JSON answer. */
	async post<T>(path: string, body: unknown): Promise<{ status: number; body: T }> {
		const response = await fetch(`${this.base}/api/v1/${path}`, {
			method: "POST",
			headers: this.authHeaders({ "content-type": "application/json" }),
			body: JSON.stringify(body),
		});
		const text = await response.text();
		const parsed = text ? (JSON.parse(text) as T) : (undefined as T);
		return { status: response.status, body: parsed };
	}

	async patch<T>(path: string, body: unknown): Promise<{ status: number; body: T }> {
		const response = await fetch(`${this.base}/api/v1/${path}`, {
			method: "PATCH",
			headers: this.authHeaders({ "content-type": "application/json" }),
			body: JSON.stringify(body),
		});
		const text = await response.text();
		const parsed = text ? (JSON.parse(text) as T) : (undefined as T);
		return { status: response.status, body: parsed };
	}

	async del<T>(path: string, body?: unknown): Promise<{ status: number; body: T | undefined }> {
		const headers = body !== undefined ? this.authHeaders({ "content-type": "application/json" }) : this.authHeaders();
		const response = await fetch(`${this.base}/api/v1/${path}`, {
			method: "DELETE",
			headers,
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});
		const text = await response.text();
		const parsed = text ? (JSON.parse(text) as T) : undefined;
		return { status: response.status, body: parsed };
	}

	async text(path: string): Promise<string | undefined> {
		const response = await this.raw(path);
		if (response.status === 404) return undefined;
		if (response.status !== 200) throw new Error(`GET ${path} answered ${response.status}`);
		return Buffer.from(await response.arrayBuffer()).toString("utf8");
	}

	async health(): Promise<{ status: number; body: HealthResponse }> {
		const response = await fetch(`${this.base}/api/health`);
		return { status: response.status, body: (await response.json()) as HealthResponse };
	}

	async publicRaw(path: string, headers: Record<string, string> = {}): Promise<Response> {
		return fetch(`${this.base}/api/public/v1/${path}`, { headers });
	}

	async publicGet<T>(path: string): Promise<T | undefined> {
		const response = await this.publicRaw(path);
		if (response.status === 404) return undefined;
		if (response.status !== 200) throw new Error(`GET public/${path} answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
		return await response.json() as T;
	}

	async agentRaw(path: string, deviceToken: string): Promise<Response> {
		return fetch(`${this.base}/api/agent/v1/${path}`, {
			headers: { authorization: `Bearer ${deviceToken}` },
		});
	}

	async agentGet<T>(path: string, deviceToken: string): Promise<T | undefined> {
		const response = await this.agentRaw(path, deviceToken);
		if (response.status === 404) return undefined;
		if (response.status !== 200) throw new Error(`GET agent/${path} answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
		return await response.json() as T;
	}

	async agentPost<T>(path: string, deviceToken: string, body: unknown): Promise<{ status: number; body: T }> {
		const response = await fetch(`${this.base}/api/agent/v1/${path}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${deviceToken}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
	}

	async authorizePkceClient(opts: { clientName?: string; port?: number; state?: string } = {}): Promise<{
		id: string;
		name: string;
		token: string;
		verifier: string;
		challenge: string;
		redirectUri: string;
		code: string;
	}> {
		const { verifier, challenge } = pkcePair();
		const port = opts.port ?? (await freePort());
		const redirectUri = `http://127.0.0.1:${port}/callback`;
		const state = opts.state ?? randomBytes(12).toString("base64url");
		const clientName = opts.clientName ?? "pika-desktop-e2e";
		const qs = new URLSearchParams({
			response_type: "code",
			code_challenge: challenge,
			code_challenge_method: "S256",
			redirect_uri: redirectUri,
			state,
			client_name: clientName,
		});
		const authUrl = `${this.base}/auth/client/authorize?${qs.toString()}`;
		const getResp = await fetch(authUrl, { headers: this.authHeaders(), redirect: "manual" });
		const html = await getResp.text();
		if (getResp.status !== 200) {
			throw new Error(`GET /auth/client/authorize answered ${getResp.status}: ${html.slice(0, 200)}`);
		}
		const csrf =
			/<input[^>]+name=["']_?csrf[_a-z]*["'][^>]+value=["']([^"']+)["']/i.exec(html)?.[1]
			?? /<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1];
		const postResp = csrf
			? await fetch(authUrl, {
				method: "POST",
				headers: this.authHeaders({ "content-type": "application/x-www-form-urlencoded" }),
				body: new URLSearchParams({ approve: "1", _csrf: csrf }).toString(),
				redirect: "manual",
			})
			: await fetch(authUrl, {
				method: "POST",
				headers: this.authHeaders({ "content-type": "application/json" }),
				body: JSON.stringify({ approve: true }),
				redirect: "manual",
			});
		if (postResp.status !== 302) {
			throw new Error(`POST /auth/client/authorize answered ${postResp.status}: ${(await postResp.text()).slice(0, 200)}`);
		}
		const location = postResp.headers.get("location") ?? "";
		const locUrl = new URL(location);
		const code = locUrl.searchParams.get("code") ?? "";
		if (!code) throw new Error(`missing code in redirect location: ${location}`);
		const tokResp = await fetch(`${this.base}/api/v1/auth/clients/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: redirectUri }),
		});
		if (tokResp.status !== 200) {
			throw new Error(`POST /api/v1/auth/clients/token answered ${tokResp.status}: ${(await tokResp.text()).slice(0, 200)}`);
		}
		const tokBody = (await tokResp.json()) as { id: string; name: string; token: string };
		return { ...tokBody, verifier, challenge, redirectUri, code };
	}
}

export interface Entry {
	seq: number;
	offset: number;
	id?: string;
	parentId?: string | null;
	type: string;
	timestamp?: string;
	raw: Record<string, unknown>;
	requestId?: string;
	truncated?: boolean;
}

export interface SessionSummary {
	id: string;
	/** The device id; `deviceName` is its display name. */
	device: string;
	deviceName: string;
	project: string;
	repository?: string;
	title: string;
	entryCount: number;
	parentSessionId?: string;
	link?: { kind?: string; parentToolCallId?: string; agentType?: string; herder?: { runId?: string; stepKey?: string } };
	childCount: number;
	herderRunId?: string;
	hidden?: boolean;
	hiddenBy?: string;
}

export interface SessionDetail extends SessionSummary {
	children: (SessionSummary & { parentToolCallId?: string })[];
}

export interface Turn {
	index: number;
	startSeq: number;
	endSeq: number;
	userText: string;
	modelCalls: number;
	toolCalls: number;
	toolErrors?: number;
	finalText: string;
	customType?: string;
	spokesman?: unknown;
}

export interface ModelRequest {
	id: string;
	sessionId: string;
	fidelity: string;
	complete: boolean;
	payload: unknown;
}

export interface RunDetail {
	run: { runId: string; device: string; deviceName: string; repo: string; title: string; status: string; stepCount: number };
	goal?: string;
	plan?: string;
	events: { seq: number; t: string }[];
	steps: { key: string; id: string; role: string; status: string; sessionId?: string }[];
}

/** A device with a token, as `GET devices` lists it. */
export interface Device {
	id: string;
	name: string;
	createdAt: string;
	createdVia: string;
	lastSeenAt?: string;
	lastHost?: string;
	hasKey: boolean;
	readAccess?: boolean;
}

export const devices = async (api: ReadApi): Promise<Device[]> => (await api.get<{ items: Device[] }>("devices"))?.items ?? [];

/** Every entry of a session, paged by seq. */
export async function allEntries(api: ReadApi, sessionId: string): Promise<Entry[] | undefined> {
	const out: Entry[] = [];
	for (let from = 0; ;) {
		const page = await api.get<{ items: Entry[] }>(`sessions/${encodeURIComponent(sessionId)}/entries?from=${from}&limit=1000`);
		if (!page) return out.length ? out : undefined;
		out.push(...page.items);
		if (page.items.length < 1000) return out;
		from = page.items[page.items.length - 1]!.seq + 1;
	}
}
