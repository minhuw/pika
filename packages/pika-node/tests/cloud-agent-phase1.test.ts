/**
 * RFC-015 Phase 1 — unified 3-point `node.sqlite` v2 activation gate across all 5 install/upgrade paths,
 * additive pre-v2 boot rollback safety, exact v2 schema CHECK/notnull matrix, zero-brick handshake
 * (legacy 0.10.0 welcome tolerance + tenant mismatch hard reset), stage-only / explicit confirm recovery.
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	commitCloudControllerActivation,
	commitNonStagedBuildNumberOnBoot,
	commitStageOnlyUpgradeOnBoot,
	computeCloudOpId,
	computeCloudPayloadDigest,
	confirmPendingUpgrade,
	evaluateActivationGate,
	readAgentController,
	readCloudAgentOp,
	upsertAgentController,
	type CloudAgentRequestFrame,
	type CloudAuthorityContext,
	type ConcreteNodeBounds,
} from "../src/cloud-agent.ts";
import { LocalReview } from "../src/local-review.ts";
import { commitNodeDbV2, openNodeDb } from "../src/node-db.ts";
import { BUILD_NUMBER, type Paths } from "../src/paths.ts";
import { assertRuntimeSelectableForNodeDb, loadConfig, saveConfig } from "../src/store.ts";
import { createDaemonTestEnv, git, tempHome, tempWorkspace } from "./support.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
});

const TENANT = "tenant-1";
const PAIRING_GEN = 1;

function stagedFixture(home: Paths, version = "0.11.0", buildNumber = BUILD_NUMBER): string {
	const releaseDir = join(home.home, "runtime", "releases", `b${buildNumber}-${version}`);
	mkdirSync(join(releaseDir, "packages", "pika-node", "src"), { recursive: true });
	const entry = join(releaseDir, "packages", "pika-node", "src", "cli.ts");
	writeFileSync(entry, "// staged release entry\n");
	try {
		mkdirSync(join(home.home, "runtime"), { recursive: true });
		symlinkSync(releaseDir, home.runtimeLink);
	} catch {
		/* symlink already present */
	}
	return entry;
}

function seedLegacyBotsAndReview(home: Paths): void {
	const db = openNodeDb(home.db);
	try {
		db.prepare(
			"INSERT OR REPLACE INTO bots (id, slug, name, record_json, updated_at) VALUES ('bot_1', 'b1', 'Bot One', '{}', 1)",
		).run();
	} finally {
		db.close();
	}
	writeFileSync(join(home.home, "file-review.json"), JSON.stringify({ version: 1, copies: [] }));
}

function authorityFor(overrides: Partial<CloudAuthorityContext> = {}): CloudAuthorityContext {
	const actor = overrides.actor ?? { kind: "human", id: "owner" };
	const bounds: ConcreteNodeBounds = overrides.bounds ?? {
		execFloor: "full",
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
		triggerKind: overrides.triggerKind ?? "owner_message",
		bounds,
		expiresAt: overrides.expiresAt ?? Date.now() + 60_000,
	};
}

function makeRequest(options: {
	op: CloudAgentRequestFrame["op"];
	authority: CloudAuthorityContext;
	params: Record<string, unknown>;
	tenantId?: string;
	pairingGen?: number;
	nodeId?: string;
	runEpoch?: number;
	taskId?: string;
}): CloudAgentRequestFrame {
	const tenantId = options.tenantId ?? TENANT;
	const pairingGen = options.pairingGen ?? PAIRING_GEN;
	const nodeId = options.nodeId ?? "local";
	const runEpoch = options.runEpoch ?? 1;
	const taskId = options.taskId ?? "task-1";
	const opId = computeCloudOpId({
		tenantId,
		pairingGen,
		conversationId: options.authority.controller.conversationId,
		runEpoch,
		taskId,
		op: options.op,
		nodeId,
		expiresAt: options.authority.expiresAt,
	});
	const payloadDigest = computeCloudPayloadDigest({
		tenantId,
		pairingGen,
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

async function makeReadyDaemon(options: {
	home?: Paths & { cleanup: () => void };
	cloudEntryPath?: string;
	onHardReset?: (reason: string) => void;
} = {}) {
	const env = createDaemonTestEnv({
		...(options.home ? { home: options.home } : {}),
		server: { url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` },
		...(options.cloudEntryPath ? { cloudEntryPath: options.cloudEntryPath } : {}),
		...(options.onHardReset ? { onHardReset: options.onHardReset } : {}),
	});
	cleanups.push(() => void env.cleanup());
	const welcome = await env.daemon.handleCloudWelcome({
		tenantId: TENANT,
		pairingGen: PAIRING_GEN,
		snapshotRev: 0,
		botMinEpochs: {},
	});
	expect(welcome.legacyServer).toBe(false);
	env.daemon.setCloudControlReady(true, true);
	return env;
}

describe("RFC-015 Phase 1 — unified 3-point node.sqlite v2 activation gate", () => {
	it("path (a) fresh scripts/install-node.sh install activates immediately and accepts first Cloud Assign", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const env = createDaemonTestEnv({
			home,
			workspace: ws,
			beforeDaemon: (h, w) => {
				seedLegacyBotsAndReview(h);
				const cfg = loadConfig(h);
				cfg.roots = [w.dir];
				cfg.buildNumber = BUILD_NUMBER;
				saveConfig(h, cfg);
			},
			cloudEntryPath: entry,
		});
		cleanups.push(() => void env.cleanup());
		expect(evaluateActivationGate(home, { entryPath: entry }).activated).toBe(true);
		await env.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, botMinEpochs: {} });
		env.daemon.setCloudControlReady(true, true);

		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		const req = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, botId: "bot_1" },
		});
		const res = await env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.ok).toBe(true);
		const db = new DatabaseSync(home.db);
		try {
			expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);
			expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bots'").get()).toBeUndefined();
			const row = readAgentController(db, agent.sessionId, agent.agentId);
			expect(row?.controller_actor).toBe("actor:bot:bot_1");
			expect(row?.controller_generation).toBe(1);
			// Local `cloudControl.mode` default is propose-only; effectiveExecFloor = min(requested, ceiling).
			expect(row?.exec_floor).toBe("propose-only");
		} finally {
			db.close();
		}
		expect(existsSync(join(home.home, "file-review.json"))).toBe(false);
	});

	it("path (b) re-run scripts/install-node.sh (upgrade) activates immediately and accepts first Cloud Assign", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const env = createDaemonTestEnv({
			home,
			workspace: ws,
			beforeDaemon: (h, w) => {
				const cfg = loadConfig(h);
				cfg.roots = [w.dir];
				cfg.buildNumber = BUILD_NUMBER;
				saveConfig(h, cfg);
			},
			cloudEntryPath: entry,
		});
		cleanups.push(() => void env.cleanup());
		expect(evaluateActivationGate(home, { entryPath: entry }).activated).toBe(true);
		await env.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, botMinEpochs: {} });
		env.daemon.setCloudControlReady(true, true);
		const req = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: "sess-missing", agentId: "agent-missing", botId: "bot_1" },
		});
		// Activation gate passes before session lookup; the missing session is a not_found, not upgrade_activation_pending.
		const res = await env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.error?.code).not.toBe("upgrade_activation_pending");
	});

	it("path (c) Desktop-bundled non-staged node writes config.buildNumber on socket readiness and accepts first Cloud Assign", async () => {
		const env = await makeReadyDaemon();
		expect(evaluateActivationGate(env.home).activated).toBe(false);
		expect(evaluateActivationGate(env.home).reasons).toContain("config_build_number_mismatch");
		expect(commitNonStagedBuildNumberOnBoot(env.home)).toBe(true);
		expect(loadConfig(env.home).buildNumber).toBe(BUILD_NUMBER);
		expect(evaluateActivationGate(env.home).activated).toBe(true);
		const req = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: "sess-1", agentId: "agent-1", botId: "bot_1" },
		});
		const res = await env.daemon.handleCloudAgentRequest(req as unknown as Record<string, unknown>);
		expect(res.error?.code).not.toBe("upgrade_activation_pending");
	});

	it("path (d) supervised upgrade + rollback windows stay at v1, return upgrade_activation_pending, and keep 0.10.0 bots/file-review intact", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		const releaseDir = join(home.home, "runtime", "releases", `b${BUILD_NUMBER}-0.11.0`);
		const env = createDaemonTestEnv({
			home,
			workspace: ws,
			beforeDaemon: (h, w) => {
				seedLegacyBotsAndReview(h);
				const cfg = loadConfig(h);
				cfg.roots = [w.dir];
				saveConfig(h, cfg);
			},
			cloudEntryPath: entry,
		});
		cleanups.push(() => void env.cleanup());
		// Rollback window 1: pending-upgrade marker present (candidate binary under runtime/releases/*).
		writeFileSync(
			home.pendingUpgrade,
			JSON.stringify({ targetVersion: "0.11.0", targetBuildNumber: BUILD_NUMBER, previousVersion: "0.10.0", previousBuildNumber: 12, releaseDir, stagedAt: Date.now() }),
		);
		const before = evaluateActivationGate(home, { entryPath: entry });
		expect(before.activated).toBe(false);
		expect(before.reasons).toEqual(expect.arrayContaining(["pending_upgrade_marker", "config_build_number_mismatch"]));
		await env.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, botMinEpochs: {} });
		env.daemon.setCloudControlReady(true, true);
		const assignReq = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: "sess-1", agentId: "agent-1", botId: "bot_1" },
		});
		const pendingRes = await env.daemon.handleCloudAgentRequest(assignReq as unknown as Record<string, unknown>);
		expect(pendingRes.ok).toBe(false);
		expect(pendingRes.error?.code).toBe("upgrade_activation_pending");
		expect(pendingRes.error?.retryable).toBe(true);

		// 0.10.0 boot-back compatibility: user_version stays 1, bots table & file-review.json remain intact.
		const checkDb = new DatabaseSync(home.db);
		try {
			expect((checkDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
			expect(checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bots'").get()).toBeTruthy();
			expect((checkDb.prepare("SELECT slug FROM bots WHERE id = 'bot_1'").get() as { slug?: string })?.slug).toBe("b1");
		} finally {
			checkDb.close();
		}
		expect(existsSync(join(home.home, "file-review.json"))).toBe(true);

		// Rollback window 2: no-previous-link pre-exit rollback unlinks runtime/current + removes pending before candidate exits.
		writeFileSync(
			home.pendingUpgrade,
			JSON.stringify({ targetVersion: "0.11.0", targetBuildNumber: BUILD_NUMBER, previousVersion: "0.10.0", previousBuildNumber: 12, releaseDir, stagedAt: Date.now() }),
		);
		const { unlinkSync } = await import("node:fs");
		unlinkSync(home.runtimeLink);
		const noLink = evaluateActivationGate(home, { entryPath: entry });
		expect(noLink.activated).toBe(false);
		expect(noLink.reasons).toContain("runtime_current_missing");

		// Activation succeeds: pending removed, runtime/current -> release, config.buildNumber committed.
		const { rmSync } = await import("node:fs");
		rmSync(home.pendingUpgrade, { force: true });
		symlinkSync(releaseDir, home.runtimeLink);
		const cfg = loadConfig(home);
		cfg.buildNumber = BUILD_NUMBER;
		saveConfig(home, cfg);
		expect(evaluateActivationGate(home, { entryPath: entry }).activated).toBe(true);

		// Concurrent Assign once affirmatively activated commits controller + drops bots + user_version=2 in ONE TX.
		const okRes = await env.daemon.handleCloudAgentRequest(assignReq as unknown as Record<string, unknown>);
		expect(okRes.ok).toBe(false); // no session exists; but the activation TX must not commit on failed session lookup
		// Direct controller activation commits atomically with bots drop and post-commit file-review deletion.
		const committed = commitCloudControllerActivation(
			home,
			(db) => {
				upsertAgentController(db, {
					sessionId: "sess-1",
					agentId: "agent-1",
					pairingGen: PAIRING_GEN,
					controllerActor: "actor:bot:bot_1",
					botId: "bot_1",
					conversationId: "conv-1",
					controllerGeneration: 1,
					botEpoch: 1,
					trustClass: "owner_trusted",
					projectId: "proj-1",
					execFloor: "propose-only",
					allowedTools: ["read"],
					allowedMemoryScopes: [],
				});
				return true;
			},
			{ entryPath: entry },
		);
		expect(committed).toBe(true);
		const afterDb = new DatabaseSync(home.db);
		try {
			expect((afterDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);
			expect(afterDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bots'").get()).toBeUndefined();
			expect(readAgentController(afterDb, "sess-1", "agent-1")?.controller_actor).toBe("actor:bot:bot_1");
		} finally {
			afterDb.close();
		}
		expect(existsSync(join(home.home, "file-review.json"))).toBe(false);

		// Post-v2 refusal to select/roll back to legacy < 0.11.0 runtime.
		expect(() => assertRuntimeSelectableForNodeDb(home, "0.10.0")).toThrow(/legacy runtime/i);
		expect(() => assertRuntimeSelectableForNodeDb(home, "0.11.0")).not.toThrow();
	});

	it("path (e) 0.11.0+ stage-only marker activates after live-socket readiness; legacy unmarked marker never auto-commits; --confirm recovers", async () => {
		const home = tempHome();
		cleanups.push(home.cleanup);
		mkdirSync(home.run, { recursive: true });
		const entry = stagedFixture(home, "0.11.0", 13);
		const releaseDir = join(home.home, "runtime", "releases", "b13-0.11.0");
		const cfg = loadConfig(home);
		cfg.buildNumber = 12;
		saveConfig(home, cfg);

		// Legacy unmarked 0.10.0 marker: never auto-committed (even after > 30 s elapsed time).
		writeFileSync(
			home.pendingUpgrade,
			JSON.stringify({
				targetVersion: "0.11.0",
				targetBuildNumber: 13,
				previousVersion: "0.10.0",
				previousBuildNumber: 12,
				releaseDir,
				stagedAt: Date.now() - 60_000,
			}),
		);
		expect(commitStageOnlyUpgradeOnBoot(home, "0.11.0", 13, { entryPath: entry })).toMatchObject({
			committed: false,
			reason: "legacy_unmarked_marker_requires_explicit_confirm",
		});
		expect(loadConfig(home).buildNumber).toBe(12);
		expect(existsSync(home.pendingUpgrade)).toBe(true);
		expect(evaluateActivationGate(home, { entryPath: entry }).activated).toBe(false);

		// Explicit `pika-node upgrade --confirm`: verifies live daemon.sock + symlink, writes buildNumber, removes marker.
		expect(
			await confirmPendingUpgrade(home, {
				runningVersion: "0.11.0",
				runningBuildNumber: 13,
				entryPath: entry,
				isDaemonLive: async () => false,
			}),
		).toMatchObject({ confirmed: false, reason: "daemon_socket_not_live" });
		const confirmed = await confirmPendingUpgrade(home, {
			runningVersion: "0.11.0",
			runningBuildNumber: 13,
			entryPath: entry,
			isDaemonLive: async () => true,
		});
		expect(confirmed).toMatchObject({ confirmed: true, buildNumber: 13 });
		expect(loadConfig(home).buildNumber).toBe(13);
		expect(existsSync(home.pendingUpgrade)).toBe(false);

		// 0.11.0+ `"mode": "stage-only"` marker commits after live socket readiness + symlink verification.
		const cfg2 = loadConfig(home);
		cfg2.buildNumber = 12;
		saveConfig(home, cfg2);
		writeFileSync(
			home.pendingUpgrade,
			JSON.stringify({
				targetVersion: "0.11.0",
				targetBuildNumber: 13,
				previousVersion: "0.11.0",
				previousBuildNumber: 12,
				releaseDir,
				stagedAt: Date.now(),
				mode: "stage-only",
			}),
		);
		expect(commitStageOnlyUpgradeOnBoot(home, "0.11.0", 13, { entryPath: entry })).toMatchObject({
			committed: true,
			buildNumber: 13,
		});
		expect(loadConfig(home).buildNumber).toBe(13);
		expect(existsSync(home.pendingUpgrade)).toBe(false);
	});

	it("install-node.sh explicit legacy marker recovery clears run/pending-upgrade.json alongside runtime/current + config.buildNumber", () => {
		// Astra GO note (RFC-015 §3): a fresh/re-run install must remove any pre-existing
		// legacy `run/pending-upgrade.json` marker in the same step that updates
		// `runtime/current` and `config.buildNumber`, so the 3-point gate passes on first boot.
		const script = readFileSync(join(process.cwd(), "..", "..", "scripts", "install-node.sh"), "utf8");
		const flipAt = script.indexOf("fs.renameSync(curTmp, currentLink)");
		const cfgAt = script.indexOf("config.buildNumber = manifest.buildNumber");
		const rmAt = script.indexOf('fs.rmSync(path.join(home, "run", "pending-upgrade.json"), { force: true })');
		expect(flipAt).toBeGreaterThan(-1);
		expect(cfgAt).toBeGreaterThan(flipAt);
		expect(rmAt).toBeGreaterThan(cfgAt);
	});
});

describe("RFC-015 Phase 1 — verified v2 schema CHECK & notnull matrix", () => {
	it("enforces exact controller_actor/bot_id/conversation_id CHECK, 5x5 node_allocations CHECK, and NOT NULL PKs", () => {
		const home = tempHome();
		cleanups.push(home.cleanup);
		const entry = stagedFixture(home);
		seedLegacyBotsAndReview(home);
		const cfg = loadConfig(home);
		cfg.buildNumber = BUILD_NUMBER;
		saveConfig(home, cfg);
		commitCloudControllerActivation(
			home,
			(db) => {
				upsertAgentController(db, {
					sessionId: "s-human",
					agentId: "a-human",
					pairingGen: 1,
					controllerActor: "actor:human:owner",
					botId: null,
					conversationId: null,
					controllerGeneration: 1,
					trustClass: "owner_trusted",
					execFloor: "full",
					allowedTools: [],
					allowedMemoryScopes: [],
				});
				upsertAgentController(db, {
					sessionId: "s-bot",
					agentId: "a-bot",
					pairingGen: 1,
					controllerActor: "actor:bot:bot_1",
					botId: "bot_1",
					conversationId: "conv-1",
					controllerGeneration: 1,
					botEpoch: 1,
					trustClass: "owner_trusted",
					execFloor: "propose-only",
					allowedTools: ["read"],
					allowedMemoryScopes: ["bot:bot_1"],
				});
			},
			{ entryPath: entry },
		);
		const db = openNodeDb(home.db);
		try {
			// agent_controllers CHECK matrix.
			expect(() =>
				db
					.prepare(
						"INSERT INTO agent_controllers (session_id, agent_id, pairing_gen, controller_actor, bot_id, conversation_id, controller_generation, trust_class, exec_floor, allowed_tools_json, allowed_memory_scopes_json, updated_at) VALUES ('s1','a1',1,'actor:human:owner','bot_1',NULL,1,'owner_trusted','full','[]','[]',1)",
					)
					.run(),
			).toThrow();
			expect(() =>
				db
					.prepare(
						"INSERT INTO agent_controllers (session_id, agent_id, pairing_gen, controller_actor, bot_id, conversation_id, controller_generation, trust_class, exec_floor, allowed_tools_json, allowed_memory_scopes_json, updated_at) VALUES ('s2','a2',1,'actor:bot:bot_2','bot_1','conv-1',1,'owner_trusted','full','[]','[]',1)",
					)
					.run(),
			).toThrow();
			expect(() =>
				db
					.prepare(
						"INSERT INTO agent_controllers (session_id, agent_id, pairing_gen, controller_actor, bot_id, conversation_id, controller_generation, trust_class, exec_floor, allowed_tools_json, allowed_memory_scopes_json, updated_at) VALUES ('s3','a3',1,'actor:bot:bot_1','bot_1',NULL,1,'owner_trusted','full','[]','[]',1)",
					)
					.run(),
			).toThrow();

			// node_allocations CHECK matrix (kinds x protected_root_exception).
			const insertAlloc = (id: string, kind: string, exception: string | null) =>
				db
					.prepare(
						"INSERT INTO node_allocations (allocation_id, unique_claim_id, kind, canonical_source, canonical_dest, parent_identity, dir_identity, created_by_json, controller_json, controller_generation, protected_root_exception, created_at) VALUES (?, ?, ?, '/src', '/dest', 'p', 'd', '{}', '{}', 1, ?, 1)",
					)
					.run(id, `claim-${id}`, kind, exception);
			expect(() => insertAlloc("a1", "worktree", null)).not.toThrow();
			expect(() => insertAlloc("a2", "worktree", "agent_scratch")).toThrow();
			expect(() => insertAlloc("a3", "worktree", "agent_tmp")).toThrow();
			expect(() => insertAlloc("a4", "agent_scratch", null)).toThrow();
			expect(() => insertAlloc("a5", "agent_scratch", "agent_scratch")).not.toThrow();
			expect(() => insertAlloc("a6", "agent_scratch", "agent_tmp")).toThrow();
			expect(() => insertAlloc("a7", "agent_tmp", null)).toThrow();
			expect(() => insertAlloc("a8", "agent_tmp", "agent_tmp")).not.toThrow();
			expect(() => insertAlloc("a9", "agent_tmp", "agent_scratch")).toThrow();
			expect(() => insertAlloc("a10", "bogus", null)).toThrow();

			// Every PRIMARY KEY column carries NOT NULL (`pragma table_info` notnull = 1).
			for (const table of ["agent_controllers", "node_bot_min_epoch", "node_allocations", "cloud_agent_ops", "source_transitions"]) {
				const cols = db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string; pk: number; notnull: number }>;
				for (const col of cols.filter((c) => c.pk > 0)) {
					expect(col.notnull, `${table}.${col.name} must be NOT NULL`).toBe(1);
				}
			}
		} finally {
			db.close();
		}
	});
});

describe("RFC-015 Phase 1 — zero-brick handshake, legacy server welcome tolerance, safe hard reset", () => {
	it("treats a 0.10.0 welcome omitting tenantId/pairingGen as legacy server with zero reset", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const env = createDaemonTestEnv({
			home,
			workspace: ws,
			beforeDaemon: (h, w) => {
				seedLegacyBotsAndReview(h);
				const cfg = loadConfig(h);
				cfg.roots = [w.dir];
				cfg.tenantId = TENANT;
				cfg.pairingGen = 2;
				saveConfig(h, cfg);
			},
		});
		cleanups.push(() => void env.cleanup());
		const res = await env.daemon.handleCloudWelcome({ node: "n1", serverVersion: "0.10.0" });
		expect(res.legacyServer).toBe(true);
		const state = env.daemon.cloudControlState();
		expect(state.legacyServer).toBe(true);
		expect(state.controlReady).toBe(false);
		const cfg = loadConfig(home);
		expect(cfg.tenantId).toBe(TENANT);
		expect(cfg.pairingGen).toBe(2);
		expect(existsSync(join(home.home, "file-review.json"))).toBe(true);
		const db = new DatabaseSync(home.db);
		try {
			expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
		} finally {
			db.close();
		}
	});

	it("hard resets on present tenantId mismatch: increments pairingGen, quarantines queued ops, wipes providers, quiesces workers", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		let resetReason = "";
		const entry = stagedFixture(home);
		const env = createDaemonTestEnv({
			home,
			workspace: ws,
			beforeDaemon: (h, w) => {
				seedLegacyBotsAndReview(h);
				const cfg = loadConfig(h);
				cfg.roots = [w.dir];
				cfg.buildNumber = BUILD_NUMBER;
				cfg.tenantId = TENANT;
				cfg.pairingGen = 1;
				saveConfig(h, cfg);
				writeFileSync(h.agentAuth, JSON.stringify({ magpie: { type: "api_key", key: "tenant-secret" } }), { mode: 0o600 });
			},
			cloudEntryPath: entry,
			onHardReset: (reason) => {
				resetReason = reason;
			},
		});
		cleanups.push(() => void env.cleanup());
		await env.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: 1, snapshotRev: 0, botMinEpochs: {} });
		env.daemon.setCloudControlReady(true, true);
		// Seed a queued op from prior pairing.
		const db0 = openNodeDb(home.db);
		try {
			db0.prepare(
				"INSERT INTO cloud_agent_ops (op_id, pairing_gen, op, run_epoch, task_id, payload_digest, expires_at, status, created_at) VALUES ('op-old', 1, 'agent.send', 1, 't', 'd', ?, 'queued', 1)",
			).run(Date.now() + 60_000);
		} finally {
			db0.close();
		}
		const mismatch = await env.daemon.handleCloudWelcome({ tenantId: "tenant-OTHER", pairingGen: 1, snapshotRev: 0, botMinEpochs: {} });
		expect(mismatch.mismatch).toBe(true);
		expect(resetReason).toBe("tenant_mismatch");
		const cfg = loadConfig(home);
		expect(cfg.pairingGen).toBe(2);
		expect(cfg.tenantId).toBeUndefined();
		expect(existsSync(home.agentAuth)).toBe(false);
		const db = new DatabaseSync(home.db);
		try {
			const op = readCloudAgentOp(db, "op-old");
			expect(op?.status).toBe("settled");
			expect(JSON.parse(op?.response_json ?? "{}")).toMatchObject({ outcome: "quarantined" });
		} finally {
			db.close();
		}
	});

	it("rejects stale botEpoch and validates opId/payloadDigest fail-closed", async () => {
		const env = await makeReadyDaemon();
		const authority = authorityFor({
			actor: { kind: "bot", id: "bot_1" },
			controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-1", controllerGeneration: 1, botEpoch: 1 },
		});
		const db = openNodeDb(env.home.db);
		try {
			db.prepare("INSERT INTO node_bot_min_epoch (bot_id, pairing_gen, min_epoch, updated_at) VALUES ('bot_1', 1, 5, 1)").run();
		} finally {
			db.close();
		}
		const stale = makeRequest({ op: "agent.status", authority, params: { sessionId: "s", agentId: "a" } });
		const staleRes = await env.daemon.handleCloudAgentRequest(stale as unknown as Record<string, unknown>);
		expect(staleRes.error?.code).toBe("stale_bot_epoch");
		const badDigest = { ...stale, authority: { ...authority, controller: { ...authority.controller, botEpoch: 6 } } };
		const digestRes = await env.daemon.handleCloudAgentRequest(badDigest as unknown as Record<string, unknown>);
		expect(digestRes.error?.code).toBe("op_digest_mismatch");
	});
});

describe("RFC-015 Phase 1 — P1-6 live LocalReview file-review.json preservation", () => {
	it("preserves live LocalReview registry across v1→v2 activation, subsequent v2 agent.spawn and agent.assign, and LocalReview restart", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const entry = stagedFixture(home);
		git(ws.dir, "init", "-q");
		const notePath = join(ws.dir, "Note.md");
		writeFileSync(notePath, "# Review Doc\n\ninitial body\n");
		git(ws.dir, "add", ".");
		git(ws.dir, "commit", "-qm", "initial");

		const env = createDaemonTestEnv({
			home,
			workspace: ws,
			beforeDaemon: (h, w) => {
				const db = openNodeDb(h.db);
				try {
					db.prepare(
						"INSERT OR REPLACE INTO bots (id, slug, name, record_json, updated_at) VALUES ('bot_1', 'b1', 'Bot One', '{}', 1)",
					).run();
				} finally {
					db.close();
				}
				const cfg = loadConfig(h);
				cfg.roots = [w.dir];
				cfg.buildNumber = BUILD_NUMBER;
				saveConfig(h, cfg);
			},
			cloudEntryPath: entry,
		});
		cleanups.push(() => void env.cleanup());
		await env.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, botMinEpochs: {} });
		env.daemon.setCloudControlReady(true, true);

		// Put workspace Markdown file into Review mode via real LocalReview (writes live file-review.json).
		const reviewPath = join(home.home, "file-review.json");
		const initialReview = await env.daemon.review.request({
			id: "rev-mode",
			type: "review.set",
			path: notePath,
			change: { kind: "mode", mode: "review" },
		});
		expect(initialReview.mode).toBe("review");
		expect(existsSync(reviewPath)).toBe(true);
		expect(JSON.parse(readFileSync(reviewPath, "utf8"))).toMatchObject({
			version: 1,
			review: [notePath],
			copies: [],
		});

		// 1. Trigger one-shot v1 → v2 transition via Cloud agent.assign.
		const client = env.connect("admin");
		const { agent: localAgent } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		const assign1 = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: localAgent.sessionId, agentId: localAgent.agentId, botId: "bot_1" },
			taskId: "p1-6-assign-1",
		});
		const assign1Res = await env.daemon.handleCloudAgentRequest(assign1 as unknown as Record<string, unknown>);
		expect(assign1Res.ok).toBe(true);
		const v2Db = new DatabaseSync(home.db);
		try {
			expect((v2Db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);
			expect(v2Db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bots'").get()).toBeUndefined();
		} finally {
			v2Db.close();
		}
		expect(existsSync(reviewPath)).toBe(true);
		expect(JSON.parse(readFileSync(reviewPath, "utf8")).review).toContain(notePath);

		// 2. Subsequent v2 Cloud agent.spawn must NEVER delete or modify file-review.json.
		const spawnReq = makeRequest({
			op: "agent.spawn",
			authority: authorityFor(),
			params: { cwd: ws.dir },
			taskId: "p1-6-spawn-v2",
		});
		const spawnRes = await env.daemon.handleCloudAgentRequest(spawnReq as unknown as Record<string, unknown>);
		expect(spawnRes.ok).toBe(true);
		expect(existsSync(reviewPath)).toBe(true);
		expect(JSON.parse(readFileSync(reviewPath, "utf8")).review).toContain(notePath);

		// 3. Second v2 Cloud agent.assign must NEVER delete or modify file-review.json.
		const { agent: localAgent2 } = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		const assign2 = makeRequest({
			op: "agent.assign",
			authority: authorityFor(),
			params: { sessionId: localAgent2.sessionId, agentId: localAgent2.agentId, botId: "bot_2" },
			taskId: "p1-6-assign-2",
		});
		const assign2Res = await env.daemon.handleCloudAgentRequest(assign2 as unknown as Record<string, unknown>);
		expect(assign2Res.ok).toBe(true);
		expect(existsSync(reviewPath)).toBe(true);
		expect(JSON.parse(readFileSync(reviewPath, "utf8")).review).toContain(notePath);

		// 4. Restart LocalReview against the same nodeHome and verify Review mode persisted.
		const restartedReview = new LocalReview({
			nodeHome: home.home,
			files: env.daemon.files,
			changed: () => {},
			log: () => {},
			inUse: () => false,
		});
		try {
			const listed = await restartedReview.request({ id: "rev-list-after-restart", type: "review.list", path: notePath });
			expect(listed.mode).toBe("review");
		} finally {
			await restartedReview.close();
		}
	});

	it("preserves active copies and corrupt/unreadable registries on v1→v2, and never touches post-v2 empty or populated file-review.json", async () => {
		// Case A: Active proposal copies (even with empty review[]) survive v1 → v2 untouched.
		const homeCopies = tempHome();
		cleanups.push(homeCopies.cleanup);
		const entryCopies = stagedFixture(homeCopies);
		const cfgCopies = loadConfig(homeCopies);
		cfgCopies.buildNumber = BUILD_NUMBER;
		saveConfig(homeCopies, cfgCopies);
		const activeCopiesPayload = JSON.stringify({
			version: 1,
			review: [],
			copies: [{ id: "prop-1", agentId: "a1", path: "/tmp/Note.md" }],
		});
		const copiesReviewPath = join(homeCopies.home, "file-review.json");
		writeFileSync(copiesReviewPath, activeCopiesPayload);
		commitCloudControllerActivation(
			homeCopies,
			(db) => {
				upsertAgentController(db, {
					sessionId: "s-copies",
					agentId: "a-copies",
					pairingGen: PAIRING_GEN,
					controllerActor: "actor:human:owner",
					botId: null,
					conversationId: null,
					controllerGeneration: 1,
					trustClass: "owner_trusted",
					execFloor: "propose-only",
					allowedTools: ["read"],
					allowedMemoryScopes: [],
				});
			},
			{ entryPath: entryCopies },
		);
		expect(existsSync(copiesReviewPath)).toBe(true);
		expect(readFileSync(copiesReviewPath, "utf8")).toBe(activeCopiesPayload);

		// Case B: Corrupt/unreadable file-review.json preserved by LocalReview for recovery survives v1 → v2 untouched.
		const homeCorrupt = tempHome();
		cleanups.push(homeCorrupt.cleanup);
		const entryCorrupt = stagedFixture(homeCorrupt);
		const cfgCorrupt = loadConfig(homeCorrupt);
		cfgCorrupt.buildNumber = BUILD_NUMBER;
		saveConfig(homeCorrupt, cfgCorrupt);
		const corruptReviewPath = join(homeCorrupt.home, "file-review.json");
		writeFileSync(corruptReviewPath, "{bad");
		commitCloudControllerActivation(
			homeCorrupt,
			(db) => {
				upsertAgentController(db, {
					sessionId: "s-corrupt",
					agentId: "a-corrupt",
					pairingGen: PAIRING_GEN,
					controllerActor: "actor:human:owner",
					botId: null,
					conversationId: null,
					controllerGeneration: 1,
					trustClass: "owner_trusted",
					execFloor: "propose-only",
					allowedTools: ["read"],
					allowedMemoryScopes: [],
				});
			},
			{ entryPath: entryCorrupt },
		);
		expect(existsSync(corruptReviewPath)).toBe(true);
		expect(readFileSync(corruptReviewPath, "utf8")).toBe("{bad");

		// Case C: Once at v2, even newly-written empty or populated file-review.json is NEVER touched by
		// commitNodeDbV2 / commitCloudControllerActivation / Cloud agent.spawn / Cloud agent.assign.
		const homeV2 = tempHome();
		const wsV2 = tempWorkspace();
		cleanups.push(homeV2.cleanup, wsV2.cleanup);
		const entryV2 = stagedFixture(homeV2);
		const envV2 = createDaemonTestEnv({
			home: homeV2,
			workspace: wsV2,
			beforeDaemon: (h, w) => {
				seedLegacyBotsAndReview(h);
				const cfg = loadConfig(h);
				cfg.roots = [w.dir];
				cfg.buildNumber = BUILD_NUMBER;
				saveConfig(h, cfg);
			},
			cloudEntryPath: entryV2,
		});
		cleanups.push(() => void envV2.cleanup());
		await envV2.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, botMinEpochs: {} });
		envV2.daemon.setCloudControlReady(true, true);

		const v2ReviewPath = join(homeV2.home, "file-review.json");
		// First v1 → v2 transition cleans up the pre-v2 empty stub once.
		commitCloudControllerActivation(
			homeV2,
			(db) => {
				upsertAgentController(db, {
					sessionId: "s-init",
					agentId: "a-init",
					pairingGen: PAIRING_GEN,
					controllerActor: "actor:human:owner",
					botId: null,
					conversationId: null,
					controllerGeneration: 1,
					trustClass: "owner_trusted",
					execFloor: "propose-only",
					allowedTools: ["read"],
					allowedMemoryScopes: [],
				});
			},
			{ entryPath: entryV2 },
		);
		expect(existsSync(v2ReviewPath)).toBe(false);

		// Write a brand-new empty file-review.json AFTER v2 activation.
		const postV2Empty = JSON.stringify({ version: 1, review: [], copies: [] });
		writeFileSync(v2ReviewPath, postV2Empty);

		// Direct commitNodeDbV2 at v2 must NOT delete the post-v2 empty file-review.json.
		const directDb = openNodeDb(homeV2.db);
		try {
			commitNodeDbV2(directDb, {
				isActivated: () => true,
				write: (tx) => {
					upsertAgentController(tx, {
						sessionId: "s-v2-direct",
						agentId: "a-v2-direct",
						pairingGen: PAIRING_GEN,
						controllerActor: "actor:human:owner",
						botId: null,
						conversationId: null,
						controllerGeneration: 1,
						trustClass: "owner_trusted",
						execFloor: "propose-only",
						allowedTools: ["read"],
						allowedMemoryScopes: [],
					});
				},
				fileReviewPath: v2ReviewPath,
			});
		} finally {
			directDb.close();
		}
		expect(existsSync(v2ReviewPath)).toBe(true);
		expect(readFileSync(v2ReviewPath, "utf8")).toBe(postV2Empty);

		// Cloud agent.spawn and agent.assign at v2 must NOT touch post-v2 empty or populated file-review.json.
		const spawnV2 = await envV2.daemon.handleCloudAgentRequest(
			makeRequest({
				op: "agent.spawn",
				authority: authorityFor(),
				params: { cwd: wsV2.dir },
				taskId: "p1-6-postv2-spawn",
			}) as unknown as Record<string, unknown>,
		);
		expect(spawnV2.ok).toBe(true);
		expect(existsSync(v2ReviewPath)).toBe(true);
		expect(readFileSync(v2ReviewPath, "utf8")).toBe(postV2Empty);

		const postV2Populated = JSON.stringify({ version: 1, review: [join(wsV2.dir, "Doc.md")], copies: [] });
		writeFileSync(v2ReviewPath, postV2Populated);
		const clientV2 = envV2.connect("admin");
		const { agent: localV2 } = await clientV2.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: wsV2.dir },
		});
		const assignV2 = await envV2.daemon.handleCloudAgentRequest(
			makeRequest({
				op: "agent.assign",
				authority: authorityFor(),
				params: { sessionId: localV2.sessionId, agentId: localV2.agentId, botId: "bot_1" },
				taskId: "p1-6-postv2-assign",
			}) as unknown as Record<string, unknown>,
		);
		expect(assignV2.ok).toBe(true);
		expect(existsSync(v2ReviewPath)).toBe(true);
		expect(readFileSync(v2ReviewPath, "utf8")).toBe(postV2Populated);
	});
});
