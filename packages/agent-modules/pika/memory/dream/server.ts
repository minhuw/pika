import type { AgentHostContext, DaemonIpcBridge } from "../../../host-context.ts";
import { withoutCredentials } from "../../util.ts";
import { formatMemoryTransportError, mapMemoryAuthError, MemoryServerError, timing } from "../client.ts";

/** Daemon IPC bridge + display URL bound when the dream lease was granted. */
export interface LeaseServer {
	daemon: DaemonIpcBridge;
	serverUrl: string;
	cwd: string;
}

class NoAnswer extends Error {}

export function leaseServerFromHost(host: AgentHostContext, cwd: string): LeaseServer | undefined {
	if (!host.daemon) return undefined;
	return { daemon: host.daemon, serverUrl: host.config.serverUrl ?? "pika server", cwd };
}

export async function send<T>(
	server: LeaseServer,
	method: "GET" | "POST",
	path: string,
	options: {
		query?: Record<string, string | number | boolean | undefined>;
		body?: unknown;
		resolveProjectScope?: boolean;
		timeoutMs?: number;
	} = {},
): Promise<T> {
	const normalizedPath = path.startsWith("/") ? path : `/${path}`;
	const res = await server.daemon.agentHttp<T>({
		method,
		path: normalizedPath,
		...(options.query ? { query: options.query } : {}),
		...(options.body !== undefined ? { body: options.body } : {}),
		cwd: server.cwd,
		...(options.resolveProjectScope ? { resolveProjectScope: true } : {}),
		timeoutMs: options.timeoutMs ?? timing.httpTimeoutMs,
	});
	if (res.ok) return res.data as T;
	if (res.status > 0) {
		const auth = mapMemoryAuthError(res, server.serverUrl, false);
		const code = res.code ?? (typeof res.body?.error === "string" ? res.body.error : undefined);
		const safeUrl = withoutCredentials(server.serverUrl);
		const message = auth ?? `unexpected HTTP ${res.status}${code ? ` (${code})` : ""} from the pika server at ${safeUrl}.`;
		throw new MemoryServerError(message, res.status, res.body ?? {});
	}
	throw new NoAnswer(formatMemoryTransportError(res, server.serverUrl, "dream"));
}

export const outcomeUnknown = (error: unknown): boolean =>
	error instanceof NoAnswer || (error instanceof MemoryServerError && error.status >= 500);
