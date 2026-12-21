// The Language extension in real Pi sessions on the faux provider, with real session files, asserting on what the provider receives.
import { access, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	afterPrompt, capture, createLanguageSessionRuntime, createLanguageTestEnv, expectSamePrefix, expectUntouched,
	LANGUAGE_EXTENSION_PATH, languageMessages, RESET_TO_USER, resetMessage, section, switchMessage, textOf, type Captured, type Message,
} from "./support/harness.ts";

const SESSION_LINK = "pi-extensions.session-link";
const env = createLanguageTestEnv("pi-language-");
const { agentDir, sessionDir, cwd, configPath, writeConfig, newManager } = env;
const readCfg = async () => JSON.parse(await readFile(configPath(), "utf8"));
const NO_SWITCH_NOTE = { message: "No language switch is active.", type: "info" };
const RESET_EN_NOTE = "Language reset to English. Takes effect with the next prompt.";

beforeEach(() => env.setup());
afterEach(() => env.teardown());

type StartOpts = { defaultLang?: string; hostDefaultLang?: string; sessionManager?: SessionManager; mode?: ExtensionContext["mode"]; extension?: boolean; register?: (pi: ExtensionAPI) => void; bindAsChild?: boolean };
async function start(options: StartOpts = {}) {
	if (options.defaultLang !== undefined) await writeConfig({ default: options.defaultLang });
	const requests: Captured[] = [];
	const respond: FauxResponseFactory = ({ messages }) => { requests.push(capture(messages)); return fauxAssistantMessage("ok"); };
	const { runtime, faux, ui, errors, dispose } = await createLanguageSessionRuntime(env, {
		...options,
		...(options.hostDefaultLang !== undefined ? { hostConfig: { defaultLanguage: options.hostDefaultLang } } : {}),
		configureFaux: (p) => p.setResponses(Array.from({ length: 40 }, () => respond)),
	});
	const sm = () => runtime.session.sessionManager;
	const visibleMessages = () => sm().buildSessionProjection().messages.flatMap((m) => m.role === "custom" && m.customType === "language" ? [textOf(m as Message)] : []);
	const h = {
		runtime, faux, requests, errors, ...ui, visibleMessages, dispose,
		get session() { return runtime.session; },
		get status() { return ui.statuses.get("language"); },
		get lastNote() { return ui.notes.at(-1); },
		leaf: () => sm().getLeafId()!,
		rootId: () => sm().getBranch()[0]!.id,
		tree: (id: string) => runtime.session.navigateTree(id),
		firstAssistant: () => sm().getBranch().find((e) => e.type === "message" && e.message.role === "assistant")!,
		async run(prompt: string) { const n = requests.length; await runtime.session.prompt(prompt); expect(requests.length).toBe(n + 1); return requests.at(-1)!; },
		command: (text: string) => runtime.session.prompt(text),
		async nudge(content: string) { await runtime.session.sendCustomMessage({ customType: "other", content, display: true }, { triggerTurn: true }); await runtime.session.waitForIdle(); return requests.at(-1)!; },
		entries: () => sm().getBranch().flatMap((e) => e.type === "custom" && e.customType === "language" ? [e.data] : []),
		hiddenMessages: () => sm().getBranch().flatMap((e) => e.type === "custom_message" && e.customType === "language" ? [e] : []),
		async compactAway() { await runtime.session.compact(); expect(sm().getBranch().some((e) => e.type === "compaction")).toBe(true); expect(visibleMessages()).toEqual([]); },
		entryOf(text: string) { const f = sm().getBranch().find((e) => e.type === "message" && e.message.role === "user" && textOf(e.message as Message) === text); if (!f) throw new Error(`no user message ${text}`); return f; },
		forkAt: (prompt: string) => runtime.fork(h.entryOf(prompt).id),
		cloneLeaf: () => runtime.fork(h.leaf(), { position: "at" }),
		async expectAfter(prompt: string, expected: string[]) { const r = await h.run(prompt); expect(afterPrompt(r, prompt)).toEqual(expected); return r; },
		async expectSent(prompt: string, sent: string) { const r = await h.expectAfter(prompt, [sent]); expect(r.system).not.toContain("<language>"); return r; },
		async expectSeen(prompt: string, seen: string) { const r = await h.expectAfter(prompt, []); expect(languageMessages(r).at(-1)).toBe(seen); expect(r.system).not.toContain("<language>"); return r; },
		script(reply: (call: number) => ReturnType<FauxResponseFactory>) { let c = 0; faux.setResponses(Array.from({ length: 10 }, (): FauxResponseFactory => ({ messages }) => { requests.push(capture(messages)); return reply(++c); })); },
	};
	return h;
}
type Harness = Awaited<ReturnType<typeof start>>;

const reopen = async (h: Harness, mode?: ExtensionContext["mode"]) => { const file = h.session.sessionFile!; await h.dispose(); return start({ sessionManager: SessionManager.open(file, sessionDir()), mode }); };
const predate = async (prompts: string[] = ["old"], config: unknown = { default: "English" }, mode?: ExtensionContext["mode"]) => {
	const old = await start({ extension: false });
	const reqs: Captured[] = [];
	for (const p of prompts) reqs.push(await old.run(p));
	if (config !== null) await writeConfig(config);
	return { h: await reopen(old, mode), reqs };
};
const fallbackSession = async () => { const { h } = await predate(); await h.run("one"); return h; };
const switchedSession = async () => { const h = await start({ defaultLang: "English" }); const first = await h.run("one"); await h.command("/language Deutsch"); await h.run("two"); await writeConfig({ default: "Italiano" }); return { h, first }; };
const resetCycle = async (h: Harness, p1 = "three", p2 = "four") => { await h.expectSent(p1, resetMessage("English")); await h.expectSent(p2, switchMessage("English")); };
const switchedFallback = async (cmd = "/language reset") => { const h = await fallbackSession(); await h.command("/language Deutsch"); await h.run("two"); await h.command(cmd); return h; };

describe("first runs", () => {
	it("AC-1 sends no section and no message without a default or /language", async () => {
		const h = await start();
		expectUntouched(await h.run("one")); expectUntouched(await h.run("two")); expect(h.errors).toEqual([]);
	});
	it.each(["tui", "rpc"] as const)("AC-2 puts the default in a section at the first run in %s mode", async (mode) => {
		const h = await start({ defaultLang: "English", mode });
		const first = await h.run("one");
		expect(first.system).toContain(section("English"));
		expect([h.entries(), h.errors]).toEqual([[{ base: "English" }], []]);
		expectSamePrefix(await h.run("two"), first);
	});
	it.each([["after first run", false, "/language ENGLISH"], ["before first run", true, "/language english"]])("AC-3 adds no message when naming the pinned default %s", async (_l, before, cmd) => {
		const h = await start({ defaultLang: "English" });
		if (before) {
			await h.command(cmd);
			const first = await h.run("one");
			expect(first.system).toContain(section("English")); expect(languageMessages(first)).toEqual([]);
		} else {
			expect(languageMessages(await h.run("one"))).toEqual([]);
			await h.command(cmd);
			expect([languageMessages(await h.run("two")), h.entries()]).toEqual([[], [{ base: "English" }]]);
		}
	});
	it("does not count a system entry or a language entry as conversation", async () => {
		const m = newManager(); m.appendMessage({ role: "system", content: "", sections: { preamble: "You help." }, timestamp: Date.now() } as never);
		const h = await start({ defaultLang: "English", sessionManager: m });
		await h.command("/language Deutsch");
		expect((await h.expectAfter("one", [switchMessage("Deutsch")])).system).toContain(section("English"));
	});
});

describe("switching", () => {
	describe.each([["a pinned default", "English"], ["no default", undefined]])("with %s", (_name, base) => {
		it("AC-4 keeps the system prompt and earlier messages byte-identical across a switch", async () => {
			const h = await start({ defaultLang: base });
			await h.run("one"); const before = await h.run("two");
			await h.command("/language Deutsch"); const after = await h.expectAfter("three", [switchMessage("Deutsch")]);
			await h.command("/language Français"); const later = await h.expectAfter("four", [switchMessage("Français")]);
			expectSamePrefix(after, before); expectSamePrefix(later, after);
			if (base) expect(later.system).toContain(section(base)); else expect(later.system).not.toContain("<language>");
		});
	});
	it("AC-5 adds one hidden message after the starting message of the next run, and none while the model can see it", async () => {
		const h = await start({ defaultLang: "English" });
		await h.run("one"); await h.command("/language Deutsch"); await h.expectAfter("two", [switchMessage("Deutsch")]);
		expect(languageMessages(await h.expectAfter("three", []))).toEqual([switchMessage("Deutsch")]);
		await h.expectAfter("four", []);
		expect(h.hiddenMessages().map((e) => e.display)).toEqual([false]);
	});
	it("AC-5 adds the message to runs started by a custom message", async () => {
		const h = await start(); await h.command("/language Deutsch");
		expect(afterPrompt(await h.nudge("nudge"), "nudge")).toEqual([switchMessage("Deutsch")]);
	});
	it("AC-5 sends the message again, once, after a real compaction drops it", async () => {
		const h = await start({ defaultLang: "English" });
		await h.command("/language Deutsch"); const before = await h.expectAfter("one", [switchMessage("Deutsch")]);
		await h.expectAfter("two", []); await h.compactAway();
		const after = await h.expectAfter("three", [switchMessage("Deutsch")]);
		expect([after.system, languageMessages(after), h.errors]).toEqual([before.system, [switchMessage("Deutsch")], []]);
		expect(after.system).toContain(section("English"));
		await h.expectAfter("four", []);
	});
	it("AC-5 sends nothing after a real compaction that keeps the message", async () => {
		let keepFrom = "";
		const h = await start({ defaultLang: "English", register: (pi) => { pi.on("session_before_compact", ({ preparation }) => ({ compaction: { summary: "summary", firstKeptEntryId: keepFrom, tokensBefore: preparation.tokensBefore } })); } });
		await h.run("one"); await h.command("/language Deutsch"); await h.run("two");
		keepFrom = h.entryOf("two").id; await h.session.compact();
		expect(h.session.sessionManager.getBranch().at(-1)).toMatchObject({ type: "compaction", firstKeptEntryId: keepFrom });
		expect(h.visibleMessages()).toEqual([switchMessage("Deutsch")]);
		expect([languageMessages(await h.expectAfter("three", [])), h.errors]).toEqual([[switchMessage("Deutsch")], []]);
	});
	it("AC-5 sends the message again, once, after a context edit omits it", async () => {
		let omit = true;
		const h = await start({ register: (pi) => {
			pi.on("agent_before_settle", ({ entries, context }) => {
				const t = context.contextEntries.findLast(({ sourceEntry }) => sourceEntry.type === "custom_message" && sourceEntry.customType === "language");
				if (!omit || !t) return undefined;
				omit = false;
				return { entries: [...entries, { type: "context_edit", targetId: t.sourceEntry.id, replacement: null }] };
			});
		} });
		await h.command("/language Deutsch"); await h.expectAfter("one", [switchMessage("Deutsch")]);
		expect(h.visibleMessages()).toEqual([]);
		expect(languageMessages(await h.expectAfter("two", [switchMessage("Deutsch")]))).toEqual([switchMessage("Deutsch")]);
		await h.expectAfter("three", []); expect(h.errors).toEqual([]);
	});
	it("AC-5 goes by the latest message the model can see, not by how often the language changed", async () => {
		const h = await start({ defaultLang: "English" });
		await h.command("/language Deutsch"); await h.run("one"); await h.command("/language Français"); await h.command("/language Deutsch");
		await h.expectAfter("two", []); await h.command("/language reset"); await h.expectAfter("three", [resetMessage("English")]);
		await h.command("/language Deutsch");
		expect(languageMessages(await h.expectAfter("four", [switchMessage("Deutsch")]))).toEqual([switchMessage("Deutsch"), resetMessage("English"), switchMessage("Deutsch")]);
	});
	it.each<[string, string | undefined, string, (h: Harness) => Promise<Harness>, string]>([
		["basic reset", "English", "/language reset", async (h) => h, resetMessage("English")],
		["case-insensitive default name", "English", "/language eNgLiSh", async (h) => { expect(h.entries().at(-1)).toEqual({ active: null, reset: true }); return h; }, resetMessage("English")],
		["no pinned default", undefined, "/language reset", async (h) => h, RESET_TO_USER],
		["across resume", "English", "/language reset", (h) => reopen(h), resetMessage("English")],
		["across compaction", "English", "/language reset", async (h) => { await h.session.compact(); return h; }, resetMessage("English")],
		["with another extension message", "English", "/language reset", async (h) => { await h.session.sendCustomMessage({ customType: "other", content: "note", display: true }); return h; }, resetMessage("English")],
		["overridden by another switch", "English", "/language reset", async (h) => { await h.command("/language Français"); return h; }, switchMessage("Français")],
	])("AC-6 handles reset (%s)", async (label, base, cmd, mid, expected) => {
		const h = await start({ defaultLang: base });
		await h.command("/language Deutsch");
		const before = await h.run("one");
		if (label === "across compaction") await h.run("two");
		await h.command(cmd);
		const cur = await mid(h);
		const run = await cur.expectAfter("next", [expected]);
		if (base) expect(run.system).toBe(before.system); else expect(run.system).not.toContain("<language>");
		const after = label === "across resume" ? await reopen(cur) : cur;
		if (label !== "with another extension message" && label !== "overridden by another switch") await after.expectAfter("later", []);
		if (label === "basic reset") expect(after.hiddenMessages().at(-1)?.display).toBe(false);
	});
	it("AC-6 records and sends no reset when no switch is active", async () => {
		const h = await start({ defaultLang: "English" });
		await h.run("one"); await h.command("/language reset"); await h.command("/language English");
		expect([h.entries(), h.lastNote?.type]).toEqual([[{ base: "English" }], "info"]);
		await h.expectAfter("two", []);
	});
	it("AC-6 sends the reset message when a switch made before the first run is reset", async () => {
		const h = await start({ defaultLang: "English" });
		await h.command("/language Deutsch"); await h.command("/language reset");
		expect((await h.expectAfter("one", [resetMessage("English")])).system).toContain(section("English"));
		await h.expectAfter("two", []);
	});
});

describe("the default for new sessions", () => {
	it("AC-7 saves the default for sessions that have not had a first run and removes it", async () => {
		const h = await start();
		await h.command("/language default English");
		expect([await readCfg(), await readdir(agentDir()), h.lastNote]).toEqual([{ default: "English" }, ["language.json"], { message: "Default for new sessions: English. Sessions that have had a first run keep their language.", type: "info" }]);
		expect((await h.run("one")).system).toContain(section("English"));
		await h.runtime.newSession(); await h.command("/language default off");
		await expect(access(configPath())).rejects.toThrow();
		expect(h.lastNote?.message).toContain("first run");
		expectUntouched(await h.run("two")); expect(h.errors).toEqual([]);
	});
	it("AC-7 reads the file fresh, so a default saved by another session applies", async () => {
		const h = await start(); await writeConfig({ default: "English" });
		expect((await h.run("one")).system).toContain(section("English"));
	});
	it("AC-7 replaces the file through a rename, so readers never see a partial write", async () => {
		const h = await start({ defaultLang: "English" });
		const before = await stat(configPath()); await h.command("/language default Italiano");
		expect((await stat(configPath())).ino).not.toBe(before.ino);
		expect(await readdir(agentDir())).toEqual(["language.json"]);
	});
	it("AC-7 creates a missing agent directory", async () => {
		const h = await start(); await rm(agentDir(), { recursive: true }); await h.command("/language default Simplified Chinese");
		expect(await readCfg()).toEqual({ default: "Simplified Chinese" });
	});
	it.each([["a pinned default", "English"], ["no default", undefined]])("AC-8 leaves the system prompt of a session with %s unchanged", async (_n, base) => {
		const h = await start({ defaultLang: base });
		const before = await h.run("one"); await h.command("/language default Italiano");
		expect(h.lastNote?.message).toContain("first run");
		const changed = await h.run("two"); await h.command("/language default off"); const removed = await h.run("three");
		expectSamePrefix(changed, before); expectSamePrefix(removed, changed); expect(languageMessages(removed)).toEqual([]);
		if (base) expect(removed.system).toContain(section(base)); else expect(removed.system).not.toContain("<language>");
	});
	it("AC-12 reports the active language, the pinned default, and the default for new sessions", async () => {
		const h = await start();
		await h.command("/language"); expect(h.lastNote).toEqual({ message: "Active language: none\nSession default: not pinned yet\nDefault for new sessions: none", type: "info" });
		await writeConfig({ default: "English" }); await h.command("/language");
		expect(h.lastNote?.message).toBe("Active language: English\nSession default: not pinned yet\nDefault for new sessions: English");
		await h.run("one"); await h.command("/language Deutsch"); await writeConfig({ default: "Italiano" }); await h.command("/language");
		expect(h.lastNote?.message).toBe("Active language: Deutsch\nSession default: English\nDefault for new sessions: Italiano");
		await h.command("/language default"); expect(h.lastNote).toEqual({ message: "Default for new sessions: Italiano.", type: "info" });
	});
	it("AC-12 reports a session that pinned no default", async () => {
		const h = await start(); await h.run("one"); await writeConfig({ default: "English" }); await h.command("/language");
		expect(h.lastNote?.message).toBe("Active language: none\nSession default: none\nDefault for new sessions: English");
	});
});

describe("restoring a session", () => {
	it.each<[string, (h: Harness) => Promise<Harness>, boolean]>([
		["reload", async (h) => { await h.session.reload(); return h; }, false],
		["resume within process and in a new one", async (h) => { const f = h.session.sessionFile!; await h.runtime.newSession(); await h.runtime.switchSession(f); return h; }, true],
	])("AC-9 restores after %s", async (_l, restore, alsoReopen) => {
		const { h, first } = await switchedSession();
		const cur = await restore(h);
		const run = await cur.expectAfter("three", []);
		expect([run.system, languageMessages(run)]).toEqual([first.system, [switchMessage("Deutsch")]]);
		await cur.compactAway();
		const next = alsoReopen ? await reopen(cur) : cur;
		expect((await next.expectAfter("four", [switchMessage("Deutsch")])).system).toBe(first.system);
		if (alsoReopen) await next.expectAfter("five", []); else expect(next.errors).toEqual([]);
	});
	it("AC-9 follows the branch through /tree", async () => {
		const { h, first } = await switchedSession();
		const switchedLeaf = h.leaf();
		await h.tree(h.firstAssistant().id); expect((await h.expectAfter("other branch", [])).system).toBe(first.system);
		await h.tree(switchedLeaf);
		const back = await h.expectAfter("three", []); expect([back.system, languageMessages(back)]).toEqual([first.system, [switchMessage("Deutsch")]]);
		await h.tree(h.entryOf("two").id); expect(h.visibleMessages()).toEqual([]);
		expect(languageMessages(await h.expectAfter("two again", [switchMessage("Deutsch")]))).toEqual([switchMessage("Deutsch")]);
		await h.expectAfter("four", []); expect(h.errors).toEqual([]);
	});
	it("AC-9 uses a reset that is pending on the branch only", async () => {
		const { h } = await switchedSession();
		const switchedLeaf = h.leaf(); await h.command("/language reset"); await h.tree(switchedLeaf);
		expect(languageMessages(await h.expectAfter("three", []))).toEqual([switchMessage("Deutsch")]);
	});
	it("AC-9 shows the session's pin when /tree moves before it, not the configured default", async () => {
		const { h, first } = await switchedSession();
		await h.tree(h.rootId()); await h.command("/language");
		expect(h.lastNote?.message).toBe("Active language: English\nSession default: English\nDefault for new sessions: Italiano");
		await h.command("/language english"); expect(h.entries()).toEqual([]);
		expect((await h.expectAfter("other", [])).system).toBe(first.system); expect(h.entries()).toEqual([{ base: "English" }]);
	});
	it("AC-8 keeps the section on a branch whose conversation comes before the pin", async () => {
		const h = await start({ defaultLang: "English" }); const first = await h.run("one");
		await h.tree(h.rootId()); await h.session.executeBash("true");
		const run = await h.run("other"); expect([run.system, languageMessages(run)]).toEqual([first.system, []]);
	});
	it.each(["before switch", "after switch", "pending reset", "tree before pin"] as const)("AC-9 fork (%s)", async (kind) => {
		const { h, first } = await switchedSession();
		const source = h.session.sessionFile;
		if (kind === "before switch") {
			await h.forkAt("one");
			expect(h.session.sessionManager.getHeader()?.parentSession).toBe(source);
			const run = await h.expectAfter("forked", []);
			expect([run.system, h.errors]).toEqual([first.system, []]); expect(run.system).toContain(section("English"));
		} else if (kind === "after switch") {
			await h.forkAt("two"); expect((await h.expectAfter("forked", [switchMessage("Deutsch")])).system).toBe(first.system);
			await h.command("/language Français"); expect(h.lastNote?.type).toBe("info");
			await (await reopen(h)).expectAfter("later", [switchMessage("Français")]);
		} else if (kind === "pending reset") {
			await h.command("/language reset"); await h.cloneLeaf();
			await h.expectAfter("forked", [resetMessage("English")]); await h.expectAfter("later", []);
		} else {
			await h.forkAt("one"); await h.tree(h.rootId()); expect(h.entries()).toEqual([]);
			await h.command("/language Français"); expect([h.lastNote?.type, h.entries()]).toEqual(["info", [{ active: "Français" }]]);
		}
	});
});

describe("sessions that predate the extension", () => {
	it("AC-10 uses a hidden message for the default and adds no section", async () => {
		const { h, reqs } = await predate();
		const first = await h.expectSent("one", switchMessage("English"));
		expectSamePrefix(first, reqs[0]!); expect(h.entries()).toEqual([{ base: null, fallback: "English" }]);
		expectSamePrefix(await h.expectSeen("two", switchMessage("English")), first);
	});
	it("adds nothing to such a session when no default is configured", async () => {
		const { h } = await predate(["old"], null);
		expectUntouched(await h.run("one")); expect(h.entries()).toEqual([{ base: null }]);
	});
	it.each<[string, unknown, string[], string, string[]]>([
		["keeps language chosen before first run", { default: "English" }, ["/language Deutsch"], switchMessage("Deutsch"), []],
		["keeps reset before first run", null, ["/language Deutsch", "/language reset"], RESET_TO_USER, []],
		["AC-10 sends reset before first run once and default after", { default: "English" }, ["/language Deutsch", "/language reset"], resetMessage("English"), [switchMessage("English")]],
	])("%s", async (_n, cfg, cmds, firstMsg, secondMsgs) => {
		const { h } = await predate(["old"], cfg);
		for (const cmd of cmds) await h.command(cmd);
		await h.expectAfter("one", [firstMsg]);
		if (cmds.length > 1) await h.expectAfter("two", secondMsgs);
	});
	it("AC-10 sends the default on a branch that leaves before such a session's pin", async () => {
		const h = await fallbackSession(); await h.tree(h.firstAssistant().id); await h.expectSent("other", switchMessage("English"));
	});
	it("AC-10 adds no section when such a session's first run starts before its conversation", async () => {
		const { h, reqs } = await predate(["old", "older"]); const oldLeaf = h.leaf();
		await h.tree(h.rootId()); await h.expectSent("other", switchMessage("English"));
		await h.tree(oldLeaf); expectSamePrefix(await h.expectSent("back", switchMessage("English")), reqs[1]!);
	});
	it.each<[string, (m: SessionManager) => void]>([
		["a custom message", (m) => { m.appendCustomMessageEntry("other", "note", true); }],
		["a compaction", (m) => { m.appendCompaction("summary", m.getLeafId()!, 100); }],
		["a branch summary", (m) => { m.branchWithSummary(m.getLeafId(), "summary"); }],
	])("AC-10 counts %s as conversation", async (_n, seed) => {
		const m = newManager(); m.appendCustomEntry("other"); seed(m);
		await (await start({ defaultLang: "English", sessionManager: m })).expectSent("one", switchMessage("English"));
	});
	it("AC-10 counts a bash message as conversation", async () => {
		const h = await start({ defaultLang: "English" }); await h.session.executeBash("true"); await h.expectSent("one", switchMessage("English"));
	});
});

describe("a default sent as a message", () => {
	it("AC-10 returns to the default after a reset once the first run has happened", async () => {
		const h = await fallbackSession(); expect(h.entries()).toEqual([{ base: null, fallback: "English" }]);
		await h.command("/language Deutsch"); const switched = await h.expectSent("two", switchMessage("Deutsch"));
		await h.command("/language reset");
		expect([h.lastNote, h.entries()]).toEqual([{ message: RESET_EN_NOTE, type: "info" }, [{ base: null, fallback: "English" }, { active: "Deutsch" }, { active: null, reset: true }]]);
		const reset = await h.expectSent("three", resetMessage("English")); expectSamePrefix(reset, switched);
		const after = await h.expectSent("four", switchMessage("English")); expectSamePrefix(after, reset);
		await h.expectSeen("five", switchMessage("English"));
		expect([h.hiddenMessages().filter((e) => e.content === resetMessage("English")).length, h.errors]).toEqual([1, []]);
	});
	it("AC-10 returns to the default of a session switched before its first run", async () => {
		const { h } = await predate();
		await h.command("/language Deutsch"); await h.expectSent("one", switchMessage("Deutsch"));
		await h.command("/language reset"); await resetCycle(h, "two", "three");
	});
	it.each([["reset", "/language reset"], ["default name", "/language english"]])("AC-6/AC-10 reports no active switch for %s while default is active", async (_n, cmd) => {
		const h = await fallbackSession(); const entries = h.entries(); await h.command(cmd);
		expect([h.lastNote, h.entries()]).toEqual([NO_SWITCH_NOTE, entries]);
		await h.expectSeen("two", switchMessage("English"));
		if (cmd.endsWith("reset")) await h.expectSeen("three", switchMessage("English"));
	});
	it.each<[string, string, (h: Harness) => Promise<Harness>]>([
		["resumed before next run", "/language reset", async (h) => { await writeConfig({ default: "Italiano" }); return reopen(h); }],
		["across compaction", "/language reset", async (h) => { await h.session.compact(); expect(h.session.sessionManager.getBranch().some((e) => e.type === "compaction")).toBe(true); return h; }],
		["default name ignoring case", "/language eNgLiSh", async (h) => { expect([h.lastNote?.message, h.entries().at(-1)]).toEqual([RESET_EN_NOTE, { active: null, reset: true }]); return h; }],
		["in a fork", "/language reset", async (h) => { await h.cloneLeaf(); return h; }],
		["with another extension message", "/language reset", async (h) => { await h.session.sendCustomMessage({ customType: "other", content: "note", display: true }); return h; }],
	])("AC-6/AC-9 keeps pending reset (%s)", async (label, cmd, mid) => {
		const h = await fallbackSession();
		await h.command("/language Deutsch"); await h.run("two");
		if (label === "across compaction") await h.run("three");
		await h.command(cmd);
		const cur = await mid(h);
		await cur.expectSent("p1", resetMessage("English"));
		const next = label === "resumed before next run" ? await reopen(cur) : cur;
		if (label !== "with another extension message") await next.expectSent("p2", switchMessage("English"));
		if (label === "across compaction") expect(next.errors).toEqual([]);
	});
	it("AC-12 reports the default as the session default", async () => {
		const h = await fallbackSession(); await h.command("/language");
		expect(h.lastNote?.message).toBe("Active language: English\nSession default: English\nDefault for new sessions: English");
		await h.command("/language Deutsch"); await writeConfig({ default: "Italiano" }); await h.command("/language");
		expect(h.lastNote?.message).toBe("Active language: Deutsch\nSession default: English\nDefault for new sessions: Italiano");
	});
	it("AC-8 keeps the default when the configured default changes or goes away", async () => {
		const h = await fallbackSession(); await h.command("/language default Italiano");
		const changed = await h.expectSeen("two", switchMessage("English"));
		await h.command("/language default off"); expectSamePrefix(await h.expectSeen("three", switchMessage("English")), changed);
		await h.command("/language Deutsch"); await h.run("four"); await h.command("/language reset");
		await resetCycle(h, "five", "six"); await h.session.reload(); await h.expectSeen("seven", switchMessage("English"));
	});
	it.each<[string, (h: Harness) => string]>([["conversation", (h) => h.firstAssistant().id], ["no conversation", (h) => h.rootId()]])(
		"AC-9 keeps the default when /tree moves before the pin, to a branch with %s",
		async (_n, target) => {
			const h = await fallbackSession(); await writeConfig({ default: "Italiano" }); await h.tree(target(h));
			expect(h.entries()).toEqual([]); await h.command("/language");
			expect(h.lastNote?.message).toBe("Active language: English\nSession default: English\nDefault for new sessions: Italiano");
			await h.expectSent("other", switchMessage("English")); expect(h.entries()).toEqual([{ base: null, fallback: "English" }]);
			await h.expectSeen("later", switchMessage("English"));
		},
	);
	it("AC-9 returns to the default after a switch and a reset on a branch that leaves before the pin", async () => {
		const h = await fallbackSession(); await writeConfig({ default: "Italiano" }); await h.tree(h.firstAssistant().id);
		await h.command("/language english"); expect(h.lastNote).toEqual(NO_SWITCH_NOTE);
		await h.command("/language Deutsch"); await h.expectSent("other", switchMessage("Deutsch"));
		expect(h.entries()).toEqual([{ active: "Deutsch" }, { base: null, fallback: "English" }]);
		await h.command("/language reset"); await resetCycle(h, "later", "last");
	});
	it("AC-9 keeps the default in a fork", async () => {
		const h = await fallbackSession(); await writeConfig({ default: "Italiano" }); await h.forkAt("one");
		expect(h.entries()).toEqual([{ base: null, fallback: "English" }]); await h.expectSent("forked", switchMessage("English"));
		await h.command("/language Deutsch"); await h.run("switched"); await h.command("/language reset"); await resetCycle(h, "reset", "later");
	});
	it("AC-9 uses a reset that is pending on the branch only", async () => {
		const h = await fallbackSession(); await h.command("/language Deutsch"); await h.run("two");
		const switchedLeaf = h.leaf(); await h.command("/language reset"); await h.tree(switchedLeaf);
		await h.expectSeen("three", switchMessage("Deutsch"));
	});
	it.each<[string, (h: Harness) => Promise<Harness>]>([
		["a reload", async (h) => { await h.session.reload(); return h; }],
		["a resume within a process", async (h) => { const f = h.session.sessionFile!; await h.runtime.newSession(); await h.runtime.switchSession(f); return h; }],
		["a resume in a new process", (h) => reopen(h)],
	])("AC-4, AC-6, and AC-9 restore the default, a switch, and a pending reset after %s", async (_n, restore) => {
		const h = await fallbackSession(); await writeConfig({ default: "Italiano" });
		const defaulted = await restore(h); const kept = await defaulted.expectSeen("two", switchMessage("English"));
		await defaulted.command("/language Deutsch"); const switched = await restore(defaulted);
		const run = await switched.expectSent("three", switchMessage("Deutsch")); expectSamePrefix(run, kept);
		await switched.command("/language reset"); const reset = await restore(switched);
		expectSamePrefix(await reset.expectSent("four", resetMessage("English")), run);
		const later = await restore(reset); await later.expectSent("five", switchMessage("English"));
		expect(later.hiddenMessages().filter((e) => e.content === resetMessage("English")).length).toBe(1);
	});
	it.each([["the default", undefined, "English"], ["a switch", "Deutsch", "Deutsch"]])("AC-5 sends %s to the first run after a compaction", async (_n, name, sent) => {
		const h = await fallbackSession(); if (name) await h.command(`/language ${name}`);
		await h.run("two"); await h.run("three"); await h.compactAway();
		await h.expectSent("four", switchMessage(sent!)); await h.expectSeen("five", switchMessage(sent!)); expect(h.errors).toEqual([]);
	});
	it("AC-5 and AC-6 reach runs started by a custom message, the first run included", async () => {
		const { h } = await predate();
		const first = await h.nudge("first"); expect(first.system).not.toContain("<language>"); expect(afterPrompt(first, "first")).toEqual([switchMessage("English")]);
		await h.command("/language Deutsch"); await h.run("two"); await h.command("/language reset");
		expect(afterPrompt(await h.nudge("second"), "second")).toEqual([resetMessage("English")]);
		expect(afterPrompt(await h.nudge("third"), "third")).toEqual([switchMessage("English")]);
	});
	it("AC-6 sends one reset for a switch no run has seen, however often it is repeated", async () => {
		const h = await fallbackSession();
		await h.command("/language Deutsch"); await h.command("/language reset"); await h.command("/language reset");
		expect(h.lastNote).toEqual(NO_SWITCH_NOTE); await h.command("/language ENGLISH");
		expect(h.entries()).toEqual([{ base: null, fallback: "English" }, { active: "Deutsch" }, { active: null, reset: true }]);
		await resetCycle(h, "two", "three");
	});
	it("AC-6 drops a pending reset when another switch follows it, and resets from that switch", async () => {
		const h = await switchedFallback(); await h.command("/language Français");
		await h.expectAfter("three", [switchMessage("Français")]); await h.command("/language reset"); await resetCycle(h, "four", "five");
	});
	it("AC-6 sends the reset once to a run of several turns", async () => {
		const h = await switchedFallback(); const messages = h.hiddenMessages().length;
		h.script((c) => c === 1 ? fauxAssistantMessage([fauxToolCall("bash", { command: "true" })], { stopReason: "toolUse" }) : fauxAssistantMessage("ok"));
		const before = h.requests.length; await h.session.prompt("three");
		expect([h.requests.length, h.hiddenMessages().length]).toEqual([before + 2, messages + 1]);
		for (const req of h.requests.slice(before)) expect(languageMessages(req).at(-1)).toBe(resetMessage("English"));
		await h.expectSent("four", switchMessage("English"));
	});
	it("AC-6 sends the reset to the next run when it is used during a run that carries the switch", async () => {
		const h = await fallbackSession(); await h.command("/language Deutsch");
		h.script(async (c) => { if (c === 1) await h.command("/language reset"); return fauxAssistantMessage("ok"); });
		await h.expectAfter("two", [switchMessage("Deutsch")]); await resetCycle(h, "three", "four"); await h.expectSeen("five", switchMessage("English"));
	});
	it("AC-6 keeps a reset used while such a session's first run is starting with a switch", async () => {
		const m = newManager(); m.appendCustomEntry("other"); m.appendCustomMessageEntry("other", "note", true);
		let whileStarting: (() => Promise<void>) | undefined;
		const h = await start({ defaultLang: "English", sessionManager: m, register: (pi) => { pi.on("before_agent_start", async () => { await whileStarting?.(); }); } });
		await h.command("/language Deutsch");
		whileStarting = async () => { whileStarting = undefined; await h.command("/language reset"); };
		await h.expectAfter("one", [switchMessage("Deutsch")]); await resetCycle(h, "two", "three");
	});
	it("AC-6 and AC-9 send the reset once on each branch that carries it", async () => {
		const h = await switchedFallback(); const pending = h.leaf();
		await h.expectSent("three", resetMessage("English")); const sent = h.leaf();
		await h.expectSent("four", switchMessage("English")); await h.tree(pending);
		await resetCycle(h, "other", "other later"); await h.tree(sent); await h.expectSent("back", switchMessage("English"));
	});
	it.each<[string, string, string]>([
		["before the switch", "one", switchMessage("English")], ["after the switch", "two", switchMessage("Deutsch")],
		["at a pending reset", "three", resetMessage("English")], ["after the reset was sent", "four", switchMessage("English")],
	])("AC-9 takes the language of a fork landing %s", async (_n, prompt, sent) => {
		const h = await switchedFallback(); await h.run("three"); await h.run("four");
		await writeConfig({ default: "Italiano" }); await h.forkAt(prompt);
		await h.expectSent("forked", sent); expect(h.entries()[0]).toEqual({ base: null, fallback: "English" });
	});
	it("AC-9 keeps the default of a branch pinned after the first run across a fork and a resume", async () => {
		const h = await fallbackSession(); await writeConfig({ default: "Italiano" }); await h.tree(h.firstAssistant().id);
		await h.expectSent("other", switchMessage("English")); await h.forkAt("other"); await h.command("/language default off");
		const resumed = await reopen(h); expect(resumed.entries()).toEqual([{ base: null, fallback: "English" }]);
		await resumed.expectSent("forked", switchMessage("English"));
		await resumed.command("/language Deutsch"); await resumed.run("switched"); await resumed.command("/language reset");
		await resumed.expectSent("reset", resetMessage("English"));
	});
	it.each<[string, string | undefined, string]>([["a pinned default", "English", resetMessage("English")], ["no default", undefined, RESET_TO_USER]])(
		"AC-6 sends the reset on a branch before its pin in a session with %s",
		async (_n, base, sent) => {
			const h = await start({ defaultLang: base }); await h.run("one"); await h.tree(h.rootId()); await h.session.executeBash("true");
			await h.command("/language Deutsch"); await h.command("/language reset");
			await h.expectAfter("other", [sent]); await h.expectAfter("later", []);
		},
	);
	it.each([["before repeating pin", false], ["in fork where repeated pin is first", true]])("AC-6 sends reset on branch %s", async (_l, doFork) => {
		const h = await fallbackSession(); if (!doFork) await writeConfig({ default: "Italiano" });
		await h.tree(h.firstAssistant().id); await h.command("/language Deutsch"); await h.command("/language reset");
		if (doFork) {
			await h.run("other"); await h.forkAt("other");
			expect(h.entries()).toEqual([{ active: "Deutsch" }, { active: null, reset: true }, { base: null, fallback: "English" }]);
		} else expect(h.lastNote?.message).toBe(RESET_EN_NOTE);
		await resetCycle(h, "p1", "p2");
	});
	it.each([["Français", "FRANÇAIS"], ["Simplified Chinese", "simplified chinese"], ["简体中文", "简体中文"], ["x".repeat(40), "X".repeat(40)]])(
		"AC-6 and AC-10 carry %s as the default",
		async (name, named) => {
			const { h } = await predate(["old"], { default: name });
			await h.expectAfter("one", [switchMessage(name)]);
			await h.command("/language Deutsch"); await h.run("two"); await h.command(`/language ${named}`);
			await h.expectAfter("three", [resetMessage(name)]); await h.expectAfter("four", [switchMessage(name)]);
		},
	);
	it.each<[string, unknown]>([["malformed", "not json"], ["an invalid name", { default: "reset" }], ["empty", { default: "" }], ["missing its name", {}], ["not a string", { default: 3 }]])(
		"AC-10 writes no fallback when the configured default is %s",
		async (_n, config) => {
			const { h } = await predate(["old"], config);
			expectUntouched(await h.run("one")); expect(h.entries()).toStrictEqual([{ base: null }]);
			await writeConfig({ default: "English" }); expectUntouched(await h.run("two"));
		},
	);
});

describe("a session that pinned no default", () => {
	it.each<[string, () => Promise<Harness>]>([["a new session", () => start()], ["a session with conversation at its first run", async () => (await predate(["old"], null)).h]])(
		"AC-8 ignores a default configured later in %s",
		async (_n, open) => {
			const h = await open(); const first = await h.run("one"); expect(h.entries()).toEqual([{ base: null }]);
			await writeConfig({ default: "English" }); expectSamePrefix(await h.expectAfter("two", []), first);
			await h.command("/language"); expect(h.lastNote?.message).toBe("Active language: none\nSession default: none\nDefault for new sessions: English");
			await h.command("/language reset"); expect(h.lastNote).toEqual(NO_SWITCH_NOTE);
			await h.command("/language English"); await h.run("three"); await h.command("/language reset");
			await h.expectAfter("four", [RESET_TO_USER]); await h.expectAfter("five", []);
		},
	);
	it("AC-8 ignores it on a branch that leaves before the pin and keeps conversation", async () => {
		const h = await start(); const first = await h.run("one"); await writeConfig({ default: "English" });
		await h.tree(h.rootId()); await h.session.executeBash("true");
		const run = await h.run("other"); expect([run.system, languageMessages(run), h.entries()]).toEqual([first.system, [], [{ base: null }]]);
	});
});

describe("sessions that are left alone", () => {
	const linked = (withPin = false) => { const m = newManager(withPin ? { parentSession: "/parent.jsonl" } : undefined); if (withPin) m.appendCustomEntry("language", { base: "English" }); m.appendCustomEntry(SESSION_LINK, { kind: "subagent" }); return m; };
	it.each<[string, () => Promise<Harness>]>([
		["a child with a header parentSession", () => start({ sessionManager: newManager({ parentSession: "/parent.jsonl" }), mode: "print" })],
		["a child with a session-link entry", () => start({ sessionManager: linked() })],
		["a child cloned from a parent's pinned entries", () => start({ sessionManager: linked(true) })],
		["print mode", () => start({ mode: "print" })], ["json mode", () => start({ mode: "json" })],
	])("AC-11 adds nothing to %s", async (_n, open) => {
		await writeConfig({ default: "English" }); const h = await open(); const entries = h.entries();
		expectUntouched(await h.run("one"));
		await h.command("/language Deutsch"); expect(h.lastNote?.type).toBe("warning");
		await h.command("/language default Italiano"); expect(h.lastNote?.type).toBe("warning");
		expectUntouched(await h.run("two"));
		expect([h.entries(), h.hiddenMessages(), h.statuses.has("language"), await readCfg()]).toEqual([entries, [], false, { default: "English" }]);
	});
});

describe("forks with no pin", () => {
	it.each<[string, string[], boolean]>([["AC-2 empty fork", ["old"], true], ["AC-10 fork with conversation", ["old", "forked here"], false]])("%s applies default cleanly", async (_l, prompts, isEmpty) => {
		const { h } = await predate(prompts); await h.forkAt(prompts.at(-1)!);
		expect(h.session.sessionManager.getHeader()?.parentSession).toBeTruthy();
		const first = await h.run("forked");
		if (isEmpty) { expect(first.system).toContain(section("English")); expect([languageMessages(first), h.entries()]).toEqual([[], [{ base: "English" }]]); expectSamePrefix(await h.run("later"), first); }
		else { expect(first.system).not.toContain("<language>"); expect([afterPrompt(first, "forked"), h.entries()]).toEqual([[switchMessage("English")], [{ base: null, fallback: "English" }]]); }
		expect(h.errors).toEqual([]);
	});
	it.each([["no conversation", ["old"]], ["conversation", ["old", "forked here"]]])("/language works in a fork with %s", async (_n, prompts) => {
		const { h } = await predate(prompts); await h.forkAt(prompts.at(-1)!); await h.command("/language Deutsch");
		expect([h.lastNote?.type, h.entries()]).toEqual(["info", [{ active: "Deutsch" }]]);
		await h.expectAfter("forked", [switchMessage("Deutsch")]);
	});
	it("AC-9 restores a switch in a clone taken before the session's next run", async () => {
		const { h } = await predate(); await h.command("/language Deutsch"); await h.cloneLeaf();
		expect(h.entries()).toEqual([{ active: "Deutsch" }]); await h.expectSent("cloned", switchMessage("Deutsch"));
	});
});

describe("invalid input", () => {
	it.each([
		["too long", "😀".repeat(41)], ["a control character", "Eng\u0007lish"], ["a line break", "Eng\nlish"],
		["a trailing line feed", "English\n"], ["a leading tab", "\tEnglish"], ["a trailing CRLF", "English\r\n"],
	])("AC-13 refuses a name with %s", async (_n, name) => {
		const h = await start({ defaultLang: "English" }); const before = await h.run("one"); const entries = h.entries();
		await h.command(`/language ${name}`); expect(h.lastNote?.type).toBe("warning");
		await h.command(`/language default ${name}`); expect([h.lastNote?.type, h.entries(), await readCfg()]).toEqual(["warning", entries, { default: "English" }]);
		expectSamePrefix(await h.expectAfter("two", []), before);
	});
	it.each(["reset", "default", "RESET"])("refuses %s as a default: it is a subcommand", async (name) => {
		const h = await start(); await h.command(`/language default ${name}`);
		expect(h.lastNote?.type).toBe("warning"); await expect(access(configPath())).rejects.toThrow();
	});
	it("accepts a name of exactly 40 code points", async () => {
		const name = "😀".repeat(40); const h = await start(); await h.command(`/language ${name}`); await h.expectAfter("one", [switchMessage(name)]);
	});
	it("trims names, in commands and in the configuration", async () => {
		await writeConfig({ default: "  中文  " }); const h = await start();
		expect((await h.run("one")).system).toContain(section("中文")); await h.command("/language    Deutsch   ");
	});
	it.each([["spaces", "/language default    English   "], ["a tab", "/language default\tEnglish"], ["a line break", "/language default\nEnglish"]])("takes %s between default and name", async (_n, cmd) => {
		const h = await start(); await h.command(cmd); expect([h.lastNote?.type, await readCfg()]).toEqual(["info", { default: "English" }]);
	});
	it("ignores whitespace around the subcommands", async () => {
		const h = await start({ defaultLang: "English" }); await h.command("/language default   ");
		expect(h.lastNote).toEqual({ message: "Default for new sessions: English.", type: "info" });
		await h.command("/language Deutsch"); await h.command("/language   reset\n"); await h.command("/language default   off  ");
		await expect(access(configPath())).rejects.toThrow();
	});
	it("treats the subcommands as case-insensitive and keeps off free as a language", async () => {
		const h = await start(); await h.command("/language DEFAULT English"); expect(await readCfg()).toEqual({ default: "English" });
		await h.command("/language default OFF"); await expect(access(configPath())).rejects.toThrow();
		await h.command("/language off"); await h.command("/language RESET");
	});
	it.each([
		["invalid JSON", "not json"], ["an array", "[]"], ["null", "null"], ["no default", "{}"], ["a number", { default: 5 }],
		["an empty name", { default: "" }], ["a blank name", { default: "   " }], ["a long name", { default: "x".repeat(41) }],
		["a control character", { default: "Eng\u0001lish" }], ["a reserved name", { default: "reset" }],
		["a trailing line feed", { default: "English\n" }], ["a leading tab", { default: "\tEnglish" }], ["a trailing CRLF", { default: "English\r\n" }],
	])("AC-13 warns about language.json with %s and uses no default", async (_n, content) => {
		await writeConfig(content); const h = await start();
		expect(h.lastNote).toMatchObject({ message: expect.stringContaining(configPath()), type: "warning" });
		expectUntouched(await h.run("one")); expect(h.entries()).toEqual([{ base: null }]);
		await writeConfig({ default: "English" }); expectUntouched(await h.run("two")); expect(h.errors).toEqual([]);
	});
	it("AC-13 warns at the first run about a file that went bad after startup", async () => {
		const h = await start(); await writeConfig("not json"); expect(h.notes).toEqual([]);
		expectUntouched(await h.run("one")); expect(h.lastNote?.type).toBe("warning");
	});
	it("AC-13 still lets /language default replace a malformed file, without warning about it", async () => {
		await writeConfig("not json"); const h = await start(); h.notes.length = 0;
		await h.command("/language default English"); expect([h.notes.map((n) => n.type), await readCfg()]).toEqual([["info"], { default: "English" }]);
	});
});

describe("headless status boundary", () => {
	it("does not call no-op ctx.ui.setStatus in headless sessions", async () => {
		const h = await start({ defaultLang: "English" }); await h.run("one"); await h.command("/language Deutsch");
		expect([h.statuses.size, h.errors]).toEqual([0, []]);
	});
});

it("AC-16 is listed in the manifest with pika last and runs in npm test", async () => {
	const { AGENT_RUNTIME_MODULES } = await import("../../manifest.ts");
	const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
	expect([AGENT_RUNTIME_MODULES.indexOf("./language/index.ts"), AGENT_RUNTIME_MODULES.at(-1), pkg.scripts["test:language"]])
		.toEqual([AGENT_RUNTIME_MODULES.indexOf("./molt/index.ts") + 1, "./pika/index.ts", "vitest run language"]);
	expect(pkg.scripts.test.split(" && ").find((s) => s.startsWith("vitest run "))?.split(/\s+/) ?? []).toEqual(expect.arrayContaining(["molt", "language"]));
});

describe("contract edges", () => {
	const duringNextRequest = (h: Harness, cmd: string) => h.script(async (c) => { if (c === 1) await h.command(cmd); return fauxAssistantMessage("ok"); });
	it("AC-2 pins and adds the section when a custom message starts the first run", async () => {
		const h = await start({ defaultLang: "English" }); const req = await h.nudge("nudge");
		expect(req.system).toContain(section("English")); expect([h.entries(), languageMessages(req)]).toEqual([[{ base: "English" }], []]);
	});
	it("AC-2 does not count session bookkeeping as conversation", async () => {
		const m = newManager(); m.appendSessionInfo("named"); m.appendCustomEntry("other", {}); m.appendLabelChange(m.getLeafId()!, "label");
		const first = await (await start({ defaultLang: "English", sessionManager: m })).run("one");
		expect(first.system).toContain(section("English")); expect(languageMessages(first)).toEqual([]);
	});
	it("AC-1 and AC-12 write nothing for a report", async () => {
		const h = await start(); await h.command("/language"); await h.command("/language default");
		expect(h.entries()).toEqual([]); await expect(access(configPath())).rejects.toThrow(); expectUntouched(await h.run("one"));
	});
	it.each([["stays English", undefined, "English"], ["updates to Italiano", "Italiano", "Italiano"]])("AC-3/AC-6 default chosen and reset before first run %s", async (_l, nextCfg, expected) => {
		const h = await start({ defaultLang: "English" }); await h.command("/language English"); await h.command("/language reset");
		if (nextCfg) { expect(h.lastNote?.message).toContain("reset to English"); await writeConfig({ default: nextCfg }); }
		const first = await h.run("one"); expect(first.system).toContain(section(expected)); expect(languageMessages(first)).toEqual([]);
	});
	it("AC-4 keeps the prefix byte-identical across a reload and a resume", async () => {
		const h = await start({ defaultLang: "English" }); await h.run("one"); await h.command("/language Deutsch");
		const switched = await h.run("two"); await h.session.reload(); const reloaded = await h.run("three");
		expectSamePrefix(reloaded, switched); expectSamePrefix(await (await reopen(h)).run("four"), reloaded);
	});
	it("AC-4 and AC-5 apply a switch made during a run to the next run", async () => {
		const h = await start({ defaultLang: "English" }); await h.run("one"); duringNextRequest(h, "/language Deutsch");
		const during = await h.expectAfter("two", []);
		expectSamePrefix(await h.expectAfter("three", [switchMessage("Deutsch")]), during);
	});
	it("AC-5 adds one message to a run of several turns", async () => {
		const h = await start(); await h.command("/language Deutsch");
		h.script((c) => c === 1 ? fauxAssistantMessage([fauxToolCall("bash", { command: "true" })], { stopReason: "toolUse" }) : fauxAssistantMessage("ok"));
		await h.session.prompt("one");
		expect([h.requests.map(languageMessages), h.hiddenMessages().length]).toEqual([[[switchMessage("Deutsch")], [switchMessage("Deutsch")]], 1]);
	});
	it("AC-6 sends the reset once when it is used during a run that carries the switch", async () => {
		const h = await start({ defaultLang: "English" }); await h.run("one"); await h.command("/language Deutsch"); duringNextRequest(h, "/language reset");
		await h.expectAfter("two", [switchMessage("Deutsch")]); await h.expectAfter("three", [resetMessage("English")]); await h.expectAfter("four", []);
	});
	it("AC-6 keeps a reset used while a run is starting", async () => {
		let whileStarting: (() => Promise<void>) | undefined;
		const h = await start({ defaultLang: "English", register: (pi) => { pi.on("before_agent_start", async () => { await whileStarting?.(); }); } });
		await h.command("/language Deutsch"); await h.run("one");
		whileStarting = async () => { whileStarting = undefined; await h.command("/language reset"); };
		await h.run("two"); await h.run("three"); const sent = languageMessages(await h.run("four"));
		expect([sent.filter((t) => t === resetMessage("English")).length, sent.at(-1)]).toEqual([1, resetMessage("English")]);
	});
	it("AC-6 keeps a pending reset across a reload", async () => {
		const h = await start({ defaultLang: "English" }); await h.command("/language Deutsch"); await h.run("one"); await h.command("/language reset");
		await h.session.reload(); await h.expectAfter("two", [resetMessage("English")]);
		await h.session.reload(); await h.expectAfter("three", []);
	});
	it("AC-7 accepts removing a default that does not exist", async () => {
		const h = await start(); await h.command("/language default off");
		expect([h.lastNote?.type, h.errors, await readdir(agentDir())]).toEqual(["info", [], []]);
	});
	it("AC-7 leaves one complete default when saves race", async () => {
		const [a, b] = [await start(), await start()];
		const names = Array.from({ length: 12 }, (_v, i) => `Language ${i}`);
		await Promise.all(names.map((n, i) => (i % 2 ? a : b).command(`/language default ${n}`)));
		expect(names).toContain((await readCfg() as { default: string }).default); expect(await readdir(agentDir())).toEqual(["language.json"]);
	});
	it("AC-7 leaves no temporary file behind when the rename fails", async () => {
		const h = await start(); await mkdir(configPath()); await h.command("/language default English");
		expect(await readdir(agentDir())).toEqual(["language.json"]);
	});
	describe.each([["a pinned default", "English"], ["no default", undefined]])("AC-8 with %s", (_n, base) => {
		it.each<[string, (h: Harness) => string]>([["first user message", (h) => h.entryOf("one").id], ["before the first run", (h) => h.rootId()]])("keeps prompt on /tree to %s", async (_l, target) => {
			const h = await start({ defaultLang: base }); const first = await h.run("one");
			await h.command("/language default Italiano"); await h.tree(target(h)); expect((await h.run("again")).system).toBe(first.system);
		});
	});
	it("AC-9 shows no language for a resumed session that pinned none, whatever the default", async () => {
		const first = await start(); const before = await first.run("one"); await writeConfig({ default: "English" });
		expectSamePrefix(await (await reopen(first)).expectAfter("two", []), before);
	});
	it("AC-10 sends the default when a reset before such a session's first run returns to it", async () => {
		const { h } = await predate(); await h.command("/language Deutsch"); await h.command("/language reset");
		const first = await h.run("one"); expect(first.system).not.toContain("<language>"); expect(afterPrompt(first, "one").join("\n")).toContain("English");
	});
	it("AC-11 does not read the configuration in a child session", async () => {
		await writeConfig("not json");
		const h = await start({ sessionManager: newManager({ parentSession: "/parent.jsonl" }), mode: "print" });
		await h.run("one"); expect(h.notes).toEqual([]);
	});
	it("AC-11 adds nothing to a switched session resumed in print mode", async () => {
		const h = await start({ defaultLang: "English" }); await h.command("/language Deutsch"); await h.run("one");
		const [entries, messages] = [h.entries(), h.hiddenMessages().length];
		const printed = await reopen(h, "print"); await printed.expectAfter("two", []);
		expect([printed.entries(), printed.hiddenMessages().length, printed.statuses.has("language")]).toEqual([entries, messages, false]);
	});
	it.each([
		["a delete", "Eng\u007flish"], ["a C1 control", "Eng\u0085lish"], ["a trailing C1 control", "English\u0085"],
		["a tab", "Eng\tlish"], ["a NUL", "Eng\u0000lish"], ["41 characters", "x".repeat(41)],
		["a trailing line feed", "English\n"], ["a leading tab", "\tEnglish"], ["a trailing CRLF", "English\r\n"],
	])("AC-13 refuses %s before the first run, in commands and in the configuration", async (_n, name) => {
		const h = await start();
		await h.command(`/language ${name}`); expect(h.lastNote?.type).toBe("warning");
		await h.command(`/language default ${name}`); expect([h.lastNote?.type, h.entries()]).toEqual(["warning", []]);
		await expect(access(configPath())).rejects.toThrow();
		await writeConfig({ default: name }); await h.command("/language");
		expect(h.notes.at(-2)?.type).toBe("warning"); expect(h.lastNote?.message).toContain("Default for new sessions: none");
		expectUntouched(await h.run("one"));
	});
	it("accepts 40 characters surrounded by spaces, in the configuration too", async () => {
		const name = "x".repeat(40); await writeConfig({ default: `  ${name}  ` }); const h = await start();
		await h.command(`/language    ${name}y`); expect(h.lastNote?.type).toBe("warning"); expect((await h.run("one")).system).toContain(section(name));
	});
	it("does not read the configuration on a pinned session's runs", async () => {
		const h = await start({ defaultLang: "English" }); const first = await h.run("one");
		await writeConfig("not json"); h.notes.length = 0; expectSamePrefix(await h.run("two"), first); expect(h.notes).toEqual([]);
	});
});

describe("sessions that name a parent", () => {
	const unsavedSession = async () => {
		const m = SessionManager.inMemory(cwd());
		for (const t of ["old", "kept"]) { m.appendMessage({ role: "user", content: t, timestamp: Date.now() }); m.appendMessage(fauxAssistantMessage("ok")); }
		return start({ defaultLang: "English", sessionManager: m });
	};
	it.each<[string, () => SessionManager]>([
		["a child with no parent in its header", () => newManager()],
		["a child with a parent in its header", () => newManager({ parentSession: "/parent.jsonl" })],
		["a child holding a copy of its parent's pin", () => { const m = newManager({ parentSession: "/parent.jsonl" }); m.appendCustomEntry("language", { base: "English" }); return m; }],
	])("AC-11 adds nothing to %s bound as Subagents and Herder bind it", async (_n, manager) => {
		const modes: string[] = [];
		const h = await start({ defaultLang: "English", sessionManager: manager(), bindAsChild: true, register: (pi) => { pi.on("session_start", (_e, ctx) => { modes.push(ctx.mode); }); } });
		expect(modes).toEqual(["print"]); const entries = h.entries();
		expectUntouched(await h.run("one")); await h.command("/language Deutsch"); expectUntouched(await h.run("two"));
		expect([h.entries(), h.hiddenMessages(), h.statuses.has("language")]).toEqual([entries, [], false]);
	});
	describe.each(["print", "json"] as const)("in %s mode", (mode) => {
		it.each([["no conversation", ["old"]], ["conversation", ["old", "kept"]]])("AC-11 adds nothing to a fork with %s", async (_n, prompts) => {
			const { h } = await predate(prompts, { default: "English" }, mode); await h.forkAt(prompts.at(-1)!);
			expect(h.session.sessionManager.getHeader()?.parentSession).toBeTruthy();
			expectUntouched(await h.run("forked")); expect([h.entries(), h.statuses.has("language")]).toEqual([[], false]);
		});
	});
	it.each(["fork copying link", "link off current branch"] as const)("AC-11 leaves alone %s", async (kind) => {
		const m = newManager();
		const root = kind === "link off current branch" ? m.appendCustomEntry("other", {}) : undefined;
		m.appendCustomEntry(SESSION_LINK, { kind: "subagent" });
		const h = await start({ defaultLang: "English", sessionManager: m });
		if (root) { await h.tree(root); expectUntouched(await h.run("one")); }
		else { await h.run("one"); await h.run("two"); await h.forkAt("two"); expect(h.session.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === SESSION_LINK)).toBe(true); expectUntouched(await h.run("forked")); }
		expect([h.entries(), h.statuses.has("language")]).toEqual([[], false]);
	});
	it.each(["tui", "rpc"] as const)("AC-2 treats a session with only a parent in its header as top-level in %s mode", async (mode) => {
		const h = await start({ defaultLang: "English", sessionManager: newManager({ parentSession: "/parent.jsonl" }), mode });
		expect((await h.run("one")).system).toContain(section("English")); expect(h.entries()).toEqual([{ base: "English" }]);
	});
	it("AC-2 treats a new session that names a parent as top-level", async () => {
		const h = await start({ defaultLang: "English" }); await h.runtime.newSession({ parentSession: "/parent.jsonl" });
		expect(h.session.sessionManager.getHeader()?.parentSession).toBe("/parent.jsonl");
		expect((await h.run("one")).system).toContain(section("English")); expect(h.entries()).toEqual([{ base: "English" }]);
	});
	it("AC-2 puts the default in a section at the first run of an empty fork in tui mode", async () => {
		const { h } = await predate(["old"], { default: "English" }, "tui"); await h.forkAt("old");
		const first = await h.run("forked"); expect(first.system).toContain(section("English")); expect([languageMessages(first), h.errors]).toEqual([[], []]);
	});
	it.each(["tui", "rpc"] as const)("AC-10 keeps a fork's prefix and sends the default as a hidden message in %s mode", async (mode) => {
		const { h, reqs } = await predate(["old", "kept"], { default: "English" }, mode); await h.forkAt("kept");
		const first = await h.expectSent("forked", switchMessage("English"));
		expectSamePrefix(first, reqs[0]!); expectSamePrefix(await h.expectSeen("later", switchMessage("English")), first); expect(h.errors).toEqual([]);
	});
	it.each([["AC-2 empty unsaved fork", "old", true], ["AC-10 unsaved fork with conversation", "kept", false]])("%s applies default cleanly", async (_l, at, isEmpty) => {
		const h = await unsavedSession(); await h.forkAt(at);
		if (isEmpty) { const first = await h.run("forked"); expect(first.system).toContain(section("English")); expect([languageMessages(first), h.entries()]).toEqual([[], [{ base: "English" }]]); }
		else { await h.expectSent("forked", switchMessage("English")); expect(h.entries()).toEqual([{ base: null, fallback: "English" }]); }
	});
	it("AC-2 keeps the section when /language switches before an empty fork's first run", async () => {
		const { h } = await predate(); await h.forkAt("old"); await h.command("/language Deutsch");
		expect((await h.expectAfter("forked", [switchMessage("Deutsch")])).system).toContain(section("English"));
		expect(h.entries()).toEqual([{ active: "Deutsch" }, { base: "English" }]);
	});
	it.each([["no conversation", ["old"]], ["conversation", ["old", "kept"]]])("AC-1 adds no language to a fork with %s when no default is configured", async (_n, prompts) => {
		const { h } = await predate(prompts, null); await h.forkAt(prompts.at(-1)!);
		expectUntouched(await h.run("forked")); expect(h.entries()).toEqual([{ base: null }]);
	});
	it("AC-13 warns about a malformed configuration in a fork and uses no default", async () => {
		const { h } = await predate(["old"], "not json"); h.notes.length = 0; await h.forkAt("old");
		expect(h.lastNote).toMatchObject({ message: expect.stringContaining(configPath()), type: "warning" });
		expectUntouched(await h.run("forked")); expect(h.entries()).toEqual([{ base: null }]);
	});
	it("AC-9 restores a fork's section across a reload and a resume, whatever the default becomes", async () => {
		const { h } = await predate(); await h.forkAt("old"); const first = await h.run("forked");
		await writeConfig({ default: "Italiano" }); await h.session.reload(); const reloaded = await h.run("reloaded");
		expectSamePrefix(reloaded, first); expectSamePrefix(await (await reopen(h)).run("resumed"), reloaded);
	});
	it("AC-9 restores a fork's hidden default across a reload and a resume, whatever the default becomes", async () => {
		const { h } = await predate(["old", "kept"]); await h.forkAt("kept"); await h.session.reload(); await h.run("forked");
		await writeConfig({ default: "Italiano" }); const resumed = await reopen(h);
		await resumed.expectSeen("later", switchMessage("English")); await resumed.compactAway();
		await resumed.expectAfter("compacted", [switchMessage("English")]);
	});
	it("AC-9 restores a clone's switch after a resume", async () => {
		const { h } = await predate(); await h.command("/language Deutsch"); await h.cloneLeaf();
		await (await reopen(h)).expectAfter("later", [switchMessage("Deutsch")]);
	});
	it.each<[string, unknown, string]>([["with a default", { default: "English" }, resetMessage("English")], ["with no default", null, RESET_TO_USER]])("AC-9 restores reset in clone %s", async (_n, cfg, sent) => {
		const { h } = await predate(["old"], cfg); await h.command("/language Deutsch"); await h.command("/language reset"); await h.cloneLeaf();
		await h.expectAfter("cloned", [sent]);
	});
	it("AC-9 follows /tree in a fork with no pin", async () => {
		const { h } = await predate(["old", "kept"]); await h.forkAt("kept"); const before = h.leaf();
		await h.command("/language Deutsch"); const switched = h.leaf(); await h.tree(before); await h.tree(switched);
		await h.expectAfter("forked", [switchMessage("Deutsch")]);
	});
	it("AC-9 restores a fork of a fork with no pin", async () => {
		const { h } = await predate(["old", "kept", "more"]); await h.forkAt("more"); await h.forkAt("kept");
		await h.expectSent("forked", switchMessage("English"));
	});
});

describe("control characters in a name", () => {
	const controls = [...Array.from({ length: 0x20 }, (_v, c) => c), ...Array.from({ length: 0x21 }, (_v, i) => 0x7f + i)].map((c) => String.fromCodePoint(c));
	const placements = (c: string) => [`${c}English`, `Eng${c}lish`, `English${c}`];
	it("AC-13 refuses all 65 control characters at either end of a name and inside it, in commands", async () => {
		expect(controls.length).toBe(65); const h = await start({ defaultLang: "Italiano" }); const first = await h.run("one"); const entries = h.entries();
		for (const name of controls.flatMap(placements)) {
			h.notes.length = 0; await h.command(`/language ${name}`); await h.command(`/language default ${name}`);
			expect(h.notes.map((n) => n.type), JSON.stringify(name)).toEqual(["warning", "warning"]);
		}
		expect([h.entries(), await readCfg()]).toEqual([entries, { default: "Italiano" }]);
		expectSamePrefix(await h.expectAfter("two", []), first);
	});
	it("AC-13 refuses all 65 control characters at either end of a name and inside it, in the configuration", async () => {
		const h = await start();
		for (const name of controls.flatMap(placements)) {
			await writeConfig({ default: name }); h.notes.length = 0; await h.command("/language");
			expect(h.notes[0]?.type, JSON.stringify(name)).toBe("warning");
			expect(h.lastNote?.message, JSON.stringify(name)).toContain("Default for new sessions: none");
		}
		expectUntouched(await h.run("one")); expect(h.entries()).toEqual([{ base: null }]);
	});
	it.each([["spaces around a line feed", " English\n "], ["a line feed inside the spaces", "  \n  English"], ["only a line feed", "\n"], ["only tabs", "\t\t"], ["a reserved name with a line feed", "reset\n"], ["40 characters with a line feed", `${"x".repeat(40)}\n`]])("AC-13 warns about language.json with %s", async (_n, name) => {
		await writeConfig({ default: name }); const h = await start();
		expect(h.lastNote).toMatchObject({ message: expect.stringContaining(configPath()), type: "warning" });
		expectUntouched(await h.run("one")); expect(h.entries()).toEqual([{ base: null }]);
	});
	it.each([["/language    \tEnglish"], ["/language English\n   "], ["/language English\r\n   "], ["/language    English\t   "], ["/language   default   \tEnglish"], ["/language default English\n   "], ["/language default \t English"], ["/language default\tEnglish\t"], [`/language ${"x".repeat(40)}\n`], [`/language default ${"x".repeat(40)}\n`], ["/language default reset\n"]])("AC-13 finds a control character behind spaces in %j", async (command) => {
		const h = await start({ defaultLang: "Italiano" }); h.notes.length = 0; await h.command(command);
		expect([h.notes.map((n) => n.type), h.entries(), await readCfg()]).toEqual([["warning"], [], { default: "Italiano" }]);
	});
});

describe("host defaultLanguage", () => {
	it("pins host.config.defaultLanguage into the system prompt without language.json and preserves prompt cache", async () => {
		const h = await start({ hostDefaultLang: "简体中文" });
		const first = await h.run("one");
		expect(first.system).toContain(section("简体中文"));
		expect([h.entries(), h.errors]).toEqual([[{ base: "简体中文" }], []]);
		expectSamePrefix(await h.run("two"), first);
	});
	it("enforces script checks and supports mid-session /language switch and reset for host.config.defaultLanguage", async () => {
		const h = await start({ hostDefaultLang: "简体中文" });
		const englishLong = "This is a full English response with far more than forty letters of Latin prose.";
		const chineseReply = "这是一段完整且准确的简体中文回复，用来验证语言扩展在默认语言下自动纠偏。";
		h.script((call) => fauxAssistantMessage(call === 1 ? englishLong : chineseReply));
		await h.session.prompt("Explain the patch");
		expect(h.requests.length).toBe(2);
		expect(afterPrompt(h.requests[1]!, "Explain the patch")).toContain(
			"Your last answer was not in 简体中文. Write it again in 简体中文, in full; keep code, identifiers, commands, and paths unchanged.",
		);
		h.script(() => fauxAssistantMessage("Switched ok."));
		await h.command("/language English");
		await h.expectAfter("switch turn", [switchMessage("English")]);
		await h.command("/language reset");
		await h.expectAfter("reset turn", [resetMessage("简体中文")]);
	});
	it("allows /language default off or a valid name before first run to override host.config.defaultLanguage, while rejecting invalid names", async () => {
		const h = await start({ hostDefaultLang: "简体中文" });
		h.notes.length = 0;
		await h.command("/language default reset");
		expect(h.lastNote?.type).toBe("warning");
		await h.command("/language default");
		expect(h.lastNote?.message).toBe("Default for new sessions: 简体中文.");

		await h.command("/language default off");
		expectUntouched(await h.run("after off"));
		expect(h.entries()).toEqual([{ base: null }]);
	});
});

it("leaves the system prompt to Pi and imports no other extension", async () => {
	const source = await readFile(LANGUAGE_EXTENSION_PATH, "utf8");
	expect(source).not.toMatch(/forceSystemPrompt|\bsystemPrompt\s*:/);
	expect([...source.matchAll(/from "([^"]+)"/g)].map(([, from]) => from).filter((f) => f!.startsWith(".") && f !== "../host-context.ts")).toEqual([]);
});
