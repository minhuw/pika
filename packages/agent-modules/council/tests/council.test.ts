import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type AssistantMessage, getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { type FauxResponseFactory, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	type AgentSession, createAgentSession, DefaultResourceLoader, type ExtensionAPI, type ExtensionContext,
	ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getActiveDescendantsRegistry, getCouncilHostStop, readActiveDescendantsBySource, setCouncilHostStop, subscribeActiveDescendants,
} from "../../runtime-registry.ts";
import { parseAgentDefinition, parseAgentFrontmatter } from "../../subagents/src/agent-definitions.ts";
import councilExtension, {
	assertCouncilModelsAvailable, buildRound1Prompt, buildRound2Prompt, COUNCIL_MEMBERS, COUNCIL_MENTION_RE,
	COUNCIL_REPORT_MESSAGE_TYPE, type CouncilMemberId, type CouncilModelRegistry, formatCouncilReport, resolveCouncilMembers,
	rotatePeersForMember,
} from "../index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
const agentsDir = path.resolve(__dirname, "../agents");
const DEFAULT_COUNCIL_MODELS = Object.values(COUNCIL_MEMBERS).map((m) => m.model);

const sortedIds = (items: ReadonlyArray<{ id: string } | { agentId: string }>) =>
	items.map((x) => ("agentId" in x ? x.agentId : x.id)).sort();
const expectContainsAll = (text: string, parts: readonly string[]) => {
	for (const part of parts) expect(text).toContain(part);
};
const makeCmdCtx = (isIdle = true) => {
	const notify = vi.fn();
	return { notify, ctx: { ui: { notify }, isIdle: () => isIdle } as unknown as ExtensionContext };
};

interface EventBus {
	on(channel: string, handler: (data: any) => void): () => void;
	emit(channel: string, data: unknown): void;
}
function createDispatchingBus(): EventBus {
	const handlers = new Map<string, Array<(data: any) => void>>();
	return {
		on(channel, handler) {
			handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
			return () => handlers.set(channel, (handlers.get(channel) ?? []).filter((h) => h !== handler));
		},
		emit(channel, data) {
			for (const handler of [...(handlers.get(channel) ?? [])]) handler(data);
		},
	};
}

function wireSimpleRpcAcks(
	bus: EventBus,
	opts: { pingVersion?: number | null; onAck?: (channel: "consume" | "stop" | "release", raw: any) => void } = {},
) {
	const reply = (channel: string, requestId: string, body: Record<string, unknown>) =>
		bus.emit(`subagents:rpc:${channel}:reply:${requestId}`, body);
	if (opts.pingVersion !== null) {
		bus.on("subagents:rpc:ping", (raw) => reply("ping", raw.requestId, { success: true, data: { version: opts.pingVersion ?? 3 } }));
	}
	for (const channel of ["consume", "stop", "release"] as const) {
		bus.on(`subagents:rpc:${channel}`, (raw) => {
			opts.onAck?.(channel, raw);
			reply(channel, raw.requestId, { success: true });
		});
	}
	return reply;
}

type SettleSpec = { event: "completed" | "failed"; result?: string; error?: string; status?: string };
type SpawnReq = { id: string; type: string; prompt: string; options: Record<string, unknown> };
type AgentRpcLog = { requestId: string; agentId: string };
interface HarnessOptions {
	minimalPi?: boolean;
	pingVersion?: number | null;
	availableModels?: readonly string[] | null;
	unauthenticatedModels?: readonly string[];
	spawnHandler?: (req: SpawnReq) => { success: boolean; error?: string } | undefined;
	round1Handler?: (req: SpawnReq) => SettleSpec | "hang";
	round2Handler?: (req: { agentId: string; type: string; text: string }) => (Partial<SettleSpec> & { rpcError?: string }) | "hang";
	deferSpawn?: (req: { id: string; type: string }) => boolean;
	deferSend?: (req: { agentId: string; type: string }) => boolean;
}

const failMatching = (pred: (type: string) => boolean, err: (type: string) => string, ok = (t: string) => `Proposal from ${t}`) =>
	({ type }: { type: string }): SettleSpec =>
		pred(type)
			? { event: "failed", status: "error", error: err(type) }
			: { event: "completed", status: "completed", result: ok(type) };

function buildModelRegistry(availableModels: readonly string[], unauthenticatedModels: readonly string[]): CouncilModelRegistry {
	const unauthSet = new Set(unauthenticatedModels);
	const registered = new Map<string, { provider: string; id: string }>();
	for (const fullId of [...availableModels, ...unauthenticatedModels]) {
		const slash = fullId.indexOf("/");
		if (slash > 0 && slash < fullId.length - 1) registered.set(fullId, { provider: fullId.slice(0, slash), id: fullId.slice(slash + 1) });
	}
	return {
		find: (provider, id) => registered.get(`${provider}/${id}`),
		getAvailable: () => [...registered.values()].filter((m) => !unauthSet.has(`${m.provider}/${m.id}`)),
		hasConfiguredAuth: (m: { provider: string; id: string }) => registered.has(`${m.provider}/${m.id}`) && !unauthSet.has(`${m.provider}/${m.id}`),
	};
}

function bootCouncilHarness(opts: HarnessOptions = {}) {
	const bus = createDispatchingBus();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const sendUserMessage = vi.fn();
	const sentMessages: Array<{ message: any; options: any }> = [];
	const setStatus = vi.fn();
	const spawns: Array<SpawnReq & { requestId: string }> = [];
	const sends: Array<AgentRpcLog & { type: string; text: string }> = [];
	const stops: AgentRpcLog[] = [];
	const releases: AgentRpcLog[] = [];
	const consumes: Array<AgentRpcLog & { settledSynchronously: boolean }> = [];
	const deferredSpawns: Array<{ id: string; type: string; requestId: string; resolve: (r?: { success: boolean; data?: { id: string }; error?: string }) => void }> = [];
	const deferredSends: Array<AgentRpcLog & { type: string; resolve: (r?: { success: boolean; data?: { delivery: string }; error?: string }) => void }> = [];
	const agentTypesById = new Map<string, string>();
	let currentlySettlingAgentId: string | undefined;
	let agentSeq = 0;

	const settleAgent = (agentId: string, outcome: SettleSpec & { toolUses?: number; runToolUses?: number; durationMs?: number }) => {
		currentlySettlingAgentId = agentId;
		try {
			bus.emit(`subagents:${outcome.event}`, {
				id: agentId, type: agentTypesById.get(agentId) ?? "unknown",
				status: outcome.status ?? (outcome.event === "completed" ? "completed" : "error"),
				result: outcome.result, error: outcome.error,
				toolUses: outcome.toolUses ?? 2, runToolUses: outcome.runToolUses ?? 1, durationMs: outcome.durationMs ?? 100,
			});
		} finally {
			currentlySettlingAgentId = undefined;
		}
	};

	const replyRpc = wireSimpleRpcAcks(bus, {
		pingVersion: opts.pingVersion,
		onAck: (ch, raw) => {
			if (ch === "consume") consumes.push({ requestId: raw.requestId, agentId: raw.agentId, settledSynchronously: currentlySettlingAgentId === raw.agentId });
			else (ch === "stop" ? stops : releases).push({ requestId: raw.requestId, agentId: raw.agentId });
		},
	});

	bus.on("subagents:rpc:spawn", (raw) => {
		const id = `council-agent-${++agentSeq}`;
		const options = raw.options ?? {};
		agentTypesById.set(id, raw.type);
		spawns.push({ requestId: raw.requestId, id, type: raw.type, prompt: raw.prompt, options });
		const customSpawn = opts.spawnHandler?.({ id, type: raw.type, prompt: raw.prompt, options });
		if (customSpawn && !customSpawn.success) {
			return replyRpc("spawn", raw.requestId, { success: false, error: customSpawn.error ?? `Failed to spawn ${raw.type}` });
		}
		if (opts.deferSpawn?.({ id, type: raw.type })) {
			deferredSpawns.push({
				id, type: raw.type, requestId: raw.requestId,
				resolve: (reply = { success: true, data: { id } }) => {
					if (reply.success && reply.data?.id) bus.emit("subagents:started", { id: reply.data.id, type: raw.type, description: options.description ?? "" });
					replyRpc("spawn", raw.requestId, reply);
				},
			});
			return;
		}
		bus.emit("subagents:started", { id, type: raw.type, description: options.description ?? "" });
		replyRpc("spawn", raw.requestId, { success: true, data: { id } });
		const outcome = opts.round1Handler
			? opts.round1Handler({ id, type: raw.type, prompt: raw.prompt, options })
			: { event: "completed" as const, status: "completed", result: `### 1. Proposed Design / API Contract\nProposal from ${raw.type} citing \`src/index.ts:10\`.\n\n### 2. Key Tradeoffs & Assumptions\nTradeoffs for ${raw.type}.\n\n### 3. Edge Cases & Failure Modes\nEdge cases for ${raw.type}.` };
		if (outcome !== "hang") queueMicrotask(() => settleAgent(id, { ...outcome, toolUses: 2, runToolUses: 2, durationMs: 120 }));
	});

	bus.on("subagents:rpc:send", (raw) => {
		const type = agentTypesById.get(raw.agentId) ?? "unknown";
		sends.push({ requestId: raw.requestId, agentId: raw.agentId, type, text: raw.text });
		if (opts.deferSend?.({ agentId: raw.agentId, type })) {
			deferredSends.push({ agentId: raw.agentId, type, requestId: raw.requestId, resolve: (reply = { success: true, data: { delivery: "resumed" } }) => replyRpc("send", raw.requestId, reply) });
			return;
		}
		const outcome = opts.round2Handler
			? opts.round2Handler({ agentId: raw.agentId, type, text: raw.text })
			: { event: "completed" as const, status: "completed", result: `### 1. Adopt\nAdopt boundary checks from Peer A.\n\n### 2. Critique\nPeer B misses retry backoff at \`src/retry.ts:42\`.\n\n### 3. Revised Design & Verdict\n- **Stance:** \`converged\`\n- **Revised Design:** Unified design from ${type}.` };
		if (outcome !== "hang" && outcome.rpcError) return replyRpc("send", raw.requestId, { success: false, error: outcome.rpcError });
		replyRpc("send", raw.requestId, { success: true, data: { delivery: "resumed" } });
		if (outcome !== "hang") queueMicrotask(() => settleAgent(raw.agentId, { ...outcome, event: outcome.event ?? "completed", toolUses: 3, runToolUses: 1, durationMs: 95 }));
	});

	let activeTools = ["bash"];
	const eventHandlers = new Map<string, Array<(...args: any[]) => unknown>>();
	const setActiveTools = vi.fn((next: string[]) => { activeTools = [...next]; });
	const basePi = {
		events: bus, registerTool: vi.fn((t: any) => tools.set(t.name, t)),
		registerCommand: vi.fn((name: string, cmd: any) => commands.set(name, cmd)), appendEntry: vi.fn(), sendUserMessage,
	};
	councilExtension((opts.minimalPi
		? basePi
		: {
				...basePi,
				on: vi.fn((ev: string, fn: (...args: any[]) => unknown) => eventHandlers.set(ev, [...(eventHandlers.get(ev) ?? []), fn])),
				getActiveTools: vi.fn(() => [...activeTools]),
				setActiveTools,
				sendMessage: vi.fn((message: any, options?: any) => sentMessages.push({ message, options })),
			}) as unknown as ExtensionAPI);

	const ctx = (opts.availableModels === null
		? { ui: { setStatus } }
		: { modelRegistry: buildModelRegistry(opts.availableModels ?? DEFAULT_COUNCIL_MODELS, opts.unauthenticatedModels ?? []), ui: { setStatus } }
	) as unknown as ExtensionContext;
	const tool = tools.get("council")!;
	return {
		tool, command: commands.get("council")!,
		exec: (params: Record<string, unknown>, extra?: { id?: string; signal?: AbortSignal; ctx?: ExtensionContext }) =>
			tool.execute(extra?.id ?? "tc-council", params, extra?.signal, undefined, extra?.ctx ?? ctx),
		emitPiEvent: async (event: string, payload?: unknown, eventCtx?: unknown) => {
			for (const fn of [...(eventHandlers.get(event) ?? [])]) await fn(payload ?? { type: event }, eventCtx);
		},
		spawns, sends, stops, releases, deferredSpawns, deferredSends, consumes,
		sendUserMessage, sentMessages, setStatus, settleAgent, setActiveTools,
		get activeTools() { return [...activeTools]; },
	};
}

type CouncilHarness = ReturnType<typeof bootCouncilHarness>;

async function waitForReport(h: CouncilHarness) {
	await vi.waitFor(() => expect(h.sentMessages).toHaveLength(1));
	return h.sentMessages[0]!;
}

function expectFollowUpReport(
	delivered: { message: any; options: any },
	expected: { details: Record<string, unknown>; r1Len: number; r2Len: number; display?: boolean },
) {
	expect(delivered.message.customType).toBe(COUNCIL_REPORT_MESSAGE_TYPE);
	if (expected.display !== undefined) expect(delivered.message.display).toBe(expected.display);
	expect(delivered.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	expect(delivered.message.details).toMatchObject(expected.details);
	expect(delivered.message.details.round1).toHaveLength(expected.r1Len);
	expect(delivered.message.details.round2).toHaveLength(expected.r2Len);
}

function expectStoppedAndReleased(h: CouncilHarness, expected: string[]) {
	expect(sortedIds(h.stops)).toEqual(expected);
	expect(sortedIds(h.releases)).toEqual(expected);
}

describe("council agent definitions in extensions/council/agents/", () => {
	it.each(Object.values(COUNCIL_MEMBERS).map((m) => [m.agentType, m.model, m.thinking] as const))(
		"validates %s frontmatter and read-only deliberation sections",
		async (name, model, thinking) => {
			const filePath = path.join(agentsDir, `${name}.md`);
			const { frontmatter, body } = parseAgentFrontmatter<Record<string, unknown>>(await readFile(filePath, "utf8"));
			const parsed = parseAgentDefinition(frontmatter, body, { filename: name, sourcePath: filePath, source: "project" });
			expect(parsed).toMatchObject({
				name, model, thinking, modelVisible: false, isolation: "off", builtinToolNames: ["read", "bash", "grep", "find", "ls"],
			});
			expect(parsed?.requireToolUse).toBeUndefined();
			expectContainsAll(body, ["Round 1", "Round 2", "### 1. Adopt", "### 2. Critique", "### 3. Revised Design & Verdict"]);
		},
	);
});

describe("pure council helpers", () => {
	it("resolveCouncilMembers defaults to caspar, melchior, balthasar and rejects invalid inputs", () => {
		expect(resolveCouncilMembers().map((m) => m.id)).toEqual(["caspar", "melchior", "balthasar"]);
		expect(resolveCouncilMembers(["balthasar", "caspar"]).map((m) => m.id)).toEqual(["balthasar", "caspar"]);
		for (const [input, pattern] of [
			[["caspar"], /at least 2 distinct members/i],
			[[], /at least 2 distinct members/i],
			[["caspar", "caspar"], /Duplicate council member "caspar"/i],
			[["caspar", "unknown"], /Unknown council member "unknown"/i],
		] as const) expect(() => resolveCouncilMembers(input)).toThrow(pattern);
	});

	it("assertCouncilModelsAvailable validates registered models and optional auth/availability hooks", () => {
		const allSpecs = resolveCouncilMembers();
		const findAll = (provider: string, id: string) => ({ provider, id });
		expect(() => assertCouncilModelsAvailable(allSpecs, { find: findAll })).not.toThrow();
		for (const [registry, pattern] of [
			[undefined, /model registry is unavailable/i],
			[{} as CouncilModelRegistry, /model registry is unavailable/i],
			[{ find: findAll, hasConfiguredAuth: (m: { id: string }) => m.id !== "gpt-6.2-astra" }, /melchior \(magpie\/gpt-6\.2-astra: model unavailable or missing credentials\)/i],
			[{ find: findAll, getAvailable: () => [{ provider: "magpie", id: "gemini-4-carbon" }, { provider: "magpie", id: "gpt-6.2-astra" }] }, /balthasar \(magpie\/claude-fable-5-2: model unavailable or missing credentials\)/i],
		] as const) expect(() => assertCouncilModelsAvailable(allSpecs, registry)).toThrow(pattern);
	});

	it("rotatePeersForMember counterbalances Peer A and Peer B positions across 3 members and 2 members", () => {
		const proposals: Array<{ member: CouncilMemberId; proposal: string }> = [
			{ member: "caspar", proposal: "Caspar proposal" },
			{ member: "melchior", proposal: "Melchior proposal" },
			{ member: "balthasar", proposal: "Balthasar proposal" },
		];
		const [c, m, b] = proposals;
		for (const [idx, expected] of [
			[0, [{ label: "Peer A", ...m! }, { label: "Peer B", ...b! }]],
			[1, [{ label: "Peer A", ...b! }, { label: "Peer B", ...c! }]],
			[2, [{ label: "Peer A", ...c! }, { label: "Peer B", ...m! }]],
		] as const) expect(rotatePeersForMember(proposals, idx)).toEqual(expected);
		expect(rotatePeersForMember(proposals.slice(0, 2), 0)).toEqual([{ label: "Peer A", ...m! }]);
		expect(rotatePeersForMember(proposals.slice(0, 2), 1)).toEqual([{ label: "Peer A", ...c! }]);
	});

	it("buildRound1Prompt and buildRound2Prompt include required rubrics and scrub leaked advisor identities", () => {
		expectContainsAll(buildRound1Prompt({ topic: "Design the event journal", paths: ["src/journal.ts", "src/types.ts"] }), [
			"Design the event journal", "`src/journal.ts`", "`src/types.ts`",
			"### 1. Proposed Design / API Contract", "### 2. Key Tradeoffs & Assumptions", "### 3. Edge Cases & Failure Modes",
		]);
		const r2 = buildRound2Prompt({
			topic: "Design the event journal",
			peers: [
				{ label: "Peer A", text: "Proposal from council-melchior on magpie/gpt-6.2-astra: append-only log at `src/journal.ts:12`." },
				{ label: "Peer B", text: "Proposal from council-balthasar on magpie/claude-fable-5-2: WAL snapshots at `src/journal.ts:88`." },
			],
		});
		expectContainsAll(r2, [
			"## Peer A", "## Peer B", "Evaluation Rubric (Bias & Verbosity Normalization)",
			"Ignore response length, formatting polish, and rhetorical confidence", "Do not herd toward majority opinion",
			"### 1. Adopt", "### 2. Critique", "### 3. Revised Design & Verdict", "`converged`", "`tradeoff`",
		]);
		expect(r2).not.toMatch(/caspar|melchior|balthasar|gemini|gpt|claude/i);
	});

	it("matches regex-special characters in pinned model IDs literally when scrubbing Round 2 peer text", () => {
		const melchiorModel = COUNCIL_MEMBERS.melchior.model;
		const bare = melchiorModel.slice(melchiorModel.indexOf("/") + 1);
		const [wildcardFull, wildcardBare] = [melchiorModel.replace(".", "x"), bare.replace(".", "x")];
		expect(wildcardFull).not.toBe(melchiorModel);
		expect(wildcardBare).not.toBe(bare);
		const r2 = buildRound2Prompt({
			topic: "Check regex escaping",
			peers: [{ label: "Peer A", text: `Keep ${wildcardBare} and ${wildcardFull}, redact ${melchiorModel} and ${bare}.` }],
		});
		expect(r2).toContain(`Keep ${wildcardBare} and ${wildcardFull}, redact [redacted-advisor] and [redacted-advisor].`);
		expect(r2).not.toContain(melchiorModel);
		expect(r2).not.toContain(bare);
	});

	it("derives member labels and council tool description from COUNCIL_MEMBERS", () => {
		for (const [id, name] of [["caspar", "Caspar"], ["melchior", "Melchior"], ["balthasar", "Balthasar"]] as const) {
			expect(COUNCIL_MEMBERS[id].label).toBe(`${name} (${COUNCIL_MEMBERS[id].model})`);
		}
		expect(bootCouncilHarness().tool.description).toContain(
			`(Caspar on ${COUNCIL_MEMBERS.caspar.model}, Melchior on ${COUNCIL_MEMBERS.melchior.model}, Balthasar on ${COUNCIL_MEMBERS.balthasar.model})`,
		);
	});
});

describe("council tool execution and RPC deliberation", () => {
	it("returns immediately while advisors run in the background, updates footer status, and delivers the completed report via followUp sendMessage", async () => {
		const harness = bootCouncilHarness({ round1Handler: () => "hang", round2Handler: () => "hang" });
		const receipt = await harness.exec({ topic: "Design async background deliberation", paths: ["extensions/council/index.ts"] });
		expect(harness.spawns).toHaveLength(3);
		expect(harness.sentMessages).toHaveLength(0);
		expect(receipt.details).toMatchObject({ status: "running", agentIds: harness.spawns.map((s) => s.id) });
		expect(receipt.details.councilId).toMatch(/^council-[0-9a-f]{8}$/);
		expectContainsAll(receipt.content[0].text as string, [receipt.details.councilId, "End your turn now"]);
		expect(receipt.content[0].text).toMatch(/do not poll/i);
		expect(harness.setStatus).toHaveBeenCalledWith("council", "council R1 (0/3)");

		const [a1, a2, a3] = harness.spawns.map((s) => s.id);
		const settleOk = (id: string, result: string) => harness.settleAgent(id, { event: "completed", result });
		const settleStatus = async (id: string, result: string, status: string) => {
			settleOk(id, result);
			await vi.waitFor(() => expect(harness.setStatus).toHaveBeenCalledWith("council", status));
		};
		await settleStatus(a1!, "Proposal from caspar", "council R1 (1/3)");
		await settleStatus(a2!, "Proposal from melchior", "council R1 (2/3)");
		settleOk(a3!, "Proposal from balthasar");
		await vi.waitFor(() => expect(harness.sends).toHaveLength(3));
		expect(harness.setStatus).toHaveBeenCalledWith("council", "council R2 (0/3)");
		expect(harness.sentMessages).toHaveLength(0);
		await settleStatus(a1!, "R2 from caspar", "council R2 (1/3)");
		settleOk(a2!, "R2 from melchior");
		settleOk(a3!, "R2 from balthasar");
		const delivered = await waitForReport(harness);
		expectFollowUpReport(delivered, { details: { councilId: receipt.details.councilId, status: "completed" }, r1Len: 3, r2Len: 3, display: true });
		expect(delivered.message.content).toContain("# Council Deliberation Report");
		expect(harness.setStatus).toHaveBeenLastCalledWith("council", undefined);
	});

	it("runs a 2-round deliberation in parallel, counterbalances anonymized peers, and consumes every settle synchronously", async () => {
		const harness = bootCouncilHarness({
			round1Handler: ({ type }) => {
				const tag = type.replace("council-", "").toUpperCase();
				return { event: "completed", status: "completed", result: `R1_PROPOSAL_${tag}_CONTENT citing \`src/${tag.toLowerCase()}.ts:1\`` };
			},
		});
		const receipt = await harness.exec({ topic: "Evaluate state machine transition guards", paths: ["src/state.ts"] });
		expect(receipt.details.status).toBe("running");
		expect(receipt.details.councilId).toMatch(/^council-[0-9a-f]{8}$/);
		expect(harness.spawns.map((s) => s.type)).toEqual(["council-caspar", "council-melchior", "council-balthasar"]);
		for (const spawn of harness.spawns) {
			expect(spawn.options).toMatchObject({ notifyParent: false, retain: true, isBackground: true, bypassQueue: true });
			expect(spawn.options.model).toBeUndefined();
			expect(spawn.prompt).toContain("`src/state.ts`");
		}
		const delivered = await waitForReport(harness);
		expect(harness.sends).toHaveLength(3);
		const sendByType = new Map(harness.sends.map((s) => [s.type, s.text]));
		for (const [type, peerA, peerB, self] of [
			["council-caspar", "MELCHIOR", "BALTHASAR", "CASPAR"],
			["council-melchior", "BALTHASAR", "CASPAR", "MELCHIOR"],
			["council-balthasar", "CASPAR", "MELCHIOR", "BALTHASAR"],
		] as const) {
			const text = sendByType.get(type)!;
			const [iA, iPA, iB, iPB] = ["## Peer A", `R1_PROPOSAL_${peerA}_CONTENT`, "## Peer B", `R1_PROPOSAL_${peerB}_CONTENT`].map((s) => text.indexOf(s));
			expect(iA).toBeLessThan(iPA!);
			expect(iPA).toBeLessThan(iB!);
			expect(iB).toBeLessThan(iPB!);
			expect(text).not.toContain(`R1_PROPOSAL_${self}_CONTENT`);
		}
		for (const send of harness.sends) {
			expect(send.text.replace(/R1_PROPOSAL_(CASPAR|MELCHIOR|BALTHASAR)_CONTENT|src\/(caspar|melchior|balthasar)\.ts/g, "P")).not.toMatch(/caspar|melchior|balthasar|gemini|gpt|claude/i);
		}
		expect(harness.consumes).toHaveLength(6);
		expect(harness.consumes.every((c) => c.settledSynchronously)).toBe(true);
		expectFollowUpReport(delivered, { details: { councilId: receipt.details.councilId, status: "completed", failures: [] }, r1Len: 3, r2Len: 3 });
		expectContainsAll(delivered.message.content, [
			"# Council Deliberation Report", "## Round 1 — Independent Proposals",
			"## Round 2 — Cross-Examination & Revised Designs", "## Stake-Free Parent Synthesis Instructions",
			COUNCIL_MEMBERS.caspar.label, COUNCIL_MEMBERS.melchior.label, COUNCIL_MEMBERS.balthasar.label,
		]);
	});

	it("supports rounds: 1 without sending Round 2 or retaining sessions", async () => {
		const harness = bootCouncilHarness();
		expect((await harness.exec({ topic: "Single-round design check", rounds: 1, members: ["caspar", "balthasar"] })).details.status).toBe("running");
		expect(harness.spawns.map((s) => s.type)).toEqual(["council-caspar", "council-balthasar"]);
		for (const spawn of harness.spawns) expect(spawn.options).toMatchObject({ retain: false, notifyParent: false });
		const delivered = await waitForReport(harness);
		expect(harness.sends).toHaveLength(0);
		expect(harness.consumes).toHaveLength(2);
		expectFollowUpReport(delivered, { details: { status: "completed" }, r1Len: 2, r2Len: 0 });
	});

	it("rejects raw model overrides, invalid member lists, empty topics, and missing RPC v3 support", async () => {
		const harness = bootCouncilHarness();
		for (const [params, err] of [
			[{ topic: "Valid topic", model: "openai/gpt-5" }, "Model overrides are not permitted on council; members use pinned council agent definitions."],
			[{ topic: "   " }, /Council topic must not be empty/i],
			[{ topic: "Valid topic", members: ["caspar"] }, /at least 2 distinct members/i],
			[{ topic: "Valid topic", members: ["melchior", "melchior"] }, /Duplicate council member/i],
		] as const) await expect(harness.exec(params as Record<string, unknown>)).rejects.toThrow(err);
		await expect(bootCouncilHarness({ pingVersion: 2 }).exec({ topic: "Valid topic" })).rejects.toThrow(/RPC protocol >= 3/i);
	});

	it("fails fast before spawning any subagent when any selected pinned model is unavailable, and allows an available 2-member subset", async () => {
		const missingMelchior = bootCouncilHarness({ availableModels: ["magpie/gemini-4-carbon", "magpie/claude-fable-5-2"] });
		await expect(missingMelchior.exec({ topic: "Preflight unregistered model check" })).rejects.toThrow(/pinned council model\(s\) unavailable.*melchior.*magpie\/gpt-6\.2-astra/i);
		expect(missingMelchior.spawns).toHaveLength(0);
		expect((await missingMelchior.exec({ topic: "Two-member subset with available models", members: ["caspar", "balthasar"] })).details.status).toBe("running");
		expect(missingMelchior.spawns.map((s) => s.type)).toEqual(["council-caspar", "council-balthasar"]);
		expectFollowUpReport(await waitForReport(missingMelchior), { details: { status: "completed" }, r1Len: 2, r2Len: 2 });
		for (const [opts, pattern, extra] of [
			[{ unauthenticatedModels: ["magpie/gpt-6.2-astra"] }, /pinned council model\(s\) unavailable.*melchior \(magpie\/gpt-6\.2-astra: model unavailable or missing credentials\)/i],
			[{ availableModels: null }, /model registry is unavailable/i, { ctx: {} as ExtensionContext }],
		] as const) {
			const h = bootCouncilHarness(opts);
			await expect(h.exec({ topic: "Preflight check" }, extra)).rejects.toThrow(pattern);
			expect(h.spawns).toHaveLength(0);
		}
		const noneAvail = bootCouncilHarness({ availableModels: ["magpie/gemini-4-carbon"], unauthenticatedModels: ["magpie/gemini-4-carbon"] });
		const allFailedMsg = await noneAvail.exec({ topic: "All models unavailable check" }).then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
		expect(allFailedMsg).toMatch(/pinned council model\(s\) unavailable/i);
		expectContainsAll(allFailedMsg, [
			"caspar (magpie/gemini-4-carbon: model unavailable or missing credentials)",
			"melchior (magpie/gpt-6.2-astra: model not registered)",
			"balthasar (magpie/claude-fable-5-2: model not registered)",
		]);
		expect(noneAvail.spawns).toHaveLength(0);
	});

	it("throws immediately without sending a follow-up message when fewer than 2 Round 1 spawns succeed", async () => {
		const harness = bootCouncilHarness({
			spawnHandler: ({ type }) => (type !== "council-caspar" ? { success: false, error: `${type} spawn rejected` } : undefined),
			round1Handler: () => "hang",
		});
		await expect(harness.exec({ topic: "Launch failure threshold check" })).rejects.toThrow(/at least 2 members must succeed in Round 1, but only 1 succeeded/i);
		expectStoppedAndReleased(harness, [harness.spawns.find((s) => s.type === "council-caspar")!.id]);
		expect(harness.sentMessages).toHaveLength(0);
	});

	it("completes deliberation when 1 of 3 members fails in Round 1 or Round 2, and delivers a failure follow-up when 2 of 3 fail in Round 1", async () => {
		for (const s of [
			{
				topic: "Resilience check", opts: { round1Handler: failMatching((t) => t === "council-melchior", () => "Gateway timeout on melchior") },
				failure: { member: "melchior", agentType: "council-melchior", model: "magpie/gpt-6.2-astra", round: 1, error: "Gateway timeout on melchior" },
				r1Len: 2, r2Len: 2, parts: ["## Member Failures", "Gateway timeout on melchior"],
			},
			{
				topic: "R2 partial failure check", opts: { round2Handler: failMatching((t) => t === "council-balthasar", () => "Balthasar R2 rate limit", (t) => `R2 revision from ${t}`) },
				failure: { member: "balthasar", agentType: "council-balthasar", model: "magpie/claude-fable-5-2", round: 2, error: "Balthasar R2 rate limit" },
				r1Len: 3, r2Len: 2, parts: [],
			},
		]) {
			const h = bootCouncilHarness(s.opts);
			expect((await h.exec({ topic: s.topic })).details.status).toBe("running");
			const delivered = await waitForReport(h);
			expectFollowUpReport(delivered, { details: { status: "completed", failures: [s.failure] }, r1Len: s.r1Len, r2Len: s.r2Len });
			expectContainsAll(delivered.message.content, s.parts);
		}
		const r1TwoFailed = bootCouncilHarness({ round1Handler: failMatching((t) => t !== "council-caspar", (t) => `${t} unavailable`, () => "Caspar proposal") });
		const failedReceipt = await r1TwoFailed.exec({ topic: "Majority failure check" });
		expect(failedReceipt.details.status).toBe("running");
		const failedDelivered = await waitForReport(r1TwoFailed);
		expectFollowUpReport(failedDelivered, { details: { status: "failed", councilId: failedReceipt.details.councilId, round2: [] }, r1Len: 1, r2Len: 0 });
		expect(failedDelivered.message.details.error).toMatch(/at least 2 members must succeed in Round 1/i);
		expect(failedDelivered.message.details.failures).toHaveLength(2);
		expect(failedDelivered.message.content).toContain("at least 2 members must succeed in Round 1");
	});

	it.each<[string, HarnessOptions, string?]>([
		["Normal 2-round release check", {}],
		["Round 1 failure release check", { round1Handler: failMatching((t) => t !== "council-caspar", (t) => `${t} failed`, () => "Caspar proposal") }, "failed"],
		["Round 2 failure release check", {
			round2Handler: ({ type }) =>
				type === "council-melchior" ? { rpcError: "session unavailable" }
					: type === "council-balthasar" ? { event: "failed", status: "error", error: "provider error" }
						: { event: "completed", status: "completed", result: "Caspar R2" },
		}],
	])("releases retained sessions across %s", async (topic, opts, expectedStatus) => {
		const h = bootCouncilHarness(opts);
		await h.exec({ topic });
		const delivered = await waitForReport(h);
		if (expectedStatus) expect(delivered.message.details.status).toBe(expectedStatus);
		expect(sortedIds(h.releases)).toEqual(sortedIds(h.spawns));
	});

	it.each([
		{
			label: "one spawn RPC is still in-flight",
			opts: { deferSpawn: ({ type }: { type: string }) => type === "council-balthasar", round1Handler: () => "hang" as const },
			params: { topic: "Abort while balthasar spawn is in flight" }, expectedSpawns: 3, expectedDeferred: 1,
		},
		{
			label: "all spawn RPCs are still in-flight",
			opts: { deferSpawn: () => true },
			params: { topic: "Abort while all spawns are in flight", members: ["caspar", "melchior"] }, expectedSpawns: 2, expectedDeferred: 2,
		},
	])("stops and releases late-returning advisor agents when aborted while $label without sending follow-up", async ({ opts, params, expectedSpawns, expectedDeferred }) => {
		const harness = bootCouncilHarness(opts);
		const controller = new AbortController();
		const promise = harness.exec(params, { signal: controller.signal });
		await vi.waitFor(() => expect(harness.spawns).toHaveLength(expectedSpawns));
		expect(harness.deferredSpawns).toHaveLength(expectedDeferred);
		const deferredIds = new Set(harness.deferredSpawns.map((d) => d.id));
		controller.abort();
		await expect(promise).rejects.toThrow(/aborted/i);
		expectStoppedAndReleased(harness, sortedIds(harness.spawns.filter((s) => !deferredIds.has(s.id))));
		for (const deferred of harness.deferredSpawns) deferred.resolve();
		const allIds = sortedIds(harness.spawns);
		await vi.waitFor(() => expect(sortedIds(harness.stops)).toEqual(allIds));
		await vi.waitFor(() => expect(sortedIds(harness.releases)).toEqual(allIds));
		expect(harness.sentMessages).toHaveLength(0);
	});

	it("stops and releases late-returning advisor agents when cancelled via /council stop while Round 2 send RPC is in-flight", async () => {
		const harness = bootCouncilHarness({ deferSend: ({ type }) => type === "council-melchior", round2Handler: () => "hang" });
		expect((await harness.exec({ topic: "Cancel while Round 2 send is in flight", members: ["caspar", "melchior"] })).details.status).toBe("running");
		await vi.waitFor(() => expect(harness.sends).toHaveLength(2));
		expect(harness.deferredSends).toHaveLength(1);
		const lateSend = harness.deferredSends[0]!;
		const earlyR2Id = harness.sends.find((s) => s.agentId !== lateSend.agentId)!.agentId;
		await harness.command.handler("stop", makeCmdCtx().ctx);
		expect(sortedIds(harness.stops)).toEqual([earlyR2Id]);
		expect(new Set(harness.releases.map((r) => r.agentId))).toEqual(new Set(harness.spawns.map((s) => s.id)));
		expect(harness.setStatus).toHaveBeenLastCalledWith("council", undefined);
		const releasesBefore = harness.releases.filter((r) => r.agentId === lateSend.agentId).length;
		lateSend.resolve({ success: true, data: { delivery: "resumed" } });
		await vi.waitFor(() => expect(harness.stops.map((s) => s.agentId)).toContain(lateSend.agentId));
		await vi.waitFor(() => expect(harness.releases.filter((r) => r.agentId === lateSend.agentId).length).toBeGreaterThan(releasesBefore));
		expect(harness.sentMessages).toHaveLength(0);
	});

	it("supports /council status while running, /council stop by ID and all, and isolates concurrent council runs", async () => {
		const harness = bootCouncilHarness({ round1Handler: () => "hang", round2Handler: () => "hang" });
		const run1 = await harness.exec({ topic: "First concurrent topic", rounds: 1, members: ["caspar", "melchior"] });
		expect(harness.setStatus).toHaveBeenLastCalledWith("council", "council R1 (0/2)");
		const run2 = await harness.exec({ topic: "Second concurrent topic", rounds: 1, members: ["caspar", "balthasar"] });
		expect(harness.setStatus).toHaveBeenLastCalledWith("council", "council ×2");
		const { notify, ctx: cmdCtx } = makeCmdCtx();
		await harness.command.handler("status", cmdCtx);
		expect(harness.activeTools).toEqual(["bash"]);
		expectContainsAll(notify.mock.calls[0]![0] as string, [
			run1.details.councilId, run2.details.councilId, "First concurrent topic", "Second concurrent topic", "/council stop",
		]);
		await harness.command.handler("stop council-00000000", cmdCtx);
		expect(notify.mock.calls[1]![1]).toBe("warning");
		expect(harness.stops).toHaveLength(0);
		await harness.command.handler(`stop ${run1.details.councilId}`, cmdCtx);
		expect(harness.activeTools).toEqual(["bash"]);
		expectStoppedAndReleased(harness, [...run1.details.agentIds].sort());
		expect(harness.setStatus).toHaveBeenLastCalledWith("council", "council R1 (0/2)");
		for (const agentId of run2.details.agentIds as string[]) harness.settleAgent(agentId, { event: "completed", result: `Proposal from ${agentId}` });
		expect((await waitForReport(harness)).message.details).toMatchObject({ councilId: run2.details.councilId, status: "completed" });
		expect(harness.setStatus).toHaveBeenLastCalledWith("council", undefined);
		await harness.command.handler("stop", cmdCtx);
		expect(notify.mock.calls.at(-1)![0]).toMatch(/No active council deliberations/i);
		expect(harness.activeTools).toEqual(["bash"]);
	});

	it.each(["session_shutdown", "session_before_switch"] as const)(
		"cancels active background council runs cleanly on %s without sending a follow-up report",
		async (lifecycleEvent) => {
			const harness = bootCouncilHarness({ round1Handler: () => "hang" });
			expect((await harness.exec({ topic: `Lifecycle cancel on ${lifecycleEvent}` })).details.status).toBe("running");
			expect(harness.setStatus).toHaveBeenLastCalledWith("council", "council R1 (0/3)");
			await harness.emitPiEvent(lifecycleEvent);
			expectStoppedAndReleased(harness, sortedIds(harness.spawns));
			expect(harness.setStatus).toHaveBeenLastCalledWith("council", undefined);
			expect(harness.sentMessages).toHaveLength(0);
		},
	);
});

describe("council runtime-registry host hooks (RFC-008)", () => {
	const resetHostHooks = () => {
		setCouncilHostStop(undefined);
		getActiveDescendantsRegistry()?.contributors.delete("council");
	};
	const expectHostHooksCleared = () => {
		expect(getCouncilHostStop()).toBeUndefined();
		expect(readActiveDescendantsBySource().council).toBeUndefined();
	};
	beforeEach(resetHostHooks);
	afterEach(resetHostHooks);

	it("publishes active deliberations to activeDescendants and stops a deliberation via councilHostStop", async () => {
		const harness = bootCouncilHarness({ round1Handler: () => "hang" });
		const totals: number[] = [];
		const unsub = subscribeActiveDescendants((total) => totals.push(total));
		try {
			await harness.emitPiEvent("session_start");
			expect(readActiveDescendantsBySource().council).toBe(0);
			const hostStop = getCouncilHostStop();
			expect(hostStop).toBeTypeOf("function");
			expect(await hostStop!("council-missing")).toBe(false);
			const councilId = (await harness.exec({ topic: "Stop via host hook" }, { id: "tc-host-stop" })).details.councilId as string;
			expect(readActiveDescendantsBySource().council).toBe(1);
			expect(totals).toContain(1);
			expect(await hostStop!(councilId)).toBe(true);
			expect(readActiveDescendantsBySource().council).toBe(0);
			expect(await hostStop!(councilId)).toBe(false);
			expect(sortedIds(harness.stops)).toEqual(sortedIds(harness.spawns));
			await harness.emitPiEvent("session_shutdown");
			expectHostHooksCleared();
		} finally {
			unsub();
		}
	});

	it("preserves root activeDescendants and councilHostStop when an in-process child Council activates and shuts down", async () => {
		const [rootHarness, childHarness] = [bootCouncilHarness({ round1Handler: () => "hang" }), bootCouncilHarness({ round1Handler: () => "hang" })];
		try {
			await rootHarness.emitPiEvent("session_start");
			const councilId = (await rootHarness.exec({ topic: "Survive child activation" }, { id: "tc-root-child-isolation" })).details.councilId as string;
			expect(readActiveDescendantsBySource().council).toBe(1);
			await childHarness.emitPiEvent("session_start");
			expect(readActiveDescendantsBySource().council).toBe(1);
			expect(getCouncilHostStop()).toBeTypeOf("function");
			await childHarness.emitPiEvent("session_shutdown");
			expect(readActiveDescendantsBySource().council).toBe(1);
			expect(await getCouncilHostStop()!(councilId)).toBe(true);
			expect(readActiveDescendantsBySource().council).toBe(0);
		} finally {
			await rootHarness.emitPiEvent("session_shutdown");
		}
		expectHostHooksCleared();
	});
});

describe("/council command and package contracts", () => {
	it("registers council with defaultActive: false, tolerates minimal mock pi objects, notifies usage without activating on empty/help/status, and activates before sending topic prompts", async () => {
		const minimalHarness = bootCouncilHarness({ minimalPi: true });
		expect(minimalHarness.tool.defaultActive).toBe(false);
		await minimalHarness.command.handler("Topic on minimal mock pi", makeCmdCtx().ctx);
		expect(minimalHarness.sendUserMessage).toHaveBeenCalledTimes(1);

		const harness = bootCouncilHarness();
		expect(harness.tool.defaultActive).toBe(false);
		expect(harness.activeTools).toEqual(["bash"]);
		const { notify, ctx } = makeCmdCtx();
		for (const arg of ["", "help", "status"]) await harness.command.handler(arg, ctx);
		expect(notify).toHaveBeenCalledTimes(3);
		expectContainsAll(notify.mock.calls[0]![0], [
			"/council <topic or design question>", "magpie/gemini-4-carbon", "magpie/gpt-6.2-astra", "magpie/claude-fable-5-2",
		]);
		expect(harness.sendUserMessage).not.toHaveBeenCalled();
		expect(harness.activeTools).toEqual(["bash"]);

		await harness.command.handler("Design the distributed lock lease renewal protocol", ctx);
		expect(harness.activeTools).toEqual(["bash", "council"]);
		expect(harness.setActiveTools).toHaveBeenCalledTimes(1);
		expect(harness.sendUserMessage).toHaveBeenCalledTimes(1);
		expectContainsAll(harness.sendUserMessage.mock.calls[0]![0], ["`council` tool", "Design the distributed lock lease renewal protocol", "stake-free judge"]);

		await harness.command.handler("Follow-up council topic", makeCmdCtx(false).ctx);
		expect(harness.setActiveTools).toHaveBeenCalledTimes(1);
		expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
		expect(harness.sendUserMessage.mock.calls[1]![1]).toEqual({ deliverAs: "followUp" });
	});

	it("matches explicit council mentions via COUNCIL_MENTION_RE without false positives", () => {
		for (const s of [
			"Convene the council on lock leases", "Inspect @extensions/council/ before changing prompts",
			"Ask council-caspar and council-melchior", "Check COUNCIL-BALTHASAR config",
		]) expect(COUNCIL_MENTION_RE.test(s)).toBe(true);
		for (const s of ["Compare SQLite WAL vs rollback journal tradeoffs", "Reconcile councilor notes"]) expect(COUNCIL_MENTION_RE.test(s)).toBe(false);
	});

	it("registers council as an opt-in module resolved after subagents and before pika, wires test:council, and documents council", async () => {
		const readRepo = (rel: string) => readFile(path.join(repoRoot, rel), "utf8");
		const [{ AGENT_OPTIONAL_MODULES, AGENT_PROMPTS, AGENT_RUNTIME_MODULES, resolveRuntimeManifest }, pkgRaw, councilReadme, configMd, delegationMd] =
			await Promise.all([
				import("../../manifest.ts"), readRepo("packages/agent-modules/package.json"),
				readRepo("packages/agent-modules/council/README.md"), readRepo("docs/configuration.md"), readRepo("docs/guides/delegation.md"),
			]);
		const pkg = JSON.parse(pkgRaw) as { scripts: Record<string, string> };
		expect(pkg.scripts["test:council"]).toBe("vitest run council");
		const testSteps = pkg.scripts.test.split(" && ");
		expect(testSteps).toContain("pnpm run test:subagents");
		expect(testSteps.find((s) => s.startsWith("vitest run "))?.split(/\s+/) ?? []).toEqual(expect.arrayContaining(["council", "molt", "language", "spokesman"]));
		expect(AGENT_RUNTIME_MODULES).not.toContain("./council/index.ts");
		expect(AGENT_OPTIONAL_MODULES.council.entry).toBe("./council/index.ts");
		const [scratchIdx, processesIdx, pikaIdx] = (["./scratch/index.ts", "./processes/index.ts", "./pika/index.ts"] as const).map((m) => AGENT_RUNTIME_MODULES.indexOf(m));
		expect([scratchIdx, processesIdx, AGENT_RUNTIME_MODULES.at(-1)]).toEqual([processesIdx! - 1, pikaIdx! - 1, "./pika/index.ts"]);
		const { runtimeModules } = resolveRuntimeManifest(["council"]);
		const [subagentsIdx, councilIdx, resolvedPikaIdx] = ["./subagents/src/index.ts", "./council/index.ts", "./pika/index.ts"].map((m) => runtimeModules.indexOf(m));
		expect(subagentsIdx).toBeGreaterThanOrEqual(0);
		expect(councilIdx).toBeGreaterThan(subagentsIdx!);
		expect(councilIdx).toBeLessThan(resolvedPikaIdx!);
		expect(runtimeModules.at(-1)).toBe("./pika/index.ts");
		expect(AGENT_PROMPTS.some((p) => p.includes("council"))).toBe(false);
		expectContainsAll(councilReadme, ["council-caspar", "council-melchior", "council-balthasar", "rotatePeersForMember", "defaultActive: false"]);
		expect(configMd).toContain("[Council](../packages/agent-modules/council/README.md)");
		expect(delegationMd).toContain("[Council](../../packages/agent-modules/council/README.md)");
		expect(formatCouncilReport({ topic: "Test topic", rounds: 1, members: ["caspar", "melchior"], round1: [], round2: [], failures: [] })).toContain(
			"Stake-Free Parent Synthesis Instructions",
		);
	});
});

function extractPromptSection(systemPrompt: string, tag: "tools" | "rules"): string {
	const match = new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n<\\/${tag}>`).exec(systemPrompt);
	expect(match).not.toBeNull();
	return match![1]!;
}

type SessionHarnessOptions = { sessionManager?: SessionManager; magpieModels?: Array<{ id: string }>; deferComplete?: boolean };
interface SessionHandle {
	session: AgentSession;
	faux: ReturnType<typeof fauxProvider>;
	errors: unknown[];
	runPrompt: (text: string) => Promise<void>;
	waitForNextSettled: () => Promise<void>;
	completeAllAdvisors: () => void;
	readonly spawnCount: number;
	readonly pendingCompletionCount: number;
}

async function withCouncilSession<T>(options: SessionHarnessOptions, fn: (h: SessionHandle) => Promise<T>): Promise<T> {
	const directory = await mkdtemp(path.join(tmpdir(), "pi-council-runtime-"));
	let session: AgentSession | undefined;
	try {
		const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
		const faux = fauxProvider({ api: "council-runtime-api", provider: "council-runtime", models: [{ id: "test" }] });
		const magpieModels = options.magpieModels ?? [{ id: "gemini-4-carbon" }, { id: "gpt-6.2-astra" }, { id: "claude-fable-5-2" }];
		const magpieFaux = magpieModels.length > 0 ? fauxProvider({ api: "council-magpie-api", provider: "magpie", models: magpieModels }) : undefined;
		let spawnSeq = 0;
		const pendingCompletions: Array<() => void> = [];
		const resources = new DefaultResourceLoader({
			cwd: directory, agentDir: directory, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [(pi) => {
				pi.registerProvider(faux.provider);
				if (magpieFaux) pi.registerProvider(magpieFaux.provider);
				const reply = wireSimpleRpcAcks(pi.events as unknown as EventBus);
				pi.events.on("subagents:rpc:spawn", (raw: any) => {
					const id = `runtime-council-${++spawnSeq}`;
					pi.events.emit("subagents:started", { id, type: raw.type });
					reply("spawn", raw.requestId, { success: true, data: { id } });
					const emitCompleted = () => pi.events.emit("subagents:completed", {
						id, type: raw.type, status: "completed", result: `Proposal from ${raw.type} citing \`src/retry.ts:1\`.`,
						toolUses: 1, runToolUses: 1, durationMs: 25,
					});
					if (options.deferComplete) pendingCompletions.push(emitCompleted);
					else queueMicrotask(emitCompleted);
				});
				councilExtension(pi);
			}],
		});
		await resources.reload();
		expect(resources.getExtensions().errors).toEqual([]);
		({ session } = await createAgentSession({
			cwd: directory, agentDir: directory, modelRuntime: runtime, model: faux.getModel("test")!, resourceLoader: resources,
			sessionManager: options.sessionManager ?? SessionManager.inMemory(directory),
			settingsManager: SettingsManager.inMemory({ defaultTools: ["bash"], retry: { enabled: false } }),
		}));
		const errors: unknown[] = [];
		await session.bindExtensions({ mode: "rpc", onError: (err) => errors.push(err) });
		await runtime.refresh({ allowNetwork: false });
		const current = session;
		const waitForNextSettled = () => new Promise<void>((resolve) => {
			const unsub = current.subscribe((e) => { if (e.type === "agent_settled") { unsub(); resolve(); } });
		});
		const runPrompt = async (text: string) => { const settled = waitForNextSettled(); await current.prompt(text); await settled; };
		return await fn({
			session: current, faux, errors, runPrompt, waitForNextSettled,
			completeAllAdvisors: () => { for (const cb of pendingCompletions.splice(0)) cb(); },
			get spawnCount() { return spawnSeq; },
			get pendingCompletionCount() { return pendingCompletions.length; },
		});
	} finally {
		try {
			if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
}

const extractTextBlocks = (content: unknown): string =>
	typeof content === "string"
		? content
		: (content as Array<{ type?: string; text?: string }>).filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text!).join("\n");

function expectSingleCouncilToolResult(session: AgentSession, isError: boolean): string {
	const results = session.sessionManager
		.getBranch()
		.flatMap((e) => (e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "council" ? [e.message] : []));
	expect(results).toHaveLength(1);
	expect(results[0]!.isError).toBe(isError);
	return extractTextBlocks(results[0]!.content);
}

const expectCouncilActive = (session: AgentSession, active: boolean) =>
	expect(session.getActiveToolNames()).toEqual(active ? expect.arrayContaining(["bash", "council"]) : ["bash"]);
const councilToolCallMsg = (args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage([fauxToolCall("council", args)]);

function createRequestInspector() {
	const requests: Array<{ tools: string[]; systemPrompt: string }> = [];
	const inspect = (message: AssistantMessage): FauxResponseFactory => (ctx) => {
		requests.push({ tools: getCurrentTools(ctx.messages).map((t) => t.name), systemPrompt: getCurrentSystemPrompt(ctx.messages) });
		return message;
	};
	return { requests, inspect };
}

describe("council tool activation in real AgentSession + fauxProvider", () => {
	it("omits council from active tools, tool schemas, <tools>, and <rules> on startup and ordinary architecture prompts", () =>
		withCouncilSession({}, async (h) => {
			const { requests, inspect } = createRequestInspector();
			expectCouncilActive(h.session, false);
			h.faux.setResponses([inspect(fauxAssistantMessage("SQLite WAL favors concurrent readers."))]);
			await h.runPrompt("Compare SQLite WAL vs rollback journal tradeoffs");
			expect(requests).toHaveLength(1);
			expect(requests[0]!.tools).toEqual(["bash"]);
			expect(extractPromptSection(requests[0]!.systemPrompt, "tools")).not.toContain("council");
			expect(extractPromptSection(requests[0]!.systemPrompt, "rules")).not.toContain("council");
			expectCouncilActive(h.session, false);
			for (const cmd of ["/council", "/council help", "/council status"]) await h.session.prompt(cmd);
			expectCouncilActive(h.session, false);
			expect(h.faux.state.callCount).toBe(1);
			expect(h.errors).toEqual([]);
		}), 15_000);

	it.each([
		{ label: "/council <topic>", input: "/council Design the retry contract", callTool: true },
		{ label: "explicit council mention", input: "Convene the council on lock leases", callTool: false },
	])("activates council (tool schema, <tools>, and <rules>) before Turn 1 on $label", ({ input, callTool }) =>
		withCouncilSession({}, async (h) => {
			const { requests, inspect } = createRequestInspector();
			expectCouncilActive(h.session, false);
			h.faux.setResponses(
				callTool
					? [
							inspect(councilToolCallMsg({ topic: "Design the retry contract", rounds: 1, members: ["caspar", "melchior"] })),
							inspect(fauxAssistantMessage("Council launched in the background; waiting for the report.")),
							inspect(fauxAssistantMessage("Synthesized retry contract.")),
						]
					: [inspect(fauxAssistantMessage("Ready to convene council advisors."))],
			);
			await h.runPrompt(input);
			expectCouncilActive(h.session, true);
			const turn1 = requests[0]!;
			expect(turn1.tools).toEqual(expect.arrayContaining(["bash", "council"]));
			expect(extractPromptSection(turn1.systemPrompt, "tools")).toContain("- council: Convene the 3-model read-only technical council");
			expectContainsAll(extractPromptSection(turn1.systemPrompt, "rules"), [
				"Use `council` when the user invokes `/council`", "Never pass a `model` override to `council`",
			]);
			expect(h.errors).toEqual([]);
		}), 15_000);

	it("deactivates and re-activates council across navigateTree between pre-council and post-council leaves and restores on session_start", async () => {
		const dirForManager = await mkdtemp(path.join(tmpdir(), "pi-council-session-store-"));
		try {
			const manager = SessionManager.create(dirForManager, dirForManager);
			await withCouncilSession({ sessionManager: manager }, async (h) => {
				h.faux.setResponses([fauxAssistantMessage("Ordinary architecture answer.")]);
				await h.runPrompt("Compare SQLite WAL vs rollback journal tradeoffs");
				const preLeaf = h.session.sessionManager.getLeafId()!;
				expectCouncilActive(h.session, false);
				h.faux.setResponses([
					councilToolCallMsg({ topic: "Design the retry contract", rounds: 1, members: ["caspar", "melchior"] }),
					fauxAssistantMessage("Council started in the background; waiting for report."),
					fauxAssistantMessage("Synthesized retry design."),
				]);
				await h.runPrompt("Convene the council on lock leases");
				const postLeaf = h.session.sessionManager.getLeafId()!;
				expectCouncilActive(h.session, true);
				const checkTreeToggle = async (s: AgentSession) => {
					await s.navigateTree(preLeaf);
					expectCouncilActive(s, false);
					await s.navigateTree(postLeaf);
					expectCouncilActive(s, true);
				};
				await checkTreeToggle(h.session);
				const sessionFile = manager.getSessionFile()!;
				expect(sessionFile).toBeTruthy();
				await withCouncilSession({ sessionManager: SessionManager.open(sessionFile, dirForManager) }, async (resumed) => {
					expectCouncilActive(resumed.session, true);
					resumed.session.setActiveToolsByName(["bash"]);
					expectCouncilActive(resumed.session, false);
					await resumed.session.reload();
					expectCouncilActive(resumed.session, true);
					await checkTreeToggle(resumed.session);
					expect(resumed.errors).toEqual([]);
				});
				const cmdMgr = SessionManager.inMemory(dirForManager);
				cmdMgr.appendCustomEntry("pi-extensions.command", { command: "council", kind: "extension", extension: "council" });
				await withCouncilSession({ sessionManager: cmdMgr }, async (fromCmd) => {
					expectCouncilActive(fromCmd.session, true);
					expect(fromCmd.errors).toEqual([]);
				});
				expect(h.errors).toEqual([]);
			});
		} finally {
			await rm(dirForManager, { recursive: true, force: true });
		}
	}, 20_000);

	it("returns immediate async receipt on Turn 1 and automatically triggers Turn 2 synthesis via council-report follow-up message", () =>
		withCouncilSession({ deferComplete: true }, async (h) => {
			const seenCustomReports: string[] = [];
			h.faux.setResponses([
				councilToolCallMsg({ topic: "Design async council handoff", rounds: 1, members: ["caspar", "melchior"] }),
				fauxAssistantMessage("Council launched in the background; ending turn while advisors run."),
				(context) => {
					for (const msg of context.messages) {
						if (msg.role === "user") {
							const text = extractTextBlocks(msg.content);
							if (text.includes("# Council Deliberation Report")) seenCustomReports.push(text);
						}
					}
					return fauxAssistantMessage("Synthesized async council report.");
				},
			]);
			await h.runPrompt("/council Design async council handoff");
			expect(h.spawnCount).toBe(2);
			expect(h.pendingCompletionCount).toBe(2);
			expect(h.faux.state.callCount).toBe(2);
			const receiptText = expectSingleCouncilToolResult(h.session, false);
			expect(receiptText).toContain("Council deliberation started in the background");
			expect(receiptText).toMatch(/End your turn now/i);
			const turn2Settled = h.waitForNextSettled();
			h.completeAllAdvisors();
			await turn2Settled;
			expect(h.faux.state.callCount).toBe(3);
			expect(seenCustomReports).toHaveLength(1);
			expectContainsAll(seenCustomReports[0]!, ["# Council Deliberation Report", "Proposal from council-caspar", "Proposal from council-melchior"]);
			expect(h.session.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === COUNCIL_REPORT_MESSAGE_TYPE)).toHaveLength(1);
			expect(h.errors).toEqual([]);
		}), 15_000);

	it("fails fast with isError toolResult and zero subagent spawns when a selected pinned model is missing from ModelRegistry", () =>
		withCouncilSession({ magpieModels: [{ id: "gemini-4-carbon" }, { id: "claude-fable-5-2" }] }, async (h) => {
			h.faux.setResponses([
				councilToolCallMsg({ topic: "Design lock leases" }),
				fauxAssistantMessage("Council could not convene because magpie/gpt-6.2-astra is unavailable."),
			]);
			await h.runPrompt("Convene the council on lock leases");
			expect(h.spawnCount).toBe(0);
			expect(h.errors).toEqual([]);
			const resultText = expectSingleCouncilToolResult(h.session, true);
			expect(resultText).toMatch(/pinned council model\(s\) unavailable/i);
			expect(resultText).toContain("magpie/gpt-6.2-astra");
		}), 15_000);
});
