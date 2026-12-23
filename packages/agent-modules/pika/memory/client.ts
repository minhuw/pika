import type { AgentHostContext, DaemonAgentHttpResponse } from "../../host-context.ts";
import { requireDaemonAccess } from "../config.ts";
import { withoutCredentials } from "../util.ts";

export const timing = { httpTimeoutMs: 15_000, indexTimeoutMs: 1_500 };

export class MemoryServerError extends Error {
	readonly status: number;
	readonly body: Record<string, unknown>;
	constructor(message: string, status: number, body: Record<string, unknown>) {
		super(message);
		this.status = status;
		this.body = body;
	}
}

/** No answer came: the server could not be reached, did not answer in time, or sent an unreadable 200. */
export class NoAnswer extends Error {}

export interface MemoryRequestOptions {
	query?: Record<string, string | number | boolean | undefined>;
	body?: unknown;
	resolveProjectScope?: boolean;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export function formatMemoryTransportError(res: DaemonAgentHttpResponse<unknown>, serverUrl: string, feature = "memory"): string {
	const safeUrl = withoutCredentials(serverUrl);
	if (res.errorKind === "aborted") return `${feature} was cancelled.`;
	if (res.error) return withoutCredentials(res.error);
	return `could not reach the pika server at ${safeUrl}.`;
}

export function mapMemoryAuthError(
	res: DaemonAgentHttpResponse<unknown>,
	serverUrl: string,
	includeAdvice = true,
): string | undefined {
	const safeUrl = withoutCredentials(serverUrl);
	if (res.status === 401) {
		return `the pika server at ${safeUrl} rejected this device's token (HTTP 401).${includeAdvice ? " Ask the user to reconnect this node to the pika server." : ""}`;
	}
	const code = res.code ?? (typeof res.body?.error === "string" ? res.body.error : undefined);
	if (res.status === 403 && code === "read_access_denied") {
		return includeAdvice
			? `this device may not use agent memory on the pika server (HTTP 403 read_access_denied). Ask the user to grant it read access: turn on "Agents can read" for this node on ${safeUrl}/settings/nodes, or run \`pika node read-access <node> on\` on the server.`
			: `this device may not use agent memory on the pika server at ${safeUrl} (HTTP 403 read_access_denied).`;
	}
	return undefined;
}

export async function request<T>(
	host: AgentHostContext | undefined,
	cwd: string,
	method: "GET" | "POST",
	path: string,
	options: MemoryRequestOptions = {},
): Promise<T> {
	const { daemon, serverUrl } = requireDaemonAccess(host, cwd, "memory");
	const normalizedPath = path.startsWith("/") ? path : `/${path}`;
	const res = await daemon.agentHttp<T>({
		method,
		path: normalizedPath,
		...(options.query ? { query: options.query } : {}),
		...(options.body !== undefined ? { body: options.body } : {}),
		cwd,
		...(options.resolveProjectScope ? { resolveProjectScope: true } : {}),
		...(options.signal ? { signal: options.signal } : {}),
		timeoutMs: options.timeoutMs ?? timing.httpTimeoutMs,
	});
	if (res.ok) return res.data as T;
	if (res.status === 0) throw new NoAnswer(formatMemoryTransportError(res, serverUrl, "memory"));
	const authError = mapMemoryAuthError(res, serverUrl, true);
	if (authError) throw new Error(authError);
	const code = res.code ?? (typeof res.body?.error === "string" ? res.body.error : undefined);
	const safeUrl = withoutCredentials(serverUrl);
	throw new MemoryServerError(
		`unexpected HTTP ${res.status}${code ? ` (${code})` : ""} from the pika server at ${safeUrl}.`,
		res.status,
		res.body ?? {},
	);
}
