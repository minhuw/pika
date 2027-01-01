/**
 * The frozen address of an approved remote call: what was shown, and what will run.
 *
 * The stored record carries only the shown URL, the server id and whether the URL has a query;
 * the digest is an HMAC over the full URL, headers and key, so a reader of the row cannot guess a
 * short header or key offline. It never leaves `pika-conv`.
 */

import { clip, redactSecrets } from "./approval-text.ts";
import { computeHmacToken, resolveSecret } from "./auth.ts";
import { validateCloudHttpsOrigin } from "./origin.ts";
import type { CloudConversationTools, CloudRemoteMcpConfig, EdgeConfigResponse, Env } from "./types.ts";

export const CLOUD_MCP_CALL_TOOL = "cloud_mcp_call";
export const WEB_SEARCH_TOOL = "mcp__magpie_web_search__web_search";
const DESTINATION_HMAC_PREFIX = "pika-conv/destination/v1\n";

export interface ApprovalDestinationRecord {
	v: 1;
	kind: "mcp" | "web_search";
	serverId: string | null;
	url: string;
	query: boolean;
	digest: string;
}

export interface DestinationConfig {
	tools?: Partial<CloudConversationTools>;
	magpieCloud?: { baseUrl: string; apiKey: string } | null;
	remoteMcpServers?: CloudRemoteMcpConfig[];
}

export type DestinationTarget =
	| {
			kind: "mcp";
			serverId: string;
			url: string;
			apiKey?: string;
			headers?: Record<string, string>;
			allowedTools?: string[];
	  }
	| { kind: "web_search"; url: string; apiKey: string };

export type ResolveDestinationResult =
	| { ok: true; record: ApprovalDestinationRecord; target: DestinationTarget }
	| { ok: false; missing: string; detail?: string };

export function isDestinationTool(toolName: string): boolean {
	return toolName === CLOUD_MCP_CALL_TOOL || toolName === WEB_SEARCH_TOOL;
}

export function destinationConfigFrom(cfg: EdgeConfigResponse): DestinationConfig {
	return {
		tools: cfg.tools ?? {},
		magpieCloud: cfg.magpieCloud ?? null,
		remoteMcpServers: Array.isArray(cfg.remoteMcpServers) ? cfg.remoteMcpServers : [],
	};
}

function stableJson(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
	}
	return JSON.stringify(String(value));
}

function shownPath(pathname: string): string {
	return pathname
		.split("/")
		.map((segment) => (segment.length >= 20 && /\d/.test(segment) ? "[redacted]" : segment))
		.join("/");
}

function shownUrl(url: URL): string {
	return clip(redactSecrets(url.origin + shownPath(url.pathname)), 200);
}

function sortedHeaders(headers: Record<string, string> | undefined): Array<[string, string]> {
	return Object.entries(headers ?? {})
		.map(([name, value]) => [name.toLowerCase(), value] as [string, string])
		.sort(([aName, aValue], [bName, bValue]) =>
			aName < bName ? -1 : aName > bName ? 1 : aValue < bValue ? -1 : aValue > bValue ? 1 : 0,
		);
}

async function destinationRecord(opts: {
	secret: string;
	kind: "mcp" | "web_search";
	serverId: string | null;
	url: URL;
	headers: Array<[string, string]>;
	key: string;
}): Promise<ApprovalDestinationRecord> {
	const fullUrl = opts.url.toString();
	const material = stableJson({
		kind: opts.kind,
		serverId: opts.serverId,
		url: fullUrl,
		headers: opts.headers,
		key: opts.key,
	});
	const digest = await computeHmacToken(opts.secret, `${DESTINATION_HMAC_PREFIX}${material}`);
	return {
		v: 1,
		kind: opts.kind,
		serverId: opts.serverId,
		url: shownUrl(opts.url),
		query: opts.url.search.length > 0,
		digest,
	};
}

/**
 * Builds the record and call target from one configuration. `missing` means the tool may not run
 * with this configuration now (disabled, server absent, bad URL, or no key).
 */
export async function resolveApprovalDestination(opts: {
	env: Env;
	config: DestinationConfig;
	toolName: string;
	args: Record<string, unknown>;
}): Promise<ResolveDestinationResult> {
	const secret = resolveSecret(opts.env);
	if (!secret) throw new Error("Missing PIKA_CLOUD_CONV_SECRET");

	if (opts.toolName === WEB_SEARCH_TOOL) {
		if (opts.config.tools?.web === false) {
			return { ok: false, missing: "web_disabled" };
		}
		const magpie = opts.config.magpieCloud;
		if (!magpie || typeof magpie.baseUrl !== "string" || magpie.baseUrl.length === 0) {
			return { ok: false, missing: "web_key_missing" };
		}
		if (typeof magpie.apiKey !== "string" || magpie.apiKey.length === 0) {
			return { ok: false, missing: "web_key_missing" };
		}
		const originCheck = validateCloudHttpsOrigin(magpie.baseUrl);
		if (!originCheck.ok) {
			return { ok: false, missing: "invalid_url", detail: originCheck.reason };
		}
		const mcpUrl = `${originCheck.origin.replace(/\/+$/, "")}/mcp/magpie/web-search`;
		const parsed = new URL(mcpUrl);
		const record = await destinationRecord({
			secret,
			kind: "web_search",
			serverId: null,
			url: parsed,
			headers: [],
			key: magpie.apiKey,
		});
		return {
			ok: true,
			record,
			target: { kind: "web_search", url: mcpUrl, apiKey: magpie.apiKey },
		};
	}

	if (opts.toolName === CLOUD_MCP_CALL_TOOL) {
		if (opts.config.tools?.mcp === false) {
			return { ok: false, missing: "mcp_disabled" };
		}
		const serverId = typeof opts.args.serverId === "string" ? opts.args.serverId : "";
		const servers = opts.config.remoteMcpServers ?? [];
		const server = servers.find((candidate) => candidate.id === serverId);
		if (!server) {
			return { ok: false, missing: "server_missing" };
		}
		const urlCheck = validateCloudHttpsOrigin(server.url);
		if (!urlCheck.ok) {
			return { ok: false, missing: "invalid_url", detail: urlCheck.reason };
		}
		const headers = sortedHeaders(server.headers);
		const record = await destinationRecord({
			secret,
			kind: "mcp",
			serverId: server.id,
			url: urlCheck.url,
			headers,
			key: typeof server.apiKey === "string" ? server.apiKey : "",
		});
		return {
			ok: true,
			record,
			target: {
				kind: "mcp",
				serverId: server.id,
				url: urlCheck.url.toString(),
				apiKey: server.apiKey,
				headers: server.headers,
				allowedTools: server.allowedTools,
			},
		};
	}

	return { ok: false, missing: "unknown_tool" };
}

export function parseDestinationRecord(raw: unknown): ApprovalDestinationRecord | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	if (record.v !== 1) return null;
	if (record.kind !== "mcp" && record.kind !== "web_search") return null;
	if (record.serverId !== null && typeof record.serverId !== "string") return null;
	if (typeof record.url !== "string") return null;
	if (typeof record.query !== "boolean") return null;
	if (typeof record.digest !== "string" || record.digest.length === 0) return null;
	return {
		v: 1,
		kind: record.kind,
		serverId: record.serverId,
		url: record.url,
		query: record.query,
		digest: record.digest,
	};
}

export function sameDestination(stored: ApprovalDestinationRecord, fresh: ApprovalDestinationRecord): boolean {
	return (
		stored.digest === fresh.digest &&
		stored.kind === fresh.kind &&
		stored.serverId === fresh.serverId &&
		stored.url === fresh.url &&
		stored.query === fresh.query
	);
}
