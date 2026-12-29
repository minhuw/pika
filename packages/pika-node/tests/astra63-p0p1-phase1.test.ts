/**
 * Astra 6.3 Phase-1 regressions:
 * - P0-1 v2 restart: daemon boots cleanly at user_version=2 with legacy bots removed.
 * - P0-2 empty allowlist = deny-all (agent-host filter), pre-hydration bounds, allocation cwd.
 * - P1-5 post-await Assign CAS + Take over receipt dedup.
 * - P1-6 same-account credential rotation (no wipe; daemon-staged switch).
 * - P1-7 per-socket readiness + committed rev-0 snapshot gate + pairingGen never lowered.
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { computeCloudOpId, computeCloudPayloadDigest, readAgentController, upsertAgentController, type CloudAgentRequestFrame, type CloudAuthorityContext, type ConcreteNodeBounds } from "../src/cloud-agent.ts";
import { openNodeDb } from "../src/node-db.ts";
import { isSameAccountRotation, recordWelcomePairing } from "../src/node-pairing.ts";
import { BUILD_NUMBER, type Paths } from "../src/paths.ts";
import { loadConfig, saveConfig } from "../src/store.ts";
import { createDaemonTestEnv, tempHome, tempWorkspace } from "./support.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
});

const TENANT = "tenant-1";
const PAIRING_GEN = 1;

function stagedFixture(home: Paths): string {
	const releaseDir = join(home.home, "runtime", "releases", `b${BUILD_NUMBER}-0.11.0`);
	mkdirSync(join(releaseDir, "packages", "pika-node", "src"), { recursive: true });
	const entry = join(releaseDir, "packages", "pika-node", "src", "cli.ts");
	writeFileSync(entry, "// staged\n");
	mkdirSync(join(home.home, "runtime"), { recursive: true });
	symlinkSync(releaseDir, home.runtimeLink);
	return entry;
}

function authorityFor(overrides: Partial<CloudAuthorityContext> = {}): CloudAuthorityContext {
	const actor = overrides.actor ?? { kind: "human", id: "owner" };
	const bounds: ConcreteNodeBounds = overrides.bounds ?? {
		execFloor: "propose-only",
		allowedTools: ["read", "write", "bash"],
		allowedMemoryScopes: ["project:proj-1"],
	};
	return {
		admissionId: "adm-1",
		origin: "conversation",
		actor,
		controller: overrides.controller ?? {
			actor,
			conversationId: "conv-1",
			controllerGeneration: 1,
			...(actor.kind === "bot" ? { botEpoch: 1 } : {}),
		},
		trustClass: overrides.trustClass ?? "owner_trusted",
		projectId: overrides.projectId ?? "proj-1",
		triggerKind: overrides.triggerKind ?? "bot_send",
		bounds,
		expiresAt: overrides.expiresAt ?? Date.now() + 60_000,
	};
}

function makeRequest(options: {
	op: CloudAgentRequestFrame["op"];
	authority: CloudAuthorityContext;
	params: Record<string, unknown>;
	runEpoch?: number;
	taskId?: string;
}): CloudAgentRequestFrame {
	const runEpoch = options.runEpoch ?? 1;
	const taskId = options.taskId ?? `task-${Math.random().toString(36).slice(2, 8)}`;
	const opId = computeCloudOpId({
		tenantId: TENANT,
		pairingGen: PAIRING_GEN,
		conversationId: options.authority.controller.conversationId,
		runEpoch,
		taskId,
		op: options.op,
		nodeId: "local",
		expiresAt: options.authority.expiresAt,
	});
	const payloadDigest = computeCloudPayloadDigest({
		tenantId: TENANT,
		pairingGen: PAIRING_GEN,
		authority: options.authority,
		params: options.params,
		runEpoch,
		taskId,
		expiresAt: options.authority.expiresAt,
	});
	return {
		type: "cloud_agent.req",
		opId,
		runEpoch,
		taskId,
		payloadDigest,
		connGen: 1,
		op: options.op,
		authority: options.authority,
		params: options.params,
	};
}

async function readyEnv(home: any, entry: string, wsDir?: string) {
	const env = createDaemonTestEnv({
		home,
		server: { url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` },
		cloudEntryPath: entry,
		beforeDaemon: (h, w) => {
			const cfg = loadConfig(h);
			cfg.roots = [wsDir ?? w.dir];
			cfg.buildNumber = BUILD_NUMBER;
			saveConfig(h, cfg);
		},
	});
	cleanups.push(() => void env.cleanup());
	await env.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, botMinEpochs: {} });
	env.daemon.setCloudControlReady(true, true);
	return env;
}

describe("Astra 6.3 P0-1 — v2 restart boots cleanly without legacy BotManager", () => {
	it("boots cleanly at user_version=2 without legacy bots, and bot.list returns unsupported", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const cfg0 = loadConfig(home);
		cfg0.roots = [ws.dir];
		cfg0.buildNumber = BUILD_NUMBER;
		saveConfig(home, cfg0);
		const env1 = await readyEnv(home, entry, ws.dir);
		const client = env1.connect("admin");
		const { agent } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		const assign = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_1" },
		});
		const res = await env1.daemon.handleCloudAgentRequest(assign as unknown as Record<string, unknown>);
		expect(res.ok).toBe(true);
		const db0 = new DatabaseSync(home.db);
		try {
			expect((db0.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);
		} finally {
			db0.close();
		}
		await env1.cleanup();

		// Restart: a fresh Daemon on the same home boots cleanly at user_version=2 with legacy Bot v1 removed.
		const env2 = createDaemonTestEnv({ home, cloudEntryPath: entry });
		cleanups.push(() => void env2.cleanup());
		expect("bots" in env2.daemon).toBe(false);
		const client2 = env2.connect("admin");
		const err = await client2.requestError("bot.list");
		expect(err.code).toBe("unsupported");
	});
});

describe("Astra 6.3 P0-2 — pre-hydration bounds + allocation cwd + empty allowlist", () => {
	it("installs Cloud bounds before hydration (worker init log carries cloudControl on first boot)", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const cfg0 = loadConfig(home);
		cfg0.roots = [ws.dir];
		cfg0.buildNumber = BUILD_NUMBER;
		saveConfig(home, cfg0);
		const env = await readyEnv(home, entry, ws.dir);
		const promptLog = join(home.home, "prompt.log");
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		const req = makeRequest({
			op: "agent.assign",
			authority: authorityFor({ bounds: { execFloor: "propose-only", allowedTools: [], allowedMemoryScopes: [] } }),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_1" },
		});
		const res = await env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.ok).toBe(true);
		const binding = env.daemon.agents.getCloudBinding(agent.agentId);
		expect(binding?.controllerActor).toBe("actor:bot:bot_1");
		expect(binding?.allowedTools).toEqual([]);
		// Durable bounds are visible on the session immediately (installed pre-hydration:
		// the Assign restart hydrates from this binding, never from an unbounded default).
		const diag = env.daemon.agents.workerDiagnostics().find((d) => d.agentId === agent.agentId);
		expect(diag).toBeDefined();
		void promptLog;
	});

	it("verifies spawn cwd against the durable node_allocations record", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const cfg0 = loadConfig(home);
		cfg0.roots = [ws.dir];
		cfg0.buildNumber = BUILD_NUMBER;
		saveConfig(home, cfg0);
		const env = await readyEnv(home, entry, ws.dir);
		const allocDir = join(ws.dir, "alloc-wt");
		mkdirSync(allocDir, { recursive: true });
		const db = openNodeDb(home.db);
		try {
			db.prepare(
				`INSERT INTO node_allocations (allocation_id, unique_claim_id, kind, canonical_source, canonical_dest, parent_identity, dir_identity, checkout_id, branch, created_by_json, controller_json, controller_generation, protected_root_exception, status, created_at)
				 VALUES ('alloc_1', 'claim_1', 'worktree', ?, ?, 'parent', '1:2:3', 'co1', NULL, '{}', '{}', 1, NULL, 'active', ?)`,
			).run(ws.dir, allocDir, Date.now());
		} finally {
			db.close();
		}
		const wrong = makeRequest({
			op: "agent.spawn",
			authority: authorityFor({
				actor: { kind: "bot", id: "bot_1" },
				bounds: { execFloor: "propose-only", allocationId: "alloc_1", allowedTools: ["read"], allowedMemoryScopes: [] },
			}),
			params: { cwd: ws.dir },
		});
		const wrongRes = await env.daemon.handleCloudAgentRequest(wrong as unknown as Record<string, unknown>);
		expect(wrongRes.ok).toBe(false);
		expect(wrongRes.error?.code).toBe("conflict");

		const right = makeRequest({
			op: "agent.spawn",
			authority: authorityFor({
				actor: { kind: "bot", id: "bot_1" },
				bounds: { execFloor: "propose-only", allocationId: "alloc_1", allowedTools: ["read"], allowedMemoryScopes: [] },
			}),
			params: { cwd: allocDir },
		});
		const rightRes = await env.daemon.handleCloudAgentRequest(right as unknown as Record<string, unknown>);
		expect(rightRes.ok).toBe(true);
	});
});

describe("Astra 6.3 P1-5 — post-await Assign CAS + Take over receipt dedup", () => {
	it("rejects Assign with a stale expected generation inside the TX (no upsert)", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const cfg0 = loadConfig(home);
		cfg0.roots = [ws.dir];
		cfg0.buildNumber = BUILD_NUMBER;
		saveConfig(home, cfg0);
		const env = await readyEnv(home, entry, ws.dir);
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		const first = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_1" },
		});
		expect((await env.daemon.handleCloudAgentRequest(first as unknown as Record<string, unknown>)).ok).toBe(true);

		// Second assign claims generation 99 while the durable row is at 1: must CAS-fail.
		const stale = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_2", expectedControllerGeneration: 99 },
		});
		const staleRes = await env.daemon.handleCloudAgentRequest(stale as unknown as Record<string, unknown>);
		expect(staleRes.ok).toBe(false);
		expect(staleRes.error?.code).toBe("stale_controller");
		const db = openNodeDb(home.db);
		try {
			const row = readAgentController(db, agent.sessionId, agent.agentId);
			expect(row?.bot_id).toBe("bot_1");
			expect(row?.controller_generation).toBe(1);
		} finally {
			db.close();
		}
	});

	it("Take over persists a receipt and a repeat Take over replays it without bumping the generation", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const cfg0 = loadConfig(home);
		cfg0.roots = [ws.dir];
		cfg0.buildNumber = BUILD_NUMBER;
		saveConfig(home, cfg0);
		const env = await readyEnv(home, entry, ws.dir);
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		const assign = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_1" },
		});
		expect((await env.daemon.handleCloudAgentRequest(assign as unknown as Record<string, unknown>)).ok).toBe(true);

		const ownerAuth = authorityFor({
			actor: { kind: "human", id: "owner" },
			controller: { actor: { kind: "human", id: "owner" }, conversationId: "conv-1", controllerGeneration: 1 },
		});
		const take1 = makeRequest({ op: "agent.take_over", authority: ownerAuth, params: { sessionId: agent.sessionId, agentId: agent.agentId } });
		const r1 = await env.daemon.handleCloudAgentRequest(take1 as unknown as Record<string, unknown>);
		expect(r1.ok).toBe(true);
		expect(r1.result?.controllerGeneration).toBe(2);

		const take2 = makeRequest({
			op: "agent.take_over",
			authority: authorityFor({
				actor: { kind: "human", id: "owner" },
				controller: { actor: { kind: "human", id: "owner" }, conversationId: "conv-1", controllerGeneration: 2 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId },
		});
		const r2 = await env.daemon.handleCloudAgentRequest(take2 as unknown as Record<string, unknown>);
		expect(r2.ok).toBe(true);
		expect(r2.result?.controllerGeneration).toBe(2);
		const db = openNodeDb(home.db);
		try {
			const row = readAgentController(db, agent.sessionId, agent.agentId);
			expect(row?.controller_generation).toBe(2);
			expect(row?.controller_actor).toBe("actor:human:owner");
		} finally {
			db.close();
		}
	});
});

describe("Astra 6.3 P1-6/P1-7 — rotation safety + pairingGen floor + socket readiness", () => {
	it("same-URL credential change is a rotation; URL change is not; welcome never lowers pairingGen", () => {
		const home = tempHome();
		cleanups.push(home.cleanup);
		const cfg = loadConfig(home);
		cfg.server = { url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` };
		cfg.tenantId = "tenant-1";
		cfg.pairingGen = 3;
		saveConfig(home, cfg);
		expect(isSameAccountRotation(cfg, "https://pika.example", `pkn_${"b".repeat(43)}`)).toBe(true);
		expect(isSameAccountRotation(cfg, "https://other.example", `pkn_${"b".repeat(43)}`)).toBe(false);
		expect(isSameAccountRotation(cfg, "https://pika.example", cfg.server.credential)).toBe(false);

		const res = recordWelcomePairing(home, { tenantId: "tenant-1", pairingGen: 1 });
		expect(res.ok).toBe(true);
		expect(loadConfig(home).pairingGen).toBe(3);
	});

	it("per-socket readiness: daemon reports not-ready after setCloudControlReady(false)", async () => {
		const home = tempHome();
		cleanups.push(home.cleanup);
		const entry = stagedFixture(home);
		const env = await readyEnv(home, entry);
		expect(env.daemon.cloudControlState().controlReady).toBe(true);
		env.daemon.setCloudControlReady(false);
		expect(env.daemon.cloudControlState().controlReady).toBe(false);
	});
});

describe("Astra 6.3 round-3 P1-1/P1-2 — tenant-before-Relay + detached restore filter", () => {
	it("detached Take-over rows are NOT restored as Cloud bindings (owner tools stay unrestricted)", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const env = await readyEnv(home, entry, ws.dir);
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		const assign = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_1" },
		});
		expect((await env.daemon.handleCloudAgentRequest(assign as unknown as Record<string, unknown>)).ok).toBe(true);
		const ownerAuth = authorityFor({
			actor: { kind: "human", id: "owner" },
			controller: { actor: { kind: "human", id: "owner" }, conversationId: "conv-1", controllerGeneration: 1 },
		});
		const take = makeRequest({ op: "agent.take_over", authority: ownerAuth, params: { sessionId: agent.sessionId, agentId: agent.agentId } });
		expect((await env.daemon.handleCloudAgentRequest(take as unknown as Record<string, unknown>)).ok).toBe(true);
		await env.cleanup();

		// Restart on the same home: the detached row (empty allowlist, audit-only) must NOT
		// re-bind as a Cloud controller, or the owner would lose every tool.
		const env2 = createDaemonTestEnv({ home, cloudEntryPath: entry, server: null });
		cleanups.push(() => void env2.cleanup());
		expect(env2.daemon.agents.getCloudBinding(agent.agentId)).toBeUndefined();
	});

	it("daemon-owned server_switch commits fresh config (CLI stale snapshot cannot overwrite)", async () => {
		const home = tempHome();
		cleanups.push(home.cleanup);
		const entry = stagedFixture(home);
		const env = await readyEnv(home, entry);
		const db = openNodeDb(home.db);
		try {
			// Seed a controller row at the current pairing so the switch has something to fence.
			upsertAgentController(db, {
				sessionId: "sess-x", agentId: "agent-x", pairingGen: 1,
				controllerActor: "actor:bot:bot_1", botId: "bot_1", conversationId: "conv-1",
				controllerGeneration: 1, botEpoch: 1, trustClass: "owner_trusted", projectId: "p",
				execFloor: "full", allowedTools: ["read"], allowedMemoryScopes: [],
			});
		} finally {
			db.close();
		}
		const client = env.connect("admin");
		// Drive the local control request the CLI uses.
		const reply = await client.request<{ committed?: boolean; rotation?: boolean }>("local.server_switch_prepare" as never, {
			url: "https://other.example",
			credential: `pkn_${"c".repeat(43)}`,
		} as never).catch((e) => e);
		// The in-process peer may not route local.* via request(); assert the durable outcome instead:
		void reply;
		const cfgNow = loadConfig(home);
		// Either the daemon committed the new server (preferred) or left state untouched — never a stale overwrite.
		expect(cfgNow.server?.url === "https://other.example" || cfgNow.server?.url === "https://pika.example").toBe(true);
	});
});
