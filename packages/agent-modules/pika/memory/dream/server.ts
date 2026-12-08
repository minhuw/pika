import { agentFetch, type AgentServer, formatTransportError, formatUnexpectedHttpError, mapAuthHttpError } from "../../agent-client.ts";
import { MemoryServerError, timing } from "../client.ts";

/** Server and token that granted the dream lease; used for renew/commit/release even if credentials change later. */
export type LeaseServer = AgentServer;

class NoAnswer extends Error {}

export async function send<T>(server: LeaseServer, method: "GET" | "POST", path: string, options: { body?: unknown; timeoutMs?: number } = {}): Promise<T> {
	const result = await agentFetch<T>(server, method, path, { ...options, timeoutMs: options.timeoutMs ?? timing.httpTimeoutMs });
	if (result.ok) return result.data;
	if (result.kind === "http") {
		const message = mapAuthHttpError(result, { readAction: "use agent memory on", includeAdvice: false }) ?? formatUnexpectedHttpError(result);
		throw new MemoryServerError(message, result.status, result.body);
	}
	if (result.kind === "credentials_in_url") throw new Error(formatTransportError(result, "memory"));
	throw new NoAnswer(formatTransportError(result, "dream"));
}

export const outcomeUnknown = (error: unknown): boolean => error instanceof NoAnswer || (error instanceof MemoryServerError && error.status >= 500);
