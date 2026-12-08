// Swarm mode in real Pi sessions on the faux provider, with real session files, asserting on what the provider receives.
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatBoard, swarmBoards, type SwarmBoard } from "../board.ts";
import {
	afterPrompt, branchCustom, branchCustomMessages, captureRequest, createDelegationSandbox, createDelegationSession,
	getModeRegistry, makeBoardCard, publishBoardSnapshot, SESSION_LINK, SESSION_MODES, textOf,
	type CapturedRequest, type DelegationSandbox, type SessionModesRegistry,
} from "./support/session-harness.ts";

const STATUS = "🐝 swarm";
const ON_MESSAGE = "Swarm mode 🐝 is on: the user explicitly opts in to background agents, so this session stays free to answer them and other pi sessions that message it through pika relay, which reach it only between turns. "
	+ "Work as the coordinator: run each development task that needs more than a few quick tool calls or a long command (implementation, tests, builds, benchmarks, broad research) in background agents (Agent with run_in_background: true; worker for changes and verification, recon for research), "
	+ "split into independent pieces launched together in one message, each with a self-contained prompt or inherit_context: true that names the files it owns, the files it must not touch, and the command that shows it is done. "
	+ "Track the pieces on swarm_board when it is available; agents read it and post their progress and blockers there. "
	+ 'Give concurrent writers isolation: "worktree" when their files could overlap, and apply the branches they report. '
	+ "Then end your turn at once, telling the user what is running; do not wait, sleep, or poll. An agent's completion notification starts a new turn. "
	+ "Between them, answer the user and relay messages yourself, use steer_subagent to redirect a running agent and get_subagent_result for its details. "
	+ "Keep direct tools for answers, short lookups, and small edits. Check agents' changes before reporting them. This overrides more conservative subagent guidance.";
const OFF_MESSAGE = "Swarm mode is off. Ignore earlier swarm mode instructions: long tasks no longer have to run in background agents, and the standard subagent guidance applies unless another mode says otherwise.";
const SECTION = `<swarm>\n${ON_MESSAGE} A later swarm mode message overrides this.\n</swarm>`;
const ON_NOTE = "Swarm mode 🐝 on: the model runs long tasks in background agents and ends its turns, so it answers you and relay messages meanwhile. Takes effect with the next prompt; usage may increase.";
const OFF_NOTE = "Swarm mode off. Takes effect with the next prompt.";
const USAGE = "Usage: /swarm [on | off | status | board [clear] | default [on | off]]";
const INELIGIBLE = "/swarm works only in top-level TUI and RPC sessions.";

const listen = () => { const calls: string[] = []; getModeRegistry().listeners.add((id) => { calls.push(id); }); return calls; };
const hasMode = (id: string) => getModeRegistry().modes.has(id);
const swarmMessages = (r: CapturedRequest) => r.conversation.map(textOf).filter((t) => t.startsWith("Swarm mode"));
const expectUntouched = (r: CapturedRequest) => { expect(r.system).not.toContain("<swarm>"); expect(swarmMessages(r)).toEqual([]); };
const expectSamePrefix = (later: CapturedRequest, earlier: CapturedRequest, toolsAdded?: string[]) => {
	expect(later.system).toBe(earlier.system);
	expect(JSON.stringify(later.systems.slice(0, earlier.systems.length))).toBe(JSON.stringify(earlier.systems));
	const added = later.systems.slice(earlier.systems.length).map(({ role, content, sections, toolsAdded: tools, toolsRemoved }) => ({ role, content, sections, toolsAdded: tools?.map(({ name }) => name), toolsRemoved }));
	expect(added).toEqual(toolsAdded ? [{ role: "system", content: "", sections: undefined, toolsAdded, toolsRemoved: undefined }] : []);
	expect(JSON.stringify(later.conversation.slice(0, earlier.conversation.length))).toBe(JSON.stringify(earlier.conversation));
};

let sandbox: DelegationSandbox;
const configPath = () => join(sandbox.agentDir, "swarm.json");
const readConfig = async () => JSON.parse(await readFile(configPath(), "utf8"));
const setDefault = (on: boolean) => writeFile(configPath(), `${JSON.stringify({ default: on })}\n`);
const newManager = (options?: { parentSession?: string }) => SessionManager.create(sandbox.cwd, sandbox.sessionDir, options);

beforeEach(async () => { sandbox = await createDelegationSandbox("pi-swarm-"); await setDefault(false); });
afterEach(() => sandbox.cleanup());

async function start(options: { sessionManager?: SessionManager; mode?: ExtensionContext["mode"]; extension?: boolean; register?: (pi: ExtensionAPI) => void; bindAsChild?: boolean } = {}) {
	const base = await createDelegationSession({
		sandbox, sessionManager: options.sessionManager ?? newManager(), api: "swarm-test-api", provider: "swarm-test",
		loadExtension: options.extension !== false, extensionFactories: options.register ? [options.register] : undefined,
		mode: options.mode, bindAsChild: options.bindAsChild, ui: "recording", defaultResponses: 40,
	});
	return {
		runtime: base.runtime, faux: base.faux, requests: base.requests, errors: base.errors, command: base.command,
		notes: base.ui.notes, statuses: base.ui.statuses, control: base.ui.control, dispose: base.dispose,
		get session() { return base.session; },
		get status() { return base.ui.statuses.get("swarm"); },
		get sessionId() { return base.sessionId; },
		get modes() { return [...getModeRegistry().modes.get(base.sessionId) ?? []]; },
		get lastNote() { return base.ui.notes.at(-1); },
		async run(prompt: string) { const before = base.requests.length; await base.session.prompt(prompt); expect(base.requests.length).toBe(before + 1); return base.requests.at(-1)!; },
		entries: () => branchCustom(base.session, "swarm"),
		hiddenMessages: () => branchCustomMessages(base.session, "swarm"),
	};
}
type Harness = Awaited<ReturnType<typeof start>>;

const expectNote = (h: Harness, message: string, type: "info" | "warning" = "info") => expect(h.lastNote).toEqual({ message, type });
async function expectRun(h: Harness, prompt: string, expected: readonly string[]) { const req = await h.run(prompt); expect(afterPrompt(req, prompt)).toEqual([...expected]); return req; }
async function expectRuns(h: Harness, ...steps: readonly (readonly [string, readonly string[]])[]) { for (const [p, exp] of steps) await expectRun(h, p, exp); }
async function reopen(h: Harness, mode?: ExtensionContext["mode"]) { const file = h.session.sessionFile!; await h.dispose(); return start({ sessionManager: SessionManager.open(file, sandbox.sessionDir), mode }); }
const lastPrompt = (h: Harness) => h.session.sessionManager.getBranch().filter((e) => e.type === "message" && e.message.role === "user").at(-1)!;
function withoutProjection(h: Harness) {
	const runner = h.session.extensionRunner as unknown as { sessionManager: SessionManager };
	runner.sessionManager = new Proxy(runner.sessionManager, {
		get: (t, p) => (p === "buildSessionProjection" ? undefined : typeof Reflect.get(t, p, t) === "function" ? (Reflect.get(t, p, t) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, p, t)),
		has: (t, p) => p !== "buildSessionProjection" && Reflect.has(t, p),
	});
}
const duringNextRequest = (h: Harness, command: string) => {
	let call = 0;
	const step: FauxResponseFactory = ({ messages }) => { h.requests.push(captureRequest(messages)); return ++call === 1 ? h.command(command).then(() => fauxAssistantMessage("ok")) : fauxAssistantMessage("ok"); };
	h.faux.setResponses(Array.from({ length: 10 }, () => step));
};

describe("with the default switched off", () => {
	it("sends no section and no message, and shows no status", async () => {
		const h = await start(); expect(h.status).toBeUndefined();
		expectUntouched(await h.run("one")); expectUntouched(await h.run("two"));
		expect([h.entries(), h.hiddenMessages(), h.status, h.errors]).toEqual([[{ base: false }], [], undefined, []]);
	});
});

describe("the default", () => {
	it.each([
		["with no swarm.json", async () => { await rm(configPath()); }],
		["with swarm.json on", () => setDefault(true)],
		["with an invalid swarm.json", () => writeFile(configPath(), '{"default": "yes"}\n')],
	] as const)("puts swarm mode in a section of a fresh session %s, and shows it before the first run", async (_name, configure) => {
		await configure(); const h = await start();
		expect([h.status, h.modes]).toEqual([STATUS, ["swarm"]]);
		const first = await h.run("one"); expect(first.system).toContain(SECTION);
		expect([swarmMessages(first), h.entries()]).toEqual([[], [{ base: true }]]);
		const second = await h.run("two"); expectSamePrefix(second, first);
		expect([swarmMessages(second), h.hiddenMessages(), h.errors]).toEqual([[], [], []]);
	});
	it("lets a fresh session switch off before its first run, with no section", async () => {
		await rm(configPath()); const h = await start();
		await h.command("/swarm off"); expectNote(h, OFF_NOTE); expect(h.status).toBeUndefined();
		expectUntouched(await h.run("one")); expect(h.entries()).toEqual([{ active: false }, { base: false }]);
	});
	it("shows and sets the default in swarm.json, and a fresh session follows it until its first run", async () => {
		await rm(configPath()); const h = await start();
		await h.command("/swarm default"); expectNote(h, "Default for new sessions: on.");
		await expect(readFile(configPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		await h.command("/swarm default off");
		expectNote(h, "Default for new sessions: off. Sessions that have had a first run keep their swarm setting.");
		expect([await readConfig(), h.status, h.modes]).toEqual([{ default: false }, undefined, []]);
		await h.command("/swarm default"); expectNote(h, "Default for new sessions: off.");
		expectUntouched(await h.run("one")); expect(h.entries()).toEqual([{ base: false }]);
		await h.command("/swarm default on");
		expect([await readConfig(), h.status]).toEqual([{ default: true }, undefined]);
		expectUntouched(await h.run("two"));
		const next = await start(); expect(next.status).toBe(STATUS); expect((await next.run("one")).system).toContain(SECTION);
		await next.command("/swarm default maybe"); expectNote(next, USAGE, "warning");
		expect([await readConfig(), h.errors]).toEqual([{ default: true }, []]);
	});
	it("starts a fresh session off after /swarm default off in another session", async () => {
		await rm(configPath()); const h = await start(); await h.command("/swarm default off");
		const next = await start(); expect(next.status).toBeUndefined();
		expectUntouched(await next.run("one")); expect(next.entries()).toEqual([{ base: false }]);
	});
	it("warns about an invalid swarm.json when showing the default", async () => {
		await writeFile(configPath(), "not json\n"); const h = await start(); await h.command("/swarm default");
		expect(h.notes.slice(-2)).toEqual([
			{ message: `Ignoring ${configPath()}: expected { "default": true } or { "default": false }. Using on.`, type: "warning" },
			{ message: "Default for new sessions: on.", type: "info" },
		]);
	});
	it("leaves a session with earlier conversation off, and ignores old boom and alwayson entries", async () => {
		await rm(configPath()); const manager = newManager();
		manager.appendCustomEntry("boom", { base: true }); manager.appendCustomEntry("alwayson", { active: true });
		const old = await start({ sessionManager: manager, extension: false }); const before = await old.run("old");
		const h = await reopen(old); expect([h.status, h.modes]).toEqual([undefined, []]);
		const first = await h.run("one"); expectSamePrefix(first, before, ["swarm_board"]); expectUntouched(first);
		expect([h.entries(), h.status]).toEqual([[{ base: false }], undefined]);
	});
});

describe("from the session's start", () => {
	it.each(["tui", "rpc"] as const)("puts swarm mode in a section when /swarm on comes before the first run in %s mode", async (mode) => {
		const h = await start({ mode }); await h.command("/swarm on"); expectNote(h, ON_NOTE); expect(h.status).toBe(STATUS);
		const first = await h.run("one"); expect(first.system).toContain(SECTION);
		expect([swarmMessages(first), h.entries()]).toEqual([[], [{ active: true }, { base: true }]]);
		const second = await h.run("two"); expectSamePrefix(second, first);
		expect([swarmMessages(second), h.hiddenMessages(), h.status, h.errors]).toEqual([[], [], STATUS, []]);
	});
	it("keeps the section when switched off, sends the off message once, and the on message once on return", async () => {
		const h = await start(); await h.command("/swarm on"); const first = await h.run("one");
		await h.command("/swarm off"); expectNote(h, OFF_NOTE); expect(h.status).toBeUndefined();
		const off = await expectRun(h, "two", [OFF_MESSAGE]); expectSamePrefix(off, first);
		const stillOff = await expectRun(h, "three", []); expectSamePrefix(stillOff, off);
		expect(swarmMessages(stillOff)).toEqual([OFF_MESSAGE]); expect(stillOff.system).toContain(SECTION);
		await h.command("/swarm on"); expect(h.status).toBe(STATUS);
		expectSamePrefix(await expectRun(h, "four", [ON_MESSAGE]), stillOff); await expectRun(h, "five", []);
		expect([h.entries(), h.hiddenMessages().map((e) => e.content)]).toEqual([[{ active: true }, { base: true }, { active: false }, { active: true }], [OFF_MESSAGE, ON_MESSAGE]]);
	});
	it("sends the off message again once after a real compaction drops it, and nothing for a return the section states", async () => {
		const h = await start(); await h.command("/swarm on"); await h.run("one");
		await h.command("/swarm off"); await expectRun(h, "two", [OFF_MESSAGE]); await h.session.compact();
		const after = await expectRun(h, "three", [OFF_MESSAGE]);
		expect(after.system).toContain(SECTION); expect(swarmMessages(after)).toEqual([OFF_MESSAGE]);
		expectSamePrefix(await expectRun(h, "four", []), after);
		await h.session.compact(); await h.command("/swarm on");
		const on = await h.run("five"); expect(on.system).toContain(SECTION);
		expect([swarmMessages(on), swarmMessages(await h.run("six")), h.hiddenMessages().map((e) => e.content), h.errors]).toEqual([[], [], [OFF_MESSAGE, OFF_MESSAGE], []]);
	});
});

describe("mid-session", () => {
	it("keeps the system prompt and sends a hidden on message once, after the prompt of the next run", async () => {
		const h = await start(); const before = await h.run("one");
		await h.command("/swarm on"); expect(h.status).toBe(STATUS);
		const on = await expectRun(h, "two", [ON_MESSAGE]); expectSamePrefix(on, before); expect(on.system).not.toContain("<swarm>");
		const again = await expectRun(h, "three", []); expectSamePrefix(again, on); expect(swarmMessages(again)).toEqual([ON_MESSAGE]);
		const later = await h.run("four"); expectSamePrefix(later, again);
		expect([swarmMessages(later), h.hiddenMessages().map((e) => e.display), h.entries()]).toEqual([[ON_MESSAGE], [false], [{ base: false }, { active: true }]]);
	});
	it("sends one off message after a mid-session on, and none later", async () => {
		const h = await start(); await h.run("one"); await h.command("/swarm on"); const on = await h.run("two");
		await h.command("/swarm off"); expect(h.status).toBeUndefined();
		expectSamePrefix(await expectRun(h, "three", [OFF_MESSAGE]), on);
		await expectRuns(h, ["four", []], ["five", []]);
		expect(h.hiddenMessages().map((e) => e.display)).toEqual([false, false]);
	});
	it("adds the message to runs started by a custom message", async () => {
		const h = await start(); await h.run("one"); await h.command("/swarm on");
		await h.session.sendCustomMessage({ customType: "other", content: "nudge", display: true }, { triggerTurn: true });
		await h.session.waitForIdle(); expect(afterPrompt(h.requests.at(-1)!, "nudge")).toEqual([ON_MESSAGE]);
	});
	it("sends the message again once after a real compaction drops it", async () => {
		const h = await start(); const before = await h.run("one"); await h.command("/swarm on");
		await expectRuns(h, ["two", [ON_MESSAGE]], ["three", []]); await h.session.compact();
		expect(h.session.sessionManager.getBranch().some((e) => e.type === "compaction")).toBe(true);
		const after = await expectRun(h, "four", [ON_MESSAGE]); expect([after.system, swarmMessages(after)]).toEqual([before.system, [ON_MESSAGE]]);
		const next = await expectRun(h, "five", []); expectSamePrefix(next, after);
		expect([swarmMessages(next), h.hiddenMessages().length, h.errors]).toEqual([[ON_MESSAGE], 2, []]);
	});
	it.each([
		["sends nothing after a real compaction that keeps the message", 0, []],
		["sends the message again after a real compaction that keeps only the entries after it", 1, [ON_MESSAGE]],
	] as const)("%s", async (_name, offset, expected) => {
		const h = await start({
			register: (pi) => {
				pi.on("session_before_compact", (event) => {
					const idx = event.branchEntries.findIndex((e) => e.type === "custom_message" && e.customType === "swarm");
					expect(idx).toBeGreaterThanOrEqual(0);
					return { compaction: { summary: "summary", firstKeptEntryId: event.branchEntries[idx + offset]!.id, tokensBefore: event.preparation.tokensBefore } };
				});
			},
		});
		await h.run("one"); await h.command("/swarm on"); await h.run("two"); await h.session.compact();
		expect(swarmMessages(await expectRun(h, "three", expected))).toEqual([ON_MESSAGE]);
		await expectRun(h, "four", []); expect(h.errors).toEqual([]);
	});
});

describe("the command", () => {
	type CmdStep = readonly [cmd: string, note?: string, type?: "info" | "warning", status?: string | null, entries?: unknown[]];
	it.each<[string, CmdStep[]]>([
		["toggles with no argument", [["/swarm", ON_NOTE, "info", STATUS], ["/swarm", OFF_NOTE, "info", null, [{ active: true }, { active: false }]]]],
		["writes nothing when the mode is already as asked", [["/swarm off", "Swarm mode is already off.", "info", null, []], ["/swarm on"], ["/swarm on", "Swarm mode 🐝 is already on.", "info", STATUS, [{ active: true }]]]],
		["reports the mode with status and writes nothing", [["/swarm status", "Swarm mode is off."], ["/swarm on"], ["/swarm status", "Swarm mode 🐝 is on.", "info", STATUS, [{ active: true }]]]],
		["warns with the usage about an unknown argument and writes nothing", [["/swarm maybe", USAGE, "warning", null, []], ["/swarm   ON  ", ON_NOTE], ["/swarm on please", USAGE, "warning", STATUS, [{ active: true }]]]],
	])("%s", async (_name, steps) => {
		const h = await start();
		for (const [cmd, note, type = "info", status, entries] of steps) {
			await h.command(cmd);
			if (note !== undefined) expectNote(h, note, type);
			if (status !== undefined) expect(h.status).toBe(status === null ? undefined : status);
			if (entries !== undefined) expect(h.entries()).toEqual(entries);
		}
	});
});

describe("switches during a run", () => {
	it("applies a switch made during a run to the next run", async () => {
		const h = await start(); await h.run("one"); duringNextRequest(h, "/swarm on");
		const during = await expectRun(h, "two", []); expect(h.status).toBe(STATUS);
		expectSamePrefix(await expectRun(h, "three", [ON_MESSAGE]), during); await expectRun(h, "four", []);
	});
	it.each([["during a run that carries the on message", false], ["while a run carrying the on message is starting", true]] as const)(
		"sends the off message when it is used %s",
		async (_label, duringStart) => {
			let whileStarting: (() => Promise<void>) | undefined;
			const h = await start(duringStart ? { register: (pi) => { pi.on("before_agent_start", async () => { await whileStarting?.(); }); } } : {});
			await h.run("one"); await h.command("/swarm on");
			if (duringStart) whileStarting = async () => { whileStarting = undefined; await h.command("/swarm off"); };
			else duringNextRequest(h, "/swarm off");
			await expectRun(h, "two", [ON_MESSAGE]); expect(h.status).toBeUndefined();
			await expectRuns(h, ["three", [OFF_MESSAGE]], ["four", []]);
		},
	);
});

describe("sessions that predate the extension", () => {
	it("sends the on message once and adds no section when /swarm on comes before the first run with the extension", async () => {
		const old = await start({ extension: false }); const before = await old.run("old");
		const h = await reopen(old); expect(h.status).toBeUndefined();
		await h.command("/swarm on"); expect(h.status).toBe(STATUS);
		const first = await expectRun(h, "one", [ON_MESSAGE]);
		expectSamePrefix(first, before, ["swarm_board"]); expect(first.system).not.toContain("<swarm>");
		expect(h.entries()).toEqual([{ active: true }, { base: false }]);
		const second = await expectRun(h, "two", []); expectSamePrefix(second, first); expect(swarmMessages(second)).toEqual([ON_MESSAGE]);
	});
});

describe("in Pi 1.3 and 1.4, without a session projection", () => {
	it("repeats the on message with every run while the switch differs from the section, and sends one off message on return", async () => {
		const projections: string[] = [];
		const h = await start({ register: (pi) => { pi.on("before_agent_start", (_e, ctx) => { projections.push(typeof ctx.sessionManager.buildSessionProjection); }); } });
		withoutProjection(h); await h.run("one"); await h.command("/swarm on");
		const on = await expectRun(h, "two", [ON_MESSAGE]); expectSamePrefix(await expectRun(h, "three", [ON_MESSAGE]), on);
		await h.session.compact(); await expectRun(h, "four", [ON_MESSAGE]);
		await h.command("/swarm off"); await expectRuns(h, ["five", [OFF_MESSAGE]], ["six", []]);
		expect([projections, h.errors]).toEqual([Array(6).fill("undefined"), []]);
	});
	it("repeats the off message with every run in a session whose section carries swarm mode", async () => {
		const h = await start(); withoutProjection(h);
		await h.command("/swarm on"); expect((await h.run("one")).system).toContain(SECTION);
		await h.command("/swarm off"); await expectRuns(h, ["two", [OFF_MESSAGE]], ["three", [OFF_MESSAGE]]);
		await h.command("/swarm on"); await expectRuns(h, ["four", [ON_MESSAGE]], ["five", []]);
		expect(h.errors).toEqual([]);
	});
});

describe("restoring a session", () => {
	it("restores the section and a mid-session switch after a resume in a new process", async () => {
		const pinned = await start(); await pinned.command("/swarm on"); const pinnedFirst = await pinned.run("one");
		const pinnedAgain = await reopen(pinned); expect(pinnedAgain.status).toBe(STATUS);
		const pinnedNext = await pinnedAgain.run("two"); expectSamePrefix(pinnedNext, pinnedFirst); expect(swarmMessages(pinnedNext)).toEqual([]);
		const switched = await start(); const switchedFirst = await switched.run("one");
		await switched.command("/swarm on"); await switched.run("two");
		const switchedAgain = await reopen(switched); expect(switchedAgain.status).toBe(STATUS);
		const switchedNext = await expectRun(switchedAgain, "three", []);
		expect([switchedNext.system, swarmMessages(switchedNext)]).toEqual([switchedFirst.system, [ON_MESSAGE]]);
	});
	it("follows the branch through /tree", async () => {
		const h = await start(); const first = await h.run("one");
		const beforeSwitch = h.session.sessionManager.getBranch().find((e) => e.type === "message" && e.message.role === "assistant")!;
		await h.command("/swarm on"); await h.run("two"); const switchedLeaf = h.session.sessionManager.getLeafId()!;
		await h.session.navigateTree(beforeSwitch.id); expect(h.status).toBeUndefined();
		expect((await expectRun(h, "other branch", [])).system).toBe(first.system);
		await h.session.navigateTree(switchedLeaf); expect(h.status).toBe(STATUS);
		const back = await expectRun(h, "three", []);
		expect([back.system, swarmMessages(back), h.errors]).toEqual([first.system, [ON_MESSAGE], []]);
	});
	it.each([false, true])("sends the message again after /tree to a branch that holds the switch but not the message (summarize: %s)", async (summarize) => {
		const h = await start(); const first = await h.run("one");
		await h.command("/swarm on"); await expectRun(h, "two", [ON_MESSAGE]);
		await h.session.navigateTree(lastPrompt(h).id, { summarize });
		expect([h.status, h.entries(), h.hiddenMessages(), h.session.sessionManager.getBranch().some((e) => e.type === "branch_summary")]).toEqual([STATUS, [{ base: false }, { active: true }], [], summarize]);
		const edited = await expectRun(h, "two, edited", [ON_MESSAGE]);
		expect([edited.system, swarmMessages(edited)]).toEqual([first.system, [ON_MESSAGE]]);
		await expectRun(h, "three", []); expect(h.errors).toEqual([]);
	});
	it("keeps the message the fork copies and sends no other", async () => {
		const h = await start(); await h.run("one"); await h.command("/swarm on"); await h.run("two");
		expect((await h.runtime.fork(h.session.sessionManager.getLeafId()!, { position: "at" })).cancelled).toBe(false);
		expect([h.status, swarmMessages(await expectRun(h, "three", [])), h.errors]).toEqual([STATUS, [ON_MESSAGE], []]);
	});
});

describe("sessions that are left alone", () => {
	it.each<[string, () => Promise<Harness>, boolean]>([
		["a child with a session-link entry", () => { const m = newManager(); m.appendCustomEntry(SESSION_LINK, { kind: "subagent" }); return start({ sessionManager: m }); }, true],
		["print mode", () => start({ mode: "print" }), true],
		["json mode", () => start({ mode: "json" }), true],
		["a child bound as Subagents and Herder bind it", async () => {
			const modes: string[] = [];
			const h = await start({ bindAsChild: true, register: (pi) => { pi.on("session_start", (_e, ctx) => { modes.push(ctx.mode); }); } });
			expect(modes).toEqual(["print"]); return h;
		}, false],
	])("adds nothing to %s, even with the default on", async (_name, open, checksWarn) => {
		await rm(configPath()); const h = await open(); const entries = h.entries();
		expectUntouched(await h.run("one")); await h.command("/swarm on");
		if (checksWarn) expectNote(h, INELIGIBLE, "warning");
		expectUntouched(await h.run("two"));
		expect([h.entries(), h.hiddenMessages(), h.statuses.has("swarm"), hasMode(h.sessionId)]).toEqual([entries, [], false, false]);
	});
});

describe("the session modes registry", () => {
	it("holds swarm for the session exactly while the mode is on, in the registry Relay created first", async () => {
		const registry = getModeRegistry(); const calls = listen(); const h = await start();
		expect([getModeRegistry(), hasMode(h.sessionId)]).toEqual([registry, false]);
		await h.command("/swarm on"); expect([h.modes, calls]).toEqual([["swarm"], [h.sessionId]]);
		for (const cmd of ["/swarm on", "/swarm status", "/swarm maybe"]) await h.command(cmd);
		await h.run("one"); expect(calls).toEqual([h.sessionId]);
		await h.command("/swarm off"); expect([hasMode(h.sessionId), calls]).toEqual([false, [h.sessionId, h.sessionId]]);
		await h.command("/swarm"); expect([h.modes, calls.length, h.errors]).toEqual([["swarm"], 3, []]);
	});
	it("creates the registry when it reads it first, and leaves another mode of the session alone", async () => {
		const h = await start();
		const registry = (globalThis as Record<symbol, unknown>)[SESSION_MODES] as SessionModesRegistry;
		expect(registry.modes).toBeInstanceOf(Map); expect(registry.listeners).toBeInstanceOf(Set);
		registry.modes.set(h.sessionId, new Set(["other"]));
		await h.command("/swarm on"); expect(h.modes).toEqual(["other", "swarm"]);
		await h.command("/swarm off"); expect(h.modes).toEqual(["other"]);
	});
	it("follows the branch through /tree and the session through shutdown and a resume", async () => {
		const h = await start(); await h.run("one"); const beforeSwitch = h.session.sessionManager.getLeafId()!;
		await h.command("/swarm on"); await h.run("two");
		const [switchedLeaf, id, calls] = [h.session.sessionManager.getLeafId()!, h.sessionId, listen()];
		await h.session.navigateTree(beforeSwitch); expect(hasMode(id)).toBe(false);
		await h.session.navigateTree(switchedLeaf); expect([h.modes, calls]).toEqual([["swarm"], [id, id]]);
		const again = await reopen(h); expect([again.sessionId, again.modes, calls]).toEqual([id, ["swarm"], [id, id, id, id]]);
		await again.dispose(); expect([hasMode(id), calls.length]).toEqual([false, 5]);
	});
	it("moves to the new session of a fork and leaves a new session out", async () => {
		const h = await start(); await h.run("one"); await h.command("/swarm on"); await h.run("two");
		const [original, calls] = [h.sessionId, listen()];
		await h.runtime.fork(h.session.sessionManager.getLeafId()!, { position: "at" });
		const forked = h.sessionId; expect(forked).not.toBe(original);
		expect([hasMode(original), h.modes, calls]).toEqual([false, ["swarm"], [original, forked]]);
		await h.runtime.newSession();
		expect([hasMode(forked), hasMode(h.sessionId), h.status, calls]).toEqual([false, false, undefined, [original, forked, forked]]);
	});
	it("catches the errors of its listeners and still calls the others", async () => {
		const unhandled: unknown[] = []; const onUnhandled = (r: unknown) => { unhandled.push(r); };
		process.on("unhandledRejection", onUnhandled);
		try {
			getModeRegistry().listeners.add(() => { throw new Error("listener failed"); });
			getModeRegistry().listeners.add(async () => { throw new Error("async listener failed"); });
			const calls = listen(); const h = await start();
			await h.command("/swarm on"); expectNote(h, ON_NOTE); expect(h.modes).toEqual(["swarm"]);
			await h.command("/swarm off"); expectNote(h, OFF_NOTE);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect([calls, unhandled, h.errors]).toEqual([[h.sessionId, h.sessionId], [], []]);
		} finally { process.off("unhandledRejection", onUnhandled); }
	});
});

it("is listed in the manifest after Spokesman with pika last and runs in npm test", async () => {
	const { AGENT_RUNTIME_MODULES } = await import("../../manifest.ts");
	const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
	expect(AGENT_RUNTIME_MODULES.indexOf("./delegation/index.ts")).toBe(AGENT_RUNTIME_MODULES.indexOf("./spokesman/index.ts") + 1);
	expect([AGENT_RUNTIME_MODULES.at(-1), pkg.scripts["test:delegation"]]).toEqual(["./pika/index.ts", "vitest run delegation"]);
	expect(pkg.scripts.test.split(" && ").find((s) => s.startsWith("vitest run "))?.split(/\s+/) ?? []).toEqual(expect.arrayContaining(["spokesman", "delegation"]));
});

describe("the footer status", () => {
	it("survives a stale context", async () => {
		const h = await start(); h.control.failStatus = true;
		await h.command("/swarm on"); expect(h.entries()).toEqual([{ active: true }]);
		expect((await h.run("one")).system).toContain(SECTION);
		await h.command("/swarm off"); expect(h.entries()).toEqual([{ active: true }, { base: true }, { active: false }]);
		await expectRun(h, "two", [OFF_MESSAGE]); expect(h.errors).toEqual([]);
	});
	it("shows blocked card count live when swarm mode is on and stays cleared when off", async () => {
		const h = await start(); expect(h.status).toBeUndefined();
		publishBoardSnapshot(h.sessionId, [makeBoardCard("c1", "blocked")]); expect(h.status).toBeUndefined();
		await h.command("/swarm on"); expect(h.status).toBe("🐝 swarm · 1 blocked");
		publishBoardSnapshot(h.sessionId, [makeBoardCard("c1", "blocked"), makeBoardCard("c2", "blocked")]); expect(h.status).toBe("🐝 swarm · 2 blocked");
		publishBoardSnapshot(h.sessionId, [makeBoardCard("c1", "doing"), makeBoardCard("c2", "done")]); expect(h.status).toBe(STATUS);
		await h.command("/swarm off"); expect(h.status).toBeUndefined();
		publishBoardSnapshot(h.sessionId, [makeBoardCard("c1", "blocked")]); expect(h.status).toBeUndefined();
	});
});

describe("/swarm board", () => {
	it("shows off+empty note when swarm is off and board has no cards, and formatted board otherwise", async () => {
		const h = await start();
		await h.command("/swarm board"); expectNote(h, "Swarm mode is off and the swarm board has no cards.");
		await h.command("/swarm on"); await h.command("/swarm board"); expectNote(h, formatBoard(undefined));
		const board: SwarmBoard = { version: 1, sessionId: h.sessionId, updatedAt: Date.now(), cards: [makeBoardCard("c1", "doing"), makeBoardCard("c2", "blocked")] };
		swarmBoards().boards.set(h.sessionId, board);
		await h.command("/swarm board"); expectNote(h, formatBoard(board));
	});
	it("clears settled cards while preserving open cards, notifies listeners, and reports when nothing to clear", async () => {
		const h = await start(); await h.command("/swarm on");
		await h.command("/swarm board clear"); expectNote(h, "No settled cards to clear.");
		const initial: SwarmBoard = { version: 1, sessionId: h.sessionId, updatedAt: 100, cards: (["todo", "doing", "blocked", "done", "failed", "dropped"] as const).map((s, i) => makeBoardCard(`c${i + 1}`, s)) };
		swarmBoards().boards.set(h.sessionId, initial);
		const seen: SwarmBoard[] = []; const listener = (b: SwarmBoard) => { if (b.sessionId === h.sessionId) seen.push(b); };
		swarmBoards().listeners.add(listener);
		try {
			await h.command("/swarm board clear"); expectNote(h, "Cleared 3 settled cards.");
			const updated = swarmBoards().boards.get(h.sessionId)!;
			expect(updated.updatedAt).toBeGreaterThan(initial.updatedAt);
			expect([updated.cards.map((c) => c.id), seen]).toEqual([["c1", "c2", "c3"], [updated]]);
			await h.command("/swarm board clear"); expectNote(h, "No settled cards to clear.");
		} finally { swarmBoards().listeners.delete(listener); }
	});
	it("warns with usage on invalid /swarm board arguments", async () => {
		const h = await start(); await h.command("/swarm board invalid"); expectNote(h, USAGE, "warning");
	});
});
