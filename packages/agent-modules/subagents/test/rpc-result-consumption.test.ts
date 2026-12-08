import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn() }));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import * as fx from "./helpers/suite-b-fixtures.js";

const PAST_HOLD_MS = 400; // > NUDGE_HOLD_MS (200ms)
const notifs = (pi: any) => pi.sendMessage.mock.calls.filter((c: any[]) => c[0]?.customType === "subagent-notification");
const okResult = () => ({ responseText: "TASK_EXECUTE_AGENT_OK", session: { dispose: vi.fn() }, aborted: false, steered: false }) as any;

describe("subagents:rpc:consume", () => {
	let env: fx.Hermetic;
	let shutdown: (() => Promise<void>) | undefined;
	beforeEach(() => void (env = fx.hermeticDir({ settings: { schedulingEnabled: false, outputTranscript: false } })));
	afterEach(async () => {
		await shutdown?.();
		shutdown = undefined;
		fx.clearSubagentGlobals();
		env.restore();
		vi.restoreAllMocks();
	});

	async function boot() {
		const booted = fx.makePi();
		const bus = fx.dispatchingBus();
		booted.pi.events = bus;
		subagentsExtension(booted.pi);
		await booted.lifecycle.get("session_start")({}, fx.ctx());
		shutdown = () => booted.lifecycle.get("session_shutdown")();
		const rpc = fx.makeRpcClient(bus);
		const spawnBg = async () =>
			(await rpc("spawn", { type: "worker", prompt: "go", options: { description: "task #1", isBackground: true } })).data.id as string;
		return { ...booted, bus, rpc, spawnBg };
	}

	it.each([
		["unconsumed", false, 1],
		["consumed on completed event", true, 0],
	])("handles notification delivery when %s", async (_l, consume, n) => {
		vi.mocked(runAgent).mockResolvedValue(okResult());
		const { pi, bus, spawnBg } = await boot();
		if (consume) bus.on("subagents:completed", (d: any) => bus.emit("subagents:rpc:consume", { requestId: "req-c", agentId: d.id }));
		await spawnBg();
		await fx.sleep(PAST_HOLD_MS);
		expect(notifs(pi)).toHaveLength(n);
	});

	it.each([
		["still running", true],
		["unknown", false],
	])("refuses to consume an agent that is %s", async (_l, spawnRunning) => {
		if (spawnRunning) vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}) as any);
		const { rpc, spawnBg } = await boot();
		const agentId = spawnRunning ? await spawnBg() : "no-such-agent";
		expect(await rpc("consume", { agentId })).toEqual({ success: false, error: "Agent not found or still running" });
	});
});
