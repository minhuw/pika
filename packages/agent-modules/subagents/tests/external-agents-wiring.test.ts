import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ExternalAgent, externalAgents } from "../src/external-agents.js";
import subagentsExtension from "../src/index.js";
import * as fx from "../test/helpers/suite-b-fixtures.js";

const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
const ctxWith = (sessionId: string) => {
	const u1 = { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn(), custom: vi.fn() };
	const ui = { ...u1, onTerminalInput: vi.fn(() => vi.fn()), getEditorText: vi.fn(() => "") };
	return { ctx: fx.ctx({ hasUI: true, ui, sessionManager: { getSessionId: () => sessionId, getBranch: () => [] } }), ui };
};
const latestWidget = (ui: ReturnType<typeof ctxWith>["ui"]) =>
	ui.setWidget.mock.calls.filter((c) => c[0] === "agents" && typeof c[1] === "function").at(-1)?.[1];
const renderWidget = (factory: any) =>
	factory
		? factory({ terminal: { columns: 400 }, requestRender() {} }, theme)
				.render()
				.join("\n")
		: "";

describe("external agents (real extension lifecycle)", () => {
	let env: fx.Hermetic;
	const ids: string[] = [];
	beforeEach(() => void (env = fx.hermeticDir({ settings: { schedulingEnabled: false } })));
	afterEach(() => {
		for (const id of ids.splice(0)) externalAgents().agents.delete(id);
		env.restore();
		vi.restoreAllMocks();
	});

	function publish(agent: ExternalAgent) {
		const reg = externalAgents();
		ids.push(agent.id);
		reg.agents.set(agent.id, agent);
		for (const listener of reg.listeners) listener(agent.id);
	}

	it("shows the session's external agents in the widget and releases everything on shutdown", async () => {
		const reg = externalAgents();
		const before = reg.listeners.size;
		const subs = new Set<unknown>();
		const subscribe = (l: unknown) => (subs.add(l), () => subs.delete(l));
		const getSessionStats = () => ({ tokens: { input: 0, output: 0, cacheWrite: 0 } });
		const session = { messages: [], model: { id: "gpt-x" }, thinkingLevel: "high", subscribe, getSessionStats };

		const { pi, lifecycle } = fx.makePi();
		subagentsExtension(pi);
		const first = ctxWith("s1");
		await lifecycle.get("session_start")?.({}, first.ctx);
		expect(reg.listeners.size).toBe(before + 1);

		const base = { source: "herder", group: "Herder run-9 · launch 1", role: "worker", status: "running" as const, startedAt: Date.now() };
		publish({ ...base, id: "herder:run-9:impl-0:1@1", ownerSessionId: "s1", name: "T1 · implement", session: session as any });
		publish({ ...base, id: "herder:run-9:impl-1:1@1", ownerSessionId: "s2", name: "Elsewhere" });
		expect(subs.size).toBe(1);

		const factory = latestWidget(first.ui);
		expect(factory, "the widget registers for an external agent alone").toBeDefined();
		const text = renderWidget(factory);
		expect(text).toContain("Herder run-9 · launch 1");
		expect(text).toContain("T1 · implement · worker");
		expect(text).not.toContain("Elsewhere");

		const tui = { terminal: { columns: 400 }, requestRender: vi.fn() };
		factory(tui, theme);
		await vi.waitFor(() => expect(tui.requestRender).toHaveBeenCalled(), { timeout: 1_000, interval: 20 });

		await lifecycle.get("session_shutdown")?.({}, first.ctx);
		expect([reg.listeners.size, subs.size]).toEqual([before, 0]);
		expect(first.ui.setWidget).toHaveBeenLastCalledWith("agents", undefined);

		const next = ctxWith("s2");
		await lifecycle.get("session_start")?.({}, next.ctx);
		expect([reg.listeners.size, subs.size]).toEqual([before + 1, 0]);
		const nextText = renderWidget(latestWidget(next.ui));
		expect(nextText).toContain("Elsewhere");
		expect(nextText).not.toContain("T1 · implement");
		await lifecycle.get("session_shutdown")?.({}, next.ctx);
		expect(reg.listeners.size).toBe(before);
	});
});
