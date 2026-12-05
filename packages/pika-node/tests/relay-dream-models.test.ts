/**
 * Tests for RFC-004 Phase 2 Relay v2 multiplexing, Dream scheduler, and cancelable Models auth bridge:
 * - `100+` (160) session `session.upsert` `<= 64 KiB` batching
 * - Restart-safe `(sessionId, messageId)` dedupe log (ACK strictly AFTER durable receipt commit)
 * - Hibernated session wakeups on BOTH 1:1 `toSessionId` and room `@mentions`, plus archived/unpinned room suppression
 * - `DreamScheduler` per-project idle timer & immediate cancellation on interactive/Relay wakeup
 * - `ModelsManager`: `models.login_cancel` (`AbortSignal` + `models.login_prompt_cancel`), prompt timeout,
 *   and `models.sync_magpie` writing `0600` `$PIKA_NODE_HOME/agent/auth.json` without leaking secrets
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAgentModelProviderCatalog, isAgentModelsResult, utf8Length, type NodeEvent } from "@pika/protocol/protocol";
import type { CatalogAgentRecord } from "../src/agent.ts";
import { DreamScheduler } from "../src/dream.ts";
import { ModelsManager, type ModelsPeer, type ModelsRuntimeLike } from "../src/models.ts";
import { ensureDirs } from "../src/paths.ts";
import {
	batchSessionUpserts,
	MAX_RELAY_UPSERT_BATCH_BYTES,
	RelayV2Client,
	toRelayCatalogEntries,
	type RelayIncomingMessage,
} from "../src/relay.ts";
import { tempHome, tempWorkspace, until } from "./support.ts";

const cleanups: (() => void)[] = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

function makeCatalog(count: number, cwd: string): CatalogAgentRecord[] {
	const now = Date.now();
	return Array.from({ length: count }, (_, idx) => ({
		agentId: `ag-${idx}`,
		sessionId: `sess_${String(idx).padStart(4, "0")}_${"x".repeat(48)}`,
		rootSessionId: `sess_${String(idx).padStart(4, "0")}`,
		cwd: `${cwd}/project-${idx}/${"segment-".repeat(25)}`,
		realCwd: cwd,
		name: `Session #${idx} ${"details ".repeat(30)}`,
		archived: idx % 10 === 0,
		pinned: idx % 20 === 0,
		generation: 1,
		leafId: null,
		createdAt: now,
		updatedAt: now,
		runState: "hibernated" as const,
	}));
}

describe("RelayV2Client batching, wakeup, and restart-safe dedupe", () => {
	it("batches 160+ catalog sessions into <= 64 KiB session.upsert frames and respects archive/pin room wakeups", () => {
		const ws = tempWorkspace();
		cleanups.push(() => ws.cleanup());

		const catalog = makeCatalog(160, ws.dir);
		const entries = toRelayCatalogEntries(catalog);
		expect(entries.length).toBe(160);
		// idx 0: archived=true, pinned=true -> subscribeRoomWakeups=true
		expect(entries[0]!.subscribeRoomWakeups).toBe(true);
		// idx 10: archived=true, pinned=false -> subscribeRoomWakeups=false
		expect(entries[10]!.subscribeRoomWakeups).toBe(false);
		// idx 1: archived=false, pinned=false -> subscribeRoomWakeups=true
		expect(entries[1]!.subscribeRoomWakeups).toBe(true);

		const batches = batchSessionUpserts(entries, MAX_RELAY_UPSERT_BATCH_BYTES);
		expect(batches.length).toBeGreaterThan(1);
		let total = 0;
		for (const batch of batches) {
			expect(utf8Length(JSON.stringify(batch))).toBeLessThanOrEqual(MAX_RELAY_UPSERT_BATCH_BYTES);
			total += batch.sessions.length;
		}
		expect(total).toBe(160);
	});

	it("wakes on 1:1 & @mentions, persists (sessionId, messageId) before ack, and never double-runs across restarts", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-active",
				rootSessionId: "sess-active",
				cwd: ws.dir,
				realCwd: ws.dir,
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
			{
				agentId: "a2",
				sessionId: "sess-archived",
				rootSessionId: "sess-archived",
				cwd: ws.dir,
				realCwd: ws.dir,
				archived: true,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];

		const delivered: RelayIncomingMessage[] = [];
		let failNext = false;

		const makeClient = () => {
			const sent: Record<string, unknown>[] = [];
			const client = new RelayV2Client({
				paths: home,
				getServer: () => undefined,
				getCatalog: () => catalog,
				deliverMessage: async (msg) => {
					if (failNext) {
						failNext = false;
						throw new Error("simulated transient failure");
					}
					delivered.push(msg);
				},
			});
			client.sendRaw = (frame: Record<string, unknown>) => {
				sent.push(frame);
				return true;
			};
			return { client, sent };
		};

		const first = makeClient();

		// 1. Delivery failure must NOT commit dedupe or send `ack`
		failNext = true;
		await first.client.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-1", text: "hi 1:1" });
		expect(first.sent).toEqual([]);
		expect(first.client.dedupe.has("sess-active", "m-1")).toBe(false);

		// 2. Retry succeeds -> delivers, commits dedupe to disk, THEN sends `ack`
		await first.client.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-1", text: "hi 1:1" });
		expect(delivered.length).toBe(1);
		expect(first.client.dedupe.has("sess-active", "m-1")).toBe(true);
		expect(first.sent).toEqual([{ type: "ack", sessionId: "sess-active", messageId: "m-1" }]);

		// 3. Room @mention wakes hibernated active session
		await first.client.handleIncomingFrame({
			type: "message",
			toSessionId: "sess-active",
			messageId: "m-2",
			room: "#ops",
			mention: true,
			text: "@sess-active check",
		});
		expect(delivered.length).toBe(2);
		expect(first.sent.at(-1)).toEqual({ type: "ack", sessionId: "sess-active", messageId: "m-2" });

		// 4. Archived unpinned session ignores room wakeup (does NOT wake or deliver)
		await first.client.handleIncomingFrame({
			type: "message",
			toSessionId: "sess-archived",
			messageId: "m-3",
			room: "#ops",
			mention: true,
			text: "@sess-archived ping",
		});
		expect(delivered.length).toBe(2);

		// 5. Simulated daemon restart: new RelayV2Client loads persisted dedupe log and re-ACKs m-1 WITHOUT double-running!
		const restarted = makeClient();
		expect(existsSync(home.relayDedupe)).toBe(true);
		await restarted.client.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-1", text: "hi 1:1" });
		expect(delivered.length).toBe(2);
		expect(restarted.sent).toEqual([{ type: "ack", sessionId: "sess-active", messageId: "m-1" }]);
	});
});

describe("DreamScheduler", () => {
	it("arms per-project timer on settle and immediately cancels in-flight dream on session wake", async () => {
		const ws = tempWorkspace();
		cleanups.push(() => ws.cleanup());

		let dreamStarted = false;
		let dreamAborted = false;
		let resolveDream!: () => void;

		const scheduler = new DreamScheduler({
			idleMs: () => 25,
			runDream: async (_cwd, signal) => {
				dreamStarted = true;
				await new Promise<void>((resolve) => {
					resolveDream = resolve;
					signal.addEventListener(
						"abort",
						() => {
							dreamAborted = true;
							resolve();
						},
						{ once: true },
					);
				});
			},
		});

		scheduler.onRunSettled(ws.dir);
		expect(scheduler.isScheduled(ws.dir)).toBe(true);
		await until(() => dreamStarted, 2_000, "dream started");
		expect(scheduler.isRunning(ws.dir)).toBe(true);

		// Interactive or Relay session wakes on cwd -> MUST cancel in-flight dream immediately!
		const cancelled = scheduler.onSessionWake(ws.dir);
		expect(cancelled).toBe(true);
		expect(dreamAborted).toBe(true);
		resolveDream();
		await scheduler.dispose();
	});
});

describe("ModelsManager", () => {
	it("cancels an in-flight login via models.login_cancel (AbortSignal + login_prompt_cancel + cancelled event) and syncs magpie to 0600 auth.json", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		let loginSignalAborted = false;
		const fakeRuntime: ModelsRuntimeLike = {
			getProviders: () => [{ id: "anthropic", name: "Anthropic", auth: { apiKey: {} } }],
			listCredentials: async () => [],
			login: async (_providerId, _type, interaction) => {
				interaction.notify({ type: "progress", message: "Starting login..." });
				interaction.signal?.addEventListener("abort", () => {
					loginSignalAborted = true;
				});
				await interaction.prompt({ type: "secret", message: "Enter API key" });
				return { type: "api_key", key: "never-reached" };
			},
			logout: vi.fn(async () => {}),
		};

		const events: NodeEvent[] = [];
		const peer: ModelsPeer = {
			name: "admin-peer",
			closed: false,
			send(msg) {
				events.push(msg);
			},
		};

		const models = new ModelsManager({ paths: home, promptTimeoutMs: 10_000, runtimeFactory: async () => fakeRuntime });
		const started = await models.loginStart(peer, { providerId: "anthropic", authType: "api_key" });

		await until(() => events.some((e) => e.type === "models.login_prompt"), 2_000, "login prompt");
		const promptEvt = events.find((e) => e.type === "models.login_prompt") as Extract<NodeEvent, { type: "models.login_prompt" }>;
		expect(promptEvt.loginId).toBe(started.loginId);

		// Cancel login -> aborts signal, emits login_prompt_cancel and login_event { type: "cancelled" }
		models.loginCancel(peer, started.loginId);
		await until(() => events.some((e) => e.type === "models.login_event" && e.event.type === "cancelled"), 2_000, "cancelled event");
		expect(loginSignalAborted).toBe(true);
		expect(events.some((e) => e.type === "models.login_prompt_cancel" && e.promptId === promptEvt.promptId)).toBe(true);

		// `models.sync_magpie` writes freshly provided creds to 0600 `$PIKA_NODE_HOME/agent/auth.json`
		const synced = await models.syncMagpie({ apiKey: "magpie-secret-fresh", baseUrl: "https://magpie.example/" });
		expect(synced).toEqual({
			providerId: "magpie",
			synced: true,
			modelCount: 0,
			effectiveBaseUrl: "https://magpie.example",
		});
		expect(statSync(home.agentAuth).mode & 0o777).toBe(0o600);
		const stored = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, { key: string; env?: Record<string, string> }>;
		expect(stored.magpie?.key).toBe("magpie-secret-fresh");
		expect(stored.magpie?.env?.MAGPIE_BASE_URL).toBe("https://magpie.example");

		// `models.status` never reads or leaks secrets back out
		const status = await models.status();
		expect(JSON.stringify(status)).not.toContain("magpie-secret-fresh");
		await models.dispose();
	});

	it("returns contextWindow in status() and a sorted, credential-free read-only catalog() for agent.models", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const fakeRuntime: ModelsRuntimeLike = {
			getProviders: () => [
				{
					id: "xai",
					name: "xAI",
					auth: { apiKey: {} },
					getModels: () => [{ id: "grok-3", name: "Grok 3", reasoning: true, contextWindow: 131_072 }],
				},
				{
					id: "openai",
					name: "OpenAI",
					auth: { apiKey: {}, oauth: {} },
					getModels: () => [
						{ id: "gpt-4.1", name: "GPT-4.1", reasoning: false, contextWindow: 1_047_576 },
						{ id: "bad-zero-ctx", name: "Zero Ctx", contextWindow: 0 },
					],
				},
				{
					id: "anthropic",
					name: "Anthropic",
					auth: { apiKey: {}, oauth: {} },
					getModels: () => [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 }],
				},
				{
					id: "google",
					name: "Google",
					auth: { apiKey: {} },
					getModels: () => [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", reasoning: true, contextWindow: 1_000_000 }],
				},
			],
			listCredentials: async () => [
				{ providerId: "openai", type: "oauth" },
				{ providerId: "anthropic", type: "api_key" },
			],
			login: async () => ({ type: "api_key", key: "unused" }),
			logout: vi.fn(async () => {}),
		};

		const models = new ModelsManager({ paths: home, runtimeFactory: async () => fakeRuntime });
		await models.syncMagpie({ apiKey: "secret-should-never-appear-in-catalog" });

		// status() includes contextWindow when > 0 and omits <= 0
		const status = await models.status();
		const openaiStatus = status.providers.find((p) => p.providerId === "openai");
		expect(openaiStatus?.models).toEqual([
			{ id: "gpt-4.1", name: "GPT-4.1", reasoning: false, contextWindow: 1_047_576 },
			{ id: "bad-zero-ctx", name: "Zero Ctx" },
		]);

		// catalog() sorts configured providers first (alphabetical within each group) and exposes NO auth metadata or secrets
		const catalog = await models.catalog();
		expect(isAgentModelsResult(catalog)).toBe(true);
		expect(catalog.providers.map((p) => [p.providerId, p.configured])).toEqual([
			["anthropic", true],
			["openai", true],
			["google", false],
			["xai", false],
		]);
		for (const provider of catalog.providers) {
			expect(isAgentModelProviderCatalog(provider)).toBe(true);
			expect(Object.keys(provider).sort()).toEqual(["configured", "models", "name", "providerId"]);
		}
		expect(catalog.providers[0]?.models).toEqual([
			{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 },
		]);
		expect(JSON.stringify(catalog)).not.toContain("secret-should-never-appear-in-catalog");
		expect(JSON.stringify(catalog)).not.toContain("authTypes");
		expect(JSON.stringify(catalog)).not.toContain("activeType");

		await models.dispose();
	});

	it("applies synced Magpie vault payloads, discovers models, prioritizes Magpie in catalog, and clears cleanly", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		let magpieConfigured = false;
		let magpieModels: { id: string; name?: string; reasoning?: boolean; contextWindow?: number }[] = [];
		let refreshCalls = 0;

		const makeRuntime = (): ModelsRuntimeLike => ({
			getProviders: () => [
				{ id: "anthropic", name: "Anthropic", auth: { apiKey: {} } },
				{ id: "magpie", name: "Magpie", auth: { apiKey: {} } },
			],
			getModels: (providerId) => (providerId === "magpie" ? magpieModels : []),
			refresh: async (opts) => {
				if (opts?.providers?.includes("magpie")) {
					refreshCalls += 1;
					const authRaw = existsSync(home.agentAuth) ? JSON.parse(readFileSync(home.agentAuth, "utf8")) : {};
					magpieConfigured = Boolean(authRaw?.magpie);
					magpieModels = magpieConfigured
						? [
								{ id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 },
								{ id: "openai/gpt-5", name: "GPT-5", reasoning: true, contextWindow: 400_000 },
							]
						: [];
				}
				return { errors: new Map() };
			},
			listCredentials: async () => [
				{ providerId: "anthropic", type: "api_key" as const },
				...(magpieConfigured ? [{ providerId: "magpie", type: "api_key" as const }] : []),
			],
			login: async () => ({ type: "api_key", key: "unused" }),
			logout: vi.fn(async () => {}),
		});

		const models = new ModelsManager({ paths: home, runtimeFactory: async () => makeRuntime() });

		// 1. Apply remote Magpie payload (revision 3)
		const applied = await models.applySyncedMagpie({
			revision: 3,
			configured: true,
			cleared: false,
			baseUrl: "https://magpie.example.com/v1/",
			apiKey: "mgp_live_secret_token",
			updatedAt: Date.now(),
		});
		expect(applied).toEqual({
			providerId: "magpie",
			synced: true,
			revision: 3,
			modelCount: 2,
			effectiveBaseUrl: "https://magpie.example.com",
		});
		expect(refreshCalls).toBe(1);
		expect(statSync(home.agentAuth).mode & 0o777).toBe(0o600);
		const authJson = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, { key?: string; env?: Record<string, string> }>;
		expect(authJson.magpie?.key).toBe("mgp_live_secret_token");
		expect(authJson.magpie?.env?.MAGPIE_BASE_URL).toBe("https://magpie.example.com");

		// Stored sync state records revision + count without leaking API key
		const syncState = models.readStoredMagpieSyncState();
		expect(syncState?.revision).toBe(3);
		expect(syncState?.modelCount).toBe(2);
		expect(readFileSync(home.magpieSyncState, "utf8")).not.toContain("mgp_live_secret_token");

		// Catalog sorts configured Magpie FIRST ahead of Anthropic and includes discovered models
		const catalog = await models.catalog();
		expect(catalog.providers.map((p) => p.providerId)).toEqual(["magpie", "anthropic"]);
		expect(catalog.providers[0]?.configured).toBe(true);
		expect(catalog.providers[0]?.models.map((m) => m.id)).toEqual(["anthropic/claude-sonnet-4-5", "openai/gpt-5"]);
		expect(JSON.stringify(catalog)).not.toContain("mgp_live_secret_token");

		// 2. Apply loopback URL without explicit API key -> injects loopback placeholder key "magpie-pi"
		const loopback = await models.applySyncedMagpie({
			revision: 4,
			configured: true,
			cleared: false,
			baseUrl: "http://127.0.0.1:3425",
			apiKey: null,
		});
		expect(loopback.revision).toBe(4);
		expect(loopback.effectiveBaseUrl).toBe("http://127.0.0.1:3425");
		const loopbackAuth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, { key?: string; env?: Record<string, string> }>;
		expect(loopbackAuth.magpie?.key).toBe("magpie-pi");
		expect(loopbackAuth.magpie?.env?.MAGPIE_BASE_URL).toBe("http://127.0.0.1:3425");

		// 3. Apply cleared payload -> removes magpie entry from auth.json
		const cleared = await models.applySyncedMagpie({
			revision: 5,
			configured: false,
			cleared: true,
			baseUrl: null,
			apiKey: null,
		});
		expect(cleared.revision).toBe(5);
		expect(cleared.modelCount).toBe(0);
		const afterClear = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, unknown>;
		expect(afterClear.magpie).toBeUndefined();

		await models.dispose();
	});
});
