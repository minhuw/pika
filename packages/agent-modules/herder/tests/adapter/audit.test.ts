import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAudit } from "../../src/adapter/commands.ts";
import { auditSkillDir, PROMPT_TYPE, skillText } from "../../src/adapter/prompts.ts";
import { createRuntimeFactory } from "../../src/adapter/runtime.ts";
import { MAX_CLARIFYING_QUESTIONS, STATUS_KEY } from "../../src/config.ts";
import { readLock } from "../../src/run/lock.ts";
import { refPrefix } from "../../src/run/paths.ts";
import { activeRun, listRuns, openRun } from "../../src/run/store.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { builtinRoles } from "../support/helpers.ts";
import { FakeRuntime, openAdapter, startAndApprove, VALID_GOAL } from "./harness.ts";

const fixtures = useGitFixtures();
const setup = (options: Parameters<typeof openAdapter>[1] = {}) => {
	const { fixture, h } = openAdapter(fixtures, options);
	return { fixture, h, audit: (kind: "improve" | "simplify", args = "") => h.commands.get(`herder-${kind}`).handler(args, h.ctx) as Promise<void> };
};
const expectParts = (text: string, parts: readonly string[]) => { for (const p of parts) expect(text).toContain(p); };
const lockOf = (commonDir: string, runId: string) => readLock(openRun(commonDir, runId).paths.lock)?.sessionId ?? null;

describe("herder_run start", () => {
	it("creates a run with refs, lock, and draft goal.md, and validates headless/missing/empty/unfinished guards", async () => {
		const { fixture, h } = setup({ options: { createRuntime: createRuntimeFactory({ roles: builtinRoles }) } }), base = fixture.head();
		const res = await h.tool("herder_run", { action: "start", goal: "Simplify: retire the old parser\n\n1. The parser in src/old.ts is unused." });
		const runId = activeRun(fixture.commonDir)!, run = openRun(fixture.commonDir, runId), prompt = res.content[0].text as string;
		expect([res.details, fixture.git("rev-parse", `${refPrefix(runId)}/base`, `${refPrefix(runId)}/integration`), lockOf(fixture.commonDir, runId), run.state().title, h.sent.length, h.statuses.get(STATUS_KEY), fixture.status()])
			.toEqual([{ runId, action: "start" }, `${base}\n${base}`, expect.stringMatching(/^session-a#[0-9a-f]{8}$/), "Simplify: retire the old parser", 0, "herder: drafting goal", ""]);
		expect(readFileSync(run.paths.goal, "utf8")).toMatch(/^# Goal: Simplify: retire the old parser\n/);
		expectParts(prompt, [runId, "The parser in src/old.ts is unused.", run.paths.goal, run.paths.plan, "Ask the user only what is still open", skillText()]);
		expect(prompt).not.toContain(`at most ${MAX_CLARIFYING_QUESTIONS} clarifying questions`);

		const headless = setup({ hasUI: false });
		await headless.h.tool("herder_run", { action: "start", goal: "add a greeting" });
		writeFileSync(openRun(headless.fixture.commonDir, activeRun(headless.fixture.commonDir)!).paths.goal, VALID_GOAL);
		await expect(headless.h.tool("herder_run", { action: "approve_goal" })).rejects.toThrow(/interactive/);

		const s = setup();
		for (const params of [{ action: "start" }, { action: "start", goal: "  " }]) await expect(s.h.tool("herder_run", params)).rejects.toThrow(/goal text/);
		const id = (await s.h.tool("herder_run", { action: "start", goal: "first goal" })).details.runId as string;
		await expect(s.h.tool("herder_run", { action: "start", goal: "second goal" })).rejects.toThrow(`/herder resume ${id}, abandon it with /herder abort ${id}`);
		await s.h.command("third goal");
		expect([s.h.lastNotice(), listRuns(s.fixture.commonDir)]).toMatchObject([{ level: "error", text: expect.stringContaining(`/herder resume ${id}`) }, [id]]);
		const empty = setup(); empty.fixture.git("update-ref", "-d", "HEAD");
		await expect(empty.h.tool("herder_run", { action: "start", goal: "a goal" })).rejects.toThrow(/at least one commit/);
	});

	it("handles failed runtime start, finished idle run, and busy run correctly", async () => {
		let fail = true;
		const r1 = setup({ options: { createRuntime: (env) => Object.assign(new FakeRuntime(env), { start() { if (fail) throw new Error("no refs"); } }) } });
		await expect(r1.h.tool("herder_run", { action: "start", goal: "first goal" })).rejects.toThrow("no refs");
		const failedId = listRuns(r1.fixture.commonDir)[0]!;
		expect([openRun(r1.fixture.commonDir, failedId).state().status, lockOf(r1.fixture.commonDir, failedId), activeRun(r1.fixture.commonDir)]).toEqual(["failed", null, null]);
		fail = false;
		const rec = await r1.h.tool("herder_run", { action: "start", goal: "second goal" });
		expect([activeRun(r1.fixture.commonDir), listRuns(r1.fixture.commonDir).length]).toEqual([rec.details.runId, 2]);

		const r2 = setup(), first = (await r2.h.tool("herder_run", { action: "start", goal: "first goal" })).details.runId as string;
		openRun(r2.fixture.commonDir, first).journal.append({ t: "run.finished", status: "failed", reason: "test" });
		await r2.audit("simplify");
		expect([r2.h.lastNotice(), r2.h.sent.length]).toMatchObject([{ level: "info" }, 1]);
		const second = (await r2.h.tool("herder_run", { action: "start", goal: "second goal" })).details.runId as string;
		expect([second !== first, activeRun(r2.fixture.commonDir), lockOf(r2.fixture.commonDir, first)]).toEqual([true, second, null]);

		const r3 = setup(), { run } = await startAndApprove(r3.h, r3.fixture, { goal: "add a greeting" });
		await r3.h.tool("herder_workflow", { mode: "run", script: "return 1" });
		run.journal.append({ t: "run.finished", status: "failed", reason: "test" });
		await expect(r3.h.tool("herder_run", { action: "start", goal: "another goal" })).rejects.toThrow(/still has a launch or tool call running/);
		expect(listRuns(r3.fixture.commonDir)).toHaveLength(1);
	});
});

describe("audit arguments and /herder-improve / /herder-simplify", () => {
	it("parses audit args and registers both commands with descriptions and argument completions", () => {
		expect([parseAudit(""), parseAudit("deep security --lang zh-CN --auto")])
			.toEqual([{ args: "", auto: false }, { args: "deep security --lang zh-CN --auto", effort: "deep", focus: "security", lang: "zh-CN", auto: true }]);
		for (const [args, expected] of [
			['--lang "Traditional Chinese" src/api branch', { lang: "Traditional Chinese", focus: "src/api branch", auto: false }],
			["--lang=ja quick next", { lang: "ja", effort: "quick", focus: "next" }], ["quick deep", { effort: "quick", focus: "deep" }],
			["--lang --auto", { lang: "", auto: true }], ["tests --lang", { lang: "", focus: "tests" }], ["--weird flow", { focus: "--weird flow" }],
		] as const) expect(parseAudit(args)).toMatchObject(expected);

		const { h } = setup();
		for (const kind of ["improve", "simplify"]) {
			const cmd = h.commands.get(`herder-${kind}`), values = (p: string) => cmd.getArgumentCompletions(p)?.map((i: { value: string }) => i.value);
			expect([cmd.description, cmd.description, values(""), values("de"), values("deep --a")])
				.toEqual([expect.stringMatching(/read-only/i), expect.stringContaining("--auto"), expect.arrayContaining(["quick", "standard", "deep", "branch", "--lang", "--auto"]), kind === "improve" ? ["deep"] : ["deep", "deletion", "dependencies"], ["deep --auto"]]);
			for (const none of ["deep --auto --a", "zzz", "deep", "deep --auto"]) expect(cmd.getArgumentCompletions(none)).toBeNull();
		}
		expect([h.commands.get("herder-improve").getArgumentCompletions("ro").map((i: { value: string }) => i.value), h.commands.get("herder-simplify").getArgumentCompletions("ro")]).toEqual([["roadmap"], null]);
	});

	it.each(["improve", "simplify"] as const)("/herder-%s sends one prompt with the skill, its directory, the invocation, and the repository", async (kind) => {
		const { fixture, h, audit } = setup();
		await audit(kind, "deep src/api --lang zh-CN --auto");
		expect([h.lastNotice(), h.sent.length, h.sent[0]]).toMatchObject([
			{ level: "info" }, 1,
			{ customType: PROMPT_TYPE, display: true, details: { action: kind, skillDir: auditSkillDir(kind), invocation: { effort: "deep", focus: "src/api", lang: "zh-CN", auto: true } } },
		]);
		expect(h.pi.sendMessage).toHaveBeenLastCalledWith(expect.anything(), { triggerTurn: true, deliverAs: "followUp" });
		const prompt = h.sent[0].content as string;
		expectParts(prompt, [
			skillText(join(auditSkillDir(kind), "SKILL.md")), `Skill directory: ${auditSkillDir(kind)}`, `Repository: ${fixture.dir}`,
			`Invocation: /herder-${kind} deep src/api --lang zh-CN --auto`, "- effort: deep", "- focus: src/api", "- language: zh-CN",
			"- auto: yes: take the recommended findings and every finding they depend on, transitively",
		]);
		expect(prompt).not.toMatch(new RegExp(`^name: herder-${kind}$`, "m"));
		expect([listRuns(fixture.commonDir), h.statuses.get(STATUS_KEY), fixture.status()]).toEqual([[], undefined, ""]);
	});

	it("uses default audit options, enforces UI/commit/same-session guards, and allows concurrent other sessions", async () => {
		const def = setup();
		await def.audit("improve");
		expectParts(def.h.sent[0].content, ["Invocation: /herder-improve\n", "- effort: standard (default)", "- focus: the whole repository", "- language: the user's conversation language", "- auto: no: the user picks findings with herder_pick_findings"]);
		await def.audit("simplify", "--lang");
		expect(def.h.sent[1].content).toContain("ask the user which language");

		const headless = setup({ hasUI: false }), empty = setup();
		await headless.audit("improve"); empty.fixture.git("update-ref", "-d", "HEAD"); await empty.audit("simplify", "quick");
		expect([headless.h.lastNotice(), empty.h.lastNotice(), headless.h.sent.length, empty.h.sent.length])
			.toMatchObject([{ level: "error", text: "/herder-improve needs an interactive session (TUI or RPC): the audit ends in a run you approve." }, { level: "error", text: expect.stringMatching(/at least one commit/) }, 0, 0]);

		const { fixture, h: a, audit: auditA } = setup({ sessionId: "session-a" });
		await a.command("first goal");
		const r1 = a.sent[0].details.runId as string;
		await auditA("improve"); expect(a.lastNotice()).toMatchObject({ level: "error", text: expect.stringContaining(`/herder resume ${r1}`) });
		await auditA("simplify"); expect(a.lastNotice()).toMatchObject({ level: "error", text: expect.stringContaining(`/herder abort ${r1}`) });
		expect([a.lastNotice()!.text.includes(`/herder resume ${r1}`), a.sent.length]).toEqual([true, 1]);
		await expect(a.tool("herder_run", { action: "start", goal: "blocked in a" })).rejects.toThrow(`/herder resume ${r1}`);

		const { h: b, audit: auditB } = setup({ fixture, sessionId: "session-b" });
		for (const kind of ["improve", "simplify"] as const) { await auditB(kind, "quick"); expect(b.lastNotice()).toEqual({ level: "info", text: `Started the read-only /herder-${kind} audit.` }); }
		const r2 = (await b.tool("herder_run", { action: "start", goal: "second goal" })).details.runId as string;
		expect([b.sent.length, r2 !== r1, lockOf(fixture.commonDir, r1), lockOf(fixture.commonDir, r2)]).toEqual([2, true, expect.stringMatching(/^session-a#/), expect.stringMatching(/^session-b#/)]);
	});
});
