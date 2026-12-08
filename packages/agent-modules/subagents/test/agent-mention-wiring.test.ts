import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rootManager } from "./helpers/manager-probe.js";

vi.mock("../src/agent-runner.js", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));

import { getDefaultMaxTurns, resumeAgent, runAgent, setDefaultMaxTurns } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { runMentionClone } from "../src/mention-clone.js";
import {
	agentIdOf,
	type BootedExtension,
	bootExtension,
	ctx,
	execAgent,
	flush,
	makeRunResult,
	mockSession,
	textOf,
} from "./helpers/suite-a-fixtures.js";

let ext: BootedExtension | undefined;

beforeEach(() => {
	vi.mocked(runAgent).mockReset();
	vi.mocked(resumeAgent).mockReset();
	vi.mocked(runMentionClone).mockReset();
	vi.mocked(runMentionClone).mockResolvedValue({ spawned: true });
});

afterEach(async () => {
	await ext?.shutdown();
	ext = undefined;
});

const heldRun = (session: any) =>
	vi.mocked(runAgent).mockImplementation((_c: any, _t: any, _p: any, o: any) => new Promise(() => o.onSessionCreated?.(session)) as any);

const heldRuns = (...sessions: any[]) => {
	for (const s of sessions)
		vi.mocked(runAgent).mockImplementationOnce((_c: any, _t: any, _p: any, o: any) => new Promise(() => o.onSessionCreated?.(s)) as any);
};

const finishedRun = (session: any) =>
	vi.mocked(runAgent).mockResolvedValue(makeRunResult({ responseText: "first answer", session, failure: undefined }));

function boot(settings: Record<string, unknown> = {}, agentFiles?: Record<string, string>) {
	ext = bootExtension(subagentsExtension, { settings: { outputTranscript: false, ...settings }, agentFiles });
	return ext;
}
const bootDirect = (settings: Record<string, unknown> = {}, agentFiles?: Record<string, string>) =>
	boot({ agentMentions: "direct", ...settings }, agentFiles);

async function spawnBg(tools: Map<string, any>, subagent_type = "recon", extra: Record<string, unknown> = {}, id = "tc-spawn") {
	return agentIdOf(
		await execAgent(tools, { prompt: "go", description: "find flaky tests", subagent_type, run_in_background: true, ...extra }, { id }),
	);
}

const send = (lifecycle: Map<string, any>, text: string, opts: { source?: string; context?: any; images?: any } = {}) =>
	lifecycle.get("input")(
		{ type: "input", text, source: opts.source ?? "interactive", ...(opts.images ? { images: opts.images } : {}) },
		opts.context ?? ctx(),
	);

const execTool = (tools: Map<string, any>, name: string, params: Record<string, unknown>) =>
	tools.get(name).execute("tc", params, undefined, undefined, ctx());

async function bootRunning(settings?: Record<string, unknown>, type = "recon") {
	const b = boot(settings);
	const session = mockSession();
	heldRun(session);
	const id = await spawnBg(b.tools, type);
	await flush();
	return { ...b, session, id };
}

async function bootFinished(settings?: Record<string, unknown>, agentFiles?: Record<string, string>, type = "recon") {
	const b = boot(settings, agentFiles);
	const session = mockSession();
	finishedRun(session);
	const id = await spawnBg(b.tools, type);
	await flush();
	return { ...b, session, id };
}

describe("messaging a running agent", () => {
	it("steers it, announces it, and spends no main-model turn", async () => {
		const { pi, lifecycle, session } = await bootRunning();
		const uiCtx = ctx();
		expect(await send(lifecycle, "@recon also check the RPC path", { context: uiCtx })).toEqual({ action: "handled" });
		expect(session.steer).toHaveBeenCalledWith("also check the RPC path");
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Sent to @recon", "info");
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});

	it("un-consumes the result so the agent's reply is still relayed", async () => {
		const { lifecycle, id } = await bootRunning();
		const record = rootManager()!.getRecord(id)!;
		record.resultConsumed = true;
		await send(lifecycle, "@recon keep going");
		expect(record.resultConsumed).toBe(false);
	});

	it("addresses same-type siblings by their numbered handles", async () => {
		const { tools, lifecycle } = boot();
		const [first, second] = [mockSession(), mockSession()];
		heldRuns(first, second);
		await spawnBg(tools);
		await spawnBg(tools);
		await flush();

		await send(lifecycle, "@recon-2 you take the second half");
		expect(second.steer).toHaveBeenCalledWith("you take the second half");
		expect(first.steer).not.toHaveBeenCalled();
	});
});

describe("messaging a finished agent", () => {
	const mockResume = () => vi.mocked(resumeAgent).mockResolvedValue({ text: "second answer", failure: undefined } as any);

	async function resumeAndWait() {
		const b = await bootFinished();
		mockResume();
		vi.mocked(b.pi.sendMessage).mockClear();
		await send(b.lifecycle, "@recon anything else?");
		await new Promise((r) => setTimeout(r, 400));
		return b;
	}

	it("resumes it from its session in the background", async () => {
		const { lifecycle, session } = await bootFinished();
		mockResume();
		const uiCtx = ctx();
		expect(await send(lifecycle, "@recon anything else?", { context: uiCtx })).toEqual({ action: "handled" });
		expect(resumeAgent).toHaveBeenCalledWith(session, "anything else?", expect.anything());
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Resuming @recon", "info");
	});

	it("honours the agent's output_transcript: false when resuming", async () => {
		const { pi, lifecycle, id } = await bootFinished(
			{ outputTranscript: true },
			{ quiet: "---\ndescription: writes no transcript\noutput_transcript: false\n---\nbody" },
			"quiet",
		);
		mockResume();
		const record = pi.__manager?.getRecord?.(id) ?? rootManager()!.getRecord(id);
		expect(record.outputFile).toBeUndefined();
		await send(lifecycle, "@quiet anything else?");
		expect(record.outputFile).toBeUndefined();
	});

	it("does not attribute the new answer to the tool call that spawned it", async () => {
		const { pi } = await resumeAndWait();
		const [message] = vi.mocked(pi.sendMessage).mock.calls[0];
		const notifications = String(message.content).match(/<task-notification>[\s\S]*?<\/task-notification>/g)!;
		expect(notifications.find((t) => t.includes("first answer"))).toContain("<tool-use-id>tc-spawn</tool-use-id>");
		const second = notifications.find((t) => t.includes("second answer"));
		expect(second).toBeDefined();
		expect(second).not.toContain("<tool-use-id>");
	});

	it("relays the resumed answer through the ordinary completion notification", async () => {
		const { pi } = await resumeAndWait();
		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ customType: "subagent-notification", content: expect.stringContaining("second answer") }),
			expect.objectContaining({ triggerTurn: true }),
		);
	});
});

describe("stacking the suggestion provider on pi's", () => {
	const uiCtx = (mode: string) =>
		ctx({
			mode,
			hasUI: mode !== "print",
			ui: {
				setStatus: vi.fn(),
				setWidget: vi.fn(),
				notify: vi.fn(),
				onTerminalInput: vi.fn(() => vi.fn()),
				addAutocompleteProvider: vi.fn(),
			},
		});

	it("does not register a TUI autocomplete provider in headless mode", async () => {
		const { lifecycle } = boot();
		const [tui, rpc] = [uiCtx("tui"), uiCtx("rpc")];
		await lifecycle.get("session_start")({ type: "session_start" }, tui);
		await lifecycle.get("session_start")({ type: "session_start" }, rpc);
		expect(tui.ui.addAutocompleteProvider).not.toHaveBeenCalled();
		expect(rpc.ui.addAutocompleteProvider).not.toHaveBeenCalled();
	});
});

describe("resolving which agent a handle means", () => {
	it.each<[string, (id: string) => string, string]>([
		["matches the handle case-insensitively", () => "@RECON shout", "shout"],
		["accepts the raw agent id as fallback", (id) => `@${id} by id`, "by id"],
	])("%s", async (_title, toInput, expected) => {
		const { lifecycle, session, id } = await bootRunning();
		expect(await send(lifecycle, toInput(id))).toEqual({ action: "handled" });
		expect(session.steer).toHaveBeenCalledWith(expected);
	});

	it("queues the message for an agent still waiting on a concurrency slot", async () => {
		const { tools, lifecycle } = await bootRunning({ maxConcurrent: 1 });
		const queuedId = await spawnBg(tools);
		await flush();
		const queued = rootManager()!.getRecord(queuedId)!;
		expect(queued.status).toBe("queued");
		expect(await send(lifecycle, "@recon-2 wait for me")).toEqual({ action: "handled" });
		expect(queued.pendingSteers).toEqual(["wait for me"]);
	});

	it("never reaches into a nested child, and starts a top-level agent instead", async () => {
		const { tools, lifecycle } = bootDirect();
		const child = mockSession();
		heldRun(child);
		const id = await spawnBg(tools);
		await flush();
		rootManager()!.getRecord(id)!.parentAgentId = "some-parent";
		vi.mocked(runAgent).mockClear();

		expect(await send(lifecycle, "@recon reach into a child")).toEqual({ action: "handled" });
		expect(child.steer).not.toHaveBeenCalled();
		expect(runAgent).toHaveBeenCalledWith(expect.anything(), "recon", "reach into a child", expect.anything());
	});

	it("starts a fresh agent once the old record has been evicted", async () => {
		const { tools, lifecycle } = bootDirect();
		finishedRun(mockSession());
		const id = await spawnBg(tools);
		await flush();
		rootManager()!.getRecord(id)!.resultConsumed = true;
		await lifecycle.get("session_before_switch")();
		expect(rootManager()!.getRecord(id)).toBeUndefined();

		vi.mocked(resumeAgent).mockClear();
		vi.mocked(runAgent).mockClear();
		heldRun(mockSession());
		await send(lifecycle, "@recon start over");
		expect(resumeAgent).not.toHaveBeenCalled();
		expect(runAgent).toHaveBeenCalledWith(expect.anything(), "recon", "start over", expect.anything());
	});
});

describe("mentioning an agent that has never run", () => {
	async function directStart(text = "@recon go", uiCtx = ctx()) {
		const b = bootDirect();
		const session = mockSession();
		heldRun(session);
		const result = await send(b.lifecycle, text, { context: uiCtx });
		return { ...b, session, uiCtx, result, opts: vi.mocked(runAgent).mock.calls[0]?.[3] as any };
	}

	it("starts one, using the message as its prompt", async () => {
		const { result, uiCtx } = await directStart("@recon find every retry marker");
		expect(result).toEqual({ action: "handled" });
		expect(runAgent).toHaveBeenCalledWith(expect.anything(), "recon", "find every retry marker", expect.anything());
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Started @recon", "info");
	});

	it("leaves model, thinking and max turns to the agent's own config", async () => {
		const { opts } = await directStart();
		expect(opts.model).toBeUndefined();
		expect(opts.thinkingLevel).toBeUndefined();
		expect(opts.maxTurns).toBeUndefined();
	});

	it("shows the turn limit it will actually be held to (#181)", async () => {
		const prevMax = getDefaultMaxTurns();
		try {
			const { lifecycle } = bootDirect({ defaultMaxTurns: 9 });
			heldRun(mockSession());
			let factory: any;
			const uiCtx = ctx({
				hasUI: true,
				ui: {
					setStatus: vi.fn(),
					notify: vi.fn(),
					addAutocompleteProvider: vi.fn(),
					onTerminalInput: vi.fn(() => vi.fn()),
					getEditorText: vi.fn(() => ""),
					custom: vi.fn(),
					setWidget: vi.fn((key: string, content: any) => {
						if (key === "agents" && content) factory = content;
					}),
				},
			});
			await lifecycle.get("session_start")({}, uiCtx);
			await send(lifecycle, "@recon go", { context: uiCtx });
			await flush();

			const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
			expect(
				factory({ terminal: { columns: 200 }, requestRender: vi.fn() }, theme)
					.render()
					.join("\n"),
			).toContain("≤9");
		} finally {
			setDefaultMaxTurns(prevMax);
		}
	});

	it("tracks its tool activity, so the widget shows what it is doing (#181)", async () => {
		const { opts } = await directStart();
		expect(opts.onToolActivity).toBeTypeOf("function");
		expect(opts.onTurnEnd).toBeTypeOf("function");
		expect(opts.onSessionCreated).toBeTypeOf("function");
	});

	it("runs it in the background so the prompt is not blocked", async () => {
		const { opts } = await directStart();
		expect(rootManager()!.getRecord(opts.agentId!)!).toMatchObject({ isBackground: true, description: "go" });
	});

	it("messages the running agent rather than starting a second one", async () => {
		const { lifecycle, session } = await directStart("@recon first task");
		await flush();
		vi.mocked(runAgent).mockClear();
		await send(lifecycle, "@recon actually do this instead");
		expect(runAgent).not.toHaveBeenCalled();
		expect(session.steer).toHaveBeenCalledWith("actually do this instead");
	});

	it("reports a failed start instead of silently doing nothing", async () => {
		const { lifecycle } = bootDirect();
		vi.mocked(runAgent).mockImplementation(() => {
			throw new Error("worktree unavailable");
		});
		const uiCtx = ctx();
		expect(await send(lifecycle, "@recon go", { context: uiCtx })).toEqual({ action: "handled" });
		expect(uiCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Could not start @recon"), "error");
	});
});

describe("an agent file's inherit_context on a mention start (#300)", () => {
	const memo = { memo: "---\ndescription: summarizes the session\ninherit_context: true\n---\nbody" };

	it.each<[string, () => Map<string, any>]>([
		["direct-mode start", () => bootDirect({}, memo).lifecycle],
		[
			"clone fallback",
			() => {
				vi.mocked(runMentionClone).mockResolvedValue({ spawned: false, error: "no session file" });
				return boot({}, memo).lifecycle;
			},
		],
		[
			"hot-reloaded agent file",
			() => {
				const { lifecycle } = bootDirect({}, { memo: "---\ndescription: summarizes the session\n---\nbody" });
				writeFileSync(join(process.cwd(), ".pi", "agents", "memo.md"), memo.memo);
				return lifecycle;
			},
		],
	])("hands the conversation to %s", async (_label, setup) => {
		const lifecycle = setup();
		heldRun(mockSession());
		await send(lifecycle, "@memo summarize what we did");
		await flush();
		expect(runAgent).toHaveBeenCalledWith(
			expect.anything(),
			"memo",
			"summarize what we did",
			expect.objectContaining({ inheritContext: true }),
		);
	});

	it("forces nothing for an agent whose file does not ask", async () => {
		const { lifecycle } = bootDirect();
		heldRun(mockSession());
		await send(lifecycle, "@recon go");
		expect((vi.mocked(runAgent).mock.calls[0][3] as any).inheritContext).toBeUndefined();
	});
});

describe("letting a clone of the conversation start the agent", () => {
	const cloneReturns = (result: { spawned: boolean; error?: string }) => vi.mocked(runMentionClone).mockResolvedValue(result);

	it("claims the turn, so nothing about the mention reaches the chat", async () => {
		const { pi, lifecycle } = boot();
		cloneReturns({ spawned: true });
		expect(await send(lifecycle, "@recon find the flaky test")).toEqual({ action: "handled" });
		await flush();
		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(runAgent).not.toHaveBeenCalled();
	});

	it("hands the clone the resolved type, the message and the real Agent tool", async () => {
		const { tools, lifecycle } = boot();
		cloneReturns({ spawned: true });
		await send(lifecycle, "@worker sketch the migration");
		await flush();
		expect(runMentionClone).toHaveBeenCalledWith(
			expect.objectContaining({ type: "worker", message: "sketch the migration", agentTool: tools.get("Agent") }),
		);
	});

	it("does not block the prompt on the clone's turn", async () => {
		const { lifecycle } = boot();
		let release: (() => void) | undefined;
		vi.mocked(runMentionClone).mockReturnValue(new Promise((resolve) => (release = () => resolve({ spawned: true }))));
		expect(await send(lifecycle, "@recon find the flaky test")).toEqual({ action: "handled" });
		release?.();
	});

	it("says the agent is being prompted, not started — nothing runs yet", async () => {
		const { lifecycle } = boot();
		cloneReturns({ spawned: true });
		const uiCtx = ctx();
		await send(lifecycle, "@recon find the flaky test", { context: uiCtx });
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Prompting @recon…", "info");
	});

	it("starts the agent directly when the clone cannot", async () => {
		const { lifecycle } = boot();
		heldRun(mockSession());
		cloneReturns({ spawned: false, error: "no session file" });
		const uiCtx = ctx();
		await send(lifecycle, "@recon find the flaky test", { context: uiCtx });
		await flush();
		expect(runAgent).toHaveBeenCalled();
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Started @recon directly — no session file", "warning");
	});

	it("reports a fallback that also fails rather than going quiet", async () => {
		const { lifecycle } = boot();
		vi.mocked(runAgent).mockImplementation(() => {
			throw new Error("worktree unavailable");
		});
		cloneReturns({ spawned: false, error: "no session file" });
		const uiCtx = ctx();
		await send(lifecycle, "@recon find the flaky test", { context: uiCtx });
		await flush();
		expect(uiCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Could not start @recon"), "error");
	});

	it("still steers a running agent directly, without cloning anything", async () => {
		const { lifecycle, session } = await bootRunning();
		expect(await send(lifecycle, "@recon also check the RPC path")).toEqual({ action: "handled" });
		expect(session.steer).toHaveBeenCalledWith("also check the RPC path");
		expect(runMentionClone).not.toHaveBeenCalled();
	});

	it("still resumes a finished agent directly, without cloning anything", async () => {
		const { lifecycle, session } = await bootFinished();
		vi.mocked(resumeAgent).mockResolvedValue({ text: "second answer", failure: undefined } as any);
		expect(await send(lifecycle, "@recon anything else?")).toEqual({ action: "handled" });
		expect(resumeAgent).toHaveBeenCalledWith(session, "anything else?", expect.anything());
		expect(runMentionClone).not.toHaveBeenCalled();
	});

	it.each<[string, string, Record<string, unknown>]>([
		["handle names no agent", "@nosuchagent hello", {}],
		["mentions are off", "@recon find the flaky test", { agentMentions: "off" }],
	])("does not clone when %s", async (_label, text, settings) => {
		const { lifecycle } = boot(settings);
		expect(await send(lifecycle, text)).toEqual({ action: "continue" });
		expect(runMentionClone).not.toHaveBeenCalled();
	});

	it("works headlessly, where the visible-turn version never could", async () => {
		const { lifecycle } = boot();
		cloneReturns({ spawned: true });
		expect(await send(lifecycle, "@recon find the flaky test", { context: ctx({ mode: "print" }) })).toEqual({ action: "handled" });
		await flush();
		expect(runMentionClone).toHaveBeenCalled();
	});

	it("leaves a running agent alone headlessly rather than starting a rival", async () => {
		const { lifecycle, session } = await bootRunning();
		expect(await send(lifecycle, "@recon also check the RPC path", { context: ctx({ mode: "print" }) })).toEqual({ action: "continue" });
		expect(session.steer).not.toHaveBeenCalled();
		expect(runMentionClone).not.toHaveBeenCalled();
	});

	it("starts the agent here instead when the mode is direct", async () => {
		const { lifecycle } = bootDirect();
		heldRun(mockSession());
		expect(await send(lifecycle, "@recon find the flaky test")).toEqual({ action: "handled" });
		expect(runAgent).toHaveBeenCalled();
		expect(runMentionClone).not.toHaveBeenCalled();
	});
});

describe("input that is not a mention", () => {
	it("passes an unknown handle to the main model rather than eating it", async () => {
		expect(await send(boot().lifecycle, "@nosuchagent hello")).toEqual({ action: "continue" });
	});

	it.each<[string, string, { source?: string; mode?: string; settings?: Record<string, unknown> }]>([
		["passes a bare handle to the main model", "@recon", {}],
		["leaves a leading file attachment alone", "@src/index.ts summarize this", {}],
		["ignores input the extension layer submitted", "@recon relayed text", { source: "extension" }],
		["leaves an RPC-driven prompt to the main model", "@recon also check this", { source: "rpc", mode: "rpc" }],
		["falls through entirely when mentions are disabled", "@recon do this", { settings: { agentMentions: false } }],
	])("%s", async (_title, text, opts) => {
		const { lifecycle, session } = await bootRunning(opts.settings);
		expect(await send(lifecycle, text, { source: opts.source, context: opts.mode ? ctx({ mode: opts.mode }) : undefined })).toEqual({
			action: "continue",
		});
		expect(session.steer).not.toHaveBeenCalled();
	});

	it.each<[string, () => Map<string, any>, { context?: any }]>([
		["leaves a headless prompt to the main model", () => bootDirect().lifecycle, { context: ctx({ mode: "print" }) }],
		["disabled also blocks starting an agent", () => boot({ agentMentions: false }).lifecycle, {}],
	])("%s", async (_title, setup, opts) => {
		const lifecycle = setup();
		heldRun(mockSession());
		expect(await send(lifecycle, "@recon go", opts)).toEqual({ action: "continue" });
		expect(runAgent).not.toHaveBeenCalled();
	});

	it("disabled also blocks resuming a finished agent", async () => {
		const { lifecycle } = await bootFinished({ agentMentions: false });
		vi.mocked(resumeAgent).mockClear();
		expect(await send(lifecycle, "@recon anything else?")).toEqual({ action: "continue" });
		expect(resumeAgent).not.toHaveBeenCalled();
	});
});

describe("@main — the escape hatch", () => {
	const images = [{ type: "image", data: "x" }] as any;

	it.each<[string, string, { images?: any }, unknown]>([
		["strips prefix to main model", "@main @recon is not a mention", {}, { action: "transform", text: "@recon is not a mention" }],
		["carries attachments through", "@main look at this", { images }, { action: "transform", text: "look at this", images }],
		["leaves bare @main untouched", "@main", {}, { action: "continue" }],
	])("%s", async (_title, text, opts, expected) => {
		expect(await send(boot().lifecycle, text, opts)).toEqual(expected);
	});

	it("never starts an agent, even when a type would slug to main", async () => {
		const { pi, lifecycle } = boot();
		expect(await send(lifecycle, "@main do the thing")).toMatchObject({ action: "transform" });
		expect(runAgent).not.toHaveBeenCalled();
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});
});

describe("@agent-<type> — Claude Code's manual spelling", () => {
	it("starts the agent the unprefixed handle would have", async () => {
		const { lifecycle } = bootDirect();
		finishedRun(mockSession());
		expect(await send(lifecycle, "@agent-recon find the flaky test")).toEqual({ action: "handled" });
		await flush();
		expect(runAgent).toHaveBeenCalledWith(expect.anything(), "recon", "find the flaky test", expect.anything());
	});

	it("reaches a running agent, not a second copy of it", async () => {
		const { lifecycle, session } = await bootRunning();
		await send(lifecycle, "@agent-recon also check the RPC path");
		expect(session.steer).toHaveBeenCalledWith("also check the RPC path");
	});

	it("prefers an agent literally named agent-<x> over the unwrapped spelling", async () => {
		const { tools, lifecycle } = boot();
		const [plain, literal] = [mockSession(), mockSession()];
		heldRuns(plain, literal);
		await spawnBg(tools);
		await spawnBg(tools, "worker", { description: "named", name: "agent-recon" }, "tc-named");
		await flush();

		await send(lifecycle, "@agent-recon over here");
		expect(literal.steer).toHaveBeenCalledWith("over here");
		expect(plain.steer).not.toHaveBeenCalled();
	});

	it("still falls through when nothing answers either spelling", async () => {
		expect(await send(boot().lifecycle, "@agent-nosuchtype hello")).toEqual({ action: "continue" });
	});
});

describe("resuming an evicted agent by name", () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "Date"] }));
	afterEach(() => vi.useRealTimers());

	const SCOUT = "---\ndescription: scouts\n---\nbody";
	const SCOUT_OFF = "---\ndescription: scouts\nenabled: false\n---\nbody";
	const sessionPath = () => join(process.cwd(), "recon-session.jsonl");
	const resumedRecord = () => rootManager()!.getRecord((vi.mocked(runAgent).mock.calls[0][3] as any).agentId)!;
	const expectResumed = (type: string, prompt: string, last = false) =>
		expect(runAgent)[last ? "toHaveBeenLastCalledWith" : "toHaveBeenCalledWith"](
			expect.anything(),
			type,
			prompt,
			expect.objectContaining({ resumeSessionFile: sessionPath() }),
		);

	async function evict(id: string) {
		const manager = rootManager()!;
		const record = manager.getRecord(id)!;
		record.sessionFile = sessionPath();
		writeFileSync(record.sessionFile, "");
		record.completedAt = Date.now() - 11 * 60_000;
		await vi.advanceTimersByTimeAsync(60_000);
		return manager;
	}

	async function bootEvicted(
		opts: {
			settings?: Record<string, unknown>;
			agentFiles?: Record<string, string>;
			type?: string;
			spawnExtra?: Record<string, unknown>;
			beforeEvict?: (id: string) => void;
		} = {},
	) {
		const b = boot(opts.settings, opts.agentFiles);
		finishedRun(mockSession());
		const id = await spawnBg(b.tools, opts.type ?? "recon", opts.spawnExtra);
		await flush();
		opts.beforeEvict?.(id);
		const manager = await evict(id);
		await flush();
		vi.mocked(runAgent).mockClear();
		return { ...b, id, manager };
	}

	it("reopens the conversation instead of starting a fresh agent", async () => {
		const { lifecycle, id, manager } = await bootEvicted();
		expect(manager.getRecord(id)).toBeUndefined();
		const uiCtx = ctx();
		expect(await send(lifecycle, "@recon anything else?", { context: uiCtx })).toEqual({ action: "handled" });
		await flush();
		expectResumed("recon", "anything else?");
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Resuming @recon", "info");
	});

	const namedAudit = { prompt: "audit", description: "audit the auth flow", name: "auth-audit" };
	it.each<[string, Record<string, unknown> | undefined, string, Record<string, unknown>]>([
		["hands handle back instead of numbering", undefined, "@recon anything else?", { handle: "recon" }],
		["gives named agent its alias back", namedAudit, "@auth-audit anything else?", { handle: "recon", alias: "auth-audit" }],
		["keeps original description", undefined, "@recon anything else?", { description: "find flaky tests" }],
	])("%s", async (_title, spawnExtra, input, expected) => {
		const { lifecycle } = await bootEvicted({ spawnExtra });
		heldRun(mockSession());
		await send(lifecycle, input);
		await flush();
		expect(resumedRecord()).toMatchObject(expected);
	});

	it("stops resolving to the tombstone once the resume has taken the name", async () => {
		const { lifecycle } = await bootEvicted();
		const resumed = mockSession();
		heldRun(resumed);
		await send(lifecycle, "@recon anything else?");
		await flush();
		const uiCtx = ctx();
		await send(lifecycle, "@recon and one more thing", { context: uiCtx });

		expect(resumed.steer).toHaveBeenCalledWith("and one more thing");
		expect(runAgent).toHaveBeenCalledTimes(1);
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Sent to @recon", "info");
	});

	const setGoneWorktree = (id: string) => {
		const r = rootManager()!.getRecord(id)!;
		r.worktree = { path: "/gone", branch: "pi-agent-x", baseSha: "abc", workPath: "/gone" };
		r.worktreeResult = { hasChanges: true, branch: "pi-agent-x" };
	};

	it.each<[string, Parameters<typeof bootEvicted>[0], () => void, string, string]>([
		[
			"disabled substitute",
			{ agentFiles: { scout: SCOUT }, type: "scout" },
			() => writeFileSync(join(process.cwd(), ".pi", "agents", "scout.md"), SCOUT_OFF),
			"@scout anything else?",
			"Could not resume @scout — the scout agent is no longer available.",
		],
		["missing session", {}, () => unlinkSync(sessionPath()), "@recon anything else?", "Could not resume @recon — its session is gone."],
		[
			"missing worktree",
			{ beforeEvict: setGoneWorktree },
			() => {},
			"@recon anything else?",
			"Could not resume @recon — its worktree no longer exists.",
		],
	])("refuses to resume on %s", async (_title, bootOpts, afterEvict, input, warning) => {
		const { lifecycle } = await bootEvicted(bootOpts);
		afterEvict();
		const uiCtx = ctx();
		expect(await send(lifecycle, input, { context: uiCtx })).toEqual({ action: "handled" });
		expect(runAgent).not.toHaveBeenCalled();
		expect(uiCtx.ui.notify).toHaveBeenCalledWith(warning, "warning");
	});

	it("resumes again once the agent is re-enabled", async () => {
		const { lifecycle } = await bootEvicted({ agentFiles: { scout: SCOUT }, type: "scout" });
		const file = join(process.cwd(), ".pi", "agents", "scout.md");
		writeFileSync(file, SCOUT_OFF);
		await send(lifecycle, "@scout hi");

		writeFileSync(file, SCOUT);
		vi.mocked(runAgent).mockClear();
		heldRun(mockSession());
		const uiCtx = ctx();
		await send(lifecycle, "@scout hi again", { context: uiCtx });
		await flush();
		expectResumed("scout", "hi again");
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Resuming @scout", "info");
	});

	it("keeps the agent resolvable when the resume itself fails", async () => {
		const { lifecycle } = await bootEvicted();
		vi.mocked(runAgent).mockImplementationOnce(() => {
			throw new Error("Unknown agent type");
		});
		const uiCtx = ctx();
		await send(lifecycle, "@recon anything else?", { context: uiCtx });
		expect(uiCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Could not resume @recon"), "warning");

		heldRun(mockSession());
		await send(lifecycle, "@recon try again");
		await flush();
		expectResumed("recon", "try again", true);
	});

	it("does not let the tools steer or read an agent that is gone", async () => {
		const { tools } = await bootEvicted();
		expect(textOf(await execTool(tools, "steer_subagent", { agent_id: "recon", message: "hi" }))).toContain("Agent not found");
		expect(textOf(await execTool(tools, "get_subagent_result", { agent_id: "recon" }))).toContain("Agent not found");
	});

	it("forgets an unopenable session so the next mention starts fresh", async () => {
		const { lifecycle } = await bootEvicted({ settings: { agentMentions: "direct" } });
		unlinkSync(sessionPath());
		await send(lifecycle, "@recon anything else?");
		vi.mocked(runAgent).mockClear();
		heldRun(mockSession());

		const uiCtx = ctx();
		await send(lifecycle, "@recon start over", { context: uiCtx });
		await flush();
		expect(runAgent).toHaveBeenCalledWith(
			expect.anything(),
			"recon",
			"start over",
			expect.not.objectContaining({ resumeSessionFile: expect.anything() }),
		);
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Started @recon", "info");
	});
});

describe("handles as tool arguments", () => {
	it("steers by handle, not just by raw id", async () => {
		const { tools, session } = await bootRunning();
		const r = await execTool(tools, "steer_subagent", { agent_id: "recon", message: "look at the RPC path" });
		expect(session.steer).toHaveBeenCalledWith("look at the RPC path");
		expect(textOf(r)).not.toContain("Agent not found");
	});

	it("steers by the name the model gave the agent", async () => {
		const { tools } = boot();
		const session = mockSession();
		heldRun(session);
		await spawnBg(tools, "recon", { description: "audit", name: "auth-audit" }, "tc-named");
		await flush();
		await execTool(tools, "steer_subagent", { agent_id: "auth-audit", message: "keep going" });
		expect(session.steer).toHaveBeenCalledWith("keep going");
	});

	it("reads a result by handle", async () => {
		const { tools } = await bootFinished();
		expect(textOf(await execTool(tools, "get_subagent_result", { agent_id: "recon" }))).toContain("first answer");
	});

	it("still reports an unknown reference as not found", async () => {
		expect(textOf(await execTool(boot().tools, "steer_subagent", { agent_id: "nosuchagent", message: "hi" }))).toContain("Agent not found");
	});
});
