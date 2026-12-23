import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	createAgentHostContext,
	FOREMAN_POOLS_STATE_KEY,
	FOREMAN_QUOTA_STATE_KEY,
	type ForemanPool,
	type ForemanQuotaFetcher,
} from "../../host-context.ts";
import { OrchestrationKernel } from "../src/kernel.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import { registerArena } from "../src/swarm/arena.ts";
import { ARENA_ENTRY_TYPE, ARENA_READY_MESSAGE_TYPE, arenaHistory } from "../src/swarm/arena-history.ts";
import { prepareArenaPair } from "../src/swarm/arena-pairs.ts";
import { clearSwarmBoardsForTests, FOREMAN_REVIEW_NOTE, getBoard, registerSwarmBoard } from "../src/swarm/board.ts";
import { registerSwarmCoach } from "../src/swarm/coach.ts";
import { FOREMAN_PREFIX } from "../src/swarm/foreman.ts";
import { foremanCandidates, readForemanQuota } from "../src/swarm/foreman-quota.ts";
import { registerSwarmMode } from "../src/swarm/mode.ts";
import { registerWorkerTool } from "../src/worker-tool.ts";
import { createMockPiHarness, useGitFixtures } from "./support/git-fixture.ts";

const fixtures = useGitFixtures();
const tempDirs: string[] = [];
const makeTempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "orch-foreman-"));
	tempDirs.push(dir);
	return dir;
};

function fakeRegistry(models: string[]) {
	const list = models.map((spec) => {
		const slash = spec.indexOf("/");
		return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
	});
	return {
		find: (provider: string, id: string) => list.find((m) => m.provider === provider && m.id === id),
		getAvailable: () => list,
		hasConfiguredAuth: () => true,
	};
}

afterEach(() => {
	clearSwarmBoardsForTests();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Foreman mode, cross-session pool memory, quota filtering & board review gates", () => {
	it("verifies worker pools, enables Arena by default, remembers choices in agentDir/foreman.json, and keeps systemPromptOptions.sections fixed", async () => {
		const agentDir = makeTempDir();
		const host = createAgentHostContext({ config: { agentDir } });
		const kernel = new OrchestrationKernel(new WorkerRuntime({ host }), host);
		const registry = fakeRegistry(["magpie/model-a", "magpie/model-b", "openai/model-c"]);

		const h1 = createMockPiHarness({ sessionId: "foreman-s1", modelRegistry: registry });
		const arenaActivity = registerArena(h1.pi, kernel);
		const isOn = registerSwarmMode(h1.pi, kernel, arenaActivity);
		registerSwarmBoard(h1.pi, kernel, isOn);
		await h1.emitLifecycle("session_start", { reason: "startup" });

		// First turn pins `sections.swarm` once.
		const sectionsTurn1: Record<string, string> = {};
		await h1.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: sectionsTurn1 } });
		const pinnedSection = sectionsTurn1.swarm;
		expect(pinnedSection).toContain("Swarm mode");

		// Activate Foreman with 2 approved workers + high thinking -> enables Arena by default!
		await h1.commands.get("foreman").handler("magpie/model-a magpie/model-b high", h1.ctx);
		expect(host.sessionModes.has("foreman-s1", "foreman")).toBe(true);
		expect(host.sessionModes.has("foreman-s1", "swarm")).toBe(false);
		const publishedMap = host.getState<Map<string, ForemanPool>>(FOREMAN_POOLS_STATE_KEY);
		expect(publishedMap?.get("foreman-s1")).toEqual({
			workers: [
				{ provider: "magpie", modelId: "model-a" },
				{ provider: "magpie", modelId: "model-b" },
			],
			thinking: "high",
			arena: true,
		});
		expect(h1.activeTools).toContain("foreman_arena");
		expect(h1.activeTools).toContain("foreman_verdict");

		// Remembered across sessions in `<agentDir>/foreman.json` (without persisting `arena: true`).
		const savedFile = join(agentDir, "foreman.json");
		expect(existsSync(savedFile)).toBe(true);
		expect(JSON.parse(readFileSync(savedFile, "utf8"))).toEqual({
			workers: [
				{ provider: "magpie", modelId: "model-a" },
				{ provider: "magpie", modelId: "model-b" },
			],
			thinking: "high",
		});

		// Mid-session switch keeps `sections.swarm` identical and emits a hidden custom_message!
		const sectionsTurn2: Record<string, string> = {};
		const turn2 = await h1.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: sectionsTurn2 } });
		expect(sectionsTurn2.swarm).toBe(pinnedSection);
		const switchMsg = turn2.find((r) => r?.message?.customType === "swarm")?.message;
		expect(switchMsg?.display).toBe(false);
		expect(switchMsg?.content).toContain(FOREMAN_PREFIX);
		expect(switchMsg?.content).toContain("Foreman Arena is on");

		// `/foreman arena off` persists through pool edits, then re-enables on next fresh Foreman activation!
		await h1.commands.get("foreman").handler("arena off", h1.ctx);
		expect(kernel.getForemanPool("foreman-s1")?.arena).toBeUndefined();
		expect(h1.activeTools).not.toContain("foreman_arena");

		await h1.commands.get("foreman").handler("magpie/model-a openai/model-c max", h1.ctx);
		expect(kernel.getForemanPool("foreman-s1")?.arena).toBeUndefined();
		expect(kernel.getForemanPool("foreman-s1")?.thinking).toBe("max");

		await h1.commands.get("foreman").handler("off", h1.ctx);
		expect(host.sessionModes.has("foreman-s1", "foreman")).toBe(false);

		await h1.commands.get("foreman").handler("on", h1.ctx);
		expect(kernel.getForemanPool("foreman-s1")?.arena).toBe(true);

		// A brand-new session restores the remembered `<agentDir>/foreman.json` pool on `/foreman on`!
		const h2 = createMockPiHarness({ sessionId: "foreman-s2", modelRegistry: registry });
		const arena2 = registerArena(h2.pi, kernel);
		registerSwarmMode(h2.pi, kernel, arena2);
		await h2.emitLifecycle("session_start", { reason: "startup" });
		await h2.commands.get("foreman").handler("on", h2.ctx);
		expect(kernel.getForemanPool("foreman-s2")).toEqual({
			workers: [
				{ provider: "magpie", modelId: "model-a" },
				{ provider: "openai", modelId: "model-c" },
			],
			thinking: "max",
			arena: true,
		});

		await h1.emitLifecycle("session_shutdown");
		await h2.emitLifecycle("session_shutdown");
	});

	it("reports clear verifier unavailability errors preserving current mode without syntax hint", async () => {
		const agentDir = makeTempDir();
		const host = createAgentHostContext({ config: { agentDir } });
		const kernel = new OrchestrationKernel(new WorkerRuntime({ host }), host);
		const h = createMockPiHarness({ sessionId: "foreman-noreg", modelRegistry: undefined });
		registerSwarmMode(h.pi, kernel);
		await h.emitLifecycle("session_start", { reason: "startup" });

		await h.commands.get("foreman").handler("magpie/model-a", h.ctx);
		const lastNote = h.notifications.at(-1);
		expect(lastNote?.type).toBe("warning");
		expect(lastNote?.message).toContain("model registry is unavailable");
		expect(lastNote?.message).toContain("Swarm remains on.");
		expect(lastNote?.message).not.toContain("Use /foreman <provider/model>");

		await h.emitLifecycle("session_shutdown");
	});

	it("enforces worker_slot in non-Arena Foreman mode, leaves worker cards open for coordinator review across mode switches, and uses Foreman coach copy", async () => {
		const agentDir = makeTempDir();
		const seenModels: Array<string | undefined> = [];
		const resolvers = new Map<string, (text: string) => void>();

		const host = createAgentHostContext({ config: { agentDir } });
		const runtime = new WorkerRuntime({
			host,
			executor: async (ctx) => {
				seenModels.push(ctx.request.model);
				const text = await new Promise<string>((resolve) => {
					resolvers.set(ctx.workerId, resolve);
				});
				return { text, usage: { input: 2, output: 2 } };
			},
		});
		const kernel = new OrchestrationKernel(runtime, host);
		const h = createMockPiHarness({
			sessionId: "foreman-slot-1",
			cwd: agentDir,
			modelRegistry: fakeRegistry(["magpie/slot-one", "magpie/slot-two"]),
		});
		const isOn = registerSwarmMode(h.pi, kernel);
		registerSwarmBoard(h.pi, kernel, isOn);
		registerSwarmCoach(h.pi, kernel, isOn);
		registerWorkerTool(h.pi, kernel, isOn);
		await h.emitLifecycle("session_start", { reason: "startup" });

		await h.commands.get("foreman").handler("magpie/slot-one magpie/slot-two high", h.ctx);
		await h.commands.get("foreman").handler("arena off", h.ctx);

		const workerTool = h.tools.get("worker");
		// Reject raw model override in Foreman mode.
		await expect(
			workerTool.execute("bad-m", { action: "spawn", role: "worker", prompt: "x", model: "openai/other" }, undefined, undefined, h.ctx),
		).rejects.toThrow(/Raw model overrides are not permitted/);

		// Spawn worker using worker_slot: 2 -> resolves to magpie/slot-two.
		const spawned = await workerTool.execute(
			"w-1",
			{ action: "spawn", role: "worker", prompt: "build feature", description: "Feature X", worker_slot: 2, background: true },
			undefined,
			undefined,
			h.ctx,
		);
		const wid = spawned.details.workerId as string;
		expect(seenModels).toEqual(["magpie/slot-two"]);
		expect(getBoard("foreman-slot-1")?.cards[0]?.status).toBe("doing");

		// Switch out of Foreman BEFORE worker settles -> review requirement MUST persist!
		await h.commands.get("foreman").handler("off", h.ctx);
		resolvers.get(wid)!("Feature X ready");
		await runtime.wait(wid);

		const card = getBoard("foreman-slot-1")?.cards.find((c) => c.workerId === wid);
		expect(card?.status).toBe("todo");
		expect(card?.note).toBe(FOREMAN_REVIEW_NOTE);

		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("foreman-slot-1");
	});

	it("consumes quota via host.foremanQuota / host.state['magpie.foremanQuota'] and filters shared group exhaustion & aliases cleanly", async () => {
		const pool: ForemanPool = {
			workers: [
				{ provider: "magpie", modelId: "alias-a" },
				{ provider: "magpie", modelId: "canon-a" },
				{ provider: "magpie", modelId: "model-b" },
				{ provider: "openai", modelId: "gpt-x" },
			],
		};

		// Shared provider-group exhaustion disqualifies all members in that group; aliases collapse to one candidate.
		const candidates = foremanCandidates(pool, [
			{ slot: 1, canonicalId: "canon-a", providerGroup: "grp-1", status: "exhausted" },
			{ slot: 2, canonicalId: "canon-a", providerGroup: "grp-1", status: "available" },
			{ slot: 3, canonicalId: "model-b", providerGroup: "grp-2", status: "available" },
			{ slot: 4, status: "unknown" },
		]);
		expect([...candidates.values()].map((c) => ({ slot: c.slot, verified: c.verified }))).toEqual([
			{ slot: 3, verified: true },
			{ slot: 4, verified: false },
		]);

		// Host state bridge (`magpie.foremanQuota`) works when `host.foremanQuota` is unset, and overlays catalog availability.
		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(new WorkerRuntime({ host }), host);
		const h = createMockPiHarness({
			sessionId: "quota-s1",
			modelRegistry: fakeRegistry(["magpie/model-b"]), // slot 1 missing from catalog!
		});
		const stateFetcher: ForemanQuotaFetcher = async () => [
			{ slot: 1, canonicalId: "model-a", status: "available" },
			{ slot: 2, canonicalId: "model-b", status: "available" },
		];
		host.setState(FOREMAN_QUOTA_STATE_KEY, stateFetcher);
		kernel.setForemanPool("quota-s1", {
			workers: [
				{ provider: "magpie", modelId: "model-a" },
				{ provider: "magpie", modelId: "model-b" },
			],
		});
		const rows = await readForemanQuota(host, h.pi, h.ctx, new AbortController().signal);
		expect(rows).toEqual([
			{ slot: 1, status: "exhausted" },
			{ slot: 2, canonicalId: "model-b", status: "available" },
		]);

		const single = prepareArenaPair(kernel.getForemanPool("quota-s1")!, rows);
		expect(single).toEqual({ kind: "single", slot: 2 });
	});
});

describe("Foreman Blind Arena end-to-end (parallel matches, queued ballots, redaction & exact arena.rs schema)", () => {
	it("runs parallel independent tasks in isolated worktrees, queues ballots one at a time, blinds previews, and persists exact arena.rs v1 entries", async () => {
		const repo = fixtures.create({ "README.md": "# arena\n", "src/app.ts": "export const v = 0;\n" });
		const agentDir = makeTempDir();
		const baseSha = repo.head();

		const host = createAgentHostContext({
			config: { agentDir },
			foremanQuota: {
				fetchQuotaSlots: async () => [
					{ slot: 1, canonicalId: "alpha-1", providerGroup: "g-alpha", status: "available" },
					{ slot: 2, canonicalId: "beta-2", providerGroup: "g-beta", status: "available" },
				],
			},
		});

		const gates = new Map<string, () => void>();
		const runtime = new WorkerRuntime({
			host,
			executor: async (ctx) => {
				const model = ctx.request.model ?? "";
				const isMatch1 = ctx.request.prompt.includes("TASK_ONE");
				const key = `${isMatch1 ? "m1" : "m2"}:${model}`;
				await new Promise<void>((resolve) => {
					gates.set(key, resolve);
					ctx.signal.addEventListener("abort", () => resolve(), { once: true });
				});
				if (ctx.signal.aborted) {
					return { text: "", aborted: true, usage: { input: 0, output: 0 } };
				}
				const file = isMatch1 ? "src/one.ts" : "src/two.ts";
				writeFileSync(join(ctx.cwd, file), `export const winner = ${JSON.stringify(model.includes("alpha") ? "first" : "second")};\n`);
				// Deliberately include leaky model/secret text to verify blind scrubbing!
				return {
					text: `Implemented ${file}. I am ${model} with secret sk-1234567890abcdef and branch leak.`,
					usage: { input: 100, output: 50 },
					sessionId: `arena-child-${key}`,
				};
			},
		});

		const kernel = new OrchestrationKernel(runtime, host);
		const h = createMockPiHarness({
			sessionId: "arena-e2e-1",
			cwd: repo.dir,
			modelRegistry: fakeRegistry(["magpie/alpha-1", "magpie/beta-2"]),
			model: { provider: "anthropic", id: "claude-judge" },
			thinkingLevel: "high",
		});

		const arenaActivity = registerArena(h.pi, kernel, { chooseA: () => 0 });
		const isOn = registerSwarmMode(h.pi, kernel, arenaActivity);
		registerSwarmBoard(h.pi, kernel, isOn);
		registerWorkerTool(h.pi, kernel, isOn);
		await h.emitLifecycle("session_start", { reason: "startup" });

		await h.commands.get("foreman").handler("magpie/alpha-1 magpie/beta-2 high", h.ctx);
		await h.commands.get("foreman").handler("concurrency 2", h.ctx);

		const arenaTool = h.tools.get("foreman_arena");
		const verdictTool = h.tools.get("foreman_verdict");

		// Dispatch 2 independent matches in parallel; 3rd must reject on concurrency limit 2!
		const d1 = await arenaTool.execute(
			"call-1",
			{ description: "Implement task one", category: "feature", prompt: "TASK_ONE: add src/one.ts" },
			undefined,
			undefined,
			h.ctx,
		);
		const match1 = d1.details.match_id as string;

		const d2 = await arenaTool.execute(
			"call-2",
			{ description: "Implement task two", category: "bugfix", prompt: "TASK_TWO: add src/two.ts" },
			undefined,
			undefined,
			h.ctx,
		);
		const match2 = d2.details.match_id as string;

		await expect(
			arenaTool.execute(
				"call-3",
				{ description: "Over limit", category: "chore", prompt: "TASK_THREE" },
				undefined,
				undefined,
				h.ctx,
			),
		).rejects.toThrow(/concurrency limit reached \(2\)/);

		// Blind isolation check: Arena workers MUST NOT appear in `worker status`, Swarm board, or OrchestrationStateSnapshot!
		const statusText = await h.tools.get("worker").execute("st", { action: "status" }, undefined, undefined, h.ctx);
		expect(statusText.content[0].text).toBe("No workers in this session.");
		expect(getBoard("arena-e2e-1")?.cards ?? []).toHaveLength(0);
		expect(kernel.getSnapshot("arena-e2e-1")?.workers ?? []).toHaveLength(0);
		expect(host.activeDescendants.readTotal()).toBe(2);

		// Wait until all 4 candidate executors reach their gates, then release match 2 first, then match 1!
		const waitGates = Date.now() + 10_000;
		while (gates.size < 4 && Date.now() < waitGates) {
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(gates.size).toBe(4);
		gates.get("m2:magpie/alpha-1")!();
		gates.get("m2:magpie/beta-2")!();
		gates.get("m1:magpie/alpha-1")!();
		gates.get("m1:magpie/beta-2")!();

		// Wait until match 2 (or first finished) delivers ONE ready ballot while the other stays queued!
		const waitReady = Date.now() + 10_000;
		while (h.sentMessages.filter((m) => m.message.customType === ARENA_READY_MESSAGE_TYPE).length < 1 && Date.now() < waitReady) {
			await new Promise((r) => setTimeout(r, 20));
		}
		// Give both matches a moment to settle into ready/queue.
		await new Promise((r) => setTimeout(r, 150));

		const readyMessages = h.sentMessages.filter((m) => m.message.customType === ARENA_READY_MESSAGE_TYPE);
		expect(readyMessages).toHaveLength(1);
		const firstReadyContent = readyMessages[0]!.message.content as string;
		const firstMatchId = firstReadyContent.includes(match2) ? match2 : match1;
		const secondMatchId = firstMatchId === match1 ? match2 : match1;

		// Verify blind scrubbing hid model names and secrets!
		expect(firstReadyContent).toContain("Candidate A (tree ");
		expect(firstReadyContent).toContain("Candidate B (tree ");
		expect(firstReadyContent).not.toContain("alpha-1");
		expect(firstReadyContent).not.toContain("beta-2");
		expect(firstReadyContent).not.toContain("sk-1234567890abcdef");
		expect(readyMessages[0]!.message.display).toBe(false);

		// Main checkout MUST remain completely untouched and clean!
		expect(repo.status()).toBe("");
		expect(repo.head()).toBe(baseSha);

		// Submit blind verdict for first match -> reveals identities AND immediately delivers the queued 2nd match!
		const v1 = await verdictTool.execute(
			"v-1",
			{ match_id: firstMatchId, verdict: "A", reason: "Cleaner tests and exact implementation." },
			undefined,
			undefined,
			h.ctx,
		);
		expect(v1.content[0].text).toContain("A = magpie/alpha-1");
		expect(v1.content[0].text).toContain("B = magpie/beta-2");

		// Second match's ready ballot is now delivered!
		const readyAfterV1 = h.sentMessages.filter((m) => m.message.customType === ARENA_READY_MESSAGE_TYPE);
		expect(readyAfterV1).toHaveLength(2);
		expect(readyAfterV1[1]!.message.content).toContain(secondMatchId);

		// Record adoption for first match using prepareArguments with `repaired: 0` -> coerced to `false`!
		const preparedAdoption = validateToolArguments(
			{ name: "foreman_verdict", description: "", parameters: verdictTool.parameters },
			{
				type: "toolCall",
				id: "adopt-1",
				name: "foreman_verdict",
				arguments: verdictTool.prepareArguments({
					match_id: firstMatchId,
					verdict: "",
					reason: " ",
					adopted: "A",
					repaired: 0,
				}) as JsonObject,
			},
		);
		expect(preparedAdoption).toEqual({ match_id: firstMatchId, adopted: "A", repaired: false });
		const a1 = await verdictTool.execute("a-1", preparedAdoption, undefined, undefined, h.ctx);
		expect(a1.content[0].text).toBe("Arena adoption recorded.");

		// Submit verdict + adoption for second match as well.
		await verdictTool.execute("v-2", { match_id: secondMatchId, verdict: "tie", reason: "Both equivalent." }, undefined, undefined, h.ctx);
		await verdictTool.execute("a-2", { match_id: secondMatchId, adopted: "both", repaired: true }, undefined, undefined, h.ctx);

		// Verify EVERY persisted `customType: "foreman-arena"` entry conforms 100% to `services/pika/src/read/arena.rs`!
		const arenaEntries = h.entries.filter((e: any) => e.type === "custom" && e.customType === ARENA_ENTRY_TYPE) as Array<{
			data: Record<string, any>;
		}>;
		const m1Entries = arenaEntries.filter((e) => e.data.matchId === match1).map((e) => e.data);
		const m2Entries = arenaEntries.filter((e) => e.data.matchId === match2).map((e) => e.data);
		expect(m1Entries.map((d) => d.phase)).toEqual(["dispatch", "ready", "verdict", "adoption"]);
		expect(m2Entries.map((d) => d.phase)).toEqual(["dispatch", "ready", "verdict", "adoption"]);

		// Dispatch phase exact schema: match1 spends the only pair (`reset: false`), match2 starts a fresh cycle (`reset: true`).
		expect(m1Entries[0]).toMatchObject({
			version: 1,
			matchId: match1,
			phase: "dispatch",
			baseSha,
			reset: false,
			mapping: {
				A: { provider: "magpie", modelId: "alpha-1", thinking: "high" },
				B: { provider: "magpie", modelId: "beta-2", thinking: "high" },
			},
			judge: { provider: "anthropic", modelId: "claude-judge", thinking: "high" },
		});
		expect(m2Entries[0]).toMatchObject({
			version: 1,
			matchId: match2,
			phase: "dispatch",
			baseSha,
			reset: true,
		});
		expect(typeof m1Entries[0]!.description).toBe("string");
		expect(typeof m1Entries[0]!.category).toBe("string");
		expect(typeof m1Entries[0]!.pairKey).toBe("string");

		const firstEntries = firstMatchId === match1 ? m1Entries : m2Entries;

		// Ready phase exact schema
		expect(firstEntries[1]).toMatchObject({
			version: 1,
			matchId: firstMatchId,
			phase: "ready",
		});
		for (const side of ["A", "B"] as const) {
			const w = firstEntries[1]!.workers[side];
			expect(typeof w.durationMs).toBe("number");
			expect(w.durationMs).toBeGreaterThanOrEqual(0);
			expect(Number.isInteger(w.tokens)).toBe(true);
			expect(w.tokens).toBe(150);
			expect(typeof w.sessionId).toBe("string");
			expect(w.commit).toMatch(/^[0-9a-f]{40}$/);
			expect(w.branch).toMatch(/^pika\/arena\//);
			expect(w.tree).toMatch(/^[0-9a-f]{40}$/);
		}

		// Verdict phase exact schema
		expect(firstEntries[2]).toEqual({
			version: 1,
			matchId: firstMatchId,
			phase: "verdict",
			verdict: "A",
			reason: "Cleaner tests and exact implementation.",
			judge: { provider: "anthropic", modelId: "claude-judge", thinking: "high" },
		});

		// Adoption phase exact schema
		expect(firstEntries[3]).toEqual({
			version: 1,
			matchId: firstMatchId,
			phase: "adoption",
			adopted: "A",
			repaired: false,
		});

		// History replay matches final settled state with zero pending ballots.
		const history = arenaHistory(h.ctx);
		expect(history.pending).toBeUndefined();
		expect(history.matches.get(firstMatchId)?.last.phase).toBe("adoption");
		expect(history.matches.get(secondMatchId)?.last.phase).toBe("adoption");
		expect(host.activeDescendants.readTotal()).toBe(0);
		expect(repo.worktreeCount()).toBe(1);

		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("arena-e2e-1");
	});

	it("cancels in-flight Arena matches cleanly when /foreman off is invoked and records failed(cancelled) entry", async () => {
		const repo = fixtures.create({ "README.md": "# cancel arena\n" });
		const agentDir = makeTempDir();
		const host = createAgentHostContext({
			config: { agentDir },
			foremanQuota: {
				fetchQuotaSlots: async () => [
					{ slot: 1, status: "available" },
					{ slot: 2, status: "available" },
				],
			},
		});
		const runtime = new WorkerRuntime({
			host,
			executor: async (ctx) =>
				new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } }), {
						once: true,
					});
				}),
		});
		const kernel = new OrchestrationKernel(runtime, host);
		const h = createMockPiHarness({
			sessionId: "arena-cancel-1",
			cwd: repo.dir,
			modelRegistry: fakeRegistry(["magpie/a", "magpie/b"]),
		});
		const arenaActivity = registerArena(h.pi, kernel);
		registerSwarmMode(h.pi, kernel, arenaActivity);
		await h.emitLifecycle("session_start", { reason: "startup" });
		await h.commands.get("foreman").handler("magpie/a magpie/b", h.ctx);

		const res = await h.tools.get("foreman_arena").execute(
			"c-1",
			{ description: "Slow task", category: "chore", prompt: "do slow work" },
			undefined,
			undefined,
			h.ctx,
		);
		const matchId = res.details.match_id as string;
		expect(host.activeDescendants.readTotal()).toBe(1);

		await h.commands.get("foreman").handler("off", h.ctx);
		expect(host.activeDescendants.readTotal()).toBe(0);
		expect(arenaHistory(h.ctx).matches.get(matchId)?.last).toMatchObject({
			phase: "failed",
			failure: "cancelled",
		});

		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("arena-cancel-1");
	});
});
