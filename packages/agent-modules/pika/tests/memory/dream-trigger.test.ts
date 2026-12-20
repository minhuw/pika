import { describe, expect, it, vi } from "vitest";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DREAM_TOOLS } from "../../memory/dream/tools.ts";
import { advance, dream, emitInput, expectHas, fakeTimers, fauxAssistantMessage, MINUTE, PROJECT, PROJECT_SCOPE, until, useDreamEnv } from "./support/dream.ts";

const INDEX = "# Project memory: my-project\n## project\n- Pitfall — run npm ci first [bbbbbbbbbbbb]\n";
const env = useDreamEnv({ index: INDEX, spawner: true });

describe("the idle trigger", () => {
	it("asks for one auto lease after dreamIdleMinutes idle and starts a dream, then waits for the next agent_settled", async () => {
		const h = await env.start(); fakeTimers(); await h.run("one");
		await advance(20 * MINUTE - 1_000); expect(env.leases()).toEqual([]);
		await vi.advanceTimersByTimeAsync(1_000); await until(() => env.spawner.children[0]?.prompts.length === 1, "the dream's kickoff");
		expect([env.leases()[0]!.body, env.ui.status()]).toEqual([{ scopeKey: PROJECT_SCOPE.key, projectName: PROJECT, sessionId: h.session.sessionId, mode: "auto" }, "dreaming…"]);
		expectHas(env.spawner.children[0]!.prompts[0], ['s-past-1 "Fix the flaky upload test": entries seq 3..41', INDEX.trim(), /1\. Orient[\s\S]*2\. Gather[\s\S]*recall_read[\s\S]*3\. Verify and consolidate[\s\S]*4\. Prune/, "Budget: 40 turns, 300,000 budget tokens, 10 minutes"]);
		expect([await env.finish(env.spawner.children[0]!), env.ui.status(), env.lastMsg]).toEqual([["completed"], undefined, "pika memory: the dream finished: 0 batches committed, 0 notes changed."]);
		await advance(60 * MINUTE); expect(env.leases()).toHaveLength(1);
		await h.run("two"); await vi.advanceTimersByTimeAsync(20 * MINUTE); await env.waitLease(2);
	});
	it("honours dreamIdleMinutes", async () => {
		env.workspace.enable({ pika: env.pika, config: { memory: { dreamIdleMinutes: 2 } } });
		const h = await env.start(); fakeTimers(); await h.run("one"); await vi.advanceTimersByTimeAsync(2 * MINUTE); await env.waitLease();
	});
	it("ends quietly on dream_not_due and does not ask again until the next agent_settled", async () => {
		env.serve({ lease: { status: 409, body: { error: "dream_not_due", details: { reason: "cooldown", retryAt: "2026-11-08T14:00:00Z" } } } });
		const h = await env.start(); fakeTimers(); await h.run("one"); await vi.advanceTimersByTimeAsync(20 * MINUTE); await env.waitLease();
		await advance(120 * MINUTE); expect([env.leases().length, env.spawner.children, env.ui.notes, env.ui.status()]).toEqual([1, [], [], undefined]);
	});
	it("does not fire while a dialog is open, and waits again once it closes", async () => {
		const h = await env.start(); fakeTimers(); await h.run("one");
		await h.session.extensionRunner.emit({ type: "ui_prompt_start", reason: "ui_prompt", kind: "select", title: "pick" });
		await advance(40 * MINUTE); expect(env.leases()).toEqual([]);
		await h.session.extensionRunner.emit({ type: "ui_prompt_end", reason: "ui_prompt", kind: "select", title: "pick" });
		await vi.advanceTimersByTimeAsync(20 * MINUTE); await env.waitLease();
	});
	it.each([
		["autoDream is false", async () => { env.workspace.enable({ pika: env.pika, config: { memory: { autoDream: false } } }); }, false],
		["pika is disconnected", () => { env.workspace.disableDaemon(); }, false],
		["the session is excluded", () => { env.workspace.enable({ pika: env.pika, config: { exclude: [env.workspace.cwd] } }); }, false],
		["messages are pending", (h: Awaited<ReturnType<typeof env.start>>) => { Object.defineProperty(h.session, "pendingMessageCount", { configurable: true, get: () => 1 }); }, true],
		["cancelled by input", async (h: Awaited<ReturnType<typeof env.start>>) => { await vi.advanceTimersByTimeAsync(10 * MINUTE); await emitInput(h); }, true],
	])("does not fire when %s", async (label, act, afterRun) => {
		const h = await env.start();
		if (!afterRun) await act(h);
		fakeTimers(); await h.run("one");
		if (afterRun) await act(h);
		try { await advance(60 * MINUTE); expect([env.leases(), env.spawner.children]).toEqual([[], []]); }
		finally { if (label === "messages are pending") delete (h.session as unknown as Record<string, unknown>).pendingMessageCount; }
	});
	it("never fires in a session with a session link, in a child bound without a mode, or in print mode", async () => {
		const linked = SessionManager.create(env.workspace.cwd, env.workspace.sessionDir);
		linked.appendCustomEntry("pi-extensions.session-link", { kind: "subagent", agentType: "memory-dream", parentSessionId: "parent" });
		const sessions = [await env.start({ sessionManager: linked }), await env.start({ bindAsChild: true }), await env.start({ mode: "print" })];
		fakeTimers(); for (const h of sessions) await h.run("one"); await advance(60 * MINUTE);
		expect(env.leases()).toEqual([]);
	});
});

describe("/memory", () => {
	it("dream requests a manual lease and starts a dream; status shows it; stop stops it", async () => {
		const h = await env.start(); await env.cmd("dream", h);
		expect([env.leases().map((r) => (r.body as { mode: string }).mode), env.lastMsg]).toEqual([["manual"], `pika memory: dreaming over 1 session of ${PROJECT} on memory-test/test.`]);
		await until(() => env.spawner.children[0]?.prompts.length === 1, "the kickoff");
		expect(env.spawner.spawns[0]).toMatchObject({ model: { id: "test" }, parentSessionId: h.session.sessionId });
		await env.cmd("status", h);
		expectHas(env.lastMsg, [
			"Dreams: automatic dreams on (memory.autoDream), after 20 idle minutes (memory.dreamIdleMinutes).",
			"Dream model: memory.dreamModel is not set; dreams use this session's model, memory-test/test.",
			/Dreaming of my-project \(manual\) since .*: 1 session, 0 of 43 turns, 0 of 300000 budget tokens, 0 changes staged\./,
			"Caps: stop past 43 turns, 300000 budget tokens (cache reads count a tenth), or 10 minutes; wrap up at 40 turns, 70% of the tokens or time, or a context past 120000 tokens.",
		]);
		await env.cmd("stop", h);
		expect([await env.released(), env.spawner.children[0]!.aborts > 0, env.ui.status(), env.lastMsg])
			.toEqual([["aborted"], true, undefined, "pika memory: the dream stopped, stopped with /memory stop: 0 batches committed, 0 notes changed."]);
		await env.cmd("status", h); expect(env.lastMsg).toMatch(/Last dream of my-project \(manual\): aborted at .*, stopped with \/memory stop\./);
		await env.cmd("stop", h); expect(env.lastMsg).toBe("pika memory: no dream is running.");
	});
	it("uses memory.dreamModel when it is found, and says when it is not", async () => {
		env.workspace.enable({ pika: env.pika, config: { memory: { dreamModel: "memory-test/test", autoDream: false, dreamIdleMinutes: 5 } } });
		const h = await env.start(); await env.cmd("status", h);
		expectHas(env.lastMsg, ["Dreams: automatic dreams off (memory.autoDream), after 5 idle minutes", "Dream model: memory-test/test (memory.dreamModel)."]);
		env.workspace.enable({ pika: env.pika, config: { memory: { dreamModel: "nowhere/none" } } });
		await env.cmd("status", h); expect(env.lastMsg).toContain("Dream model: memory.dreamModel nowhere/none was not found; dreams use this session's model, memory-test/test.");
		await env.cmd("dream", h); await until(() => env.spawner.spawns.length === 1, "the spawn");
		expect(`${env.spawner.spawns[0]!.model.provider}/${env.spawner.spawns[0]!.model.id}`).toBe("memory-test/test");
	});
	it("dream says why no dream starts", async () => {
		const h = await env.start();
		env.serve({ lease: { status: 409, body: { error: "dream_busy", details: { expiresAt: "2026-11-08T10:15:00Z" } } } });
		await env.cmd("dream", h); expect(env.lastNote).toEqual({ message: "pika memory: no dream: another dream holds this project's lease until 2026-11-08T10:15:00Z.", type: "warning" });
		env.workspace.disableDaemon();
		await env.cmd("dream", h); expect(env.lastMsg).toBe("pika memory: no dream: pika is not connected to a server.");
		await env.cmd("status", h); expect(env.lastMsg).toContain("This session cannot dream: pika is not connected to a server.");
		process.env.PIKA_DISABLED = "1";
		try { await env.cmd("dream", h); expect(env.lastMsg).toBe("pika memory: no dream: pika is disabled: PIKA_DISABLED=1 is set."); }
		finally { delete process.env.PIKA_DISABLED; }
		expect(env.spawner.children).toEqual([]);
	});
	it("rejects unknown subcommands", async () => {
		await env.cmd("nap", await env.start());
		expect(env.lastNote).toEqual({ message: "Usage: /memory [status|dream|stop|log]", type: "error" });
	});
});

describe("preemption", () => {
	it.each([
		["user input", async (h: Awaited<ReturnType<typeof env.start>>) => { await h.run("hello"); }, 1_500, "the user sent a message", (c: Awaited<ReturnType<typeof dream>>) => expect(c.aborts).toBeGreaterThan(0)],
		["shutting the session down", async (h: Awaited<ReturnType<typeof env.start>>) => { await h.shutdown(); }, 2_500, "the session ended", (c: Awaited<ReturnType<typeof dream>>) => expect(c.shutdowns).toBe(1)],
	])("%s aborts the dream and releases it as aborted without waiting for the server", async (_label, act, maxMs, reason, checkChild) => {
		const h = await env.start(); const child = await dream(env, { session: h });
		env.serve({ release: { delayMs: 3_000, body: {} } });
		const started = Date.now(); await act(h);
		expect(Date.now() - started).toBeLessThan(maxMs);
		expect([await env.released(), env.ui.status()]).toEqual([["aborted"], undefined]);
		expect(env.dream()).toMatchObject({ ended: true, outcome: "aborted", reason });
		checkChild(child);
	});
	it("a run started by an extension aborts the dream at before_agent_start", async () => {
		let api!: ExtensionAPI; const h = await env.start({ extensions: [(pi) => { api = pi; }] });
		await dream(env, { session: h }); h.faux.appendResponses([fauxAssistantMessage("ok")]);
		api.sendUserMessage("from an extension"); await env.released();
		expect(env.dream()).toMatchObject({ outcome: "aborted", reason: "the session started a run" });
		await until(() => h.faux.getPendingResponseCount() === 0 && h.session.isIdle, "the extension's run");
	});
});

it("top-level sessions have /memory but none of the dream tools", async () => {
	const names = (await env.start()).session.getAllTools().map((t) => t.name);
	expect(names).toEqual(expect.arrayContaining(["memory_read", "memory_save", "memory_forget"]));
	for (const name of DREAM_TOOLS) expect(names).not.toContain(name);
});
