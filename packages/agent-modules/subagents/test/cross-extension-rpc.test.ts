import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import {
	type EventBus,
	PROTOCOL_VERSION,
	type RpcDeps,
	type RpcHandle,
	registerRpcHandlers,
	type SpawnCapable,
} from "../src/cross-extension-rpc.js";
import subagentsExtension from "../src/index.js";
import { isScopeModelsEnabled, setScopeModelsEnabled } from "../src/model-scope.js";
import {
	clearSubagentGlobals,
	createTempEnv,
	type Hermetic,
	hermeticDir,
	ctx as makeExtCtx,
	makeModelRegistry,
	makePi,
} from "./helpers/suite-a-fixtures.js";

function createEventBus(): EventBus {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(event, handler) {
			const set = listeners.get(event) ?? listeners.set(event, new Set()).get(event)!;
			set.add(handler);
			return () => set.delete(handler);
		},
		emit(event, data) {
			for (const handler of listeners.get(event) ?? []) handler(data);
		},
	};
}

const waitQuiet = () => new Promise((r) => setTimeout(r, 20));
const OWNED_ERR = "Agent is owned by another agent or workflow";
const EMPTY_STEER_ERR = "Steer message must be a non-empty string";
const modelWithInvocation = (model: { provider: string; id: string }) =>
	expect.objectContaining({ model, invocation: expect.objectContaining({ modelName: `${model.provider}/${model.id}` }) });

describe("cross-extension RPC", () => {
	let events: EventBus;
	let manager: SpawnCapable;
	let ctx: object | undefined;
	let deps: RpcDeps;

	beforeEach(() => {
		events = createEventBus();
		manager = {
			spawn: vi.fn().mockReturnValue("agent-42"),
			awaitStartup: vi.fn().mockResolvedValue(undefined),
			abort: vi.fn().mockReturnValue(true),
			getRecord: vi.fn().mockReturnValue({}),
			consumeResult: vi.fn().mockReturnValue(true),
			steer: vi.fn().mockReturnValue(true),
			send: vi.fn().mockResolvedValue("steered"),
			reopen: vi.fn().mockReturnValue("agent-43"),
			release: vi.fn().mockReturnValue(true),
		};
		ctx = { session: true };
		deps = { events, pi: { events }, getCtx: () => ctx, manager };
	});

	async function callRpc(op: string, payload: Record<string, unknown> = {}, requestId = "req-1") {
		registerRpcHandlers(deps);
		const reply = vi.fn();
		events.on(`subagents:rpc:${op}:reply:${requestId}`, reply);
		events.emit(`subagents:rpc:${op}`, { requestId, ...payload });
		await vi.waitFor(() => expect(reply).toHaveBeenCalled());
		return reply.mock.calls[0][0];
	}

	describe("ping & spawn RPC", () => {
		const spawnOpts = { description: "search", isBackground: true };

		it("ping replies with protocol version", async () => {
			expect(await callRpc("ping")).toEqual({ success: true, data: { version: PROTOCOL_VERSION } });
		});

		it.each<[string, string, string, Record<string, unknown> | undefined]>([
			["returns agent id on success", "worker", "do stuff", undefined],
			["passes options through to manager.spawn", "recon", "find it", spawnOpts],
		])("spawn %s", async (_title, type, prompt, options) => {
			expect(await callRpc("spawn", options ? { type, prompt, options } : { type, prompt }, "req-s")).toEqual({
				success: true,
				data: { id: "agent-42" },
			});
			expect(manager.spawn).toHaveBeenCalledWith(deps.pi, ctx, type, prompt, options ?? {});
		});

		it("returns error when no active session", async () => {
			ctx = undefined;
			expect(await callRpc("spawn", { type: "worker", prompt: "x" }, "req-s3")).toEqual({ success: false, error: "No active session" });
			expect(manager.spawn).not.toHaveBeenCalled();
		});

		it("returns error when manager.spawn throws", async () => {
			vi.mocked(manager.spawn).mockImplementation(() => {
				throw new Error("unknown agent type");
			});
			expect(await callRpc("spawn", { type: "bad-type", prompt: "x" }, "req-s4")).toEqual({ success: false, error: "unknown agent type" });
		});

		it("returns error when the agent fails to start after spawn returns", async () => {
			vi.mocked(manager.awaitStartup).mockRejectedValue(new Error('Cannot run with isolation: "worktree"'));
			expect(await callRpc("spawn", { type: "worker", prompt: "x", options: { isolation: "worktree" } }, "req-s4b")).toEqual({
				success: false,
				error: 'Cannot run with isolation: "worktree"',
			});
			expect(manager.awaitStartup).toHaveBeenCalledWith("agent-42");
		});
	});

	describe("stop, consume, release & steer RPCs", () => {
		const steerMsg = "also failing: check_suite on 839ab295";

		it.each<[string, Record<string, unknown>, keyof SpawnCapable, unknown[]]>([
			["stop", { agentId: "agent-42" }, "abort", ["agent-42"]],
			["consume", { agentId: "agent-42" }, "consumeResult", ["agent-42"]],
			["release", { agentId: "agent-42" }, "release", ["agent-42"]],
			["steer", { agentId: "agent-42", message: steerMsg }, "steer", ["agent-42", steerMsg]],
		])("%s returns success and forwards to manager.%s", async (op, payload, method, args) => {
			expect(await callRpc(op, payload, `req-${op}`)).toEqual({ success: true });
			expect(manager[method]).toHaveBeenCalledWith(...args);
		});

		it.each<[string, Record<string, unknown>, keyof SpawnCapable, string]>([
			["stop", { agentId: "settled" }, "abort", "Agent is not running"],
			["consume", { agentId: "agent-42" }, "consumeResult", "Agent not found or still running"],
			["steer", { agentId: "agent-42", message: "x" }, "steer", "Agent is not running"],
		])("%s returns error when manager.%s returns false", async (op, payload, method, error) => {
			vi.mocked(manager[method] as any).mockReturnValue(false);
			expect(await callRpc(op, payload, `req-${op}-f`)).toEqual({ success: false, error });
		});

		it.each<[string, string, Record<string, unknown>, keyof SpawnCapable, any, string]>([
			["stop unknown agent", "stop", { agentId: "nonexistent" }, "abort", undefined, "Agent not found"],
			["stop nested child", "stop", { agentId: "agent-child" }, "abort", { parentAgentId: "agent-1" }, OWNED_ERR],
			["stop workflow agent", "stop", { agentId: "agent-wf" }, "abort", { workflowId: "wf-1" }, OWNED_ERR],
			["release unknown agent", "release", { agentId: "nonexistent" }, "release", undefined, "Agent not found"],
			["release nested child", "release", { agentId: "agent-42" }, "release", { parentAgentId: "parent-1" }, OWNED_ERR],
			["release workflow agent", "release", { agentId: "agent-42" }, "release", { workflowId: "wf-1" }, OWNED_ERR],
			["steer unknown agent", "steer", { agentId: "nonexistent", message: "x" }, "steer", undefined, "Agent not found"],
			["steer workflow agent", "steer", { agentId: "agent-42", message: "x" }, "steer", { workflowId: "wf-1" }, OWNED_ERR],
			["steer whitespace-only message", "steer", { agentId: "agent-42", message: "   " }, "steer", {}, EMPTY_STEER_ERR],
			["steer non-string message", "steer", { agentId: "agent-42", message: 42 }, "steer", {}, EMPTY_STEER_ERR],
		])("refuses to %s before touching manager", async (_title, op, payload, method, record, error) => {
			vi.mocked(manager.getRecord).mockReturnValue(record);
			expect(await callRpc(op, payload, "req-guard")).toEqual({ success: false, error });
			expect(manager[method]).not.toHaveBeenCalled();
		});
	});

	describe("reply scoping, unsubscribe & concurrency", () => {
		it.each<[string, Record<string, unknown>, string]>([
			["ping", {}, "req-1"],
			["spawn", { type: "worker", prompt: "x" }, "req-s5"],
			["stop", { agentId: "agent-42" }, "req-st3"],
		])("%s scopes replies — other requestIds do not receive it", async (op, payload, requestId) => {
			registerRpcHandlers(deps);
			const [wrongReply, rightReply] = [vi.fn(), vi.fn()];
			events.on(`subagents:rpc:${op}:reply:req-other`, wrongReply);
			events.on(`subagents:rpc:${op}:reply:${requestId}`, rightReply);
			events.emit(`subagents:rpc:${op}`, { requestId, ...payload });
			await vi.waitFor(() => expect(rightReply).toHaveBeenCalled());
			expect(wrongReply).not.toHaveBeenCalled();
		});

		it.each<[string, keyof RpcHandle, Record<string, unknown>, keyof SpawnCapable | null]>([
			["ping", "unsubPing", {}, null],
			["spawn", "unsubSpawn", { type: "worker", prompt: "x" }, "spawn"],
			["stop", "unsubStop", { agentId: "agent-42" }, "abort"],
			["consume", "unsubConsume", { agentId: "agent-42" }, "consumeResult"],
			["release", "unsubRelease", { agentId: "agent-42" }, "release"],
			["steer", "unsubSteer", { agentId: "agent-42", message: "x" }, "steer"],
		])("unsub stops responding to %s requests", async (op, unsubKey, payload, managerMethod) => {
			registerRpcHandlers(deps)[unsubKey]();
			const reply = vi.fn();
			events.on(`subagents:rpc:${op}:reply:req-u`, reply);
			events.emit(`subagents:rpc:${op}`, { requestId: "req-u", ...payload });
			await waitQuiet();
			expect(reply).not.toHaveBeenCalled();
			if (managerMethod) expect(manager[managerMethod]).not.toHaveBeenCalled();
		});

		it("handles multiple simultaneous spawn requests independently", async () => {
			let callCount = 0;
			vi.mocked(manager.spawn).mockImplementation(() => `agent-${++callCount}`);
			registerRpcHandlers(deps);
			const [reply1, reply2] = [vi.fn(), vi.fn()];
			events.on("subagents:rpc:spawn:reply:req-a", reply1);
			events.on("subagents:rpc:spawn:reply:req-b", reply2);
			events.emit("subagents:rpc:spawn", { requestId: "req-a", type: "recon", prompt: "first" });
			events.emit("subagents:rpc:spawn", { requestId: "req-b", type: "reviewer", prompt: "second" });
			await vi.waitFor(() => {
				expect(reply1).toHaveBeenCalled();
				expect(reply2).toHaveBeenCalled();
			});
			expect(reply1).toHaveBeenCalledWith({ success: true, data: { id: "agent-1" } });
			expect(reply2).toHaveBeenCalledWith({ success: true, data: { id: "agent-2" } });
		});
	});

	describe("spawn RPC model override", () => {
		const fakeModel = { id: "gpt-5.5", provider: "openai-codex", name: "GPT 5.5" };
		const registry = makeModelRegistry([fakeModel]);

		beforeEach(() => {
			ctx = { session: true, modelRegistry: registry };
			deps = { events, pi: { events }, getCtx: () => ctx, manager };
		});

		it.each<[string, unknown, unknown]>([
			["resolves a string model to a Model instance", "openai-codex/gpt-5.5", modelWithInvocation(fakeModel)],
			["passes a Model object through unchanged", fakeModel, modelWithInvocation(fakeModel)],
			["treats an explicit null model as no override", null, { model: null }],
		])("%s", async (_title, model, expectedOpts) => {
			expect(await callRpc("spawn", { type: "worker", prompt: "x", options: { model } }, "req-m")).toEqual({
				success: true,
				data: { id: "agent-42" },
			});
			expect(manager.spawn).toHaveBeenCalledWith(deps.pi, ctx, "worker", "x", expectedOpts);
		});

		it.each<[string, boolean, string, RegExp]>([
			["surfaces error when model string can't be resolved", true, "nope/does-not-exist", /Model not found/],
			["errors when ctx has no modelRegistry", false, "openai-codex/gpt-5.5", /modelRegistry is unavailable/],
		])("%s", async (_title, hasRegistry, model, pattern) => {
			if (!hasRegistry) ctx = { session: true };
			const res = await callRpc("spawn", { type: "worker", prompt: "x", options: { model } }, "req-m-err");
			expect(res.success).toBe(false);
			expect(res.error).toMatch(pattern);
			expect(manager.spawn).not.toHaveBeenCalled();
		});
	});

	describe("spawn RPC model scope", () => {
		const ALLOWED = { id: "gpt-5.5", provider: "openai-codex", name: "GPT 5.5" };
		const BLOCKED = { id: "claude-sonnet-4", provider: "anthropic", name: "Claude Sonnet 4" };
		const registry = makeModelRegistry([ALLOWED, BLOCKED]);
		let env: ReturnType<typeof createTempEnv>;
		let prevAgentDir: string | undefined;
		let prevEnabled: boolean;

		beforeEach(() => {
			env = createTempEnv("pi-rpc-scope-project-");
			prevAgentDir = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = env.makeExtraDir("pi-rpc-scope-global-");
			prevEnabled = isScopeModelsEnabled();
			env.writeFiles({ ".pi/settings.json": JSON.stringify({ enabledModels: ["openai-codex/gpt-5.5"] }) });
			setScopeModelsEnabled(true);
			ctx = { session: true, cwd: env.dir, modelRegistry: registry };
			deps = { events, pi: { events }, getCtx: () => ctx, manager };
		});

		afterEach(() => {
			setScopeModelsEnabled(prevEnabled);
			if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			env.restore();
		});

		const spawnWithModel = (requestId: string, model: unknown) =>
			callRpc("spawn", { type: "worker", prompt: "x", options: { model } }, requestId);

		it.each<[string, unknown, string[]]>([
			["out-of-scope string override, listing what is allowed", "sonnet", ['"sonnet"', "  openai-codex/gpt-5.5"]],
			["out-of-scope Model object override", BLOCKED, ['"anthropic/claude-sonnet-4"']],
		])("refuses an %s", async (_title, model, fragments) => {
			const res = await spawnWithModel("req-sc-err", model);
			expect(res.success).toBe(false);
			expect(res.error).toMatch(/Model not in scope/);
			for (const frag of fragments) expect(res.error).toContain(frag);
			expect(manager.spawn).not.toHaveBeenCalled();
		});

		it.each<[string, boolean, string, typeof ALLOWED]>([
			["spawns normally when override is in scope", true, "openai-codex/gpt-5.5", ALLOWED],
			["does not check scope while setting is off", false, "sonnet", BLOCKED],
		])("%s", async (_title, scopeOn, model, expectedModel) => {
			setScopeModelsEnabled(scopeOn);
			expect(await spawnWithModel("req-sc-ok", model)).toEqual({ success: true, data: { id: "agent-42" } });
			expect(manager.spawn).toHaveBeenCalledWith(deps.pi, ctx, "worker", "x", modelWithInvocation(expectedModel));
		});
	});

	describe("spawn RPC pinned council advisor enforcement (end-to-end extension)", () => {
		const parentModel = { id: "parent-model", provider: "anthropic", name: "Parent Model" };
		const melchiorModel = { id: "gpt-6.2-astra", provider: "magpie", name: "GPT 6.2 Astra" };
		const overrideModel = { id: "gpt-5.5", provider: "openai-codex", name: "GPT 5.5" };
		const UNAVAIL_ERR = expect.stringMatching(/magpie\/gpt-6\.2-astra.*not (registered|available)/i);
		const OVERRIDE_ERR = 'Council advisor "council-melchior" has pinned model "magpie/gpt-6.2-astra" and cannot be overridden.';
		let hermetic: Hermetic | undefined;
		let lifecycle: Map<string, any> | undefined;
		let parentCtx: any;

		afterEach(async () => {
			await lifecycle?.get("session_shutdown")?.({}, parentCtx);
			lifecycle = parentCtx = undefined;
			clearSubagentGlobals();
			hermetic?.restore();
			hermetic = undefined;
			vi.restoreAllMocks();
		});

		async function bootWithRegistry(modelRegistry: any) {
			hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
			const booted = makePi();
			const bus = createEventBus();
			booted.pi.events = bus;
			subagentsExtension(booted.pi);
			lifecycle = booted.lifecycle;
			parentCtx = makeExtCtx({ isProjectTrusted: () => true, model: parentModel, modelRegistry });
			await booted.lifecycle.get("session_start")({}, parentCtx);
			return async (requestId: string, payload: Record<string, unknown>) => {
				const reply = vi.fn();
				bus.on(`subagents:rpc:spawn:reply:${requestId}`, reply);
				bus.emit("subagents:rpc:spawn", { requestId, ...payload });
				await vi.waitFor(() => expect(reply).toHaveBeenCalled());
				return reply.mock.calls[0][0];
			};
		}

		it.each<[string, any, Record<string, unknown> | undefined, any]>([
			["absent instead of falling back to ctx.model", makeModelRegistry([parentModel]), undefined, UNAVAIL_ERR],
			[
				"registered but unavailable",
				{ ...makeModelRegistry([melchiorModel, parentModel], { available: [parentModel] }), hasConfiguredAuth: () => false },
				undefined,
				UNAVAIL_ERR,
			],
			[
				"overridden via options.model",
				{ ...makeModelRegistry([melchiorModel, overrideModel, parentModel]), hasConfiguredAuth: () => true },
				{ model: "openai-codex/gpt-5.5" },
				OVERRIDE_ERR,
			],
		])("rejects council-melchior when magpie/gpt-6.2-astra is %s", async (_label, reg, options, error) => {
			const spawnSpy = vi.spyOn(AgentManager.prototype, "spawn");
			const rpcSpawn = await bootWithRegistry(reg);
			const reply = await rpcSpawn("req-cm", { type: "council-melchior", prompt: "Review architecture", ...(options ? { options } : {}) });
			expect(reply).toEqual({ success: false, error });
			expect(spawnSpy).not.toHaveBeenCalled();
		});

		it("forwards the resolved pinned model to manager.spawn when magpie/gpt-6.2-astra is available", async () => {
			const spawnSpy = vi.spyOn(AgentManager.prototype, "spawn").mockReturnValueOnce("council-42");
			vi.spyOn(AgentManager.prototype, "awaitStartup").mockResolvedValueOnce(undefined);
			const rpcSpawn = await bootWithRegistry({ ...makeModelRegistry([melchiorModel, parentModel]), hasConfiguredAuth: () => true });
			expect(await rpcSpawn("req-cm-ok", { type: "council-melchior", prompt: "Review architecture" })).toEqual({
				success: true,
				data: { id: "council-42" },
			});
			expect(spawnSpy).toHaveBeenCalledTimes(1);
			expect(spawnSpy).toHaveBeenCalledWith(
				expect.anything(),
				parentCtx,
				"council-melchior",
				"Review architecture",
				expect.objectContaining({ model: melchiorModel }),
			);
		});
	});
});
