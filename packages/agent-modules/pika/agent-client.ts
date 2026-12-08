import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { credentialsRegistry, type PikaCredentials } from "./credentials.ts";
import { errorText, isRecord, omitUndefined } from "./util.ts";

export interface AgentServer { url: string; token: string }
export interface AgentFetchOptions { body?: unknown; signal?: AbortSignal; timeoutMs: number }
export type AgentFetchResult<T> =
	| { ok: true; data: T }
	| { ok: false; kind: "credentials_in_url" | "aborted"; url: string }
	| { ok: false; kind: "timeout"; phase: "connect" | "body"; url: string; seconds: number }
	| { ok: false; kind: "network" | "unreadable"; url: string; reason: string }
	| { ok: false; kind: "http"; url: string; status: number; body: Record<string, unknown>; code?: string };
export type AgentTransportFailure = Exclude<AgentFetchResult<never>, { ok: true } | { ok: false; kind: "http" }>;
export type AgentHttpFailure = Extract<AgentFetchResult<never>, { ok: false; kind: "http" }>;
export type CredentialsCheckResult =
	| { ok: true; credentials: PikaCredentials }
	| { ok: false; kind: "disabled"; cause: string }
	| { ok: false; kind: "unconfigured" | "excluded" | "credentials_in_url"; cause?: undefined };
export interface AuthErrorOptions { readAction: string; includeAdvice?: boolean }

/** Strips userinfo from every URL in `text` so fetch errors never echo credentials. */
export const withoutCredentials = (text: string) => text.replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/?#]*@/gi, "$1");
const credentialsInUrlMessage = (feature: string) =>
	`pika's server URL contains a user name or password, which pika never sends, so ${feature} is off. Ask the user to remove them from PIKA_URL or the url in pika.json.`;

function disabledCause(): string | undefined {
	try {
		const config = loadConfig(getAgentDir());
		if (!config.enabled && !config.unconfigured) return withoutCredentials(config.unreadable ? `pika cannot read ${config.file}` : config.reason);
	} catch { /* not logged in */ }
	return undefined;
}

export function checkCredentials(cwd: string): CredentialsCheckResult {
	const value = credentialsRegistry().current;
	if (!value) {
		const cause = disabledCause();
		return cause ? { ok: false, kind: "disabled", cause } : { ok: false, kind: "unconfigured" };
	}
	if (value.isExcluded(cwd)) return { ok: false, kind: "excluded" };
	if (withoutCredentials(value.url) !== value.url) return { ok: false, kind: "credentials_in_url" };
	return { ok: true, credentials: value };
}

export function requireCredentials(cwd: string, feature: string): PikaCredentials {
	const check = checkCredentials(cwd);
	if (check.ok) return check.credentials;
	if (check.kind === "disabled") throw new Error(`${feature} is off because pika is disabled: ${check.cause}. Tell the user; /pika shows why.`);
	if (check.kind === "unconfigured") throw new Error(`${feature} needs the pika extension logged in to a pika server, and it is not. Ask the user to run /pika login.`);
	if (check.kind === "excluded") throw new Error(`pika's exclude list covers this session's working directory (${cwd}), so ${feature} is off in this session.`);
	throw new Error(credentialsInUrlMessage(feature));
}

export async function agentFetch<T>(server: AgentServer, method: "GET" | "POST", path: string, options: AgentFetchOptions): Promise<AgentFetchResult<T>> {
	const url = withoutCredentials(server.url);
	if (url !== server.url) return { ok: false, kind: "credentials_in_url", url };
	const timeout = AbortSignal.timeout(options.timeoutMs);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const seconds = Math.round(options.timeoutMs / 100) / 10;
	const headers: Record<string, string> = {
		Authorization: `Bearer ${server.token}`, Accept: "application/json",
		...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
	};
	const interrupted = (phase: "connect" | "body"): AgentTransportFailure | undefined =>
		options.signal?.aborted ? { ok: false, kind: "aborted", url }
			: timeout.aborted ? { ok: false, kind: "timeout", phase, url, seconds } : undefined;
	let response: Response;
	try {
		response = await fetch(`${url}/api/agent/v1/${path}`, {
			method, headers, signal, redirect: "error",
			...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
		});
	} catch (error) {
		return interrupted("connect") ?? { ok: false, kind: "network", url, reason: withoutCredentials(errorText(error)) };
	}
	if (response.status === 200) {
		try { return { ok: true, data: (await response.json()) as T }; }
		catch (error) { return interrupted("body") ?? { ok: false, kind: "unreadable", url, reason: withoutCredentials(errorText(error)) }; }
	}
	let body: Record<string, unknown> = {};
	try {
		const parsed: unknown = await response.json();
		if (isRecord(parsed)) body = parsed;
	} catch {
		const stopped = interrupted("body");
		if (stopped) return stopped;
	}
	return omitUndefined({ ok: false as const, kind: "http" as const, url, status: response.status, body, code: typeof body.error === "string" ? body.error : undefined });
}

export function formatTransportError(failure: AgentTransportFailure, feature: string): string {
	switch (failure.kind) {
		case "credentials_in_url": return credentialsInUrlMessage(feature);
		case "aborted": return `${feature} was cancelled.`;
		case "timeout":
			return failure.phase === "connect"
				? `could not reach the pika server at ${failure.url}: no answer within ${failure.seconds} s.`
				: `the pika server at ${failure.url} did not finish its answer within ${failure.seconds} s.`;
		case "network": return `could not reach the pika server at ${failure.url}: ${failure.reason}.`;
		case "unreadable": return `the pika server at ${failure.url} sent an unreadable answer: ${failure.reason}.`;
	}
}

export function mapAuthHttpError(failure: AgentHttpFailure, options: AuthErrorOptions): string | undefined {
	const advice = options.includeAdvice ?? true;
	if (failure.status === 401) {
		return `the pika server at ${failure.url} rejected this device's token (HTTP 401).${advice ? " Ask the user to run /pika login to pair this device again." : ""}`;
	}
	if (failure.status === 403 && failure.code === "read_access_denied") {
		return advice
			? `this device may not ${options.readAction} the pika server (HTTP 403 read_access_denied). Ask the user to grant it read access: turn on "Agents can read" for this device on ${failure.url}/devices, or run \`pika token read-access <device> on\` on the server.`
			: `this device may not ${options.readAction} the pika server at ${failure.url} (HTTP 403 read_access_denied).`;
	}
	return undefined;
}

export const formatUnexpectedHttpError = (failure: AgentHttpFailure): string =>
	`unexpected HTTP ${failure.status}${failure.code ? ` (${failure.code})` : ""} from the pika server at ${failure.url}.`;
