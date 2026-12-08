import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { type AgentSession, type AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import * as fx from "./helpers/fixtures.ts";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import { createMagpieProvider } from "../index.ts";

const delegates = vi.hoisted(() => ({ stream: vi.fn(), streamSimple: vi.fn() }));
vi.mock("@earendil-works/pi-ai/providers/all", () => ({
	builtinProviders: () => ["groq", "openai", "anthropic"].map((id) => ({ id, getModels: () => [], ...delegates })),
}));

const physicalId = "claude1/claude-opus-5-5";
const temp = fx.useTempAgentDir("magpie-alias-recovery-");
const usage = () => fx.emptyUsage({ input: 20, output: 5, totalTokens: 25 });
const okExp = (id: string) => {
	return { model: id, magpiePhysicalModel: physicalId, stopReason: "stop", content: [{ type: "text", text: "recovered" }] };
};

async function loadAlias(extra: Record<string, unknown> = {}) {
	fx.stubJson({ data: [{ id: physicalId, owned_by: "claude1", native_endpoints: ["/v1/messages"], ...extra }] });
	const provider = createMagpieProvider({ MAGPIE_BASE_URL: "http://127.0.0.1:3425", MAGPIE_API_KEY: "fixture-key" });
	await fx.ref(provider);
	const alias = provider.getModels().find((m) => m.id === "claude-opus-5-5")!;
	return (expect(alias).toBeDefined(), { provider, alias });
}

it("retries a local Claude alias after Pi records an unmarked request failure", async () => {
	const { provider, alias } = await loadAlias();
	let attempts = 0;
	delegates.streamSimple.mockImplementation((model: Model<any>) => {
		expect(model.id).toBe(physicalId);
		if (++attempts === 1) throw new Error("This operation was aborted");
		const content = [{ type: "text" as const, text: "recovered" }];
		const message = fx.assistantMessage({ model: model.id, api: model.api, content, timestamp: Date.now(), usage: usage() });
		return fx.eventStream({ type: "done", reason: "stop", message });
	});
	const streamFn = (m: Model<any>, c: any, o: any) => (expect(m).toBe(alias), provider.streamSimple!(alias, c, o));
	const agent = new Agent({ initialState: { model: alias }, streamFn });
	await agent.prompt("First attempt.");
	const failed = agent.state.messages.findLast((m) => m.role === "assistant");
	expect(failed).toMatchObject({ model: alias.id, stopReason: "error", errorMessage: "This operation was aborted" });
	expect(failed).not.toHaveProperty("magpiePhysicalModel");
	await agent.prompt("Retry.");
	expect(attempts).toBe(2);
	expect(agent.state.messages.findLast((m) => m.role === "assistant")).toMatchObject(okExp(alias.id));
});

it.each(["overflow", "length"] as const)(
	"Pi automatically compacts and retries a local Claude alias after %s",
	async (failure) => {
		let session: AgentSession | undefined;
		try {
			vi.stubEnv("PI_OFFLINE", "1");
			const { provider, alias } = await loadAlias({ context_window: 8192, max_output_tokens: 256 });
			let attempts = 0;
			const respond = (model: Model<any>) => {
				expect(model.id).toBe(physicalId);
				const first = ++attempts === 1;
				const stopReason = first ? (failure === "overflow" ? "error" : "length") : "stop";
				const extra = first && failure === "overflow" ? { errorMessage: "maximum context length exceeded" } : {};
				const content = [{ type: "text" as const, text: first ? "incomplete" : "recovered" }];
				const base = { model: model.id, api: model.api, content, timestamp: Date.now(), usage: usage() };
				const msg = fx.assistantMessage({ ...base, stopReason, ...extra });
				const end =
					msg.stopReason === "error"
						? ({ type: "error", reason: "error", error: msg } as const)
						: ({ type: "done", reason: msg.stopReason as "length" | "stop", message: msg } as const);
				return fx.eventStream({ type: "start", partial: msg }, end);
			};
			delegates.stream.mockImplementation(respond), delegates.streamSimple.mockImplementation(respond);
			const [compact, history] = [vi.fn(), SessionManager.inMemory(temp.dir)];
			history.appendModelChange("magpie", alias.id);
			history.appendMessage({ role: "user", content: "Earlier question. ".repeat(100), timestamp: 0 });
			const prevText = [{ type: "text" as const, text: "Earlier answer. ".repeat(100) }];
			const pMsg = fx.assistantMessage({ model: alias.id, api: alias.api, content: prevText, usage: usage(), timestamp: 1 });
			history.appendMessage({ ...pMsg, magpiePhysicalModel: physicalId } as AssistantMessage);
			const ext = (pi: any) => {
				pi.registerProvider(provider);
				pi.on("session_before_compact", (e: any) => {
					compact(e.reason, e.willRetry);
					const { firstKeptEntryId, tokensBefore } = e.preparation;
					return { compaction: { summary: "Fixture compaction summary.", firstKeptEntryId, tokensBefore } };
				});
			};
			const comp = { enabled: true, reserveTokens: 100, keepRecentTokens: 50 };
			const settings = { defaultTools: [], compaction: comp, retry: { enabled: false } };
			const sA = { cwd: temp.dir, agentDir: temp.dir, modelsStorePath: join(temp.dir, "models-cache.json") };
			const sB = { model: alias, sessionManager: history, settings, extensionFactories: [ext] };
			({ session } = await fx.createMagpieTestSession({ ...sA, ...sB }));
			const events: AgentSessionEvent[] = [];
			session.subscribe((e) => events.push(e));
			await session.prompt("Continue the fixture conversation.");
			expect(attempts).toBe(2);
			expect(compact).toHaveBeenCalledWith("overflow", true);
			expect(events).toContainEqual(
				expect.objectContaining({ type: "compaction_end", reason: "overflow", willRetry: true, aborted: false }),
			);
			const last = session.agent.state.messages.findLast((m) => m.role === "assistant");
			expect(last).toMatchObject(okExp(alias.id));
			expect(JSON.parse(JSON.stringify(last))).toMatchObject({ model: alias.id, magpiePhysicalModel: physicalId });
		} finally {
			session?.dispose();
		}
	},
	15_000,
);
