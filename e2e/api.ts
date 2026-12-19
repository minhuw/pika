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

	/** PATCHes a JSON body; returns the status and the parsed JSON answer. */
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

	async agentRaw(path: string, deviceToken: string): Promise<Response> {
		return fetch(`${this.base}/api/node/agent/${path}`, {
			headers: { authorization: `Bearer ${deviceToken}` },
		});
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

export interface RunDetail {
	run: { runId: string; device: string; deviceName: string; repo: string; title: string; status: string; stepCount: number };
	goal?: string;
	plan?: string;
	events: { seq: number; t: string }[];
	steps: { key: string; id: string; role: string; status: string; sessionId?: string }[];
	totalEvents?: number;
	nextFrom?: number;
	truncated?: boolean;
}

/** A unified v2 node, as `GET /api/v1/nodes` lists it. */
export interface NodeSummary {
	id: string;
	name: string;
	readAccess: boolean;
	online?: boolean;
	host?: string;
	publicKey?: string;
	createdAt: string;
	lastSeenAt?: string | number;
	lastHost?: string;
}

export const nodes = async (api: ReadApi): Promise<NodeSummary[]> => (await api.get<{ items: NodeSummary[] }>("nodes"))?.items ?? [];

/** Every entry of a session, paged by seq. */
export async function allEntries(api: ReadApi, sessionId: string): Promise<Entry[] | undefined> {
	const out: Entry[] = [];
	for (let from = 0; ;) {
		const page = await api.get<{ items: Entry[]; nextFrom?: number; truncatedByBudget?: boolean }>(`sessions/${encodeURIComponent(sessionId)}/entries?from=${from}&limit=1000`);
		if (!page) return out.length ? out : undefined;
		out.push(...page.items);
		const hasMore = page.truncatedByBudget === true || page.items.length >= 1000;
		const last = page.items[page.items.length - 1];
		const nextFrom = page.nextFrom ?? (last ? last.seq + 1 : undefined);
		if (!hasMore || nextFrom === undefined || nextFrom <= from) return out;
		from = nextFrom;
	}
}
