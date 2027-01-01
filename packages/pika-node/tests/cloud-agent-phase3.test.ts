/**
 * RFC-015 Phase 3 — E2E `"cloud_agent_v1"` welcome capability, `node.cloud_control_status` /
 * `node.cloud_control_set` (mode-only), owner E2E `agent.take_over`, Cloud-only `agent.assign`
 * trust boundary (`execFloor` + `scratchRestricted` + `AgentInfo.controller` incl. `full`),
 * Owner Hint on busy + idle Bot-controlled Agents, and `cloud_agent.event_ack` handling.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
	CLOUD_AGENT_CAPABILITY,
	PROTOCOL_VERSION,
	timing,
	type AgentInfo,
	type NodeCloudControlSetResult,
	type NodeCloudControlStatusResult,
	type AgentTakeOverResult,
} from "@pika/protocol/protocol";
import {
	appendSourceTransition,
	buildCloudAgentEventFrameFromTransition,
	computeCloudOpId,
	computeCloudPayloadDigest,
	insertCloudAgentOp,
	listUnackedSourceTransitions,
	parseCloudAgentEventUsage,
	readAgentController,
	readCloudAgentOp,
	upsertAgentController,
	type CloudAgentRequestFrame,
	type CloudAuthorityContext,
	type ConcreteNodeBounds,
} from "../src/cloud-agent.ts";
import { Daemon, cloudTurnUsageFromTelemetry, cloudUsageDelta } from "../src/daemon.ts";
import { Link } from "../src/link.ts";
import { openNodeDb, runInTransaction } from "../src/node-db.ts";
import { BUILD_NUMBER, ensureDirs, type Paths } from "../src/paths.ts";
import { runDaemon } from "../src/run.ts";
import { loadConfig, loadIdentity, saveConfig } from "../src/store.ts";
import { createDaemonTestEnv, tempHome, tempWorkspace, until } from "./support.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

const TENANT = "tenant-p3";
const PAIRING_GEN = 1;
const CREDENTIAL = `pkn_${"c".repeat(43)}`;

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
	const actor = overrides.actor ?? { kind: "bot", id: "bot_1" };
	const bounds: ConcreteNodeBounds = overrides.bounds ?? {
		execFloor: "propose-only",
		allowedTools: ["read", "write", "bash"],
		allowedMemoryScopes: ["project:proj-1"],
	};
	return {
		admissionId: overrides.admissionId ?? "adm-p3",
		origin: overrides.origin ?? "conversation",
		actor,
		controller: overrides.controller ?? {
			actor,
			conversationId: "conv-p3",
			controllerGeneration: 1,
			...(actor.kind === "bot" ? { botEpoch: 1 } : {}),
		},
		trustClass: overrides.trustClass ?? "owner_trusted",
		projectId: overrides.projectId ?? "proj-1",
		triggerKind: overrides.triggerKind ?? "owner_chat",
		bounds,
		expiresAt: overrides.expiresAt ?? Date.now() + 60_000,
	};
}

function makeCloudRequest(options: {
	op: CloudAgentRequestFrame["op"] | string;
	authority: CloudAuthorityContext;
	params: Record<string, unknown>;
	runEpoch?: number;
	taskId?: string;
	nodeId?: string;
}): Record<string, unknown> {
	const runEpoch = options.runEpoch ?? 1;
	const taskId = options.taskId ?? `task-${Math.random().toString(36).slice(2, 8)}`;
	const opId = computeCloudOpId({
		tenantId: TENANT,
		pairingGen: PAIRING_GEN,
		conversationId: options.authority.controller.conversationId,
		runEpoch,
		taskId,
		op: options.op,
		nodeId: options.nodeId ?? "local",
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

interface PromptLogEntry {
	kind: string;
	message?: string;
	cloudTurn?: { dataOnly?: boolean; resetMaxTurns?: boolean; botEpoch?: number } | null;
	cloudControl?: { controllerActor?: string; controllerGeneration?: number; botEpoch?: number; execFloor?: string } | null;
}

function readPromptLog(path: string): PromptLogEntry[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as PromptLogEntry);
}

async function makePhase3Env(options: { mode?: "off" | "propose-only" | "full"; omitCloudControl?: boolean; activated?: boolean } = {}) {
	const home = tempHome();
	const ws = tempWorkspace();
	cleanups.push(home.cleanup, ws.cleanup);
	const entry = stagedFixture(home);
	const promptLog = join(home.home, "prompts.jsonl");
	process.env.PIKA_MOCK_PROMPT_LOG = promptLog;
	cleanups.push(() => {
		delete process.env.PIKA_MOCK_PROMPT_LOG;
	});
	const env = createDaemonTestEnv({
		home,
		workspace: ws,
		server: { url: "https://pika.example", credential: CREDENTIAL },
		cloudEntryPath: entry,
		beforeDaemon: (h, w) => {
			const cfg = loadConfig(h);
			cfg.roots = [w.dir];
			if (options.activated !== false) cfg.buildNumber = BUILD_NUMBER;
			if (!options.omitCloudControl) cfg.cloudControl = { mode: options.mode ?? "propose-only" };
			cfg.pairingGen = PAIRING_GEN;
			saveConfig(h, cfg);
		},
	});
	cleanups.push(() => void env.cleanup());
	const events: Record<string, unknown>[] = [];
	env.daemon.setCloudTransport((frame) => {
		events.push(frame);
		return true;
	});
	await env.daemon.handleCloudWelcome({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, botMinEpochs: {} });
	env.daemon.setCloudControlReady(true, true);
	const client = env.connect("admin");
	return { env, client, home, ws, promptLog, events };
}

async function cloudAssign(
	ctx: Pick<Awaited<ReturnType<typeof makePhase3Env>>, "env">,
	agent: { agentId: string; sessionId: string },
	options: { botId?: string; conversationId?: string; botEpoch?: number; execFloor?: "read-only" | "propose-only" | "full"; nodeId?: string } = {},
) {
	const botId = options.botId ?? "bot_1";
	const req = makeCloudRequest({
		op: "agent.assign",
		...(options.nodeId ? { nodeId: options.nodeId } : {}),
		authority: authorityFor({
			actor: { kind: "human", id: "owner" },
			controller: {
				actor: { kind: "human", id: "owner" },
				conversationId: options.conversationId ?? "conv-p3",
				controllerGeneration: 1,
				botEpoch: options.botEpoch ?? 1,
			},
			bounds: {
				execFloor: options.execFloor ?? "propose-only",
				allowedTools: ["read", "write", "bash"],
				allowedMemoryScopes: ["project:proj-1"],
			},
		}),
		params: { sessionId: agent.sessionId, agentId: agent.agentId, botId },
	});
	return await ctx.env.daemon.handleCloudAgentRequest(req);
}

describe("RFC-015 Phase 3 — E2E cloud_agent_v1 capability, cloud_control_status/set, & trust boundaries", () => {
	it("advertises cloud_agent_v1 in E2E welcome.capabilities while keeping PROTOCOL_VERSION = 1", async () => {
		const ctx = await makePhase3Env({ omitCloudControl: true });
		const welcome = ctx.client.inbox.messages.find((m) => m.type === "welcome");
		expect(welcome).toBeDefined();
		expect(welcome?.type === "welcome" ? welcome.protocolVersion : undefined).toBe(PROTOCOL_VERSION);
		expect(welcome?.type === "welcome" ? welcome.capabilities : []).toContain(CLOUD_AGENT_CAPABILITY);
	});

	it("reads/writes mode ONLY via node.cloud_control_status & node.cloud_control_set, and rejects E2E agent.assign / node.cloud_control_config & WS mode mutation", async () => {
		const ctx = await makePhase3Env({ omitCloudControl: true });

		// Default when omitted in config.json.
		const initial = await ctx.client.request<NodeCloudControlStatusResult>("node.cloud_control_status");
		expect(initial).toEqual({ mode: "propose-only", source: "default" });

		// Set mode to full; extra disallowed keys (e.g. allowedRoots) are stripped and never persisted.
		const setFull = await ctx.client.request<NodeCloudControlSetResult>(
			"node.cloud_control_set",
			{ mode: "full", allowedRoots: ["/tmp"] } as unknown as { mode: "full" },
		);
		expect(setFull).toEqual({ mode: "full", source: "config" });
		expect(loadConfig(ctx.home).cloudControl).toEqual({ mode: "full" });

		const afterFull = await ctx.client.request<NodeCloudControlStatusResult>("node.cloud_control_status");
		expect(afterFull).toEqual({ mode: "full", source: "config" });

		// Trust-boundary split: agent.assign and node.cloud_control_config MUST NOT exist over E2E.
		const assignErr = await ctx.client.requestError("agent.assign", { agentId: "a1", botId: "bot_1" });
		expect(assignErr.code).toBe("unsupported");
		const legacyConfigErr = await ctx.client.requestError("node.cloud_control_config", { mode: "off" });
		expect(legacyConfigErr.code).toBe("unsupported");

		// Hard mutability invariant (RFC-014 §6): outer /api/node/ws cloud_agent.req CANNOT mutate cloudControl.mode.
		const wsMutate = await ctx.env.daemon.handleCloudAgentRequest(
			makeCloudRequest({
				op: "node.cloud_control_set",
				authority: authorityFor({ actor: { kind: "human", id: "owner" } }),
				params: { mode: "off" },
			}),
		);
		expect(wsMutate.ok).toBe(false);
		expect(wsMutate.error?.code).toBe("unsupported");
		expect(loadConfig(ctx.home).cloudControl).toEqual({ mode: "full" });
	});

	it("tightening mode via node.cloud_control_set fences affected Bot agents, settles queued ops as fenced, bumps controllerGeneration, drains workers, and broadcasts AgentInfo", async () => {
		const ctx = await makePhase3Env({ mode: "full" });
		const { agent: fullAgent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		const { agent: proposeAgent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});

		expect((await cloudAssign(ctx, fullAgent, { botId: "bot_full", execFloor: "full" })).ok).toBe(true);
		expect((await cloudAssign(ctx, proposeAgent, { botId: "bot_prop", execFloor: "propose-only" })).ok).toBe(true);

		// Make fullAgent busy + enqueue a follow-up op to verify fencing on tightening full -> propose-only.
		const runReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				actor: { kind: "bot", id: "bot_full" },
				controller: { actor: { kind: "bot", id: "bot_full" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
				bounds: { execFloor: "full", allowedTools: ["read", "write", "bash"], allowedMemoryScopes: [] },
			}),
			params: { sessionId: fullAgent.sessionId, agentId: fullAgent.agentId, message: "STAY_RUNNING" },
			taskId: "t-full-run",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(runReq)).ok).toBe(true);
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "full bot running");

		const queuedReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				actor: { kind: "bot", id: "bot_full" },
				controller: { actor: { kind: "bot", id: "bot_full" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
				bounds: { execFloor: "full", allowedTools: ["read", "write", "bash"], allowedMemoryScopes: [] },
			}),
			params: { sessionId: fullAgent.sessionId, agentId: fullAgent.agentId, message: "queued before tighten" },
			taskId: "t-full-queued",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(queuedReq)).ok).toBe(true);

		const beforeBroadcastCount = ctx.client.inbox.messages.length;
		const tightenRes = await ctx.client.request<NodeCloudControlSetResult>("node.cloud_control_set", { mode: "propose-only" });
		expect(tightenRes).toEqual({ mode: "propose-only", source: "config" });

		// Full bot was fenced: generation bumped 1 -> 2, queued op settled "fenced", worker drained, agent.status broadcast!
		let db = openNodeDb(ctx.home.db);
		try {
			expect(readAgentController(db, fullAgent.sessionId, fullAgent.agentId)?.controller_generation).toBe(2);
			// propose-only bot was NOT fenced by full -> propose-only.
			expect(readAgentController(db, proposeAgent.sessionId, proposeAgent.agentId)?.controller_generation).toBe(1);
			const fencedOp = db.prepare("SELECT status, response_json FROM cloud_agent_ops WHERE task_id = 't-full-queued'").get() as {
				status: string;
				response_json: string | null;
			};
			expect(fencedOp.status).toBe("settled");
			expect(JSON.parse(fencedOp.response_json ?? "{}")).toMatchObject({ outcome: "fenced" });
		} finally {
			db.close();
		}
		expect(ctx.env.daemon.agents.workerDiagnostics().some((w) => w.agentId === fullAgent.agentId)).toBe(false);
		const updatedStatuses = ctx.client.inbox.messages
			.slice(beforeBroadcastCount)
			.filter((m): m is Extract<typeof m, { type: "agent.status" }> => m.type === "agent.status" && m.agent.agentId === fullAgent.agentId);
		expect(updatedStatuses.some((m) => m.agent.controller?.controllerGeneration === 2)).toBe(true);

		// Tightening propose-only -> off fences the propose-only bot too.
		const offRes = await ctx.client.request<NodeCloudControlSetResult>("node.cloud_control_set", { mode: "off" });
		expect(offRes).toEqual({ mode: "off", source: "config" });
		db = openNodeDb(ctx.home.db);
		try {
			expect(readAgentController(db, proposeAgent.sessionId, proposeAgent.agentId)?.controller_generation).toBe(2);
		} finally {
			db.close();
		}
	});
});

describe("RFC-015 Phase 3 — AgentInfo.controller metadata & Cloud agent.assign contract", () => {
	it("exposes AgentInfo.controller with actorKind='bot' for BOTH propose-only (scratchRestricted: true) AND full-access (scratchRestricted: false) Bot agents", async () => {
		const ctx = await makePhase3Env({ mode: "full" });
		const { agent: aPropose } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		const { agent: aFull } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect(aPropose.controller).toBeUndefined();
		expect(aFull.controller).toBeUndefined();

		const proposeAssign = await cloudAssign(ctx, aPropose, {
			botId: "bot_prop",
			conversationId: "conv-prop",
			botEpoch: 2,
			execFloor: "propose-only",
		});
		expect(proposeAssign.ok).toBe(true);
		expect(proposeAssign.result).toMatchObject({
			agentId: aPropose.agentId,
			sessionId: aPropose.sessionId,
			botId: "bot_prop",
			controllerGeneration: 1,
			execFloor: "propose-only",
			scratchRestricted: true,
			warning: "Propose-only Bot: writes stay in isolated worktrees and scratch on this node.",
		});

		const fullAssign = await cloudAssign(ctx, aFull, {
			botId: "bot_full",
			conversationId: "conv-full",
			botEpoch: 5,
			execFloor: "full",
		});
		expect(fullAssign.ok).toBe(true);
		expect(fullAssign.result).toMatchObject({
			agentId: aFull.agentId,
			sessionId: aFull.sessionId,
			botId: "bot_full",
			controllerGeneration: 1,
			execFloor: "full",
			scratchRestricted: false,
		});
		expect(fullAssign.result?.warning).toBeUndefined();

		// E2E agent.list exposes authoritative controller metadata on both — including full-access Bot!
		const { agents } = await ctx.client.request<{ agents: AgentInfo[] }>("agent.list");
		const listedPropose = agents.find((a) => a.agentId === aPropose.agentId)!;
		const listedFull = agents.find((a) => a.agentId === aFull.agentId)!;
		expect(listedPropose.controller).toEqual({
			actor: "actor:bot:bot_prop",
			actorKind: "bot",
			botId: "bot_prop",
			conversationId: "conv-prop",
			controllerGeneration: 1,
			botEpoch: 2,
			execFloor: "propose-only",
			scratchRestricted: true,
		});
		expect(listedFull.controller).toEqual({
			actor: "actor:bot:bot_full",
			actorKind: "bot",
			botId: "bot_full",
			conversationId: "conv-full",
			controllerGeneration: 1,
			botEpoch: 5,
			execFloor: "full",
			scratchRestricted: false,
		});
		// Sandbox lock is NOT required to detect full-access Bot control anymore.
		expect(listedFull.sandbox?.locked).not.toBe(true);
	});

	it("Cloud agent.assign enforces upgrade_activation_pending, busy, and not_found cleanly", async () => {
		// Unactivated daemon rejects with retryable upgrade_activation_pending.
		const unactivated = await makePhase3Env({ activated: false });
		const { agent: a0 } = await unactivated.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: unactivated.ws.dir },
		});
		const pendingRes = await cloudAssign(unactivated, a0, { botId: "bot_1" });
		expect(pendingRes.ok).toBe(false);
		expect(pendingRes.error?.code).toBe("upgrade_activation_pending");
		expect(pendingRes.error?.retryable).toBe(true);

		// Missing agent rejects with not_found; busy Bot agent rejects with busy.
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const missingRes = await cloudAssign(ctx, { agentId: "missing-agent", sessionId: "missing-sess" }, { botId: "bot_1" });
		expect(missingRes.ok).toBe(false);
		expect(missingRes.error?.code).toBe("not_found");

		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);
		const runReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "STAY_RUNNING" },
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(runReq)).ok).toBe(true);
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "bot busy");
		const busyRes = await cloudAssign(ctx, agent, { botId: "bot_2" });
		expect(busyRes.ok).toBe(false);
		expect(busyRes.error?.code).toBe("busy");
	});
});

describe("RFC-015 Phase 3 — Owner Hint (busy & idle) and E2E agent.take_over", () => {
	it("Owner Hint via agent.command prompt works on BOTH busy and idle Bot-controlled Agents (data-only, before slash parsing, humanHinted: true)", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);

		// 1. Idle Bot-controlled Agent: starts immediately as data-only prompt, keeps Bot controller.
		const idleReply = await ctx.client.request<{ response: { command: string; data?: Record<string, unknown> }; agent?: AgentInfo }>(
			"agent.command",
			{
				agentId: agent.agentId,
				command: { type: "prompt", message: "/new idle owner hint", messageId: "hint-idle-1" },
			},
		);
		expect(idleReply.response.data).toMatchObject({ disposition: "started", humanHinted: true });
		expect(idleReply.agent?.controller?.actorKind).toBe("bot");
		// Deduplicated messageId replay returns cached response without double-enqueueing.
		const idleReplay = await ctx.client.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/new idle owner hint", messageId: "hint-idle-1" },
		});
		expect(idleReplay.response.data).toMatchObject({ disposition: "started", humanHinted: true });
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "/new idle owner hint"), 10_000, "idle hint sent");
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.sessionId === agent.sessionId && e.humanHinted === true),
			10_000,
			"idle hint settled event",
		);
		await until(() => !ctx.env.daemon.agents.isCloudTurnBusy(agent.agentId), 10_000, "idle after first hint");

		// 2. Busy Bot-controlled Agent: prompt (even with streamingBehavior: "steer") queues cleanly as Owner Hint!
		const busyReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "STAY_RUNNING" },
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(busyReq)).ok).toBe(true);
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "busy bot turn");

		const busyHintReply = await ctx.client.request<{ response: { command: string; data?: Record<string, unknown> }; agent?: AgentInfo }>(
			"agent.command",
			{
				agentId: agent.agentId,
				command: { type: "prompt", message: "/compact busy owner hint", streamingBehavior: "steer", messageId: "hint-busy-1" },
			},
		);
		expect(busyHintReply.response.data).toMatchObject({ disposition: "queued", humanHinted: true });
		expect(busyHintReply.agent?.controller?.actorKind).toBe("bot");
		expect(readPromptLog(ctx.promptLog).some((e) => e.message === "/compact busy owner hint")).toBe(false);

		// Explicit follow_up still refuses with controller_active_takeover_required.
		const followUpErr = await ctx.client.requestError("agent.command", {
			agentId: agent.agentId,
			command: { type: "follow_up", message: "refused" },
		});
		expect(followUpErr.code).toBe("controller_active_takeover_required");

		// Abort active Bot turn -> queued Owner Hint dispatches as data-only prompt!
		await ctx.client.request("agent.command", { agentId: agent.agentId, command: { type: "abort" } });
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "/compact busy owner hint"), 10_000, "busy hint dispatched");
		const busyEntry = readPromptLog(ctx.promptLog).find((e) => e.message === "/compact busy owner hint")!;
		expect(busyEntry.cloudTurn?.dataOnly).toBe(true);
		await until(
			() => ctx.events.filter((e) => e.type === "cloud_agent.event" && e.humanHinted === true).length >= 2,
			10_000,
			"second humanHinted event",
		);
	});

	it("owner E2E agent.take_over detaches Bot control monotonically, settles queued ops as cancelled, emits handed_off, clears AgentInfo.controller, and is idempotent", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });

		// Missing agent -> not_found.
		const missingErr = await ctx.client.requestError("agent.take_over", { agentId: "nope" });
		expect(missingErr.code).toBe("not_found");

		// Plain human agent without any controller row -> conflict.
		const { agent: plainHuman } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		const plainErr = await ctx.client.requestError("agent.take_over", { agentId: plainHuman.agentId });
		expect(plainErr.code).toBe("conflict");

		// Bot-controlled agent with a busy turn + queued Bot op.
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);
		expect((await ctx.env.daemon.handleCloudAgentRequest(
			makeCloudRequest({
				op: "agent.send",
				authority: authorityFor({
					actor: { kind: "bot", id: "bot_1" },
					controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
				}),
				params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "STAY_RUNNING" },
				taskId: "t-busy-to",
			}),
		)).ok).toBe(true);
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "bot busy");
		expect((await ctx.env.daemon.handleCloudAgentRequest(
			makeCloudRequest({
				op: "agent.send",
				authority: authorityFor({
					actor: { kind: "bot", id: "bot_1" },
					controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
				}),
				params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "queued before takeover" },
				taskId: "t-queued-to",
			}),
		)).ok).toBe(true);

		const beforeCount = ctx.client.inbox.messages.length;
		const takeOver = await ctx.client.request<AgentTakeOverResult>("agent.take_over", { agentId: agent.agentId });
		expect(takeOver).toEqual({
			agentId: agent.agentId,
			sessionId: agent.sessionId,
			controllerGeneration: 2,
			controllerActor: "actor:human:owner",
			handedOff: true,
		});

		// Monotonic agent_controllers row retained, queued op cancelled, source_transitions persisted unacked.
		const db = openNodeDb(ctx.home.db);
		try {
			const row = readAgentController(db, agent.sessionId, agent.agentId);
			expect(row?.controller_actor).toBe("actor:human:owner");
			expect(row?.bot_id).toBeNull();
			expect(row?.conversation_id).toBeNull();
			expect(row?.controller_generation).toBe(2);
			const queued = db.prepare("SELECT status, response_json FROM cloud_agent_ops WHERE task_id = 't-queued-to'").get() as {
				status: string;
				response_json: string | null;
			};
			expect(queued.status).toBe("settled");
			expect(JSON.parse(queued.response_json ?? "{}")).toMatchObject({ outcome: "cancelled" });
			const transition = db
				.prepare("SELECT acked, payload_json FROM source_transitions WHERE session_id = ? AND controller_generation = 2")
				.get(agent.sessionId) as { acked: number; payload_json: string } | undefined;
			expect(transition?.acked).toBe(0);
			expect(JSON.parse(transition?.payload_json ?? "{}")).toMatchObject({ type: "handed_off" });
		} finally {
			db.close();
		}

		// One handed_off cloud_agent.event emitted, AgentInfo.controller cleared & broadcast, unrestricted Human commands work.
		const handedOffEvents = ctx.events.filter((e) => e.type === "cloud_agent.event" && e.sessionId === agent.sessionId && e.handedOff === true);
		expect(handedOffEvents).toHaveLength(1);
		expect(handedOffEvents[0]).toMatchObject({ controllerGen: 2, handedOff: true });
		const statusEvents = ctx.client.inbox.messages
			.slice(beforeCount)
			.filter((m): m is Extract<typeof m, { type: "agent.status" }> => m.type === "agent.status" && m.agent.agentId === agent.agentId);
		expect(statusEvents.some((m) => m.agent.controller === undefined)).toBe(true);
		const { agents } = await ctx.client.request<{ agents: AgentInfo[] }>("agent.list");
		expect(agents.find((a) => a.agentId === agent.agentId)?.controller).toBeUndefined();
		expect(
			await ctx.client.request("agent.command", {
				agentId: agent.agentId,
				command: { type: "set_model", provider: "mock", modelId: "mock-human" },
			}),
		).toBeTruthy();

		// Idempotent repeat Take over (by sessionId) does NOT bump generation or emit duplicate handed_off event.
		const repeat = await ctx.client.request<AgentTakeOverResult>("agent.take_over", { sessionId: agent.sessionId });
		expect(repeat).toEqual(takeOver);
		expect(ctx.events.filter((e) => e.type === "cloud_agent.event" && e.sessionId === agent.sessionId && e.handedOff === true)).toHaveLength(1);
	});
});

describe("RFC-015 Phase 3 — cloud_agent.event_ack over /api/node/ws Link", () => {
	it("routes cloud_agent.event_ack before the relay parser and marks source_transitions.acked = 1 in node.sqlite", async () => {
		const token = `pkn_${randomBytes(32).toString("base64url")}`;
		let serverWs: WebSocket | undefined;
		const httpServer: HttpServer = createServer((req, res) => {
			if (req.headers.authorization !== `Bearer ${token}`) {
				res.writeHead(401, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			if (req.method === "GET" && req.url === "/api/node/sync/providers") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, snapshotLoaded: true, providers: [] }));
				return;
			}
			if (req.method === "POST" && req.url === "/api/node/sync/providers/ack") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		const wss = new WebSocketServer({ noServer: true });
		httpServer.on("upgrade", (req, socket, head) => {
			wss.handleUpgrade(req, socket, head, (ws) => {
				serverWs = ws;
				ws.on("message", (data) => {
					const text = data.toString();
					if (text === '{"type":"ping"}') {
						ws.send('{"type":"pong"}');
						return;
					}
					const raw = JSON.parse(text) as Record<string, unknown>;
					if (raw.type === "hello") {
						ws.send(
							JSON.stringify({
								type: "welcome",
								node: "11111111-2222-3333-4444-555555555555",
								nodeName: "ack-node",
								serverVersion: "0.11.0",
								transportVersion: 2,
								limits: { heartbeatSeconds: 20, maxFrameBytes: 1 << 20, maxChannels: 64 },
								connGen: 1,
								tenantId: TENANT,
								pairingGen: PAIRING_GEN,
								snapshotRev: 0,
								botMinEpochs: {},
							}),
						);
					}
				});
			});
		});
		await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
		cleanups.push(() => {
			for (const ws of wss.clients) ws.terminate();
			wss.close();
			httpServer.close();
		});
		const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		const env = createDaemonTestEnv({
			home,
			workspace: ws,
			server: { url, credential: token },
			beforeDaemon: (h, w) => {
				const cfg = loadConfig(h);
				cfg.roots = [w.dir];
				cfg.tenantId = TENANT;
				cfg.pairingGen = PAIRING_GEN;
				saveConfig(h, cfg);
			},
		});
		cleanups.push(() => void env.cleanup());

		// Seed two unacked source_transitions rows.
		let db = openNodeDb(home.db);
		let seq1 = 0;
		let seq2 = 0;
		try {
			db.prepare(
				`INSERT INTO agent_controllers (
					session_id, agent_id, pairing_gen, controller_actor, bot_id, conversation_id, controller_generation,
					bot_epoch, trust_class, project_id, exec_floor, allocation_id, allowed_tools_json,
					allowed_memory_scopes_json, max_turns, event_seq, updated_at
				) VALUES ('sess-ack', 'agent-ack', 1, 'actor:bot:bot_1', 'bot_1', 'conv-1', 3, 1, 'owner_trusted', NULL, 'propose-only', NULL, '[]', '[]', NULL, 0, ?)`,
			).run(Date.now());
			seq1 = appendSourceTransition(db, "sess-ack", 3, PAIRING_GEN, { type: "turn_settled" });
			seq2 = appendSourceTransition(db, "sess-ack", 3, PAIRING_GEN, { type: "handed_off" });
			expect(seq1).toBe(1);
			expect(seq2).toBe(2);
		} finally {
			db.close();
		}

		const identity = await loadIdentity(home);
		const link = new Link({ paths: home, daemon: env.daemon, identity, log: () => {} });
		link.start();
		cleanups.push(() => link.stop());
		await until(() => env.daemon.cloudControlState().controlReady && serverWs !== undefined, 10_000, "link ready");

		// Malformed ack frames are ignored without mutating DB or disconnecting WS.
		serverWs!.send(JSON.stringify({ type: "cloud_agent.event_ack", sessionId: "sess-ack", controllerGen: -1, eventSeq: seq1 }));
		serverWs!.send(JSON.stringify({ type: "cloud_agent.event_ack", sessionId: "", controllerGen: 3, eventSeq: seq1 }));
		serverWs!.send(JSON.stringify({ type: "cloud_agent.event_ack", sessionId: "sess-ack", controllerGen: 3, eventSeq: 0 }));

		// Valid ack marks ONLY the targeted (sessionId, controllerGen, eventSeq) row acked = 1.
		serverWs!.send(JSON.stringify({ type: "cloud_agent.event_ack", sessionId: "sess-ack", controllerGen: 3, eventSeq: seq1 }));
		await until(() => {
			const d = openNodeDb(home.db);
			try {
				const row = d
					.prepare("SELECT acked FROM source_transitions WHERE session_id = 'sess-ack' AND controller_generation = 3 AND event_seq = ?")
					.get(seq1) as { acked: number } | undefined;
				return row?.acked === 1;
			} finally {
				d.close();
			}
		}, 10_000, "seq1 acked");

		db = openNodeDb(home.db);
		try {
			const row2 = db
				.prepare("SELECT acked FROM source_transitions WHERE session_id = 'sess-ack' AND controller_generation = 3 AND event_seq = ?")
				.get(seq2) as { acked: number } | undefined;
			expect(row2?.acked).toBe(0);
		} finally {
			db.close();
		}
		expect(link.state.state).toBe("online");
	});
});

interface CloudLinkHarness {
	url: string;
	token: string;
	allowConnect: boolean;
	connections: number;
	receivedEvents: Record<string, unknown>[];
	onCloudEvent: (event: Record<string, unknown>) => boolean;
	disconnectAll: () => void;
	close: () => Promise<void>;
}

async function createCloudLinkServer(options: { onCloudEvent?: (event: Record<string, unknown>) => boolean } = {}): Promise<CloudLinkHarness> {
	const token = `pkn_${randomBytes(32).toString("base64url")}`;
	const harness: CloudLinkHarness = {
		url: "",
		token,
		allowConnect: true,
		connections: 0,
		receivedEvents: [],
		onCloudEvent: options.onCloudEvent ?? (() => true),
		disconnectAll: () => {
			for (const ws of wss.clients) ws.close(4504, "simulated_offline");
		},
		close: async () => {
			for (const ws of wss.clients) ws.terminate();
			await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())));
		},
	};
	const httpServer: HttpServer = createServer((req, res) => {
		if (req.headers.authorization !== `Bearer ${token}`) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		if (req.method === "GET" && req.url === "/api/node/sync/providers") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ tenantId: TENANT, pairingGen: PAIRING_GEN, snapshotRev: 0, snapshotLoaded: true, providers: [] }));
			return;
		}
		if (req.method === "POST" && req.url === "/api/node/sync/providers/ack") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			return;
		}
		res.writeHead(404);
		res.end();
	});
	const wss = new WebSocketServer({ noServer: true });
	httpServer.on("upgrade", (req, socket, head) => {
		if (!harness.allowConnect) {
			socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			harness.connections++;
			ws.on("message", (data) => {
				const text = data.toString();
				if (text === '{"type":"ping"}') {
					ws.send('{"type":"pong"}');
					return;
				}
				const raw = JSON.parse(text) as Record<string, unknown>;
				if (raw.type === "hello") {
					ws.send(
						JSON.stringify({
							type: "welcome",
							node: "11111111-2222-3333-4444-555555555555",
							nodeName: "resend-node",
							serverVersion: "0.11.0",
							transportVersion: 2,
							limits: { heartbeatSeconds: 20, maxFrameBytes: 1 << 20, maxChannels: 64 },
							connGen: harness.connections,
							tenantId: TENANT,
							pairingGen: PAIRING_GEN,
							snapshotRev: 0,
							botMinEpochs: {},
						}),
					);
					return;
				}
				if (raw.type === "cloud_agent.event") {
					harness.receivedEvents.push(raw);
					if (harness.onCloudEvent(raw)) {
						ws.send(
							JSON.stringify({
								type: "cloud_agent.event_ack",
								sessionId: raw.sessionId,
								controllerGen: raw.controllerGen,
								eventSeq: raw.eventSeq,
							}),
						);
					}
				}
			});
		});
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
	harness.url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
	cleanups.push(() => void harness.close());
	return harness;
}

async function makeLinkedPhase3Env(options: {
	server: CloudLinkHarness;
	mode?: "off" | "propose-only" | "full";
	cloudTransitionRetryMs?: number;
}) {
	const home = tempHome();
	const ws = tempWorkspace();
	cleanups.push(home.cleanup, ws.cleanup);
	const entry = stagedFixture(home);
	const promptLog = join(home.home, "prompts.jsonl");
	process.env.PIKA_MOCK_PROMPT_LOG = promptLog;
	cleanups.push(() => {
		delete process.env.PIKA_MOCK_PROMPT_LOG;
	});
	let link: Link | undefined;
	const env = createDaemonTestEnv({
		home,
		workspace: ws,
		nodeId: () => link?.node ?? "local",
		server: { url: options.server.url, credential: options.server.token },
		cloudEntryPath: entry,
		...(options.cloudTransitionRetryMs !== undefined ? { cloudTransitionRetryMs: options.cloudTransitionRetryMs } : {}),
		beforeDaemon: (h, w) => {
			const cfg = loadConfig(h);
			cfg.roots = [w.dir];
			cfg.buildNumber = BUILD_NUMBER;
			cfg.cloudControl = { mode: options.mode ?? "propose-only" };
			cfg.tenantId = TENANT;
			cfg.pairingGen = PAIRING_GEN;
			saveConfig(h, cfg);
		},
	});
	cleanups.push(() => void env.cleanup());
	const identity = await loadIdentity(home);
	link = new Link({ paths: home, daemon: env.daemon, identity, log: () => {} });
	env.daemon.setCloudTransport((frame) => link!.sendRaw(frame));
	link.start();
	cleanups.push(() => link!.stop());
	await until(() => env.daemon.cloudControlState().controlReady && link!.connected, 10_000, "linked control ready");
	const client = env.connect("admin");
	return { env, link, client, home, ws, promptLog, events: options.server.receivedEvents };
}

describe("RFC-015 P1-4 — Durable source_transitions resend on reconnect and dropped-frame retry", () => {
	it("resends offline E2E agent.take_over handed_off cloud_agent.event on reconnect and stops after cloud_agent.event_ack", async () => {
		const server = await createCloudLinkServer();
		const ctx = await makeLinkedPhase3Env({ server });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1", nodeId: ctx.link.node })).ok).toBe(true);

		// Start a running Bot turn while online.
		const runReq = makeCloudRequest({
			op: "agent.send",
			nodeId: ctx.link.node,
			authority: authorityFor({
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "STAY_RUNNING" },
			taskId: "t-offline-to",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(runReq)).ok).toBe(true);
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "bot busy");

		// Go offline before local E2E takeover.
		server.allowConnect = false;
		server.disconnectAll();
		await until(() => !ctx.env.daemon.cloudControlState().controlReady && !ctx.link.connected, 10_000, "link offline");

		// Owner takes over locally while offline.
		const takeOver = await ctx.client.request<AgentTakeOverResult>("agent.take_over", { agentId: agent.agentId });
		expect(takeOver).toEqual({
			agentId: agent.agentId,
			sessionId: agent.sessionId,
			controllerGeneration: 2,
			controllerActor: "actor:human:owner",
			handedOff: true,
		});

		// Persisted unacked in node.sqlite and NOT yet delivered while offline.
		let db = openNodeDb(ctx.home.db);
		let unackedRows = listUnackedSourceTransitions(db, PAIRING_GEN);
		db.close();
		expect(unackedRows).toHaveLength(1);
		const handedOffRow = unackedRows[0]!;
		expect(handedOffRow.session_id).toBe(agent.sessionId);
		expect(handedOffRow.controller_generation).toBe(2);
		expect(handedOffRow.acked).toBe(0);
		expect(server.receivedEvents.filter((e) => e.handedOff === true)).toHaveLength(0);

		// Reconnect -> welcome completes -> daemon automatically resends handed_off -> server ACKs -> acked = 1.
		server.allowConnect = true;
		ctx.link.reconnectNow();
		await until(() => server.receivedEvents.some((e) => e.sessionId === agent.sessionId && e.handedOff === true), 10_000, "handed_off resent");
		await until(() => {
			const d = openNodeDb(ctx.home.db);
			try {
				return listUnackedSourceTransitions(d, PAIRING_GEN).length === 0;
			} finally {
				d.close();
			}
		}, 10_000, "handed_off acked");

		const resent = server.receivedEvents.filter((e) => e.sessionId === agent.sessionId && e.handedOff === true);
		expect(resent).toHaveLength(1);
		expect(resent[0]).toEqual(buildCloudAgentEventFrameFromTransition(handedOffRow, ctx.link.node!));

		// Next reconnect MUST NOT resend the already-acked transition.
		const prevConnections = server.connections;
		server.disconnectAll();
		await until(() => !ctx.env.daemon.cloudControlState().controlReady, 10_000, "disconnected before second reconnect");
		ctx.link.reconnectNow();
		await until(
			() => server.connections > prevConnections && ctx.env.daemon.cloudControlState().controlReady && ctx.link.connected,
			10_000,
			"second reconnect ready",
		);
		await new Promise((r) => setTimeout(r, 60));
		expect(server.receivedEvents.filter((e) => e.sessionId === agent.sessionId && e.handedOff === true)).toHaveLength(1);

		db = openNodeDb(ctx.home.db);
		try {
			unackedRows = listUnackedSourceTransitions(db, PAIRING_GEN);
			expect(unackedRows).toHaveLength(0);
		} finally {
			db.close();
		}
	});

	it("resends offline turn_settled cloud_agent.event (with admissionId & opId) on reconnect and marks acked = 1", async () => {
		const server = await createCloudLinkServer();
		const ctx = await makeLinkedPhase3Env({ server });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1", nodeId: ctx.link.node })).ok).toBe(true);

		const makeLinkedSendReq = (message: string, taskId: string, admissionId: string) => {
			const authority = authorityFor({
				admissionId,
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			});
			const params = { sessionId: agent.sessionId, agentId: agent.agentId, message };
			const opId = computeCloudOpId({
				tenantId: TENANT,
				pairingGen: PAIRING_GEN,
				conversationId: authority.controller.conversationId,
				runEpoch: 1,
				taskId,
				op: "agent.send",
				nodeId: ctx.link.node!,
				expiresAt: authority.expiresAt,
			});
			const payloadDigest = computeCloudPayloadDigest({
				tenantId: TENANT,
				pairingGen: PAIRING_GEN,
				authority,
				params,
				runEpoch: 1,
				taskId,
				expiresAt: authority.expiresAt,
			});
			return {
				opId,
				frame: {
					type: "cloud_agent.req",
					opId,
					runEpoch: 1,
					taskId,
					payloadDigest,
					connGen: 1,
					op: "agent.send",
					authority,
					params,
				} as Record<string, unknown>,
			};
		};

		const busyReq = makeLinkedSendReq("STAY_RUNNING", "t-offline-busy", "adm-offline-busy");
		expect((await ctx.env.daemon.handleCloudAgentRequest(busyReq.frame)).ok).toBe(true);
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "busy turn running");

		const followReq = makeLinkedSendReq("offline completion prompt", "t-offline-complete", "adm-offline-complete");
		expect((await ctx.env.daemon.handleCloudAgentRequest(followReq.frame)).ok).toBe(true);

		// Go offline before the turn settles.
		server.allowConnect = false;
		server.disconnectAll();
		await until(() => !ctx.env.daemon.cloudControlState().controlReady && !ctx.link.connected, 10_000, "link offline");

		// Abort STAY_RUNNING so the queued turn runs and completes while offline.
		await ctx.client.request("agent.command", { agentId: agent.agentId, command: { type: "abort" } });
		await until(
			() => {
				const d = openNodeDb(ctx.home.db);
				try {
					return listUnackedSourceTransitions(d, PAIRING_GEN).some((r) => r.payload_json.includes("reply:offline completion prompt"));
				} finally {
					d.close();
				}
			},
			10_000,
			"offline turn_settled persisted",
		);
		expect(server.receivedEvents).toHaveLength(0);

		const db = openNodeDb(ctx.home.db);
		const pendingBeforeReconnect = listUnackedSourceTransitions(db, PAIRING_GEN);
		db.close();
		const completionRow = pendingBeforeReconnect.find((r) => r.payload_json.includes("reply:offline completion prompt"))!;
		expect(completionRow.acked).toBe(0);

		// Reconnect -> welcome completes -> daemon resends exact turn_settled event -> ACK marks acked = 1.
		server.allowConnect = true;
		ctx.link.reconnectNow();
		await until(
			() => server.receivedEvents.some((e) => e.sessionId === agent.sessionId && e.summary === "reply:offline completion prompt"),
			10_000,
			"turn_settled resent",
		);
		await until(() => {
			const d = openNodeDb(ctx.home.db);
			try {
				return listUnackedSourceTransitions(d, PAIRING_GEN).length === 0;
			} finally {
				d.close();
			}
		}, 10_000, "all offline transitions acked");

		const delivered = server.receivedEvents.find(
			(e) => e.sessionId === agent.sessionId && e.summary === "reply:offline completion prompt",
		)!;
		expect(delivered).toEqual(buildCloudAgentEventFrameFromTransition(completionRow, ctx.link.node!));
		expect(delivered).toMatchObject({
			type: "cloud_agent.event",
			sessionId: agent.sessionId,
			controllerGen: 1,
			pairingGen: PAIRING_GEN,
			eventType: "turn_settled",
			botEpoch: 1,
			humanHinted: false,
			summary: "reply:offline completion prompt",
			admissionId: "adm-offline-complete",
			opId: followReq.opId,
		});
	});

	it("retransmits a dropped cloud_agent.event via bounded retry timer until cloud_agent.event_ack arrives, then stops", async () => {
		let seen = 0;
		const server = await createCloudLinkServer({
			onCloudEvent: (ev) => {
				if (ev.handedOff === true) {
					seen++;
					// Drop the first 2 deliveries (no ACK), ACK on the 3rd!
					return seen >= 3;
				}
				return true;
			},
		});
		const ctx = await makeLinkedPhase3Env({ server, cloudTransitionRetryMs: 40 });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1", nodeId: ctx.link.node })).ok).toBe(true);

		await ctx.client.request<AgentTakeOverResult>("agent.take_over", { agentId: agent.agentId });

		await until(
			() => server.receivedEvents.filter((e) => e.sessionId === agent.sessionId && e.handedOff === true).length >= 3,
			10_000,
			"dropped event retransmitted until ack",
		);
		await until(() => {
			const d = openNodeDb(ctx.home.db);
			try {
				return listUnackedSourceTransitions(d, PAIRING_GEN).length === 0;
			} finally {
				d.close();
			}
		}, 10_000, "acked after retry");

		const deliveries = server.receivedEvents.filter((e) => e.sessionId === agent.sessionId && e.handedOff === true);
		expect(deliveries).toHaveLength(3);
		expect(deliveries[1]).toEqual(deliveries[0]);
		expect(deliveries[2]).toEqual(deliveries[0]);

		// Retry timer MUST stop once acked = 1 (zero extra deliveries after > 3 retry intervals).
		await new Promise((r) => setTimeout(r, 150));
		expect(server.receivedEvents.filter((e) => e.sessionId === agent.sessionId && e.handedOff === true)).toHaveLength(3);
	});
});

describe("RFC-015 P1-5 — Busy Bot-controlled Agent steer routes to Owner Hint (never mid-turn worker steer)", () => {
	it("queues { type: 'steer' } on a busy Bot-controlled agent as a data-only Owner Hint without steering the active worker", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);

		// Make Bot-controlled agent busy.
		const busyReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "STAY_RUNNING" },
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(busyReq)).ok).toBe(true);
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "bot busy");

		// Busy owner sends { type: "steer", message: "remember edge case" } -> MUST NOT steer worker mid-turn!
		const steerReply = await ctx.client.request<{ response: { command: string; data?: Record<string, unknown> }; agent?: AgentInfo }>(
			"agent.command",
			{
				agentId: agent.agentId,
				command: { type: "steer", message: "remember edge case", messageId: "steer-hint-1" },
			},
		);
		expect(steerReply.response).toEqual({
			command: "prompt",
			data: { disposition: "queued", humanHinted: true },
		});
		expect(steerReply.agent?.controller?.actorKind).toBe("bot");
		expect(readPromptLog(ctx.promptLog).filter((e) => e.kind === "steer")).toHaveLength(0);
		expect(readPromptLog(ctx.promptLog).some((e) => e.message === "remember edge case")).toBe(false);

		// Idempotent replay with same messageId returns cached Owner Hint response without double-enqueueing.
		const steerReplay = await ctx.client.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "steer", message: "remember edge case", messageId: "steer-hint-1" },
		});
		expect(steerReplay.response.data).toMatchObject({ disposition: "queued", humanHinted: true });

		// follow_up remains refused with controller_active_takeover_required.
		const followUpErr = await ctx.client.requestError("agent.command", {
			agentId: agent.agentId,
			command: { type: "follow_up", message: "still refused" },
		});
		expect(followUpErr.code).toBe("controller_active_takeover_required");

		// Once active Bot turn finishes, the queued Owner Hint dispatches as a data-only prompt (never steer),
		// emitting cloud_agent.event with humanHinted = true while preserving Bot control.
		await ctx.client.request("agent.command", { agentId: agent.agentId, command: { type: "abort" } });
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "remember edge case"), 10_000, "steer hint dispatched");
		const logEntries = readPromptLog(ctx.promptLog);
		expect(logEntries.filter((e) => e.kind === "steer")).toHaveLength(0);
		const hintEntry = logEntries.find((e) => e.message === "remember edge case")!;
		expect(hintEntry.kind).toBe("prompt");
		expect(hintEntry.cloudTurn?.dataOnly).toBe(true);
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.sessionId === agent.sessionId && e.humanHinted === true),
			10_000,
			"steer owner hint settled event",
		);
		const db = openNodeDb(ctx.home.db);
		try {
			const row = readAgentController(db, agent.sessionId, agent.agentId);
			expect(row?.controller_actor).toBe("actor:bot:bot_1");
			expect(row?.controller_generation).toBe(1);
		} finally {
			db.close();
		}

		// Fail-closed: if #onOwnerHint is absent, steer throws controller_active_takeover_required instead of steering worker.
		ctx.env.daemon.agents.setOnOwnerHint(undefined);
		const noHookErr = await ctx.client.requestError("agent.command", {
			agentId: agent.agentId,
			command: { type: "steer", message: "fail closed without owner hint hook" },
		});
		expect(noHookErr.code).toBe("controller_active_takeover_required");
		expect(readPromptLog(ctx.promptLog).filter((e) => e.kind === "steer")).toHaveLength(0);
	});
});

describe("RFC-015 drift — turn_failed emission & cloud_agent.event usage serialization", () => {
	it("buildCloudAgentEventFrameFromTransition carries structured usage matching parse_cloud_agent_event_usage", () => {
		const row = {
			session_id: "sess-usage",
			controller_generation: 2,
			event_seq: 7,
			pairing_gen: PAIRING_GEN,
			payload_json: JSON.stringify({
				type: "turn_settled",
				botEpoch: 3,
				admissionId: "adm-usage",
				opId: "op-usage",
				usage: {
					turnUuid: "  sess-usage:2:op-usage  ",
					usdMicros: 1250.9,
					tokens: 300,
					pricingStatus: "priced",
					priceSourceVersion: "pricer-v9",
					periodKey: " 2026-12 ",
				},
			}),
			acked: 0,
			created_at: Date.now(),
		};
		const frame = buildCloudAgentEventFrameFromTransition(row, "node-1");
		expect(frame.type).toBe("cloud_agent.event");
		expect(frame.eventType).toBe("turn_settled");
		expect(frame.usage).toEqual({
			turnUuid: "sess-usage:2:op-usage",
			usdMicros: 1250,
			tokens: 300,
			pricingStatus: "priced",
			priceSourceVersion: "pricer-v9",
			periodKey: "2026-12",
		});
		// Rust `parse_cloud_agent_event_usage` ignores frames without a non-empty trimmed turnUuid.
		expect(parseCloudAgentEventUsage({ turnUuid: "   ", tokens: 5 })).toBeUndefined();
		expect(parseCloudAgentEventUsage({ tokens: 5 })).toBeUndefined();
		expect(parseCloudAgentEventUsage("nope")).toBeUndefined();
		// Negative / non-finite deltas clamp to 0 and pricing defaults from usdMicros (Rust parity).
		expect(parseCloudAgentEventUsage({ turnUuid: "tu-1", usdMicros: -5, tokens: -1 })).toEqual({
			turnUuid: "tu-1",
			usdMicros: 0,
			tokens: 0,
			pricingStatus: "unpriced",
			priceSourceVersion: "",
		});
		expect(parseCloudAgentEventUsage({ turnUuid: "tu-2", usdMicros: 10 })).toMatchObject({ pricingStatus: "priced" });
		const bare = buildCloudAgentEventFrameFromTransition(
			{ ...row, payload_json: JSON.stringify({ type: "turn_settled" }) },
			"node-1",
		);
		expect(bare.usage).toBeUndefined();
	});

	it("cloudTurnUsageFromTelemetry sums ALL completed turns (multi-step) and omits usage-less turns", () => {
		const usage = cloudTurnUsageFromTelemetry(
			{
				turns: [
					{ id: "turn-0", turnIndex: 0, ttftMs: 0, thinkingMs: 0, outputMs: 0, toolMs: 0, toolCount: 0, thinkingTokens: 10, outputTokens: 20, costUsd: 0.0001 },
					{ id: "turn-1", turnIndex: 1, ttftMs: 0, thinkingMs: 0, outputMs: 0, toolMs: 0, toolCount: 0, thinkingTokens: 100, outputTokens: 200, costUsd: 0.00125 },
				],
			} as AgentInfo["telemetry"],
			"sess-1:1:op-1",
		);
		expect(usage).toEqual({
			turnUuid: "sess-1:1:op-1",
			usdMicros: 1350,
			tokens: 330,
			pricingStatus: "priced",
			priceSourceVersion: "node-telemetry-v1",
		});
		// Astra P1-2: per-op delta subtracts the pre-turn watermark (earlier turns excluded).
		expect(cloudUsageDelta({ tokens: 30, costUsd: 0.0001 }, { tokens: 330, costUsd: 0.00135 }, "tu")).toEqual({
			turnUuid: "tu",
			usdMicros: 1250,
			tokens: 300,
			pricingStatus: "priced",
			priceSourceVersion: "node-branch-usage-v1",
		});
		expect(cloudUsageDelta(undefined, undefined, "tu")).toBeUndefined();
		expect(cloudUsageDelta({ tokens: 100, costUsd: 0.001 }, { tokens: 100, costUsd: 0.001 }, "tu")).toBeUndefined();
		expect(cloudTurnUsageFromTelemetry(undefined, "tu")).toBeUndefined();
		expect(
			cloudTurnUsageFromTelemetry(
				{ turns: [{ id: "t", turnIndex: 0, ttftMs: 0, thinkingMs: 0, outputMs: 0, toolMs: 0, toolCount: 0 }] } as AgentInfo["telemetry"],
				"tu",
			),
		).toBeUndefined();
	});

	it("worker crash while dispatched emits a durable turn_failed cloud_agent.event and settles the op as unknown", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);

		const sendReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				admissionId: "adm-fail-1",
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "STAY_RUNNING" },
			taskId: "task-fail-1",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(sendReq)).ok).toBe(true);
		const opId = sendReq.opId as string;
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "failing turn running");

		// Crash the worker while the Cloud turn is dispatched. `#onWorkerExit` clears the cloud-turn
		// marker and invokes `setOnCloudTurnFailed` -> daemon `#cloudOnTurnFailed`, which must persist
		// a `turn_failed` transition and emit the exact wire frame (not only a local `unknown` settle).
		ctx.env.daemon.agents.stop(agent.agentId);
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed" && e.sessionId === agent.sessionId),
			10_000,
			"turn_failed callback emitted",
		);
		const failedFrame = ctx.events.find((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed")!;
		expect(failedFrame).toMatchObject({
			type: "cloud_agent.event",
			sessionId: agent.sessionId,
			controllerGen: 1,
			eventType: "turn_failed",
			botEpoch: 1,
			agentId: agent.agentId,
			opId,
		});
		expect(failedFrame.reason).toMatch(/^agent host exited \(code=/);
		const db = openNodeDb(ctx.home.db);
		try {
			const op = readCloudAgentOp(db, opId);
			expect(op?.status).toBe("settled");
			// Astra P1-1: crash + IPC rejection race — exactly one settle wins by opId and it is
			// `unknown` (never auto-replayed); the loser must not append a second `turn_failed`.
			expect(JSON.parse(op!.response_json ?? "{}")).toMatchObject({ outcome: "unknown" });
			expect(ctx.events.filter((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed" && e.opId === opId)).toHaveLength(1);
			const failedRows = listUnackedSourceTransitions(db, PAIRING_GEN).filter((r) => r.payload_json.includes("turn_failed"));
			expect(failedRows).toHaveLength(1);
			expect(buildCloudAgentEventFrameFromTransition(failedRows[0]!, "local")).toMatchObject({
				eventType: "turn_failed",
				opId,
			});
		} finally {
			db.close();
		}
	});

	it("prompt IPC timeout (worker never replies) emits exactly one turn_failed by opId", async () => {
		process.env.PIKA_NODE_AGENT_COMMAND_TIMEOUT_MS = "300";
		cleanups.push(() => delete process.env.PIKA_NODE_AGENT_COMMAND_TIMEOUT_MS);
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);
		const sendReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				admissionId: "adm-timeout-1",
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "NEVER_REPLY" },
			taskId: "task-timeout-1",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(sendReq)).ok).toBe(true);
		const opId = sendReq.opId as string;
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "NEVER_REPLY"), 10_000, "timeout turn dispatched");
		// The mock worker never replies to the prompt IPC: `sendCloudPrompt` times out (300 ms),
		// clears the marker, and MUST settle + emit `turn_failed` exactly once (Astra P1-1) —
		// before the fix this path settled silently with no event at all.
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed" && e.opId === opId),
			10_000,
			"turn_failed on prompt timeout",
		);
		await new Promise((r) => setTimeout(r, 350));
		expect(ctx.events.filter((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed" && e.opId === opId)).toHaveLength(1);
		const db = openNodeDb(ctx.home.db);
		try {
			const op = readCloudAgentOp(db, opId);
			expect(op?.status).toBe("settled");
			expect(JSON.parse(op!.response_json ?? "{}")).toMatchObject({ outcome: "unknown" });
		} finally {
			db.close();
		}
	});

	it("multi-step tool-loop turn usage sums every assistant step (branch delta, not last step only)", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);
		const sendReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				admissionId: "adm-multi-1",
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "MULTI_STEP_USAGE" },
			taskId: "task-multi-1",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(sendReq)).ok).toBe(true);
		const opId = sendReq.opId as string;
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.eventType === "turn_settled" && e.opId === opId),
			10_000,
			"multi-step turn_settled",
		);
		const settled = ctx.events.find((e) => e.type === "cloud_agent.event" && e.eventType === "turn_settled" && e.opId === opId)!;
		const usage = settled.usage as { tokens?: number; usdMicros?: number; pricingStatus?: string };
		// Both steps counted: 140 + 260 tokens, $0.002 + $0.003 (last-step-only would be 260 / 3000).
		expect(usage.tokens).toBe(400);
		expect(usage.usdMicros).toBe(5000);
		expect(usage.pricingStatus).toBe("priced");
	});
});

describe("Astra 6.3 root-layer Node fixes — startup timeout turn_failed & concurrent usage delta", () => {
	it("startup/hydration timeout during a cloud send emits exactly one turn_failed and settles the op unknown", async () => {
		const originalTimeout = timing.agentStartupTimeoutMs;
		const ctx = await makePhase3Env({ mode: "propose-only" });
		cleanups.push(() => {
			timing.agentStartupTimeoutMs = originalTimeout;
			delete process.env.PIKA_MOCK_NEVER_READY;
		});
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);
		// Stop the warm worker so the next cloud send must hydrate a fresh worker, and make the
		// mock worker never send `ready`; then shrink the startup timeout for a fast deterministic test.
		ctx.env.daemon.agents.stop(agent.agentId);
		await until(
			() => !ctx.env.daemon.agents.workerDiagnostics().some((w) => w.agentId === agent.agentId),
			5_000,
			"warm worker stopped",
		);
		process.env.PIKA_MOCK_NEVER_READY = "1";
		timing.agentStartupTimeoutMs = 200;

		const sendReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				admissionId: "adm-startup-timeout-1",
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "STARTUP_TIMEOUT" },
			taskId: "task-startup-timeout-1",
		});
		const res = await ctx.env.daemon.handleCloudAgentRequest(sendReq);
		expect(res.ok).toBe(true);
		const opId = sendReq.opId as string;
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed" && e.opId === opId),
			10_000,
			"turn_failed on startup/hydration timeout",
		);
		// Wait past the child-exit race: the exact same opId must still have exactly one turn_failed.
		await new Promise((r) => setTimeout(r, 350));
		expect(
			ctx.events.filter((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed" && e.opId === opId),
		).toHaveLength(1);
		const db = openNodeDb(ctx.home.db);
		try {
			const op = readCloudAgentOp(db, opId);
			expect(op?.status).toBe("settled");
			expect(JSON.parse(op?.response_json ?? "{}")).toMatchObject({ outcome: "unknown" });
		} finally {
			db.close();
		}
	});

	it("usage delta snapshots before clearing the active marker/awaiting summary so a concurrent next send cannot contaminate it", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);
		const agents = ctx.env.daemon.agents;
		const originalReadLatest = agents.readLatestAssistantTextAsync.bind(agents);
		let summaryCalls = 0;
		let releaseFirstSummary!: () => void;
		const firstSummaryGate = new Promise<void>((resolve) => {
			releaseFirstSummary = resolve;
		});
		agents.readLatestAssistantTextAsync = async (agentId: string) => {
			summaryCalls++;
			if (summaryCalls === 1) await firstSummaryGate;
			return originalReadLatest(agentId);
		};
		cleanups.push(() => {
			agents.readLatestAssistantTextAsync = originalReadLatest;
		});

		const op1Req = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				admissionId: "adm-usage-race-1",
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "USAGE 150 0.003" },
			taskId: "task-usage-race-1",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(op1Req)).ok).toBe(true);
		const op1 = op1Req.opId as string;
		await until(() => summaryCalls >= 1, 10_000, "first settled turn awaiting summary");

		// With the first op paused inside `#cloudOnTurnSettled`'s summary await, a second cloud send
		// starts and completes concurrently; its usage must NOT leak into the first op's delta.
		const op2Req = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				admissionId: "adm-usage-race-2",
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "USAGE 400 0.009" },
			taskId: "task-usage-race-2",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(op2Req)).ok).toBe(true);
		const op2 = op2Req.opId as string;
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.eventType === "turn_settled" && e.opId === op2),
			10_000,
			"concurrent second turn_settled",
		);
		releaseFirstSummary();
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.eventType === "turn_settled" && e.opId === op1),
			10_000,
			"first turn_settled",
		);
		const settledFor = (opId: string) =>
			ctx.events.find((e) => e.type === "cloud_agent.event" && e.eventType === "turn_settled" && e.opId === opId) as
				| { usage?: { tokens?: number; usdMicros?: number } }
				| undefined;
		expect(settledFor(op1)?.usage).toMatchObject({ tokens: 150, usdMicros: 3000 });
		expect(settledFor(op2)?.usage).toMatchObject({ tokens: 400, usdMicros: 9000 });
	});

	it("idle arriving before prompt rejection emits exactly ONE terminal event (turn_failed)", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);
		const agents = ctx.env.daemon.agents;
		const originalReadLatest = agents.readLatestAssistantTextAsync.bind(agents);
		let summaryCalls = 0;
		let releaseSummary!: () => void;
		const summaryGate = new Promise<void>((resolve) => {
			releaseSummary = resolve;
		});
		agents.readLatestAssistantTextAsync = async (agentId: string) => {
			summaryCalls++;
			if (summaryCalls === 1) await summaryGate;
			return originalReadLatest(agentId);
		};
		cleanups.push(() => {
			agents.readLatestAssistantTextAsync = originalReadLatest;
		});

		const req = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				admissionId: "adm-idle-reject-1",
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "IDLE_THEN_REJECT" },
			taskId: "task-idle-reject-1",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(req)).ok).toBe(true);
		const opId = req.opId as string;
		// Idle arrives first -> #cloudOnTurnSettled consumes the marker and awaits the summary;
		// then the prompt rejection wins the per-opId terminal guard with `turn_failed`.
		await until(() => summaryCalls >= 1, 10_000, "idle settled handler awaiting summary");
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed" && e.opId === opId),
			10_000,
			"turn_failed after idle/rejection race",
		);
		releaseSummary();
		await new Promise((r) => setTimeout(r, 300));
		const terminal = ctx.events.filter(
			(e) =>
				e.type === "cloud_agent.event" &&
				e.opId === opId &&
				(e.eventType === "turn_failed" || e.eventType === "turn_settled"),
		);
		expect(terminal).toHaveLength(1);
		expect(terminal[0]?.eventType).toBe("turn_failed");
		const db = openNodeDb(ctx.home.db);
		try {
			const op = readCloudAgentOp(db, opId);
			expect(op?.status).toBe("settled");
			expect(JSON.parse(op?.response_json ?? "{}")).toMatchObject({ outcome: "unknown" });
			const settledTransitions = listUnackedSourceTransitions(db, PAIRING_GEN).filter((row) => {
				try {
					return JSON.parse(row.payload_json).opId === opId;
				} catch {
					return false;
				}
			});
			expect(settledTransitions).toHaveLength(1);
		} finally {
			db.close();
		}
	});
});

describe("Bot Board commit 14 — a failed Agent is told as failed", () => {
	it("a turn cut off by a restart is told once", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const now = Date.now();
		const db = openNodeDb(ctx.home.db);
		try {
			runInTransaction(db, () => {
				upsertAgentController(db, {
					sessionId: "sess-restart",
					agentId: "agent-restart",
					pairingGen: PAIRING_GEN,
					controllerActor: "actor:bot:bot_1",
					botId: "bot_1",
					conversationId: "conv-p3",
					controllerGeneration: 1,
					botEpoch: 1,
					trustClass: "owner_trusted",
					projectId: "proj-1",
					execFloor: "propose-only",
					allowedTools: ["read"],
					allowedMemoryScopes: [],
					maxTurns: null,
				});
				insertCloudAgentOp(db, {
					opId: "op-restart-1",
					pairingGen: PAIRING_GEN,
					op: "agent.send",
					runEpoch: 1,
					taskId: "task-restart-1",
					payloadDigest: "digest-restart",
					expiresAt: now + 60_000,
					botEpoch: 1,
					status: "dispatched",
					agentId: "agent-restart",
					sessionId: "sess-restart",
					controllerGeneration: 1,
					immutableCommandJson: JSON.stringify({ message: "CUT_OFF" }),
				});
			});
		} finally {
			db.close();
		}

		// A killed daemon leaves the op `dispatched`; the next start must settle it and tell the Bot.
		const restarted = ctx.env.restart();
		restarted.failCutOffCloudTurns();
		const events: Record<string, unknown>[] = [];
		restarted.setCloudTransport((frame) => {
			events.push(frame);
			return true;
		});
		restarted.setCloudControlReady(true, true);
		await until(
			() => events.some((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed"),
			5_000,
			"turn_failed after restart",
		);
		const failed = events.filter((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed");
		expect(failed).toHaveLength(1);
		expect(failed[0]).toMatchObject({
			sessionId: "sess-restart",
			controllerGen: 1,
			eventType: "turn_failed",
			agentId: "agent-restart",
			reason: "The machine restarted.",
			opId: "op-restart-1",
		});
		const check = openNodeDb(ctx.home.db);
		try {
			const op = readCloudAgentOp(check, "op-restart-1");
			expect(op?.status).toBe("settled");
			expect(JSON.parse(op?.response_json ?? "{}")).toMatchObject({ outcome: "unknown" });
		} finally {
			check.close();
		}

		// A second start finds nothing dispatched and adds no second event.
		const again = ctx.env.restart();
		again.failCutOffCloudTurns();
		const againEvents: Record<string, unknown>[] = [];
		again.setCloudTransport((frame) => {
			againEvents.push(frame);
			return true;
		});
		again.setCloudControlReady(true, true);
		// The unacked first event is resent with the same eventSeq; no second one is made.
		for (const frame of againEvents.filter((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed")) {
			expect(frame.eventSeq).toBe(1);
		}
		const check2 = openNodeDb(ctx.home.db);
		try {
			const rows = check2
				.prepare("SELECT payload_json FROM source_transitions WHERE payload_json LIKE '%turn_failed%'")
				.all() as Array<{ payload_json: string }>;
			expect(rows).toHaveLength(1);
		} finally {
			check2.close();
		}
	});

	it("old and taken over turns are settled without an event", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const now = Date.now();
		const db = openNodeDb(ctx.home.db);
		const seedController = (
			sessionId: string,
			agentId: string,
			bot: boolean,
			generation: number,
		) => {
			upsertAgentController(db, {
				sessionId,
				agentId,
				pairingGen: PAIRING_GEN,
				controllerActor: bot ? "actor:bot:bot_1" : "actor:human:owner",
				botId: bot ? "bot_1" : null,
				conversationId: bot ? "conv-p3" : null,
				controllerGeneration: generation,
				botEpoch: bot ? 1 : null,
				trustClass: "owner_trusted",
				projectId: "proj-1",
				execFloor: "propose-only",
				allowedTools: ["read"],
				allowedMemoryScopes: [],
				maxTurns: null,
			});
		};
		const seedDispatched = (
			opId: string,
			sessionId: string,
			agentId: string,
			generation: number,
			createdAt?: number,
		) => {
			insertCloudAgentOp(db, {
				opId,
				pairingGen: PAIRING_GEN,
				op: "agent.send",
				runEpoch: 1,
				taskId: `task-${opId}`,
				payloadDigest: `digest-${opId}`,
				expiresAt: now + 60_000,
				botEpoch: 1,
				status: "dispatched",
				agentId,
				sessionId,
				controllerGeneration: generation,
				immutableCommandJson: JSON.stringify({ message: "CUT_OFF" }),
			});
			if (createdAt !== undefined) {
				db.prepare("UPDATE cloud_agent_ops SET created_at = ? WHERE op_id = ?").run(createdAt, opId);
			}
		};
		try {
			runInTransaction(db, () => {
				// Old generation: the controller already moved on.
				seedController("sess-old-gen", "agent-old-gen", true, 2);
				seedDispatched("op-old-gen", "sess-old-gen", "agent-old-gen", 1);
				// Taken over: the controller is the owner now.
				seedController("sess-taken", "agent-taken", false, 2);
				seedDispatched("op-taken", "sess-taken", "agent-taken", 2);
				// Older than one day: an old leftover must not wake the Bot for a paid turn.
				seedController("sess-ancient", "agent-ancient", true, 1);
				seedDispatched("op-ancient", "sess-ancient", "agent-ancient", 1, now - 2 * 86_400_000);
				// No controller at all.
				seedDispatched("op-orphan", "sess-orphan", "agent-orphan", 1);
			});
		} finally {
			db.close();
		}

		const restarted = ctx.env.restart();
		restarted.failCutOffCloudTurns();
		const events: Record<string, unknown>[] = [];
		restarted.setCloudTransport((frame) => {
			events.push(frame);
			return true;
		});
		restarted.setCloudControlReady(true, true);
		expect(events.filter((e) => e.type === "cloud_agent.event")).toHaveLength(0);
		const check = openNodeDb(ctx.home.db);
		try {
			for (const opId of ["op-old-gen", "op-taken", "op-ancient", "op-orphan"]) {
				const op = readCloudAgentOp(check, opId);
				expect(op?.status).toBe("settled");
				expect(JSON.parse(op?.response_json ?? "{}")).toMatchObject({ outcome: "unknown" });
			}
			const rows = check
				.prepare("SELECT payload_json FROM source_transitions WHERE payload_json LIKE '%turn_failed%'")
				.all() as Array<{ payload_json: string }>;
			expect(rows).toHaveLength(0);
		} finally {
			check.close();
		}
	});

	it("a take over settles a dispatched turn without an event", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);
		const sendReq = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				admissionId: "adm-takeover-1",
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "STAY_RUNNING" },
			taskId: "task-takeover-1",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(sendReq)).ok).toBe(true);
		const opId = sendReq.opId as string;
		await until(() => readPromptLog(ctx.promptLog).some((e) => e.message === "STAY_RUNNING"), 10_000, "turn dispatched");
		const takeOver = await ctx.client.request<AgentTakeOverResult>("agent.take_over", { agentId: agent.agentId });
		expect(takeOver.controllerGeneration).toBe(2);
		const db = openNodeDb(ctx.home.db);
		try {
			const op = readCloudAgentOp(db, opId);
			expect(op?.status).toBe("settled");
		} finally {
			db.close();
		}
		await new Promise((r) => setTimeout(r, 200));
		expect(
			ctx.events.filter((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed" && e.opId === opId),
		).toHaveLength(0);
	});

	it("a turn that ends on a provider error reaches the Bot as failed, with its reason, and its cost is counted once", async () => {
		const ctx = await makePhase3Env({ mode: "propose-only" });
		const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ctx.ws.dir },
		});
		expect((await cloudAssign(ctx, agent, { botId: "bot_1" })).ok).toBe(true);
		const req = makeCloudRequest({
			op: "agent.send",
			authority: authorityFor({
				admissionId: "adm-provider-error-1",
				actor: { kind: "bot", id: "bot_1" },
				controller: { actor: { kind: "bot", id: "bot_1" }, conversationId: "conv-p3", controllerGeneration: 1, botEpoch: 1 },
			}),
			params: { sessionId: agent.sessionId, agentId: agent.agentId, message: "TURN_ERROR_USAGE 320 0.004 401 invalid api key" },
			taskId: "task-provider-error-1",
		});
		expect((await ctx.env.daemon.handleCloudAgentRequest(req)).ok).toBe(true);
		const opId = req.opId as string;
		await until(
			() => ctx.events.some((e) => e.type === "cloud_agent.event" && e.eventType === "turn_failed" && e.opId === opId),
			10_000,
			"turn_failed for a provider error",
		);
		await new Promise((r) => setTimeout(r, 200));
		const terminal = ctx.events.filter(
			(e) =>
				e.type === "cloud_agent.event" &&
				e.opId === opId &&
				(e.eventType === "turn_failed" || e.eventType === "turn_settled"),
		);
		expect(terminal).toHaveLength(1);
		expect(terminal[0]).toMatchObject({
			eventType: "turn_failed",
			agentId: agent.agentId,
			reason: "The model provider refused the request: the key is not valid.",
			usage: { tokens: 320, usdMicros: 4000 },
		});
		const db = openNodeDb(ctx.home.db);
		try {
			const op = readCloudAgentOp(db, opId);
			expect(op?.status).toBe("settled");
			expect(JSON.parse(op?.response_json ?? "{}")).toMatchObject({
				outcome: "error",
				reason: "The model provider refused the request: the key is not valid.",
			});
		} finally {
			db.close();
		}
	});

	it("a process that loses the socket leaves a dispatched op alone", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		ensureDirs(home);
		saveConfig(home, { version: 1, roots: [ws.dir] });
		const now = Date.now();
		const db = openNodeDb(home.db);
		try {
			runInTransaction(db, () => {
				upsertAgentController(db, {
					sessionId: "sess-loser",
					agentId: "agent-loser",
					pairingGen: PAIRING_GEN,
					controllerActor: "actor:bot:bot_1",
					botId: "bot_1",
					conversationId: "conv-p3",
					controllerGeneration: 1,
					botEpoch: 1,
					trustClass: "owner_trusted",
					projectId: "proj-1",
					execFloor: "propose-only",
					allowedTools: ["read"],
					allowedMemoryScopes: [],
					maxTurns: null,
				});
				insertCloudAgentOp(db, {
					opId: "op-loser",
					pairingGen: PAIRING_GEN,
					op: "agent.send",
					runEpoch: 1,
					taskId: "task-loser",
					payloadDigest: "digest-loser",
					expiresAt: now + 60_000,
					botEpoch: 1,
					status: "dispatched",
					agentId: "agent-loser",
					sessionId: "sess-loser",
					controllerGeneration: 1,
					immutableCommandJson: JSON.stringify({ message: "RUNNING" }),
				});
			});
		} finally {
			db.close();
		}
		const server = createNetServer();
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(home.socket, resolve);
		});
		cleanups.push(() => {
			server.close();
		});
		const running = await runDaemon(home, {
			daemonOptions: { agentOptions: { workerPath: join(process.cwd(), "tests", "fixtures", "mock-agent-host.mjs") } },
		});
		expect(running).toBeUndefined();
		const check = openNodeDb(home.db);
		try {
			const op = readCloudAgentOp(check, "op-loser");
			expect(op?.status).toBe("dispatched");
			const rows = check
				.prepare("SELECT payload_json FROM source_transitions WHERE payload_json LIKE '%turn_failed%'")
				.all() as Array<{ payload_json: string }>;
			expect(rows).toHaveLength(0);
		} finally {
			check.close();
		}
	});

	it("a database that cannot be opened is logged and the daemon still starts", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		ensureDirs(home);
		saveConfig(home, { version: 1, roots: [ws.dir] });
		writeFileSync(home.db, "not a sqlite database");
		const logs: string[] = [];
		const daemon = new Daemon({
			paths: home,
			account: { home: ws.dir, user: "tester", shell: "/bin/sh" },
			log: (line) => logs.push(line),
		});
		cleanups.push(() => void daemon.shutdown());
		daemon.failCutOffCloudTurns();
		expect(logs.some((line) => line.includes("failed to settle cut-off cloud turns"))).toBe(true);
	});
});
