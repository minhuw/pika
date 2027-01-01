import { describe, expect, it } from "vitest";
import {
	parseDestinationRecord,
	resolveApprovalDestination,
	sameDestination,
	type DestinationConfig,
} from "../src/destination.ts";
import type { Env } from "../src/types.ts";

const env = (secret = "test-conv-secret") => ({ PIKA_CLOUD_CONV_SECRET: secret }) as unknown as Env;

const mcpServer = (overrides: Record<string, unknown> = {}) => ({
	id: "s1",
	name: "S1",
	url: "https://mcp.example.com/rpc",
	apiKey: "mcp-key-1",
	headers: { "X-Api-Key": "header-value-1", "X-Trace": "trace-1" },
	allowedTools: ["ping"],
	...overrides,
});

const mcpConfig = (server = mcpServer(), mcp = true): DestinationConfig => ({
	tools: { mcp, web: false },
	remoteMcpServers: [server],
});

const webConfig = (overrides: Partial<DestinationConfig> = {}): DestinationConfig => ({
	tools: { web: true, mcp: false },
	magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key-1" },
	remoteMcpServers: [],
	...overrides,
});

const mcpArgs = { serverId: "s1", toolName: "ping", arguments: {} };
const webArgs = { query: "hello" };

describe("resolveApprovalDestination", () => {
	it("records the shown MCP address without headers, key, query or digest in the record JSON", async () => {
		const resolved = await resolveApprovalDestination({
			env: env(),
			config: mcpConfig(mcpServer({ url: "https://mcp.example.com/rpc?token=query-secret" })),
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		expect(resolved.record).toMatchObject({
			v: 1,
			kind: "mcp",
			serverId: "s1",
			url: "https://mcp.example.com/rpc",
			query: true,
		});
		expect(resolved.record.digest).toMatch(/^[0-9a-f]{64}$/);
		const stored = JSON.stringify(resolved.record);
		expect(stored).not.toContain("mcp-key-1");
		expect(stored).not.toContain("header-value-1");
		expect(stored).not.toContain("trace-1");
		expect(stored).not.toContain("query-secret");
		if (resolved.target.kind === "mcp") {
			expect(resolved.target.url).toContain("query-secret");
			expect(resolved.target.apiKey).toBe("mcp-key-1");
		}
	});

	it("changes the digest when URL, key, header or query changes, but not for header name case", async () => {
		const base = await resolveApprovalDestination({
			env: env(),
			config: mcpConfig(),
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		expect(base.ok).toBe(true);
		if (!base.ok) return;
		const cases: Array<[string, DestinationConfig]> = [
			["url", mcpConfig(mcpServer({ url: "https://mcp.example.com/rpc2" }))],
			["host", mcpConfig(mcpServer({ url: "https://other.example.com/rpc" }))],
			["query", mcpConfig(mcpServer({ url: "https://mcp.example.com/rpc?v=2" }))],
			["key", mcpConfig(mcpServer({ apiKey: "mcp-key-2" }))],
			["header value", mcpConfig(mcpServer({ headers: { "X-Api-Key": "header-value-2", "X-Trace": "trace-1" } }))],
			["header name", mcpConfig(mcpServer({ headers: { "X-Api-Key": "header-value-1", "X-Other": "trace-1" } }))],
		];
		for (const [name, config] of cases) {
			const other = await resolveApprovalDestination({
				env: env(),
				config,
				toolName: "cloud_mcp_call",
				args: mcpArgs,
			});
			expect(other.ok, name).toBe(true);
			if (!other.ok) continue;
			expect(other.record.digest, name).not.toBe(base.record.digest);
			expect(sameDestination(base.record, other.record), name).toBe(false);
		}
		const sameCase = await resolveApprovalDestination({
			env: env(),
			config: mcpConfig(mcpServer({ headers: { "x-api-key": "header-value-1", "x-trace": "trace-1" } })),
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		expect(sameCase.ok).toBe(true);
		if (sameCase.ok) {
			expect(sameCase.record.digest).toBe(base.record.digest);
			expect(sameDestination(base.record, sameCase.record)).toBe(true);
		}
	});

	it("reports missing when the server is absent, MCP is off, the URL is invalid, or the secret changes", async () => {
		const missingServer = await resolveApprovalDestination({
			env: env(),
			config: mcpConfig(mcpServer(), true),
			toolName: "cloud_mcp_call",
			args: { serverId: "other", toolName: "ping", arguments: {} },
		});
		expect(missingServer).toEqual({ ok: false, missing: "server_missing" });
		const mcpOff = await resolveApprovalDestination({
			env: env(),
			config: mcpConfig(mcpServer(), false),
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		expect(mcpOff).toEqual({ ok: false, missing: "mcp_disabled" });
		const badUrl = await resolveApprovalDestination({
			env: env(),
			config: mcpConfig(mcpServer({ url: "http://mcp.example.com/rpc" })),
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		expect(badUrl).toMatchObject({ ok: false, missing: "invalid_url" });

		const one = await resolveApprovalDestination({
			env: env("secret-one"),
			config: mcpConfig(),
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		const two = await resolveApprovalDestination({
			env: env("secret-two"),
			config: mcpConfig(),
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		expect(one.ok && two.ok).toBe(true);
		if (one.ok && two.ok) expect(one.record.digest).not.toBe(two.record.digest);
	});

	it("redacts a credential in a server URL path while the digest covers the full URL", async () => {
		const token = `${"gh"}p_${"aB3dE6gH9k".repeat(4)}`;
		const config = mcpConfig(mcpServer({ url: `https://mcp.example.com/hooks/${token}` }));
		const resolved = await resolveApprovalDestination({
			env: env(),
			config,
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		expect(resolved.record.url).toBe("https://mcp.example.com/hooks/[redacted]");
		expect(JSON.stringify(resolved.record)).not.toContain(token);
		const changed = await resolveApprovalDestination({
			env: env(),
			config: mcpConfig(mcpServer({ url: `https://mcp.example.com/hooks/${token}x` })),
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		expect(changed.ok).toBe(true);
		if (changed.ok) expect(changed.record.digest).not.toBe(resolved.record.digest);
	});

	it("redacts a UUID or 32-hex path segment while the digest covers the full address", async () => {
		const uuid = "123e4567-e89b-12d3-a456-426614174000";
		const hex = "0123456789abcdef0123456789abcdef";
		for (const [segment, other] of [
			[uuid, "123e4567-e89b-12d3-a456-426614174001"],
			[hex, "1123456789abcdef0123456789abcdef"],
		] as const) {
			const resolved = await resolveApprovalDestination({
				env: env(),
				config: mcpConfig(mcpServer({ url: `https://mcp.example.com/keys/${segment}/rpc` })),
				toolName: "cloud_mcp_call",
				args: mcpArgs,
			});
			expect(resolved.ok).toBe(true);
			if (!resolved.ok) continue;
			expect(resolved.record.url).toBe("https://mcp.example.com/keys/[redacted]/rpc");
			expect(JSON.stringify(resolved.record)).not.toContain(segment);
			const changed = await resolveApprovalDestination({
				env: env(),
				config: mcpConfig(mcpServer({ url: `https://mcp.example.com/keys/${other}/rpc` })),
				toolName: "cloud_mcp_call",
				args: mcpArgs,
			});
			expect(changed.ok).toBe(true);
			if (changed.ok) expect(changed.record.digest).not.toBe(resolved.record.digest);
		}
	});

	it("records web search's fixed address and reports missing when switched off or the key is absent", async () => {
		const resolved = await resolveApprovalDestination({
			env: env(),
			config: webConfig(),
			toolName: "mcp__magpie_web_search__web_search",
			args: webArgs,
		});
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		expect(resolved.record).toMatchObject({
			v: 1,
			kind: "web_search",
			serverId: null,
			url: "https://magpie.example.com/mcp/magpie/web-search",
			query: false,
		});
		expect(JSON.stringify(resolved.record)).not.toContain("mp-key-1");
		const keyChanged = await resolveApprovalDestination({
			env: env(),
			config: webConfig({ magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key-2" } }),
			toolName: "mcp__magpie_web_search__web_search",
			args: webArgs,
		});
		expect(keyChanged.ok).toBe(true);
		if (keyChanged.ok) expect(keyChanged.record.digest).not.toBe(resolved.record.digest);
		expect(
			await resolveApprovalDestination({
				env: env(),
				config: webConfig({ tools: { web: false } }),
				toolName: "mcp__magpie_web_search__web_search",
				args: webArgs,
			}),
		).toEqual({ ok: false, missing: "web_disabled" });
		expect(
			await resolveApprovalDestination({
				env: env(),
				config: webConfig({ magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "" } }),
				toolName: "mcp__magpie_web_search__web_search",
				args: webArgs,
			}),
		).toEqual({ ok: false, missing: "web_key_missing" });
		expect(
			await resolveApprovalDestination({
				env: env(),
				config: webConfig({ magpieCloud: { baseUrl: "not a url", apiKey: "mp-key-1" } }),
				toolName: "mcp__magpie_web_search__web_search",
				args: webArgs,
			}),
		).toMatchObject({ ok: false, missing: "invalid_url" });
	});

	it("parses stored records and rejects broken ones", () => {
		const good = {
			v: 1,
			kind: "mcp",
			serverId: "s1",
			url: "https://mcp.example.com/rpc",
			query: false,
			digest: "a".repeat(64),
		};
		expect(parseDestinationRecord(JSON.stringify(good))).toEqual(good);
		for (const raw of [
			null,
			"{broken",
			"[]",
			JSON.stringify({ ...good, v: 2 }),
			JSON.stringify({ ...good, kind: "other" }),
			JSON.stringify({ ...good, digest: "" }),
			JSON.stringify({ ...good, query: "no" }),
		]) {
			expect(parseDestinationRecord(raw)).toBeNull();
		}
	});
});
