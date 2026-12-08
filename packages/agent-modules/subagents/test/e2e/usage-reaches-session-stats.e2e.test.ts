import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingUsagePool } from "../../src/usage.js";
import { fauxModelBackend } from "../helpers/faux-model-backend.js";
import { registerFauxProvider } from "../helpers/pi-ai.js";
import { createTempDirs } from "../helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const toolResultCarrying = (usage: unknown) =>
	({
		role: "toolResult",
		toolCallId: "tc-1",
		toolName: "Agent",
		content: [{ type: "text", text: "Agent completed." }],
		isError: false,
		timestamp: 1,
		usage,
	}) as any;

describe("subagent usage reaches the parent session's stats (real pi)", () => {
	const tmp = createTempDirs("subagents-usage-e2e-");
	const sessions: Array<{ dispose?: () => void }> = [];
	let cwd: string;
	let faux: ReturnType<typeof registerFauxProvider>;

	beforeEach(() => {
		cwd = tmp.dir();
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	});
	afterEach(() => {
		for (const s of sessions.splice(0)) s.dispose?.();
		faux.unregister();
		tmp.cleanup();
	});

	async function realSession() {
		const model = faux.getModel();
		const { modelRegistry, modelRuntime } = fauxModelBackend(model);
		const { session } = await createAgentSession({
			cwd,
			sessionManager: SessionManager.inMemory(cwd),
			model: model as any,
			modelRegistry,
			modelRuntime,
			tools: [],
		} as any);
		sessions.push(session);
		return session;
	}

	it("pi adds our reported tokens and cost to getSessionStats()", async () => {
		const session = await realSession();
		const before = session.getSessionStats();
		const pool = new PendingUsagePool();
		pool.add({ input: 1000, output: 400, cacheWrite: 100, cacheRead: 9000, cost: 0.0123 });
		pool.add({ input: 2000, output: 600, cacheWrite: 200, cacheRead: 18_000, cost: 0.0077 });
		session.sessionManager.appendMessage(toolResultCarrying(pool.drain()));

		const after = session.getSessionStats();
		expect(after.tokens.input - before.tokens.input).toBe(3000);
		expect(after.tokens.output - before.tokens.output).toBe(1000);
		expect(after.tokens.cacheWrite - before.tokens.cacheWrite).toBe(300);
		expect(after.tokens.cacheRead - before.tokens.cacheRead).toBe(27_000);
		expect(after.cost - before.cost).toBeCloseTo(0.02, 10);
	});

	it("leaves the context-window percentage alone", async () => {
		const [session, baseline] = await Promise.all([realSession(), realSession()]);
		const pool = new PendingUsagePool();
		pool.add({ input: 150_000, output: 400, cacheWrite: 100, cost: 1.5 });
		session.sessionManager.appendMessage(toolResultCarrying(pool.drain()));
		baseline.sessionManager.appendMessage(toolResultCarrying(undefined));

		expect(session.getSessionStats().contextUsage?.percent ?? null).toBe(baseline.getSessionStats().contextUsage?.percent ?? null);
	});

	it("counts nothing for a tool result that carries no usage", async () => {
		const session = await realSession();
		const before = session.getSessionStats();
		session.sessionManager.appendMessage(toolResultCarrying(undefined));
		const after = session.getSessionStats();
		expect(after.tokens.input).toBe(before.tokens.input);
		expect(after.cost).toBe(before.cost);
	});
});
