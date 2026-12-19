import type { AgentHostContext, DaemonAgentHttpResponse } from "../../host-context.ts";
import { requireDaemonAccess } from "../config.ts";
import { withoutCredentials } from "../util.ts";

export const timing = { httpTimeoutMs: 15_000, projectTimeoutMs: 2_000 };

export const current = (host: AgentHostContext | undefined, cwd: string) => requireDaemonAccess(host, cwd, "recall");

function formatAuthOrHttpError(res: DaemonAgentHttpResponse<unknown>, serverUrl: string, missing: string): string {
	const safeUrl = withoutCredentials(serverUrl);
	if (res.status === 0) {
		if (res.errorKind === "aborted") return "recall was cancelled.";
		return res.error ? withoutCredentials(res.error) : `could not reach the pika server at ${safeUrl}.`;
	}
	if (res.status === 401) {
		return `the pika server at ${safeUrl} rejected this device's token (HTTP 401). Ask the user to reconnect this node to the pika server.`;
	}
	const code = res.code ?? (typeof res.body?.error === "string" ? res.body.error : undefined);
	if (res.status === 403 && code === "read_access_denied") {
		return `this device may not read trajectories from the pika server (HTTP 403 read_access_denied). Ask the user to grant it read access: turn on "Agents can read" for this node on ${safeUrl}/settings/nodes, or run \`pika node read-access <node> on\` on the server.`;
	}
	if (res.status === 404) return missing;
	return `unexpected HTTP ${res.status}${code ? ` (${code})` : ""} from the pika server at ${safeUrl}.`;
}

export async function get<T>(
	host: AgentHostContext | undefined,
	cwd: string,
	path: string,
	options: { query?: Record<string, string | number | boolean | undefined>; signal?: AbortSignal; missing: string },
): Promise<T> {
	const { daemon, serverUrl } = current(host, cwd);
	const normalizedPath = path.startsWith("/") ? path : `/${path}`;
	const res = await daemon.agentHttp<T>({
		method: "GET",
		path: normalizedPath,
		...(options.query ? { query: options.query } : {}),
		cwd,
		signal: options.signal,
		timeoutMs: timing.httpTimeoutMs,
	});
	if (res.ok) return res.data as T;
	throw new Error(formatAuthOrHttpError(res, serverUrl, options.missing));
}
