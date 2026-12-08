import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

import { AGENT_RECORD_ENTRY_TYPE } from "../src/agent-record-entry.js";
import { getDefaultMaxTurns, resumeAgent, runAgent, setDefaultMaxTurns } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import subagentsExtension from "../src/index.js";
import { createNestedSubagentTools, type NestedAgentManager } from "../src/nested-tools.js";
import { resolveStorePath, ScheduleStore } from "../src/schedule-store.js";
import { bootExtension, createTempEnv, ctx, textOf } from "./helpers/suite-a-fixtures.js";

const OPENAI_MODEL = { id: "gpt-5", name: "GPT-5", provider: "openai", api: "openai-responses" } as const;
const SESSION_ID = "optional-params-session";
const BASE_ARGS = { prompt: "Inspect files", description: "inspect files", subagent_type: "worker" };
const BLANK_A = { name: "  ", resume: "", thinking: " ", service_tier: "", schedule: "  ", isolation: "", max_turns: 0 };
const BLANK_B = { name: "", resume: "   ", thinking: "", service_tier: "   ", schedule: "", isolation: "   ", max_turns: 0 };
const BLANK_NESTED = { resume: "  ", thinking: " ", isolation: "  ", max_turns: 0 };
const makeSession = (thinkingLevel = "medium") => ({ model: OPENAI_MODEL, thinkingLevel, messages: [], dispose: vi.fn() });

describe("Agent tool optional blank strings and zero numeric limits (AC-12)", () => {
	describe("top-level Agent schema validation (validateToolArguments)", () => {
		const withTool = (fn: (tool: any) => void) => {
			const b = bootExtension(subagentsExtension);
			try {
				fn(b.tools.get("Agent"));
			} finally {
				b.hermetic?.restore();
			}
		};

		it("accepts blank/whitespace-only optional strings and max_turns: 0", () => {
			withTool((tool) => {
				for (const [id, extra] of [
					["tc-1", BLANK_A],
					["tc-2", BLANK_B],
				] as const) {
					expect(() =>
						validateToolArguments(tool, { type: "toolCall", id, name: "Agent", arguments: { ...BASE_ARGS, ...extra } }),
					).not.toThrow();
				}
			});
		});

		it.each([
			["isolation", "bogus"],
			["thinking", "invalid"],
			["service_tier", "turbo"],
			["max_turns", -1],
		])("rejects invalid %s=%j at schema validation time", (field, value) => {
			withTool((tool) => {
				expect(() =>
					validateToolArguments(tool, { type: "toolCall", id: "tc-bad", name: "Agent", arguments: { ...BASE_ARGS, [field]: value } }),
				).toThrow(/Validation failed/);
			});
		});
	});

	describe("top-level Agent execute()", () => {
		let prevDefaultMaxTurns: number | undefined;

		beforeEach(() => {
			prevDefaultMaxTurns = getDefaultMaxTurns();
			setDefaultMaxTurns(undefined);
			vi.mocked(runAgent).mockReset();
			vi.mocked(resumeAgent).mockReset();
			vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
				const session = makeSession(options?.thinkingLevel ?? "medium");
				options?.onSessionCreated?.(session as any);
				return { responseText: "done", session: session as any, aborted: false, steered: false };
			});
			vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed", aborted: false, steered: false });
		});

		afterEach(() => setDefaultMaxTurns(prevDefaultMaxTurns));

		async function withTopLevel(
			agentFiles: Record<string, string> | undefined,
			fn: (h: { c: any; exec: (id: string, params?: Record<string, unknown>) => Promise<any>; savedEntries: () => any[] }) => Promise<void>,
			beforeStart?: () => void,
		) {
			const b = bootExtension(subagentsExtension, { agentFiles });
			try {
				beforeStart?.();
				const c = ctx({ model: OPENAI_MODEL, sessionManager: { getSessionId: vi.fn(() => SESSION_ID), getBranch: vi.fn(() => []) } });
				await b.lifecycle.get("session_start")?.({}, c);
				const exec = (id: string, params: Record<string, unknown> = {}) =>
					b.tools
						.get("Agent")
						.execute(id, { prompt: "Do work", description: "do work", subagent_type: "worker", ...params }, undefined, vi.fn(), c);
				const savedEntries = () =>
					b.pi.appendEntry.mock.calls.filter(([type]: [string]) => type === AGENT_RECORD_ENTRY_TYPE).map(([, data]: [string, any]) => data);
				await fn({ c, exec, savedEntries });
			} finally {
				await b.shutdown();
			}
		}

		it("treats blank optional strings and max_turns: 0 as omitted when no frontmatter overrides exist", async () => {
			await withTopLevel(undefined, async ({ exec, savedEntries }) => {
				const result = await exec("tc-blank", { ...BLANK_A, run_in_background: false });
				expect(result.isError).not.toBe(true);
				expect(textOf(result)).toContain("Agent completed");
				expect(runAgent).toHaveBeenCalledTimes(1);
				expect(resumeAgent).not.toHaveBeenCalled();
				const runOpts = vi.mocked(runAgent).mock.calls[0][3];
				for (const k of ["thinkingLevel", "serviceTier", "maxTurns", "worktreeBase"] as const) expect(runOpts?.[k]).toBeUndefined();
				expect(savedEntries()).toHaveLength(1);
				expect(savedEntries()[0]?.alias).toBeUndefined();
			});
		});

		it("preserves frontmatter defaults and project default maxTurns when caller sends blanks and max_turns: 0", async () => {
			await withTopLevel(
				{ pinned: "---\ndescription: pinned agent\ntools: read\nthinking: high\nservice_tier: fast\nmax_turns: 7\n---\nPinned body" },
				async ({ exec }) => {
					const result = await exec("tc-frontmatter", { ...BLANK_B, subagent_type: "pinned", run_in_background: false });
					expect(result.isError).not.toBe(true);
					expect(runAgent).toHaveBeenCalledTimes(1);
					expect(vi.mocked(runAgent).mock.calls[0][3]).toMatchObject({ thinkingLevel: "high", serviceTier: "fast", maxTurns: 7 });
					expect(result.details?.identity ?? "").not.toContain("asked");
				},
			);

			vi.mocked(runAgent).mockClear();
			await withTopLevel(
				undefined,
				async ({ exec }) => {
					const result = await exec("tc-default-turns", { max_turns: 0, run_in_background: false });
					expect(result.isError).not.toBe(true);
					expect(vi.mocked(runAgent).mock.calls[0]?.[3]?.maxTurns).toBe(12);
				},
				() => setDefaultMaxTurns(12),
			);
		});

		it("allows schedule with blank resume and resume with blank schedule (max_turns: 0 omitted on resume)", async () => {
			await withTopLevel(undefined, async ({ c, exec }) => {
				const result = await exec("tc-sched", { ...BLANK_B, prompt: "Nightly check", schedule: " 0 3 * * * * " });
				expect(result.isError).not.toBe(true);
				expect(textOf(result)).toContain("Scheduled");
				const store = new ScheduleStore(resolveStorePath(c.cwd, SESSION_ID));
				expect(store.list()).toHaveLength(1);
				expect(store.list()[0]?.schedule).toBe("0 3 * * * *");
			});

			await withTopLevel(
				{ capped: "---\ndescription: capped\ntools: read\nmax_turns: 9\n---\ncapped\n" },
				async ({ exec, savedEntries }) => {
					const first = await exec("tc-spawn", { subagent_type: "capped", run_in_background: false });
					expect(first.isError).not.toBe(true);
					const agentId = savedEntries().at(-1)?.id;
					expect(typeof agentId).toBe("string");

					const resumed = await exec("tc-resume", {
						...BLANK_A,
						subagent_type: "capped",
						resume: `  ${agentId}  `,
						schedule: "   ",
						run_in_background: false,
					});
					expect(resumed.isError).not.toBe(true);
					expect(textOf(resumed)).toContain("resumed");
					expect(resumeAgent).toHaveBeenCalledTimes(1);
					expect(vi.mocked(resumeAgent).mock.calls[0]?.[2]?.maxTurns).toBe(9);
				},
			);
		});

		it.each([
			["isolation", "bogus", /Invalid isolation/i],
			["thinking", "invalid", /Invalid thinking/i],
			["service_tier", "turbo", /Invalid service_tier/i],
			["max_turns", -1, /Invalid max_turns/i],
		])("rejects invalid %s=%j in execute() without spawning", async (field, value, pattern) => {
			await withTopLevel(undefined, async ({ exec }) => {
				const result = await exec("tc-invalid", { [field]: value });
				expect(result.isError).toBe(true);
				expect(textOf(result)).toMatch(pattern);
				expect(runAgent).not.toHaveBeenCalled();
				expect(resumeAgent).not.toHaveBeenCalled();
			});
		});
	});

	describe("nested Agent schema validation and execute()", () => {
		let env: ReturnType<typeof createTempEnv>;
		let records: Map<string, any>;
		let spawn: ReturnType<typeof vi.fn>;
		let spawnAndWait: ReturnType<typeof vi.fn>;
		let resume: ReturnType<typeof vi.fn>;
		let manager: NestedAgentManager;

		const makeNestedTool = () =>
			createNestedSubagentTools({
				manager,
				pi: {} as any,
				parentAgentId: "parent-1",
				depth: 1,
				maxSubagentDepth: 2,
				allowedSubagents: "all",
				configCwd: env.dir,
			})[0];

		const execNested = (id: string, params: Record<string, unknown>) =>
			makeNestedTool().execute(
				id,
				{ prompt: "Find files", description: "find files", subagent_type: "scout", ...params } as any,
				undefined,
				undefined,
				ctx({ cwd: env.dir }),
			);

		beforeEach(() => {
			env = createTempEnv("nested-optional-params-");
			env.writeAgent("scout", "---\ndescription: scout\ntools: read\n---\nscout\n");
			env.writeAgent("pinned", "---\ndescription: pinned\ntools: read\nthinking: high\nmax_turns: 8\nisolation: worktree\n---\npinned\n");
			registerAgents(loadCustomAgents(env.dir));
			records = new Map();
			spawn = vi.fn((_pi, _ctx, type, _prompt, options) => {
				const id = `child-${records.size + 1}`;
				records.set(id, { id, type, status: "running", parentAgentId: options.parentAgentId });
				return id;
			});
			spawnAndWait = vi.fn(async (_pi, _ctx, type, _prompt, options) => {
				const id = `child-${records.size + 1}`;
				const record = { id, type, status: "completed", result: "nested done", parentAgentId: options.parentAgentId };
				records.set(id, record);
				return { id, record };
			});
			resume = vi.fn(async (id: string) => ({
				id,
				type: records.get(id)?.type ?? "scout",
				status: "completed",
				result: "nested resumed",
				parentAgentId: "parent-1",
			}));
			manager = { spawn, spawnAndWait, awaitStartup: vi.fn(async () => {}), getRecord: (id: string) => records.get(id), resume } as any;
		});

		afterEach(() => env.restore());

		it("accepts blanks/max_turns: 0 and rejects invalid values in nested schema validation", () => {
			const nestedAgent = makeNestedTool();
			const base = { prompt: "Find files", description: "find files", subagent_type: "scout" };
			expect(() =>
				validateToolArguments(nestedAgent as any, {
					type: "toolCall",
					id: "ntc-1",
					name: "Agent",
					arguments: { ...base, ...BLANK_NESTED },
				}),
			).not.toThrow();
			for (const [field, value] of [
				["isolation", "bogus"],
				["thinking", "invalid"],
				["max_turns", -1],
			] as const) {
				expect(() =>
					validateToolArguments(nestedAgent as any, {
						type: "toolCall",
						id: "ntc-bad",
						name: "Agent",
						arguments: { ...base, [field]: value },
					}),
				).toThrow(/Validation failed/);
			}
		});

		it("treats blanks/max_turns: 0 as omitted, preserves frontmatter defaults, and handles nested resume", async () => {
			const r1 = await execNested("nc-1", BLANK_NESTED);
			expect(r1.isError).toBe(false);
			expect(resume).not.toHaveBeenCalled();
			expect(spawnAndWait).toHaveBeenCalledTimes(1);
			for (const k of ["thinkingLevel", "isolation", "maxTurns"] as const) expect(spawnAndWait.mock.calls[0][4][k]).toBeUndefined();

			spawnAndWait.mockClear();
			const r2 = await execNested("nc-2", { ...BLANK_NESTED, subagent_type: "pinned" });
			expect(r2.isError).toBe(false);
			expect(spawnAndWait.mock.calls[0][4]).toMatchObject({ thinkingLevel: "high", maxTurns: 8, isolation: "worktree" });

			records.set("child-scout", { id: "child-scout", type: "scout", status: "completed", parentAgentId: "parent-1" });
			records.set("child-pinned", { id: "child-pinned", type: "pinned", status: "completed", parentAgentId: "parent-1" });
			expect((await execNested("nc-r1", { ...BLANK_NESTED, prompt: "Continue scout", resume: "  child-scout  " })).isError).toBe(false);
			expect(resume).toHaveBeenCalledWith("child-scout", "Continue scout", undefined, { maxTurns: undefined });
			expect(
				(await execNested("nc-r2", { prompt: "Continue pinned", subagent_type: "pinned", resume: "child-pinned", max_turns: 0 })).isError,
			).toBe(false);
			expect(resume).toHaveBeenCalledWith("child-pinned", "Continue pinned", undefined, { maxTurns: 8 });
		});

		it.each([
			["isolation", "bogus", /Invalid isolation/i],
			["thinking", "invalid", /Invalid thinking/i],
			["max_turns", -1, /Invalid max_turns/i],
		])("rejects invalid %s=%j in nested execute() without spawning or resuming", async (field, value, pattern) => {
			const result = await execNested("nc-bad", { [field]: value });
			expect(result.isError).toBe(true);
			expect(textOf(result)).toMatch(pattern);
			expect(spawn).not.toHaveBeenCalled();
			expect(spawnAndWait).not.toHaveBeenCalled();
			expect(resume).not.toHaveBeenCalled();
		});
	});
});
