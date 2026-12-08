import { agentFetch, formatTransportError, formatUnexpectedHttpError, mapAuthHttpError, requireCredentials } from "../agent-client.ts";
import type { PikaCredentials } from "../credentials.ts";

export const timing = { httpTimeoutMs: 15_000, projectTimeoutMs: 2_000 };
export const current = (cwd: string): PikaCredentials => requireCredentials(cwd, "recall");

export async function get<T>(cwd: string, path: string, options: { signal?: AbortSignal; missing: string }): Promise<T> {
	const result = await agentFetch<T>(current(cwd), "GET", path, { signal: options.signal, timeoutMs: timing.httpTimeoutMs });
	if (result.ok) return result.data;
	if (result.kind !== "http") throw new Error(formatTransportError(result, "recall"));
	const authError = mapAuthHttpError(result, { readAction: "read trajectories from" });
	if (authError) throw new Error(authError);
	if (result.status === 404) throw new Error(options.missing);
	throw new Error(formatUnexpectedHttpError(result));
}
