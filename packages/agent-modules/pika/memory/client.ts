import { agentFetch, formatTransportError, formatUnexpectedHttpError, mapAuthHttpError, requireCredentials, withoutCredentials } from "../agent-client.ts";
import { credentialsRegistry } from "../credentials.ts";

export const timing = { httpTimeoutMs: 15_000, indexTimeoutMs: 1_500 };

export class MemoryServerError extends Error {
	constructor(message: string, readonly status: number, readonly body: Record<string, unknown>) {
		super(message);
	}
}

export async function request<T>(cwd: string, method: "GET" | "POST", path: string, options: { body?: unknown; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
	const result = await agentFetch<T>(requireCredentials(cwd, "memory"), method, path, { ...options, timeoutMs: options.timeoutMs ?? timing.httpTimeoutMs });
	if (result.ok) return result.data;
	if (result.kind !== "http") throw new Error(formatTransportError(result, "memory"));
	const authError = mapAuthHttpError(result, { readAction: "use agent memory on" });
	if (authError) throw new Error(authError);
	throw new MemoryServerError(formatUnexpectedHttpError(result), result.status, result.body);
}

export function noMemoryApi(): string {
	const configured = credentialsRegistry().current?.url;
	const url = configured === undefined ? "the pika server" : withoutCredentials(configured);
	return `the pika server at ${url} has no agent memory API (HTTP 404): it needs a newer pika. Ask the user to upgrade the server.`;
}
