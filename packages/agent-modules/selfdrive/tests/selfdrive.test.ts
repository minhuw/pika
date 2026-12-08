// Self-driving mode in real Pi sessions on the faux provider, with real session files, asserting on what the provider receives.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Type } from "typebox";
import { type ToolCall } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { grants } from "../grants.ts";
import selfdriveExtension, { timing } from "../index.ts";
import { scopeAgentDir, sleep, startSelfdriveSession, stubKeepAwake, textOf, until, type KeepAwakeCounter, type KeepAwakeStub } from "./support/session-harness.ts";

const RULES_START = "Self-driving mode 🚗 is on. Your user is away";
const BACK = "[selfdrive] Your user is back, so self-driving mode is off";
const CONTINUE = "[selfdrive] Continue self-driving";
const SESSION_MODES_KEY = Symbol.for("pi-extensions.session-modes");

type ToolArgs = Parameters<typeof fauxToolCall>[1];
const calls = (...blocks: ToolCall[]) => fauxAssistantMessage(blocks, { stopReason: "toolUse" });
const next = (action: string, extra: ToolArgs = {}) => fauxToolCall("selfdrive_next", { action, reason: "test", ...extra });
const task = (params: ToolArgs) => fauxToolCall("selfdrive_task", params);
const wait60 = () => [calls(next("wait", { seconds: 60 }))];
const expectContainsAll = (text: string, needles: string[]) => { for (const n of needles) expect(text).toContain(n); };
const sessionModes = () => ((globalThis as Record<symbol, unknown>)[SESSION_MODES_KEY] ??= { modes: new Map(), listeners: new Set() }) as {
	modes: Map<string, Set<string>>; listeners: Set<(id: string) => void>;
};

const savedTiming = { ...timing };
let root: string;
let restoreAgentDir: (() => void) | undefined;
let keepAwake: KeepAwakeStub | undefined;
let awake: KeepAwakeCounter;
const started: { dispose(): Promise<void> }[] = [];
const [agentDir, sessionDir, cwd] = [() => join(root, "agent"), () => join(root, "sessions"), () => join(root, "work")];

beforeAll(() => { Object.assign(timing, { continueMs: 30, busyRetryMs: 20, startMs: 3_000, statusMs: 60_000, minWaitSeconds: 1, maxWaitSeconds: 60 }); });
afterAll(() => { Object.assign(timing, savedTiming); });
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-selfdrive-"));
	await Promise.all([agentDir(), sessionDir(), cwd()].map((p) => mkdir(p)));
	restoreAgentDir = scopeAgentDir(agentDir());
	keepAwake = stubKeepAwake();
	awake = keepAwake.awake;
});
afterEach(async () => {
	try { for (const h of started.splice(0)) await h.dispose(); }
	finally { keepAwake?.restore(); restoreAgentDir?.(); await rm(root, { recursive: true, force: true }); }
});

type StartOpts = { mode?: ExtensionContext["mode"]; bindAsChild?: boolean; script?: FauxResponseStep[]; register?: (pi: ExtensionAPI) => void };
async function start(options: StartOpts = {}) {
	const harness = await startSelfdriveSession({
		cwd: cwd(), agentDir: agentDir(), sessionDir: sessionDir(), keepRecentTokens: 1,
		mode: options.mode, bindAsChild: options.bindAsChild, script: options.script, extensionFactories: [selfdriveExtension],
		register: (pi) => {
			pi.registerTool({
				name: "probe", label: "Probe", description: "Test tool.", parameters: Type.Object({}),
				async execute() { return { content: [{ type: "text", text: "probed" }], details: {} }; },
			});
			options.register?.(pi);
		},
	});
	started.push(harness);
	return harness;
}
async function startOn(options: StartOpts = {}, cmd = "/selfdrive", settleCount = 2) {
	const h = await start(options);
	await h.command(cmd);
	if (settleCount > 0) await h.settle(settleCount);
	return h;
}

describe("activation", () => {
	it("does nothing when the confirm is declined", async () => {
		const h = await start();
		h.control.confirm = () => Promise.resolve(false);
		await h.command("/selfdrive fix the docs");
		expect(h.confirms).toHaveLength(1);
		expect(h.confirms[0]!.body).toContain("Focus: fix the docs");
		expect([h.entries(), h.grant, h.status, awake.started]).toEqual([[], undefined, undefined, 0]);
		await h.command("hello");
		await h.settle(1);
		expect(h.activeTools()).not.toContain("selfdrive_task");
		expect(h.requests[0]!.texts.some((t) => t.startsWith(RULES_START))).toBe(false);
	});

	it("starts with the kickoff, the grant, the status, the tools, and keep-awake; off ends it with the report", async () => {
		execFileSync("git", ["init", "-q"], { cwd: cwd() });
		const h = await startOn({ script: [calls(next("wait", { seconds: 60 })), fauxAssistantMessage("waiting")] }, "/selfdrive on fix the docs");
		expect(h.confirms[0]!.title).toContain("self-driving");
		expect(h.confirms[0]!.body).toContain("Your next message, or Esc, turns it off and shows a report.");
		expect(h.entries()[0]).toMatchObject({ active: true, focus: "fix the docs" });
		const kickoff = h.requests[0]!.texts.at(-1)!;
		expect(kickoff.startsWith(RULES_START)).toBe(true);
		expectContainsAll(kickoff, ["the focus your user gave: fix the docs", "Do not expand outside it", "delegate the next useful step"]);
		expect([h.messages()[0]!.details, h.activeTools(), h.status, awake]).toEqual([
			{ kind: "start", focus: "fix the docs" }, expect.arrayContaining(["selfdrive_task", "selfdrive_next"]), "🚗 selfdrive 0m · waiting 1m", { started: 1, killed: 0 },
		]);
		const top = realpathSync(cwd());
		expect(h.grant).toMatchObject({ toplevel: top, commonDir: join(top, ".git") });
		expect(h.grant!.text).toContain("Focus: fix the docs.");
		await h.command("/selfdrive on");
		expect([h.lastNote?.message, h.confirms.length]).toEqual(["Self-driving mode 🚗 is already on.", 1]);

		await h.command("/selfdrive off");
		expect(h.entries().at(-1)).toMatchObject({ active: false, reason: "off" });
		expect([h.grant, h.status, awake]).toEqual([undefined, undefined, { started: 1, killed: 1 }]);
		const report = h.messages().at(-1)!;
		expect([report.details.kind, (report.details.lines as string[])[0]]).toEqual(["report", "🚗 Self-driving report · 0m · 0 tasks · $0.00"]);
		await expect(h.session.prompt("go")).resolves.toBeUndefined();
		await h.settle(3);
	});

	it("still turns on outside git, without a grant", async () => {
		const h = await startOn({ script: wait60() });
		expect(h.entries()[0]).toMatchObject({ active: true });
		expect(h.notes.some((n) => n.type === "warning" && n.message.includes("Herder runs are unavailable"))).toBe(true);
		expect(h.grant).toBeUndefined();
	});

	it("enforces remote and system command guards outside git without publishing a git standing grant", async () => {
		const h = await startOn({
			script: [
				calls(...["git push", "gh pr create", "npm publish", "sudo ls", "ssh host ls"].map((command) => fauxToolCall("bash", { command })),
					fauxToolCall("write", { path: join(cwd(), "scratch.txt"), content: "ok\n" }), next("wait", { seconds: 60 })),
				fauxAssistantMessage("waiting"),
			],
		});
		const registry = (globalThis as Record<symbol, unknown>)[SESSION_MODES_KEY] as { modes?: Map<string, Set<string>> } | undefined;
		expect([h.grant, grants(), registry?.modes?.get(h.id)?.has("selfdrive")]).toEqual([undefined, [], true]);
		const bashResults = h.toolResults().filter((r) => r.toolName === "bash");
		expect(bashResults).toHaveLength(5);
		for (const r of bashResults) { expect(r.isError).toBe(true); expect(textOf(r)).toContain("Blocked by self-driving mode:"); }
		expect(h.toolResults().find((r) => r.toolName === "write")?.isError).toBe(false);
		await h.command("/selfdrive off");
		expect([h.grant, registry?.modes?.get(h.id)?.has("selfdrive") ?? false]).toEqual([undefined, false]);
	});

	it("publishes the checkout as the top level when the git dir lives elsewhere", async () => {
		const gitDir = join(root, "elsewhere.git");
		execFileSync("git", ["init", "-q", `--separate-git-dir=${gitDir}`], { cwd: cwd() });
		const h = await startOn({ script: wait60() });
		expect(h.grant).toMatchObject({ toplevel: realpathSync(cwd()), commonDir: realpathSync(gitDir) });
	});

	it("refuses outside top-level TUI and RPC sessions", async () => {
		const print = await start({ mode: "print" });
		await print.command("/selfdrive");
		expect([print.lastNote, print.confirms]).toEqual([{ message: "/selfdrive works only in top-level TUI and RPC sessions.", type: "warning" }, []]);
		const child = await start({ bindAsChild: true });
		await child.command("/selfdrive");
		expect([child.confirms, child.entries(), child.grant]).toEqual([[], [], undefined]);
	});
});

describe("driver", () => {
	it("continues after a run, waits, and finishes on done", async () => {
		const h = await startOn({ script: [
			calls(task({ title: "Run the suite", status: "running" }), fauxToolCall("probe", {})), fauxAssistantMessage("launched"),
			calls(next("wait", { seconds: 1 })), fauxAssistantMessage("waiting"),
			calls(task({ id: "T1", status: "done", result: "0 failures" }), next("done", { reason: "nothing left" })), fauxAssistantMessage("finished"),
		] });
		expect(h.tasks()).toEqual([{ id: "T1", title: "Run the suite", status: "running" }]);
		await h.settle(4);
		const continuation = h.requests[2]!.texts.at(-1)!;
		expect(continuation.startsWith(CONTINUE)).toBe(true);
		expectContainsAll(continuation, ["2 driver starts", "evidence-based candidates across the project", "T1 Run the suite (running)"]);
		expect([h.messages()[1]!.details, h.status]).toEqual([{ kind: "continue", run: 2, elapsed: "0m" }, "🚗 selfdrive 0m · waiting 1m"]);
		await sleep(400);
		expect(h.requests).toHaveLength(4);
		await h.settle(6);
		expect(h.requests[4]!.texts.at(-1)).toContain("3 driver starts");
		expect([h.status, h.entries().at(-1)]).toEqual(["🚗 selfdrive 0m · done", expect.objectContaining({ done: "nothing left" })]);
		await sleep(200);
		expect(h.requests).toHaveLength(6);
		await h.command("/selfdrive status");
		expect(h.lastNote?.message).toMatch(/is on since .*: 3 driver starts; tasks: 1 done; done: nothing left\.$/);
		await h.command("/selfdrive report");
		expect(h.lastNote?.message.split("\n")).toEqual(["🚗 Self-driving report · 0m · 1 task · $0.00", "Stopped: nothing left", "Done:", "  T1 Run the suite · 0 failures"]);
		expect(h.grant === undefined || h.grant.id === h.id).toBe(true);
	});

	it.each(["planned", "running"])("refuses done with %s tasks, then accepts their completed outcomes", async (status) => {
		const h = await startOn({ script: [
			calls(...Array.from({ length: 7 }, (_, i) => task({ title: `Check ${i + 1}`, status })), next("done")), fauxAssistantMessage("still open"),
			calls(...Array.from({ length: 7 }, (_, i) => task({ id: `T${i + 1}`, status: "done", result: "Verified" })), next("done", { reason: "Verification found no further actionable problems" })),
			fauxAssistantMessage("finished"),
		] });
		const refusal = h.toolResults().find((r) => r.toolName === "selfdrive_next")!;
		expect(refusal).toMatchObject({ isError: true, details: {} });
		const error = textOf(refusal);
		expectContainsAll(error, [`T1 (${status})`, `T5 (${status})`, "+2 more", "actual outcomes"]);
		expect(error).not.toMatch(/T6|dropped/);
		expect(h.entries().some((e) => "done" in e)).toBe(false);
		await h.settle(4);
		expect(h.entries().at(-1)).toMatchObject({ done: "Verification found no further actionable problems" });
		expect(h.toolResults().at(-1)).toMatchObject({ isError: false, details: { action: "done" } });
	});

	it.each(["empty", "proposed-only"])("allows done with an %s ledger without a discovery gate", async (ledger) => {
		const h = await startOn({ script: [
			calls(...(ledger === "empty" ? [] : [task({ title: "Verified fix", status: "proposed", result: "Ready for review", herderRun: "20260101-000000-abcd", needs: "Deliver the verified run" })]),
				next("done", { reason: "No further actionable evidence within scope" })),
			fauxAssistantMessage("finished"),
		] });
		expect(h.entries().at(-1)).toMatchObject({ done: "No further actionable evidence within scope" });
		expect(h.toolResults().at(-1)).toMatchObject({ isError: false, details: { action: "done" } });
		expect(h.tasks()).toHaveLength(ledger === "empty" ? 0 : 1);
	});

	it("clears an earlier accepted done when a later done is refused, even if the tasks then finish", async () => {
		const h = await startOn({ script: [
			calls(next("done", { reason: "stale decision" })), calls(task({ title: "New evidence", status: "planned" }), next("done")),
			calls(task({ id: "T1", status: "done", result: "Checked the evidence" })), fauxAssistantMessage("updated the outcome"),
			calls(next("done", { reason: "No further actionable evidence after the check" })), fauxAssistantMessage("finished"),
		] }, "/selfdrive", 4);
		expect(h.toolResults().filter((r) => r.toolName === "selfdrive_next").map((r) => r.isError)).toEqual([false, true]);
		expect(h.entries().some((e) => "done" in e)).toBe(false);
		await h.settle(6);
		expect(h.entries().at(-1)).toMatchObject({ done: "No further actionable evidence after the check" });
	});

	it("rechecks an accepted done when a later call in the same turn creates an open task", async () => {
		const h = await startOn({ script: [
			calls(next("done", { reason: "before new evidence" }), task({ title: "Follow up new evidence", status: "planned" })), fauxAssistantMessage("new work remains"),
			calls(next("wait", { seconds: 60 })), fauxAssistantMessage("waiting"),
		] });
		expect(h.toolResults()[0]).toMatchObject({ toolName: "selfdrive_next", isError: false, details: { action: "done" } });
		expect(h.entries().some((e) => "done" in e)).toBe(false);
		await h.settle(4);
		expect(h.requests[2]!.texts.at(-1)).toContain("T1 Follow up new evidence (planned)");
		expect(h.status).toContain("waiting");
	});

	it("keeps refused done calls idle for the three-no-work protective stop", async () => {
		const h = await startOn({ script: [
			calls(task({ title: "Unfinished check", status: "planned" }), next("done")), fauxAssistantMessage("no work"),
			calls(next("done")), fauxAssistantMessage("no work"), calls(next("done")), fauxAssistantMessage("no work"),
		] }, "/selfdrive", 6);
		expect(h.toolResults().filter((r) => r.toolName === "selfdrive_next").map((r) => r.isError)).toEqual([true, true, true]);
		expect(h.tasks().at(-1)).toMatchObject({ status: "planned" });
		expect(h.entries().at(-1)).toMatchObject({ done: "three continuations in a row did nothing" });
	});

	it("summarizes bounded open tasks and latest terminal updates while retaining the focus", async () => {
		const h = await startOn({ script: [
			calls(
				task({ title: "Earliest task", status: "done", result: "Old result" }), task({ title: "Old finished task", status: "done", result: "Old finding" }),
				task({ title: "Verified fix", status: "proposed", result: "Fix ready", needs: "Review and deliver" }),
				task({ title: "Flaky check", status: "failed", result: "Reproduced timeout", needs: "Fixture access" }),
				task({ title: "Reopened check", status: "done", result: "Obsolete terminal outcome" }),
				...Array.from({ length: 7 }, (_, i) => task({ title: `Open ${i + 1} ${"x".repeat(300)}`, status: "planned", why: `Evidence ${i + 1} ${"y".repeat(300)}` })),
				task({ id: "T1", status: "done", result: "Intermediate result" }),
				task({ id: "T1", status: "done", result: `Latest finding ${"z".repeat(300)}`, needs: "Bounded verification" }),
				task({ id: "T5", status: "planned", why: "New evidence reopens the check" }), fauxToolCall("probe", {}),
			),
			fauxAssistantMessage("recorded"), calls(next("wait", { seconds: 60 })), fauxAssistantMessage("waiting"),
		] }, "/selfdrive on test reliability", 4);
		const continuation = h.requests[2]!.texts.at(-1)!;
		expectContainsAll(continuation, ["Focus: test reliability", "Work only within this focus"]);
		expect(continuation).not.toContain(RULES_START);
		const open = continuation.split("Open tasks: ")[1]!.split("\n")[0]!;
		expect(open.match(/T\d+ /g)).toHaveLength(5);
		expectContainsAll(open, ["T5 Reopened check (planned); why: New evidence reopens the check", "T9 Open 4", "why: Evidence 4", "+3 more"]);
		expect(open).not.toContain("T10");
		const outcomes = continuation.split("Latest outcomes: ")[1]!.split("\n")[0]!;
		expect(outcomes.match(/T\d+ /g)).toEqual(["T1 ", "T4 ", "T3 "]);
		expectContainsAll(outcomes, ["result: Latest finding", "needs: Bounded verification", "result: Reproduced timeout", "needs: Fixture access", "result: Fix ready", "needs: Review and deliver", "1 proposed waiting for your user", "do not block completion"]);
		expect(outcomes).not.toMatch(/Old finding|Old result|Intermediate result|Obsolete terminal outcome/);
		for (const ch of ["x", "y", "z"]) expect(continuation).not.toContain(ch.repeat(101));
		expect(continuation.length).toBeLessThan(3_000);
	});

	it("stops after three driver runs in a row that did nothing", async () => {
		const h = await startOn({}, "/selfdrive", 3);
		expect([h.requests[1]!.texts.at(-1)!.startsWith(CONTINUE), h.status]).toEqual([true, "🚗 selfdrive 0m · done"]);
		expect(h.entries().at(-1)).toMatchObject({ done: "three continuations in a row did nothing" });
		await sleep(200);
		expect(h.requests).toHaveLength(3);
		await h.command("/selfdrive report");
		expect(h.lastNote?.message.split("\n")).toEqual(["🚗 Self-driving report · 0m · 0 tasks · $0.00", "Stopped: three continuations in a row did nothing"]);
	});

	it("counts continuations that never start a run as failures", async () => {
		const h = await startOn({ script: [calls(fauxToolCall("probe", {}), next("wait", { seconds: 1 })), fauxAssistantMessage("waiting")] });
		(h.session as unknown as { _prepareRun(): Promise<never> })._prepareRun = async () => { throw new Error("cannot start"); };
		timing.startMs = 40;
		try { await until(() => h.entries().some((e) => "done" in e)); } finally { timing.startMs = 3_000; }
		expect(h.entries().at(-1)).toMatchObject({ done: "three continuations in a row did not start" });
		expect(h.status).toBe("🚗 selfdrive 0m · done");
		await sleep(150);
		expect(h.requests).toHaveLength(2);
	});

	it("keeps terminal sequences and line breaks out of the ledger", async () => {
		const h = await startOn({ script: [calls(task({ title: "Fix \u001b[31mred\u001b[0m\nnow\u0007", why: "\u001b]0;title\u0007ok", status: "planned" }), next("wait", { seconds: 60 }))] });
		expect(h.tasks()).toEqual([{ id: "T1", title: "Fix red now", why: "ok", status: "planned" }]);
	});

	it("reports only what the mode cost", async () => {
		let api!: ExtensionAPI;
		const h = await startOn({ script: wait60(), register: (pi) => { api = pi; } });
		const notify = (totalCost: number) => api.sendMessage({ customType: "subagent-notification", content: "finished", display: false, details: { totalCost } });
		notify(1);
		await h.command("/selfdrive off");
		notify(4);
		await h.command("/selfdrive report");
		expect(h.lastNote?.message).toBe("🚗 Self-driving report · 0m · 0 tasks · $1.00 (subagents $1.00)");
	});

	it("holds while an extension dialog is open", async () => {
		let answer!: (value: boolean) => void;
		const h = await start({
			script: [calls(next("wait", { seconds: 1 }))],
			register: (pi) => pi.registerCommand("ask", { handler: async (_a, ctx) => { await ctx.ui.confirm("Ask", "?"); } }),
		});
		h.control.confirm = (title) => title === "Ask" ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve(true);
		await h.command("/selfdrive"); await h.settle(2);
		const asking = h.command("/ask");
		await sleep(1_400);
		expect(h.requests).toHaveLength(2);
		answer(false); await asking; await h.settle(3);
		expect(h.requests[2]!.texts.at(-1)).toContain("2 driver starts");
	});
});

describe("user return", () => {
	it("ends the mode when the user types, with the report before their message", async () => {
		const h = await startOn({ script: wait60() });
		await h.session.prompt("I'm back", { source: "interactive" });
		await h.settle(3);
		const texts = h.requests[2]!.texts;
		expect(texts.at(-1)).toBe("I'm back");
		expect(texts.at(-2)!.startsWith(`${BACK}: start no new self-driving work`)).toBe(true);
		expect(texts.at(-2)).toContain("🚗 Self-driving report · 0m · 0 tasks");
		expect(h.entries().at(-1)).toMatchObject({ active: false, reason: "returned" });
		expect([h.messages().at(-1)!.details.kind, h.status, awake.killed]).toEqual(["report", undefined, 1]);
	});

	it("steers the report into a running turn", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const h = await startOn({ script: [async () => { await gate; return fauxAssistantMessage("working"); }] }, "/selfdrive", 0);
		await until(() => h.requests.length === 1);
		await h.session.prompt("back now", { source: "interactive", streamingBehavior: "steer" });
		expect(h.entries().at(-1)).toMatchObject({ active: false, reason: "returned" });
		release();
		await h.settle(3);
		expect(h.requests[1]!.texts.at(-1)!.startsWith(BACK)).toBe(true);
		const texts = h.requests[2]!.texts;
		expect(texts.at(-1)).toBe("back now");
		expect(texts.findIndex((t) => t.startsWith(BACK))).toBeGreaterThan(0);
		await sleep(100);
		expect(h.requests).toHaveLength(3);
	});

	it("ignores input from extensions", async () => {
		const h = await startOn({ script: wait60() });
		await h.session.prompt("relay says hi", { source: "extension" });
		await h.settle(3);
		expect(h.entries()).toHaveLength(1);
		expect(h.status).toMatch(/^🚗 selfdrive/);
		await h.command("/selfdrive status");
		expect(h.lastNote?.message).toContain("1 driver start;");
		expect(h.lastNote?.message).not.toContain("driver starts");
	});

	it("ends on Esc", async () => {
		const h = await startOn({ script: [(_c, opts) => new Promise((r) => { opts?.signal?.addEventListener("abort", () => r(fauxAssistantMessage("", { stopReason: "aborted" }))); })] }, "/selfdrive", 0);
		await until(() => h.requests.length === 1);
		await h.session.abort();
		await until(() => h.entries().length === 2);
		expect(h.entries().at(-1)).toMatchObject({ active: false, reason: "esc" });
		expect([h.messages().at(-1)!.content.startsWith("[selfdrive] Your user pressed Esc"), h.grant]).toEqual([true, undefined]);
		await sleep(100);
		expect(h.requests).toHaveLength(1);
	});
});

describe("session modes registry", () => {
	it("publishes changes, preserves other modes, and keeps done published across reload", async () => {
		const registry = sessionModes();
		const h = await start({ script: [calls(next("done")), fauxAssistantMessage("finished")] });
		const id = h.id;
		registry.modes.set(id, new Set(["swarm"]));
		const changes: string[] = [];
		const listener = (changed: string) => { changes.push(`${changed}:${[...(registry.modes.get(changed) ?? [])].sort().join(",")}`); };
		const broken = () => { throw new Error("listener failure"); };
		registry.listeners.add(broken);
		registry.listeners.add(listener);
		try {
			await h.command("/selfdrive");
			await h.settle(2);
			expect(h.status).toContain("done");
			expect(registry.modes.get(id)).toEqual(new Set(["swarm", "selfdrive"]));
			await h.session.reload();
			expect(registry.modes.get(id)).toEqual(new Set(["swarm", "selfdrive"]));
			await h.command("/selfdrive off");
			expect(registry.modes.get(id)).toEqual(new Set(["swarm"]));
			expect(changes).toEqual([`${id}:selfdrive,swarm`, `${id}:swarm`, `${id}:selfdrive,swarm`, `${id}:swarm`]);
		} finally { registry.listeners.delete(listener); registry.listeners.delete(broken); registry.modes.delete(id); }
	});

	it("isolates sessions and removes only the departing session on fork, switch, and shutdown", async () => {
		const registry = sessionModes();
		const [a, b] = [await startOn({ script: wait60() }), await startOn({ script: wait60() })];
		const [aId, bId] = [a.id, b.id];
		const hasSelf = (id: string) => registry.modes.get(id)?.has("selfdrive") ?? false;
		expect([hasSelf(aId), hasSelf(bId)]).toEqual([true, true]);
		await a.runtime.fork(a.session.sessionManager.getLeafId()!, { position: "at" });
		expect([registry.modes.has(aId), hasSelf(bId)]).toEqual([false, true]);
		const bFile = b.session.sessionManager.getSessionFile()!;
		await b.runtime.newSession();
		expect(registry.modes.has(bId)).toBe(false);
		await b.command("/selfdrive");
		const newId = b.id;
		expect(hasSelf(newId)).toBe(true);
		await b.runtime.switchSession(bFile);
		expect([registry.modes.has(newId), registry.modes.has(bId)]).toEqual([false, false]);
		await a.command("/selfdrive");
		const forkId = a.id;
		expect(hasSelf(forkId)).toBe(true);
		await a.dispose();
		expect(registry.modes.has(forkId)).toBe(false);
	});
});

describe("lifecycle", () => {
	it("withdraws the grant and stops keep-awake on shutdown", async () => {
		execFileSync("git", ["init", "-q"], { cwd: cwd() });
		const h = await startOn({ script: wait60() });
		expect(h.grant).toBeDefined();
		const id = h.id;
		await h.dispose();
		expect([grants().some((g) => g.id === id), awake]).toEqual([false, { started: 1, killed: 1 }]);
	});

	it("resumes after a reload", async () => {
		execFileSync("git", ["init", "-q"], { cwd: cwd() });
		const h = await startOn({ script: wait60() });
		await h.session.reload();
		expect([h.entries().length, Boolean(h.grant), awake]).toEqual([1, true, { started: 2, killed: 1 }]);
		expect(h.status).toMatch(/^🚗 selfdrive/);
	});

	it.each(["compaction", "reload"])("derives focus, open tasks, and latest outcomes from the ledger after %s", async (recovery) => {
		const h = await startOn({
			register: (pi) => {
				pi.on("session_before_compact", ({ preparation, branchEntries }) => ({
					compaction: { summary: "Earlier conversation.", firstKeptEntryId: branchEntries.at(-1)!.id, tokensBefore: preparation.tokensBefore },
				}));
			},
			script: [
				calls(
					task({ title: "Audit", status: "done", result: "Original result" }), task({ title: "Check", status: "failed", result: "Timeout reproduced" }),
					task({ id: "T1", status: "done", result: "Latest audit finding", needs: "Check the fixture" }),
					task({ title: "Verify finding", status: "planned", why: "Audit found a race" }), next("wait", { seconds: 1 }),
				),
				fauxAssistantMessage("waiting"), calls(next("wait", { seconds: 60 })), fauxAssistantMessage("waiting"),
			],
		}, "/selfdrive on fixture reliability");
		if (recovery === "compaction") {
			await h.session.compact();
			expect(h.session.sessionManager.getBranch().some((e) => e.type === "compaction")).toBe(true);
		} else await h.session.reload();
		await h.settle(4);
		const continuation = h.requests[2]!.texts.at(-1)!;
		expectContainsAll(continuation, ["Focus: fixture reliability", "T3 Verify finding (planned); why: Audit found a race"]);
		const outcomes = continuation.split("Latest outcomes: ")[1]!.split("\n")[0]!;
		expect(outcomes.match(/T\d+ /g)).toEqual(["T1 ", "T2 "]);
		expectContainsAll(outcomes, ["result: Latest audit finding; needs: Check the fixture", "result: Timeout reproduced"]);
		expect(outcomes).not.toContain("Original result");
		if (recovery === "compaction") {
			expect(continuation).toContain(RULES_START);
			expect(h.requests[2]!.texts).not.toContain(h.requests[0]!.texts.at(-1));
		}
	});

	it("throws from the tools while off", async () => {
		const h = await startOn({ script: [calls(next("wait", { seconds: 60 })), fauxAssistantMessage("ok"), calls(next("continue"))] });
		await h.command("/selfdrive off");
		await h.session.prompt("try it", { source: "interactive" });
		await h.settle(4);
		expect(h.requests[3]!.texts.at(-1)).toContain("self-driving mode is off");
	});
});
