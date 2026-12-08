import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAgentDefinition, parseAgentFrontmatter } from "../src/agent-definitions.js";
import { serializeAgentFile } from "../src/agent-file-toggle.js";
import { noToolUseFailure } from "../src/agent-runner.js";
import { DEFAULT_AGENTS } from "../src/default-agents.js";
import { COUNCIL_AGENT_NAMES } from "../src/types.js";
import { agentCall, type FauxReply, type PrintModeRun, runPrintMode, toolResultsNamed } from "../test/helpers/print-mode-runner.js";
import * as fx from "../test/helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const NO_TOOLS_REPLY = "I have no tools available, so I cannot inspect the repository.";
const RESUME_REPLY = "It found nothing new since the first run.";
const temps = fx.createTempDirs("require-tool-use-");

const isParent = (c: Context) => fx.firstUserText(c).startsWith("Delegate");
const lastIsToolRes = (c: Context) => c.messages.at(-1)?.role === "toolResult";
const lastUserText = (c: Context) => {
	const content = [...c.messages].reverse().find((m) => m.role === "user")?.content;
	return typeof content === "string" ? content : ((content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
};
const toolRes = (c: Context, name: string) =>
	fx
		.toolResultTexts(c)
		.filter((r) => r.name === name)
		.map((r) => r.text);
const records = (run: PrintModeRun) =>
	run.parentSession.sessionManager
		.getEntries()
		.flatMap((e) => (e.type === "custom" && e.customType === "subagents:record" ? [e.data as Record<string, unknown>] : []));
const writeAgent = (cwd: string, name: string, fm: string) =>
	fx.writeAgentFile(cwd, name, `---\ndescription: ${name}\n${fm}---\nDo the work.\n`);
const waitRes = (agent_id: string, id: string) => fauxToolCall("get_subagent_result", { agent_id, wait: true }, { id });

describe("require_tool_use (real pi, faux model)", () => {
	let run: PrintModeRun | undefined;
	afterEach(async () => {
		await run?.dispose();
		run = undefined;
		temps.cleanup();
	});

	async function spawnFg(type: string, child: (c: Context) => FauxReply, cwd = temps.dir()) {
		const respond = (c: Context): FauxReply => {
			if (!isParent(c)) return child(c);
			const call = agentCall({ subagent_type: type, description: "check", prompt: "Inspect the repo." }, { id: "call-1" });
			return toolRes(c, "Agent").length > 0 ? "parent done" : call;
		};
		run = await runPrintMode({ prompt: "Delegate.", cwd, live: false, respond });
		return toolResultsNamed(run.parentSession, "Agent");
	}

	it("fails a text-only worker keeping its reply, and completes a worker that calls a tool", async () => {
		const failed = await spawnFg("worker", () => NO_TOOLS_REPLY);
		const msg = noToolUseFailure("worker");
		expect(failed).toHaveLength(1);
		expect(failed[0]).toContain(`Agent failed: ${msg}`);
		expect(failed[0]).toContain(NO_TOOLS_REPLY);
		const expectedMsg =
			"worker finished without calling any tool, though its role requires tools; the model may not have received its tool definitions. Its reply is kept below. Retry, or check the model route.";
		expect(msg).toBe(expectedMsg);
		expect(records(run!)[0]).toMatchObject({ type: "worker", status: "error", error: msg, result: NO_TOOLS_REPLY });
		await run?.dispose();

		const ok = await spawnFg("worker", (c) => (lastIsToolRes(c) ? "listed the repo" : fauxToolCall("ls", { path: "." })));
		expect(ok[0]).toContain("Agent completed");
		expect(ok[0]).toContain("1 tool uses");
		expect(ok[0]).toContain("listed the repo");
		expect(records(run!)[0]).toMatchObject({ status: "completed", result: "listed the repo" });
		expect(records(run!)[0]?.error).toBeUndefined();
	});

	it.each([
		["advisor", "tools: read, bash, grep, find, ls\nrequire_tool_use: false\n", "Use the second design.", "require_tool_use: false"],
		["helper", "tools: read\n", "answered from memory", "without the field"],
		["toolless", "tools: none\nextensions: false\nskills: false\nrequire_tool_use: true\n", "nothing to call", "no active tools"],
	])("completes text-only custom agent %s (%s)", async (name, fm, reply) => {
		const cwd = temps.dir();
		writeAgent(cwd, name, fm);
		const results = await spawnFg(name, () => reply, cwd);
		expect(results[0]).toContain("Agent completed");
		expect(results[0]).toContain(reply);
		expect(records(run!)[0]).toMatchObject({ type: name, status: "completed" });
	});

	it("reports a background failure through the notification record and get_subagent_result", async () => {
		let agentId: string | undefined;
		const respond = (c: Context): FauxReply => {
			if (!isParent(c)) return NO_TOOLS_REPLY;
			const spawned = toolRes(c, "Agent");
			if (spawned.length === 0)
				return agentCall({ description: "bg check", prompt: "Inspect the repo.", run_in_background: true }, { id: "call-bg" });
			if (toolRes(c, "get_subagent_result").length > 0) return "parent done";
			agentId = /Agent ID: (\S+)/.exec(spawned[0]!)?.[1];
			return waitRes(agentId!, "call-get");
		};
		run = await runPrintMode({ prompt: "Delegate in the background.", cwd: temps.dir(), live: false, hold: false, respond });
		const [fetched] = toolResultsNamed(run.parentSession, "get_subagent_result");
		expect(agentId).toEqual(expect.any(String));
		expect(fetched).toContain("Status: error");
		expect(fetched).toContain(`Error: ${noToolUseFailure("worker")}`);
		expect(fetched).toContain(NO_TOOLS_REPLY);
		expect(records(run)[0]).toMatchObject({ id: agentId, status: "error", error: noToolUseFailure("worker") });
	});

	it.each([false, true])("completes a resume that answers in text after a first run that used tools (background=%s)", async (bg) => {
		let agentId: string | undefined;
		const respond = (c: Context): FauxReply => {
			if (!isParent(c)) {
				if (lastUserText(c).includes("FOLLOW-UP")) return RESUME_REPLY;
				return lastIsToolRes(c) ? "first run listed the repo" : fauxToolCall("ls", { path: "." });
			}
			const [spawned, fetched] = [toolRes(c, "Agent"), toolRes(c, "get_subagent_result")];
			if (spawned.length === 0)
				return agentCall({ description: "first", prompt: "FIRST: inspect the repo.", run_in_background: true }, { id: "call-first" });
			agentId ??= /Agent ID: (\S+)/.exec(spawned[0]!)?.[1];
			if (fetched.length === 0) return waitRes(agentId!, "call-wait");
			if (spawned.length === 1) {
				const r1 = { subagent_type: "worker", description: "follow up", prompt: "FOLLOW-UP: check again." };
				return fauxToolCall("Agent", { ...r1, resume: agentId!, run_in_background: bg }, { id: "call-resume" });
			}
			return bg && fetched.length === 1 ? waitRes(agentId!, "call-wait-2") : "parent done";
		};
		run = await runPrintMode({ prompt: "Delegate, then follow up.", cwd: temps.dir(), live: false, hold: false, respond });

		const [spawned, fetched] = [toolResultsNamed(run.parentSession, "Agent"), toolResultsNamed(run.parentSession, "get_subagent_result")];
		expect(agentId).toEqual(expect.any(String));
		expect(spawned).toHaveLength(2);
		expect(fetched[0]).toContain("Status: completed");
		expect(fetched[0]).toContain("first run listed the repo");
		const record = run.manager?.getRecord(agentId!) as { status?: string; error?: string; result?: string; toolUses?: number };
		expect(record).toMatchObject({ status: "completed", result: RESUME_REPLY, toolUses: 1 });
		expect(record.error).toBeUndefined();
		if (bg) {
			expect(fetched[1]).toContain("Status: completed");
			expect(fetched[1]).toContain(RESUME_REPLY);
			expect(
				records(run)
					.filter((r) => r.id === agentId)
					.map((r) => r.status),
			).toEqual(["completed", "completed"]);
		} else {
			expect(spawned[1]).not.toContain("Agent failed");
			expect(spawned[1]).toContain(RESUME_REPLY);
		}
	});
});

describe("require_tool_use frontmatter", () => {
	const parseFile = (content: string) => {
		const { frontmatter: fm, body } = parseAgentFrontmatter<Record<string, unknown>>(content);
		return parseAgentDefinition(fm, body, { filename: "a", sourcePath: "/tmp/a.md", source: "project" })!;
	};
	const parse = (fm: string) => parseFile(`---\n${fm}---\nBody.\n`);
	it("parses true, false, absent, round-trips serializer, and preserves guard on defaults", () => {
		expect(parse("require_tool_use: true\n").requireToolUse).toBe(true);
		expect(parse("require_tool_use: false\n").requireToolUse).toBe(false);
		expect(parse("description: x\n").requireToolUse).toBeUndefined();
		for (const value of [true, false]) {
			const ejected = serializeAgentFile(parse(`require_tool_use: ${value}\n`));
			expect(ejected).toContain(`require_tool_use: ${value}`);
			expect(parseFile(ejected).requireToolUse).toBe(value);
		}
		expect(serializeAgentFile(parse("description: x\n"))).not.toContain("require_tool_use");
		for (const name of ["recon", "worker", "analyst"]) {
			expect(DEFAULT_AGENTS.get(name)?.requireToolUse).toBe(true);
			expect(serializeAgentFile(DEFAULT_AGENTS.get(name)!)).toContain("require_tool_use: true");
		}
		for (const name of COUNCIL_AGENT_NAMES) expect(DEFAULT_AGENTS.get(name)?.requireToolUse).toBeUndefined();
	});
});
