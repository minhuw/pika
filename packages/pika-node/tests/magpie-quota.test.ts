import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { isMagpieQuotaResult, type MagpieQuotaResult } from "@pika/protocol/protocol";
import { Daemon } from "../src/daemon.ts";
import { ensureDirs } from "../src/paths.ts";
import { connectDaemonPeer, tempHome } from "./support.ts";

interface MockMagpieServer {
	origin: string;
	requests: { path: string; auth?: string }[];
	close: () => Promise<void>;
}

async function startMockMagpie(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<MockMagpieServer> {
	const requests: { path: string; auth?: string }[] = [];
	const server: Server = createServer((req, res) => {
		requests.push({
			path: req.url ?? "/",
			...(typeof req.headers.authorization === "string" ? { auth: req.headers.authorization } : {}),
		});
		handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("failed to bind mock Magpie server");
	return {
		origin: `http://127.0.0.1:${address.port}`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}

describe("magpie.quota daemon RPC & ModelsManager", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	it("advertises magpie-quota in welcome.capabilities and returns magpie_unconfigured when Magpie is not set up", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const daemon = new Daemon({
			paths: home,
			modelsOptions: { env: {} },
		});
		cleanups.push(() => daemon.shutdown());

		const { client, welcome } = connectDaemonPeer(daemon);
		cleanups.push(() => client.close());

		expect(welcome.capabilities).toContain("magpie-quota");

		const err = await client.requestError("magpie.quota", {});
		expect(err.code).toBe("magpie_unconfigured");
		expect(err.message).toMatch(/not configured/i);

		// Regression (Defect #11): initializing ModelRuntime via `agent.models` / `models.status`
		// registers `createMagpieProvider` (whose loopback fallback resolves `127.0.0.1:3425`),
		// yet an unconfigured node MUST still report `magpie.configured === false` and return
		// `magpie_unconfigured` (never `quota_unavailable`).
		const catalog = await client.request<{ providers: Array<{ providerId: string; configured: boolean; models: unknown[] }> }>(
			"agent.models",
			{},
		);
		const magpieCatalog = catalog.providers.find((p) => p.providerId === "magpie");
		expect(magpieCatalog?.configured).toBe(false);

		const errAfterCatalog = await client.requestError("magpie.quota", {});
		expect(errAfterCatalog.code).toBe("magpie_unconfigured");
		expect(errAfterCatalog.message).toMatch(/not configured/i);
	});

	it("returns magpie_unconfigured when a remote non-loopback gateway has no API key and supports env-based credentials", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const remoteNoKeyDaemon = new Daemon({
			paths: home,
			modelsOptions: { env: { MAGPIE_BASE_URL: "https://magpie.example" } },
		});
		cleanups.push(() => remoteNoKeyDaemon.shutdown());
		const peer1 = connectDaemonPeer(remoteNoKeyDaemon);
		cleanups.push(() => peer1.client.close());
		const noKeyErr = await peer1.client.requestError("magpie.quota", {});
		expect(noKeyErr.code).toBe("magpie_unconfigured");
		expect(noKeyErr.message).toMatch(/api key/i);

		const server = await startMockMagpie((req, res) => {
			if (req.url === "/v1/models") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: [{ id: "codex/gpt-5", owned_by: "codex" }] }));
				return;
			}
			if (req.url === "/v1/magpie/quotas") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: [{ provider: "codex", kind: "plan", windows: [{ name: "Daily", remaining: 91 }] }],
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});
		cleanups.push(() => server.close());

		const home2 = tempHome();
		cleanups.push(() => home2.cleanup());
		ensureDirs(home2);
		const envDaemon = new Daemon({
			paths: home2,
			modelsOptions: { env: { MAGPIE_BASE_URL: server.origin, MAGPIE_API_KEY: "env-magpie-key" } },
		});
		cleanups.push(() => envDaemon.shutdown());
		const peer2 = connectDaemonPeer(envDaemon);
		cleanups.push(() => peer2.client.close());
		const res = await peer2.client.request<MagpieQuotaResult>("magpie.quota", {});
		expect(isMagpieQuotaResult(res)).toBe(true);
		expect(res.report.groups[0]?.cards[0]?.windows[0]?.remaining).toBe(91);
		expect(JSON.stringify(res)).not.toContain("env-magpie-key");
	});

	it("resolves credentials + live catalog over mock Magpie HTTP, returns sanitized quota with shared/catalogModelIds, and never leaks secrets", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const secretKey = "magpie-super-secret-api-key-987654";
		const pii = "owner@example.com private-name \x1b[31m";
		const futureReset = new Date(Date.now() + 2 * 3_600_000).toISOString();

		const server = await startMockMagpie((req, res) => {
			if (req.headers.authorization !== `Bearer ${secretKey}`) {
				res.writeHead(401, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: `unauthorized ${pii}` }));
				return;
			}
			if (req.url === "/v1/models") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: [
							{ id: "anthropic/claude-opus-4-6", owned_by: "anthropic", display_name: "Claude Opus 4.6", context_window: 200_000 },
							{ id: "anthropic/claude-sonnet-4-6", owned_by: "anthropic", display_name: "Claude Sonnet 4.6", context_window: 200_000 },
							{ id: "auto/claude-opus-4-6", owned_by: "auto", display_name: "Auto Opus" },
						],
					}),
				);
				return;
			}
			if (req.url === "/v1/magpie/quotas") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: [
							{
								provider: "anthropic",
								kind: "subscription",
								pin: "anthropic/acct-secret-1",
								name: pii,
								user: pii,
								email: "owner@example.com",
								windows: [
									{ name: "5h", remaining: 73.5, resetsAt: futureReset },
									{ name: "Weekly", used: 12.5, credits: true },
									{ name: "Bonus", unlimited: true },
								],
							},
						],
					}),
				);
				return;
			}
			if (req.url === "/v1/magpie/accounts?models=1") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: [
							{
								provider: "anthropic",
								pin: "anthropic/acct-secret-1",
								kind: "account",
								on: true,
								models: ["claude-opus-4-6", "claude-sonnet-4-6"],
								user: pii,
								email: "owner@example.com",
							},
						],
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});
		cleanups.push(() => server.close());

		const daemon = new Daemon({
			paths: home,
			modelsOptions: { env: {} },
		});
		cleanups.push(() => daemon.shutdown());

		const { client } = connectDaemonPeer(daemon);
		cleanups.push(() => client.close());

		const synced = await client.request<{ synced: boolean; modelCount: number }>("models.sync_magpie", {
			apiKey: secretKey,
			baseUrl: `${server.origin}/v1`,
		});
		expect(synced.synced).toBe(true);
		expect(synced.modelCount).toBeGreaterThanOrEqual(2);

		// Includes unknown optional field `futureOpt` to verify tolerant reader per COMPATIBILITY.md.
		// `claude-sonnet-4-6` has no `auto/` group route, so its bare alias proves a direct `anthropic` route.
		const res = await client.request<MagpieQuotaResult>("magpie.quota", {
			selectedModelId: "claude-sonnet-4-6",
			futureOpt: "ignored",
		});
		expect(isMagpieQuotaResult(res)).toBe(true);

		// Zero secret or PII leakage anywhere in the serialized payload.
		const wireJson = JSON.stringify(res);
		expect(wireJson).not.toContain(secretKey);
		expect(wireJson).not.toContain("owner@example.com");
		expect(wireJson).not.toContain("private-name");
		expect(wireJson).not.toContain("acct-secret-1");
		expect(wireJson).not.toContain("\x1b");

		const anthropic = res.report.groups.find((g) => g.provider === "anthropic");
		expect(anthropic).toBeDefined();
		expect(anthropic?.selected).toBe(true);
		expect(anthropic?.shared).toBe(true);
		expect(anthropic?.uncertain).toBeUndefined();
		expect(anthropic?.models).toEqual(["claude-opus-4-6", "claude-sonnet-4-6"]);
		// Both concrete routes and proven short aliases map cleanly; auto/ group route & auto-claimed alias are excluded.
		expect(anthropic?.catalogModelIds).toContain("anthropic/claude-opus-4-6");
		expect(anthropic?.catalogModelIds).toContain("anthropic/claude-sonnet-4-6");
		expect(anthropic?.catalogModelIds).toContain("claude-sonnet-4-6");
		expect(anthropic?.catalogModelIds).not.toContain("auto/claude-opus-4-6");
		expect(anthropic?.catalogModelIds).not.toContain("claude-opus-4-6");
		expect(anthropic?.cards).toHaveLength(1);
		expect(anthropic?.cards[0]?.windows).toEqual([
			{ label: "5 hours", remaining: 73.5, resetsAt: Date.parse(futureReset) },
			{ label: "Weekly", remaining: 87.5, credits: true },
			{ label: "Window 3 · Unlimited", unlimited: true },
		]);

		const unassigned = res.report.groups.find((g) => g.provider === "Unassigned");
		expect(unassigned?.uncertain).toBe(true);
		expect(unassigned?.models).toContain("auto/claude-opus-4-6");

		// Clearing synced Magpie vault transitions cleanly back to magpie_unconfigured.
		await daemon.models.applySyncedMagpie({
			revision: 2,
			configured: false,
			cleared: true,
			baseUrl: null,
			apiKey: null,
		});
		const afterClear = await client.requestError("magpie.quota", {});
		expect(afterClear.code).toBe("magpie_unconfigured");
	});

	it("marks provider-level fallback readings as uncertain when account membership lookup is unavailable", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const server = await startMockMagpie((req, res) => {
			if (req.url === "/v1/models") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: [{ id: "codex/gpt-5", owned_by: "codex" }],
					}),
				);
				return;
			}
			if (req.url === "/v1/magpie/quotas") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: [
							{
								provider: "codex",
								kind: "subscription",
								pin: "codex/acct-1",
								windows: [{ name: "5h", remaining: 62 }],
							},
						],
					}),
				);
				return;
			}
			// Simulate older gateway without `/v1/magpie/accounts`.
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "not found" }));
		});
		cleanups.push(() => server.close());

		const daemon = new Daemon({
			paths: home,
			modelsOptions: { env: {} },
		});
		cleanups.push(() => daemon.shutdown());

		await daemon.models.applySyncedMagpie({
			revision: 1,
			configured: true,
			cleared: false,
			baseUrl: server.origin,
			apiKey: "test-key",
		});

		const { client } = connectDaemonPeer(daemon);
		cleanups.push(() => client.close());

		const res = await client.request<MagpieQuotaResult>("magpie.quota", {});
		expect(isMagpieQuotaResult(res)).toBe(true);
		expect(res.report.groups).toHaveLength(1);
		expect(res.report.groups[0]).toMatchObject({
			provider: "codex",
			uncertain: true,
			cards: [{ windows: [{ label: "5 hours", remaining: 62 }] }],
		});
		expect(res.report.groups[0]?.shared).toBeUndefined();
	});

	it("returns structured quota_unavailable on gateway errors and aborts cleanly on timeout without leaking secrets", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const secretKey = "sk-must-never-leak-on-error";
		let mode: "error" | "stall" = "error";
		const server = await startMockMagpie((req, res) => {
			if (req.url === "/v1/models") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: [{ id: "codex/gpt-5", owned_by: "codex" }] }));
				return;
			}
			if (mode === "error") {
				res.writeHead(502, { "Content-Type": "text/plain" });
				res.end(`upstream failed with ${secretKey} and owner@example.com`);
				return;
			}
			// Stall indefinitely until aborted.
		});
		cleanups.push(() => server.close());

		const daemon = new Daemon({
			paths: home,
			modelsOptions: { env: {}, quotaTimeoutMs: 150 },
		});
		cleanups.push(() => daemon.shutdown());

		await daemon.models.syncMagpie({ apiKey: secretKey, baseUrl: server.origin });

		const { client } = connectDaemonPeer(daemon);
		cleanups.push(() => client.close());

		const httpErr = await client.requestError("magpie.quota", {});
		expect(httpErr.code).toBe("quota_unavailable");
		expect(httpErr.message).toContain("HTTP 502");
		expect(httpErr.message).not.toContain(secretKey);
		expect(httpErr.message).not.toContain("owner@example.com");

		mode = "stall";
		const startedAt = Date.now();
		const timeoutErr = await client.requestError("magpie.quota", {});
		expect(timeoutErr.code).toBe("quota_unavailable");
		expect(timeoutErr.message).toMatch(/timed out/i);
		expect(Date.now() - startedAt).toBeLessThan(3_000);
	});
});
