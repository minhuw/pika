import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn() }));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import * as fx from "./helpers/suite-b-fixtures.js";

const RPC_CHANNELS = [
	"subagents:rpc:ping",
	"subagents:rpc:spawn",
	"subagents:rpc:stop",
	"subagents:rpc:consume",
	"subagents:rpc:steer",
] as const;
const readyEmits = (pi: any) => pi.events.emit.mock.calls.filter((c: any[]) => c[0] === "subagents:ready");
const onCallsFor = (pi: any, ch: string) => pi.events.on.mock.calls.filter((c: any[]) => c[0] === ch);
const uiCtx = (hasUI = false, setWidget = vi.fn()) => {
	const ui = {
		setStatus: vi.fn(),
		setWidget,
		notify: vi.fn(),
		onTerminalInput: vi.fn(() => vi.fn()),
		getEditorText: vi.fn(() => ""),
		custom: vi.fn(),
	};
	return fx.ctx({ hasUI, ui });
};

describe("issue #142: RPC handlers + subagents:ready are gated on session_start", () => {
	let env: fx.Hermetic;
	let shutdown: (() => Promise<void>) | undefined;
	beforeEach(() => void (env = fx.hermeticDir({ settings: { schedulingEnabled: false } })));
	afterEach(async () => {
		await shutdown?.();
		shutdown = undefined;
		fx.clearSubagentGlobals();
		env.restore();
		vi.restoreAllMocks();
	});

	function createBooted() {
		const booted = fx.makePi();
		const bus = fx.dispatchingBus();
		booted.pi.events = bus;
		subagentsExtension(booted.pi);
		shutdown = () => booted.lifecycle.get("session_shutdown")?.();
		return { ...booted, rpc: fx.makeRpcClient(bus) };
	}

	it("gates RPC + subagents:ready on session_start, registers idempotently, and supports spawn/steer", async () => {
		const { pi, lifecycle, rpc } = createBooted();
		expect(readyEmits(pi), "no subagents:ready before session_start").toHaveLength(0);
		for (const ch of RPC_CHANNELS) expect(onCallsFor(pi, ch), `${ch} before session_start`).toHaveLength(0);

		await lifecycle.get("session_start")({}, uiCtx());
		await lifecycle.get("session_start")({}, uiCtx());
		expect(readyEmits(pi), "subagents:ready fires once").toHaveLength(1);
		for (const ch of RPC_CHANNELS) expect(onCallsFor(pi, ch), `${ch} registered once`).toHaveLength(1);

		vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}) as any);
		const reply = await rpc("spawn", { type: "worker", prompt: "go", options: { description: "rpc gating test" } });
		expect(reply.success, `spawn succeeded, got: ${JSON.stringify(reply)}`).toBe(true);
		expect(reply.data.id).toBeTruthy();
		expect(await rpc("steer", { agentId: reply.data.id, message: "also fix the lint" })).toEqual({ success: true });
		expect(pi.events.emit).toHaveBeenCalledWith("subagents:steered", { id: reply.data.id, message: "also fix the lint" });
	});

	it("renders an RPC-spawned agent and its live tool activity in the native widget", async () => {
		const { lifecycle, rpc } = createBooted();
		let widgetFactory: any;
		const setWidget = vi.fn((key: string, content: any) => void (key === "agents" && content && (widgetFactory = content)));
		const activeCtx = uiCtx(true, setWidget);
		let onToolActivity: ((a: { type: "start" | "end"; toolName: string }) => void) | undefined;
		vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts: any) => {
			onToolActivity = opts.onToolActivity;
			opts.onSessionCreated?.({ subscribe: () => vi.fn() });
			return new Promise(() => {}) as any;
		});

		await lifecycle.get("session_start")({}, activeCtx);
		await lifecycle.get("tool_execution_start")({}, activeCtx);
		await rpc("spawn", { type: "worker", prompt: "go", options: { description: "rpc activity test", isBackground: true } });
		await vi.waitFor(() => {
			expect(activeCtx.ui.setWidget).toHaveBeenCalledWith("agents", expect.any(Function), { placement: "aboveEditor" });
			expect(activeCtx.ui.setStatus).toHaveBeenCalledWith("subagents", "1 running agent");
			expect(onToolActivity).toBeTypeOf("function");
		});
		onToolActivity!({ type: "start", toolName: "bash" });
		expect(widgetFactory).toBeTypeOf("function");
		const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
		const lines = widgetFactory({ terminal: { columns: 120 }, requestRender: vi.fn() }, theme)
			.render()
			.join("\n");
		expect(lines).toContain("running command…");
		expect(lines).not.toContain("thinking…");
	});
});
