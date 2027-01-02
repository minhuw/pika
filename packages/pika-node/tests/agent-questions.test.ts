/**
 * Bot Board commit 18 — questions of Agents, node side: a Bot-controlled Agent's `ask_user`
 * is reported as `question_asked`/`question_closed` `cloud_agent.event`s under the controller's
 * current generation, answered/dismissed through `agent_question_answer` or `agent.respond`,
 * refused a second time, and closed by a crash/restart or Take over.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo, AgentTakeOverResult } from "@pika/protocol/protocol";
import {
	appendSourceTransition,
	readAgentController,
	upsertAgentController,
	type CloudAgentSessionBinding,
} from "../src/cloud-agent.ts";
import { openNodeDb, runInTransaction } from "../src/node-db.ts";
import {
	createDaemonTestEnv,
	errorCode,
	REAL_AGENT_WORKER,
	tempHome,
	tempWorkspace,
	until,
	type DaemonTestEnv,
} from "./support.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

const PAIRING_GEN = 1;
const BOT_ID = "bot_1";
const CONVERSATION_ID = "conv-q";

interface QuestionEnv {
	env: DaemonTestEnv;
	client: ReturnType<DaemonTestEnv["connect"]>;
	home: ReturnType<typeof tempHome>;
	ws: ReturnType<typeof tempWorkspace>;
	events: Record<string, unknown>[];
}

async function makeQuestionEnv(
	agentOptions?: NonNullable<Parameters<typeof createDaemonTestEnv>[0]>["agentOptions"],
): Promise<QuestionEnv> {
	const home = tempHome();
	const ws = tempWorkspace();
	cleanups.push(home.cleanup, ws.cleanup);
	const env = createDaemonTestEnv({
		home,
		workspace: ws,
		config: { pairingGen: PAIRING_GEN, cloudControl: { mode: "propose-only" } },
		...(agentOptions ? { agentOptions } : {}),
	});
	cleanups.push(() => env.cleanup());
	const events: Record<string, unknown>[] = [];
	env.daemon.setCloudTransport((frame) => {
		events.push(frame);
		return true;
	});
	env.daemon.setCloudControlReady(true, true);
	const client = env.connect("admin");
	return { env, client, home, ws, events };
}

async function setupBotControlledAgent(ctx: QuestionEnv): Promise<AgentInfo> {
	const { agent } = await ctx.client.request<{ agent: AgentInfo }>("agent.spawn", {
		profile: { kind: "coding", cwd: ctx.ws.dir },
	});
	const db = openNodeDb(ctx.home.db);
	try {
		runInTransaction(db, () => {
			upsertAgentController(db, {
				sessionId: agent.sessionId,
				agentId: agent.agentId,
				pairingGen: PAIRING_GEN,
				controllerActor: `actor:bot:${BOT_ID}`,
				botId: BOT_ID,
				conversationId: CONVERSATION_ID,
				controllerGeneration: 1,
				botEpoch: 1,
				trustClass: "owner_trusted",
				projectId: null,
				execFloor: "propose-only",
				allowedTools: ["read", "ask_user"],
				allowedMemoryScopes: [],
				maxTurns: null,
			});
		});
	} finally {
		db.close();
	}
	ctx.env.daemon.agents.setCloudBinding(agent.agentId, {
		pairingId: "pair-1",
		tenantId: "tenant-q",
		pairingGen: PAIRING_GEN,
		sessionId: agent.sessionId,
		agentId: agent.agentId,
		controllerActor: `actor:bot:${BOT_ID}`,
		botId: BOT_ID,
		conversationId: CONVERSATION_ID,
		controllerGeneration: 1,
		botEpoch: 1,
		trustClass: "owner_trusted",
		projectId: null,
		execFloor: "propose-only",
		allowedTools: ["read", "ask_user"],
		allowedMemoryScopes: [],
	});
	return agent;
}

async function askUser(ctx: QuestionEnv, agent: AgentInfo, requestId: string): Promise<void> {
	await ctx.env.daemon.agents.sendCloudPrompt(agent.agentId, {
		message: `TRIGGER_ASK_USER ${requestId}`,
		dataOnly: true,
	});
	await until(
		() => ctx.env.daemon.agents.getPendingRequest(agent.agentId, requestId) !== undefined,
		10_000,
		`pending ask_user ${requestId}`,
	);
	await until(
		() => cloudEvents(ctx, "question_asked").some((event) => event.requestId === requestId),
		5_000,
		`question_asked ${requestId}`,
	);
}

function cloudEvents(ctx: QuestionEnv, eventType: string): Record<string, unknown>[] {
	return ctx.events.filter((event) => event.type === "cloud_agent.event" && event.eventType === eventType);
}

const realAgentOptions = {
	workerPath: REAL_AGENT_WORKER,
	injectFauxProvider: true,
	skipAgentModules: false,
} as const;

async function makeRealQuestionEnv(): Promise<QuestionEnv> {
	return await makeQuestionEnv(realAgentOptions as NonNullable<Parameters<typeof createDaemonTestEnv>[0]>["agentOptions"]);
}

/** Spawns a real agent-host worker already bound to a Cloud controller (Bot or owner). */
async function spawnRealCloudAgent(
	ctx: QuestionEnv,
	opts: {
		agentId: string;
		sessionId: string;
		controllerActor: string;
		botId?: string;
		allowedTools: string[];
	},
): Promise<AgentInfo> {
	const { agentId, sessionId, controllerActor, botId, allowedTools } = opts;
	const binding: CloudAgentSessionBinding = {
		pairingId: "pair-1",
		pairingGen: PAIRING_GEN,
		sessionId,
		agentId,
		controllerActor,
		...(botId ? { botId, conversationId: CONVERSATION_ID, botEpoch: 1 } : {}),
		controllerGeneration: 1,
		trustClass: "owner_trusted",
		projectId: null,
		execFloor: "propose-only",
		allowedTools,
		allowedMemoryScopes: [],
	};
	const db = openNodeDb(ctx.home.db);
	try {
		runInTransaction(db, () => {
			upsertAgentController(db, {
				sessionId,
				agentId,
				pairingGen: PAIRING_GEN,
				controllerActor,
				botId: botId ?? null,
				conversationId: botId ? CONVERSATION_ID : null,
				controllerGeneration: 1,
				botEpoch: botId ? 1 : null,
				trustClass: "owner_trusted",
				projectId: null,
				execFloor: "propose-only",
				allowedTools,
				allowedMemoryScopes: [],
				maxTurns: null,
			});
		});
	} finally {
		db.close();
	}
	const { agent } = await ctx.env.daemon.agents.spawnCloudControlled({
		agentId,
		sessionId,
		cwd: ctx.ws.dir,
		provider: "pika-host-faux",
		model: "test",
		cloud: binding,
	});
	await ctx.client.request("agent.attach", { agentId });
	return agent;
}

/** Sends a prompt through the Cloud path and waits for its turn to settle. */
async function promptRealAgent(ctx: QuestionEnv, agentId: string, message: string, timeoutMs = 45_000): Promise<void> {
	const before = ctx.client.inbox.messages.length;
	await ctx.env.daemon.agents.sendCloudPrompt(agentId, { message, dataOnly: true });
	await until(
		() =>
			ctx.client.inbox.messages.slice(before).some(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === agentId &&
					(m.event as { type?: string }).type === "agent_end",
			),
		timeoutMs,
		`agent_end for ${message.slice(0, 40)}`,
	);
}

async function attachedEntries(
	ctx: QuestionEnv,
	agentId: string,
): Promise<Array<{ type?: string; message?: { role?: string; isError?: boolean; content?: Array<{ type?: string; text?: string }> } }>> {
	const attached = await ctx.client.request<{
		entries: Array<{ type?: string; message?: { role?: string; isError?: boolean; content?: Array<{ type?: string; text?: string }> } }>;
	}>("agent.attach", { agentId });
	return attached.entries;
}

function entryText(entry: { message?: { content?: Array<{ type?: string; text?: string }> } }): string {
	return (entry.message?.content ?? [])
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("");
}

function readTransitionPayloads(home: { db: string }, sessionId: string): Array<Record<string, unknown>> {
	const db = openNodeDb(home.db);
	try {
		const rows = db
			.prepare(
				`SELECT controller_generation, event_seq, pairing_gen, payload_json
				 FROM source_transitions WHERE session_id = ?
				 ORDER BY controller_generation ASC, event_seq ASC`,
			)
			.all(sessionId) as Array<{
			controller_generation: number;
			event_seq: number;
			pairing_gen: number;
			payload_json: string;
		}>;
		return rows.map((row) => ({
			controllerGen: row.controller_generation,
			eventSeq: row.event_seq,
			pairingGen: row.pairing_gen,
			...(JSON.parse(row.payload_json) as Record<string, unknown>),
		}));
	} finally {
		db.close();
	}
}

describe("Bot Board commit 18 — questions of Agents, node", () => {
	it("reports asked and closed once", async () => {
		const ctx = await makeQuestionEnv();
		const agent = await setupBotControlledAgent(ctx);
		await askUser(ctx, agent, "ask-1");

		const asked = cloudEvents(ctx, "question_asked").filter((event) => event.requestId === "ask-1");
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatchObject({
			sessionId: agent.sessionId,
			controllerGen: 1,
			eventType: "question_asked",
			agentId: agent.agentId,
			requestId: "ask-1",
			botEpoch: 1,
			questions: [
				{
					question: "Which branch?",
					options: [{ label: "main" }, { label: "feature" }],
				},
			],
		});

		await ctx.client.request("agent.respond", {
			agentId: agent.agentId,
			requestId: "ask-1",
			response: { answers: [{ questionId: "q1", selected: ["opt1"] }] },
		});
		await until(
			() => cloudEvents(ctx, "question_closed").some((event) => event.requestId === "ask-1"),
			5_000,
			"question_closed ask-1",
		);

		const closed = cloudEvents(ctx, "question_closed").filter((event) => event.requestId === "ask-1");
		expect(closed).toHaveLength(1);
		expect(closed[0]).toMatchObject({
			sessionId: agent.sessionId,
			controllerGen: 1,
			eventType: "question_closed",
			agentId: agent.agentId,
			requestId: "ask-1",
			answers: ["main"],
			from: "agent",
		});
		expect(closed[0]?.questions).toBeUndefined();

		const transitions = readTransitionPayloads(ctx.home, agent.sessionId);
		expect(transitions.filter((row) => row.type === "question_asked")).toHaveLength(1);
		const closedRows = transitions.filter((row) => row.type === "question_closed");
		expect(closedRows).toHaveLength(1);
		expect(closedRows[0]).toMatchObject({
			agentId: agent.agentId,
			requestId: "ask-1",
			answers: ["main"],
			from: "agent",
		});
	});

	it("the first answer wins and the second is refused", async () => {
		const ctx = await makeQuestionEnv();
		const agent = await setupBotControlledAgent(ctx);
		await askUser(ctx, agent, "ask-2");

		expect(
			ctx.env.daemon.handleAgentQuestionAnswer({
				sessionId: agent.sessionId,
				controllerGen: 1,
				requestId: "ask-2",
				answers: ["feature"],
				from: "bot",
			}),
		).toBe(true);
		expect(ctx.env.daemon.agents.getPendingRequest(agent.agentId, "ask-2")).toBeUndefined();
		expect(ctx.env.daemon.agents.getAskedQuestionAnswer(agent.agentId, "ask-2")).toEqual({
			answers: ["feature"],
			from: "bot",
		});

		// A second answer through the Agent's view is refused with `already_answered`.
		let refused: unknown;
		try {
			ctx.env.daemon.agents.respond(agent.agentId, "ask-2", {
				answers: [{ questionId: "q1", selected: ["opt1"] }],
			});
		} catch (error) {
			refused = error;
		}
		expect(errorCode(refused)).toBe("already_answered");

		// A repeated frame answer resends the winner's receipt instead of replacing it.
		expect(
			ctx.env.daemon.handleAgentQuestionAnswer({
				sessionId: agent.sessionId,
				controllerGen: 1,
				requestId: "ask-2",
				answers: ["main"],
				from: "owner",
			}),
		).toBe(true);

		await until(
			() => cloudEvents(ctx, "question_closed").some((event) => event.requestId === "ask-2"),
			5_000,
			"question_closed ask-2",
		);
		const closed = cloudEvents(ctx, "question_closed").filter((event) => event.requestId === "ask-2");
		expect(closed.length).toBeGreaterThanOrEqual(1);
		for (const frame of closed) {
			expect(frame).toMatchObject({ answers: ["feature"], from: "bot" });
		}
		await until(
			() => ctx.env.daemon.agents.getAskedQuestionAnswer(agent.agentId, "ask-2") === undefined,
			5_000,
			"asked entry cleared",
		);
		const transitions = readTransitionPayloads(ctx.home, agent.sessionId);
		const closedRows = transitions.filter((row) => row.type === "question_closed");
		expect(closedRows.length).toBeGreaterThanOrEqual(1);
		for (const row of closedRows) {
			expect(row).toMatchObject({ answers: ["feature"], from: "bot" });
		}
	});

	it("an unknown request is answered with a close", async () => {
		const ctx = await makeQuestionEnv();
		const agent = await setupBotControlledAgent(ctx);

		expect(
			ctx.env.daemon.handleAgentQuestionAnswer({
				sessionId: "",
				controllerGen: 1,
				requestId: "ask-3",
				from: "bot",
			}),
		).toBe(false);
		expect(
			ctx.env.daemon.handleAgentQuestionAnswer({
				sessionId: agent.sessionId,
				controllerGen: 1,
				requestId: "ask-3",
				answers: "not-an-array",
				from: "bot",
			}),
		).toBe(false);
		expect(
			ctx.env.daemon.handleAgentQuestionAnswer({
				sessionId: "missing-session",
				controllerGen: 1,
				requestId: "ask-3",
				from: "bot",
			}),
		).toBe(false);

		expect(
			ctx.env.daemon.handleAgentQuestionAnswer({
				sessionId: agent.sessionId,
				controllerGen: 1,
				requestId: "never-asked",
				answers: ["main"],
				from: "bot",
			}),
		).toBe(true);

		const closed = cloudEvents(ctx, "question_closed").filter((event) => event.requestId === "never-asked");
		expect(closed).toHaveLength(1);
		expect(closed[0]).toMatchObject({
			sessionId: agent.sessionId,
			controllerGen: 1,
			eventType: "question_closed",
			agentId: agent.agentId,
			requestId: "never-asked",
		});
		expect(closed[0]?.answers).toBeUndefined();
		expect(closed[0]?.from).toBeUndefined();
	});

	it("a crash and a restart close the question", async () => {
		const ctx = await makeQuestionEnv();
		const sessionId = "sess-crash";
		const agentId = "agent-crash";
		const db = openNodeDb(ctx.home.db);
		try {
			runInTransaction(db, () => {
				upsertAgentController(db, {
					sessionId,
					agentId,
					pairingGen: PAIRING_GEN,
					controllerActor: `actor:bot:${BOT_ID}`,
					botId: BOT_ID,
					conversationId: CONVERSATION_ID,
					controllerGeneration: 1,
					botEpoch: 1,
					trustClass: "owner_trusted",
					projectId: null,
					execFloor: "propose-only",
					allowedTools: ["read", "ask_user"],
					allowedMemoryScopes: [],
					maxTurns: null,
				});
				appendSourceTransition(db, sessionId, 1, PAIRING_GEN, {
					type: "question_asked",
					agentId,
					requestId: "ask-crash",
					questions: [{ question: "Which branch?", options: [{ label: "main" }, { label: "feature" }] }],
					botEpoch: 1,
				});
			});
		} finally {
			db.close();
		}

		await ctx.env.daemon.shutdown();
		const restarted = ctx.env.restart();
		restarted.failCutOffCloudTurns();
		const events: Record<string, unknown>[] = [];
		restarted.setCloudTransport((frame) => {
			events.push(frame);
			return true;
		});
		restarted.setCloudControlReady(true, true);
		await until(
			() => events.some((event) => event.type === "cloud_agent.event" && event.eventType === "question_closed"),
			5_000,
			"question_closed after restart",
		);
		const closed = events.filter((event) => event.type === "cloud_agent.event" && event.eventType === "question_closed");
		expect(closed).toHaveLength(1);
		expect(closed[0]).toMatchObject({
			sessionId,
			controllerGen: 1,
			eventType: "question_closed",
			agentId,
			requestId: "ask-crash",
		});
		expect(closed[0]?.answers).toBeUndefined();
		expect(closed[0]?.from).toBeUndefined();
		const rows = readTransitionPayloads(ctx.home, sessionId);
		expect(rows.filter((row) => row.type === "question_closed")).toHaveLength(1);

		// A second start finds the question already closed and adds no second close.
		await restarted.shutdown();
		const again = ctx.env.restart();
		again.failCutOffCloudTurns();
		const againEvents: Record<string, unknown>[] = [];
		again.setCloudTransport((frame) => {
			againEvents.push(frame);
			return true;
		});
		again.setCloudControlReady(true, true);
		expect(againEvents.filter((event) => event.type === "cloud_agent.event" && event.eventType === "question_closed")).toHaveLength(1);
		expect(readTransitionPayloads(ctx.home, sessionId).filter((row) => row.type === "question_closed")).toHaveLength(1);
	});

	it("gives a Bot-controlled real agent host the bot_ask-shaped ask_user and refuses old human-shaped args", async () => {
		const ctx = await makeRealQuestionEnv();
		const agent = await spawnRealCloudAgent(ctx, {
			agentId: "agent_real_bot",
			sessionId: "sess_real_bot",
			controllerActor: `actor:bot:${BOT_ID}`,
			botId: BOT_ID,
			allowedTools: ["read", "ask_user"],
		});

		// 1. bot_ask-shaped questions/options open a single ask_user request and report question_asked.
		const askArgs = {
			questions: [
				{
					question: "Which branch?",
					options: [{ label: "main" }, { label: "feature" }],
				},
			],
		};
		await ctx.env.daemon.agents.sendCloudPrompt(agent.agentId, {
			message: `__FAUX_CALL_TOOL__ ask_user ${JSON.stringify(askArgs)}`,
			dataOnly: true,
		});
		const pending = await ctx.client.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).pendingRequests.length === 1,
			45_000,
			"pending ask_user from real agent host",
		);
		const request = (pending.agent as AgentInfo).pendingRequests[0]!;
		expect(request.method).toBe("ask_user");
		if (request.method !== "ask_user") throw new Error("expected ask_user request");
		expect(request.payload.questions).toEqual([
			{
				id: "q1",
				prompt: "Which branch?",
				kind: "single",
				allowOther: true,
				options: [
					{ id: "opt1", label: "main" },
					{ id: "opt2", label: "feature" },
				],
			},
		]);
		await until(
			() => cloudEvents(ctx, "question_asked").some((event) => event.requestId === request.id),
			5_000,
			"question_asked from real agent host",
		);
		const asked = cloudEvents(ctx, "question_asked").find((event) => event.requestId === request.id)!;
		expect(asked).toMatchObject({
			sessionId: agent.sessionId,
			controllerGen: 1,
			agentId: agent.agentId,
			requestId: request.id,
			questions: askArgs.questions,
		});

		// The answer maps back to the option label and closes the question.
		await ctx.client.request("agent.respond", {
			agentId: agent.agentId,
			requestId: request.id,
			response: { answers: [{ questionId: "q1", selected: ["opt1"] }] },
		});
		await until(
			() => cloudEvents(ctx, "question_closed").some((event) => event.requestId === request.id),
			5_000,
			"question_closed from real agent host",
		);
		const closed = cloudEvents(ctx, "question_closed").find((event) => event.requestId === request.id)!;
		expect(closed).toMatchObject({ answers: ["main"], from: "agent" });
		await until(
			() => ctx.env.daemon.agents.findByAgentId(agent.agentId)?.runState === "idle",
			15_000,
			"idle after real ask_user answer",
		);

		// 2. Old human-shaped args (`prompt`) fail as invalid and open no request.
		const beforeBad = ctx.client.inbox.messages.length;
		await promptRealAgent(
			ctx,
			agent.agentId,
			`__FAUX_CALL_TOOL__ ask_user ${JSON.stringify({
				questions: [{ prompt: "Old?", options: [{ label: "yes" }, { label: "no" }] }],
			})}`,
		);
		const badMessages = ctx.client.inbox.messages.slice(beforeBad);
		expect(
			badMessages.some(
				(m) =>
					m.type === "agent.status" &&
					(m.agent as AgentInfo).agentId === agent.agentId &&
					(m.agent as AgentInfo).pendingRequests.length > 0,
			),
		).toBe(false);
		const entries = await attachedEntries(ctx, agent.agentId);
		const toolResults = entries.filter((e) => e.type === "message" && e.message?.role === "toolResult");
		const last = toolResults.at(-1);
		expect(last?.message?.isError).toBe(true);
		expect(entryText(last!)).toMatch(/Validation failed for tool "ask_user"|Invalid ask_user parameters/);
	}, 120_000);

	it("excludes ask_user for a Cloud-controlled real agent host without a Bot", async () => {
		const ctx = await makeRealQuestionEnv();
		const agent = await spawnRealCloudAgent(ctx, {
			agentId: "agent_real_cloud",
			sessionId: "sess_real_cloud",
			controllerActor: "actor:human:owner",
			allowedTools: ["read", "ask_user"],
		});
		const before = ctx.client.inbox.messages.length;
		await promptRealAgent(
			ctx,
			agent.agentId,
			`__FAUX_CALL_TOOL__ ask_user ${JSON.stringify({
				questions: [
					{
						question: "Which branch?",
						options: [{ label: "main" }, { label: "feature" }],
					},
				],
			})}`,
		);
		const messages = ctx.client.inbox.messages.slice(before);
		expect(
			messages.some(
				(m) =>
					m.type === "agent.status" &&
					(m.agent as AgentInfo).agentId === agent.agentId &&
					(m.agent as AgentInfo).pendingRequests.length > 0,
			),
		).toBe(false);
		const list = await ctx.client.request<{ agents: AgentInfo[] }>("agent.list", {});
		const live = list.agents.find((item) => item.agentId === agent.agentId);
		expect(live?.pendingRequests ?? []).toEqual([]);
		expect(live?.runState ?? ctx.env.daemon.agents.findByAgentId(agent.agentId)?.runState).toBe("idle");
	}, 120_000);

	it("take over closes it under the new generation", async () => {
		const ctx = await makeQuestionEnv();
		const agent = await setupBotControlledAgent(ctx);
		await askUser(ctx, agent, "ask-take");
		const asked = cloudEvents(ctx, "question_asked").filter((event) => event.requestId === "ask-take");
		expect(asked).toHaveLength(1);
		expect(asked[0]?.controllerGen).toBe(1);

		const takeover = await ctx.client.request<AgentTakeOverResult>("agent.take_over", { agentId: agent.agentId });
		expect(takeover.controllerGeneration).toBe(2);
		await until(
			() => cloudEvents(ctx, "question_closed").some((event) => event.requestId === "ask-take"),
			5_000,
			"question_closed after take over",
		);
		const closed = cloudEvents(ctx, "question_closed").filter((event) => event.requestId === "ask-take");
		expect(closed).toHaveLength(1);
		expect(closed[0]).toMatchObject({
			sessionId: agent.sessionId,
			controllerGen: 2,
			eventType: "question_closed",
			agentId: agent.agentId,
			requestId: "ask-take",
		});
		expect(closed[0]?.answers).toBeUndefined();
		expect(closed[0]?.from).toBeUndefined();

		const rows = readTransitionPayloads(ctx.home, agent.sessionId);
		const closedRows = rows.filter((row) => row.type === "question_closed" && row.requestId === "ask-take");
		expect(closedRows).toHaveLength(1);
		expect(closedRows[0]?.controllerGen).toBe(2);
		const db = openNodeDb(ctx.home.db);
		try {
			const controller = readAgentController(db, agent.sessionId, agent.agentId);
			expect(controller?.controller_generation).toBe(2);
			expect(controller?.controller_actor).toBe("actor:human:owner");
		} finally {
			db.close();
		}
	});
});
