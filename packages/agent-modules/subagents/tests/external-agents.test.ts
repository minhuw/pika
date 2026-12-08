import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../src/agent-manager.js";
import * as ext from "../src/external-agents.js";
import { AgentWidget, type UICtx } from "../src/ui/agent-widget.js";

const theme = { fg: (c: string, s: string) => `<${c}>${s}</${c}>`, bold: (s: string) => `*${s}*` };
const plain = (row: string) => row.replace(/\u001b\[[0-9;]*m/g, "").replace(/<\/?[a-zA-Z]+>|\*/g, "");

function fakeSession(messages: unknown[] = []) {
	const listeners = new Set<(event: any) => void>();
	const stats = () => ({ tokens: { input: 0, output: 0, cacheWrite: 0 }, contextUsage: { percent: 42 } });
	const subscribe = (l: (e: any) => void) => (listeners.add(l), () => listeners.delete(l));
	const emit = (...evs: object[]) => evs.forEach((ev) => [...listeners].forEach((l) => l(ev)));
	return { listeners, messages, model: { id: "gpt-x" }, thinkingLevel: "high", subscribe, emit, getSessionStats: stats };
}
type FakeSession = ReturnType<typeof fakeSession>;

const b1 = { id: "herder:run-1:impl-0:1@100", source: "herder", ownerSessionId: "session-a", group: "Herder run-1 · launch 2" };
const b2 = { name: "T1 · implement", role: "worker", description: "Implement the parser.", model: "gpt-x", thinking: "high" };
const BASE = { ...b1, ...b2, status: "running" };
const agent = (over: Omit<Partial<ext.ExternalAgent>, "session"> & { session?: FakeSession } = {}) =>
	({ ...BASE, startedAt: Date.now() - 65_000, ...over }) as ext.ExternalAgent;

function widget(views: () => ReturnType<ext.ExternalAgentTracker["list"]>, mode: "all" | "off" = "all") {
	let factory: ((tui: any, theme: any) => { render(): string[] }) | undefined;
	const ui: UICtx = { setStatus: vi.fn(), setWidget: (_k, c) => void (factory = c as any) };
	const mgr = { listAgents: () => [] } as unknown as AgentManager;
	const w = new AgentWidget(
		mgr,
		new Map(),
		() => mode,
		() => false,
		() => true,
		views,
	);
	w.setUICtx(ui);
	const tui = { terminal: { columns: 400 }, requestRender() {} };
	const render = () => (w.update(), factory ? factory(tui, theme).render().map(plain) : []);
	return { w, ui, render };
}

let reg: ext.ExternalAgentRegistry;
let t: ext.ExternalAgentTracker;
let changes: string[];
const pub = (item: ext.ExternalAgent | string) => {
	const id = typeof item === "string" ? item : item.id;
	if (typeof item === "string") reg.agents.delete(id);
	else reg.agents.set(id, item);
	for (const l of reg.listeners) l(id);
};

beforeEach(() => {
	reg = { agents: new Map(), listeners: new Set() };
	changes = [];
	t = new ext.ExternalAgentTracker({ registry: reg, ownerSessionId: () => "session-a", onChange: (id) => changes.push(id) });
});
afterEach(() => {
	t.dispose();
	vi.useRealTimers();
});

describe("externalAgents & ExternalAgentTracker", () => {
	it("creates the registry once on globalThis and lists session entries oldest first", () => {
		const shared = globalThis as { [ext.EXTERNAL_AGENTS]?: ext.ExternalAgentRegistry };
		const before = shared[ext.EXTERNAL_AGENTS];
		delete shared[ext.EXTERNAL_AGENTS];
		try {
			const first = ext.externalAgents();
			expect(shared[Symbol.for("pi-extensions.external-agents") as typeof ext.EXTERNAL_AGENTS]).toBe(first);
			expect(ext.externalAgents()).toBe(first);
		} finally {
			if (before) shared[ext.EXTERNAL_AGENTS] = before;
			else delete shared[ext.EXTERNAL_AGENTS];
		}
		pub(agent({ id: "b", startedAt: 2 }));
		t.start();
		pub(agent({ id: "a", startedAt: 1 }));
		pub(agent({ id: "other", ownerSessionId: "session-z" }));
		pub(agent({ id: "anyone", ownerSessionId: undefined, startedAt: 3 }));
		expect(t.list().map((v) => v.agent.id)).toEqual(["a", "b", "anyone"]);
		expect(t.get("other")).toBeUndefined();
		expect(changes).toEqual(["b", "a", "anyone"]);
	});

	it("builds activity, turns, usage, and compactions from the live session", () => {
		const init = { role: "assistant", usage: { input: 100, output: 10, cacheWrite: 5, cacheRead: 50, cost: { total: 0.01 } } };
		const session = fakeSession([init, { role: "toolResult" }]);
		t.start();
		pub(agent({ session }));
		const view = t.get(BASE.id)!;
		expect(view.usage).toEqual({ input: 100, output: 10, cacheWrite: 5, cacheRead: 50, cost: 0.01 });
		expect([view.activity.toolUses, view.activity.session]).toEqual([1, session]);
		const upd = (type: string, delta: string) => ({ type: "message_update", assistantMessageEvent: { type, delta } });
		const startMsg = { type: "message_start", message: { role: "assistant" } };
		session.emit(startMsg, upd("text_delta", "Reading "), upd("text_delta", "the parser"), upd("thinking_delta", "hmm"));
		expect(view.activity.responseText).toBe("Reading the parser");
		session.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash" });
		expect([...view.activity.activeTools.values()]).toEqual(["bash"]);
		session.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash" });
		expect([view.activity.activeTools.size, view.activity.toolUses]).toEqual([0, 2]);
		const aEnd = { type: "message_end", message: { role: "assistant", usage: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 } } };
		session.emit(aEnd, { type: "message_end", message: { role: "user", usage: { input: 1000 } } });
		expect(view.usage).toMatchObject({ input: 101, output: 12, cacheWrite: 8, cacheRead: 54 });
		expect(view.activity.turnCount).toBe(1);
		session.emit({ type: "turn_end" }, { type: "turn_end" });
		expect(view.activity.turnCount).toBe(3);
		session.emit({ type: "compaction_end", aborted: false, result: {} }, { type: "compaction_end", aborted: true, result: {} });
		expect(view.compactions).toBe(1);
	});

	it("unsubscribes on session end/removal/dispose and maps statuses + live viewer record", () => {
		const mapped = ["running", "completed", "failed", "stopped"].map((s) => ext.externalStatus(s as any));
		expect(mapped).toEqual(["running", "completed", "error", "stopped"]);
		const [first, second, third] = [fakeSession(), fakeSession(), fakeSession()];
		t.start();
		pub(agent({ session: first }));
		expect(first.listeners.size).toBe(1);
		const record = ext.externalRecord(() => t.get(BASE.id), t.get(BASE.id)!);
		const inv = { modelName: "gpt-x", thinking: "high" };
		expect(record).toMatchObject({ type: "worker", description: "Implement the parser.", status: "running", invocation: inv });
		pub(agent({ status: "failed", completedAt: 5 }));
		expect([first.listeners.size, t.get(BASE.id)!.activity.session, record.status, record.completedAt]).toEqual([0, undefined, "error", 5]);
		pub(agent({ id: "b", session: second }));
		pub("b");
		expect([second.listeners.size, t.get("b")]).toEqual([0, undefined]);
		pub(agent({ id: "c", session: third }));
		t.dispose();
		expect([third.listeners.size, reg.listeners.size, t.list()]).toEqual([0, 0, []]);
	});
});

describe("AgentWidget with external agents", () => {
	it("lists session agents under their group, only for their session", () => {
		const session = fakeSession();
		t.start();
		pub(agent({ session }));
		pub(agent({ id: "done", name: "T0 · survey", status: "completed", startedAt: Date.now() - 30_000, completedAt: Date.now() }));
		pub(agent({ id: "theirs", ownerSessionId: "session-z", name: "Theirs" }));
		session.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash" });
		const lines = widget(() => t.list()).render();
		expect(lines[0]).toBe("● Herder run-1 · launch 2");
		expect(lines[1]).toMatch(/^├─ ✓ T0 · survey · worker · gpt-x · high {2}Implement the parser\. · ↻1 · 30\.0s$/);
		expect(lines[2]).toMatch(/^└─ \S T1 · implement · worker · gpt-x · high {2}Implement the parser\. · ↻1 · 6\d\.\ds$/);
		expect(lines[3]).toBe("     ⎿  running command…");
		expect(lines.join("\n")).not.toContain("Theirs");
	});

	it("caps every group together, running agents first, with one overflow line", () => {
		t.start();
		const [gA, gB] = ["Herder run-a · launch 1", "Herder run-b · launch 1"];
		for (let i = 0; i < 4; i++) pub(agent({ id: `run-a-${i}`, name: `A${i}`, group: gA, session: fakeSession(), startedAt: i }));
		for (let i = 0; i < 4; i++) pub(agent({ id: `run-b-${i}`, name: `B${i}`, group: gB, session: fakeSession(), startedAt: 10 + i }));
		pub(agent({ id: "done", name: "Done", group: gB, status: "completed", completedAt: Date.now(), startedAt: 20 }));
		const lines = widget(() => t.list()).render();
		expect(lines).toHaveLength(12);
		expect(lines[0]).toBe(`● ${gA}`);
		expect(lines.filter((line) => line.startsWith("● "))).toEqual([`● ${gA}`, `● ${gB}`]);
		expect(lines.at(-2)).toMatch(/^└─ ✓ Done/);
		expect(lines.at(-1)).toBe("└─ +4 more");
	});

	it("drops finished ones after a turn, keeps them dropped, and hides them in off mode", () => {
		t.start();
		pub(agent({ status: "failed", completedAt: Date.now() }));
		const { w, render, ui } = widget(() => t.list());
		expect(render()[1]).toMatch(/✗ T1 · implement.* failed$/);
		w.onTurnStart();
		w.onTurnStart();
		expect(render()).toEqual([]);
		expect(ui.setStatus).not.toHaveBeenCalledWith("subagents", expect.any(String));
		w.onTurnStart();
		expect(render()).toEqual([]);
		pub(agent({ id: "live", session: fakeSession() }));
		expect(widget(() => t.list(), "off").render()).toEqual([]);
		w.dispose();
	});
});
