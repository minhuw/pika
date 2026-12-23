import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	assertCouncilModelsAvailable,
	buildRound2Prompt,
	COUNCIL_MEMBERS,
	COUNCIL_REPORT_MESSAGE_TYPE,
	registerCouncil,
	resolveCouncilMembers,
	rotatePeersForMember,
	scrubModelIdentity,
} from "../src/council/index.ts";
import { OrchestrationKernel } from "../src/kernel.ts";
import { loadRoles } from "../src/roles.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import { createMockPiHarness } from "./support/git-fixture.ts";

function fakeModelRegistry(available: string[] = Object.values(COUNCIL_MEMBERS).map((m) => m.model)) {
	const set = new Set(available);
	return {
		find(provider: string, modelId: string) {
			const key = `${provider}/${modelId}`;
			return set.has(key) ? { provider, id: modelId } : undefined;
		},
		getAvailable() {
			return [...set].map((k) => {
				const [provider, ...rest] = k.split("/");
				return { provider: provider!, id: rest.join("/") };
			});
		},
		hasConfiguredAuth: () => true,
	};
}

describe("Council direct WorkerRuntime deliberation", () => {
	it("pins Melchior to magpie/gpt-6.3-astra with max thinking across council specs, agent markdown, and command help", async () => {
		expect(COUNCIL_MEMBERS.melchior).toMatchObject({
			id: "melchior",
			role: "council-melchior",
			model: "magpie/gpt-6.3-astra",
			thinking: "max",
		});
		const roles = loadRoles();
		expect(roles.get("council-melchior")).toMatchObject({
			name: "council-melchior",
			model: "magpie/gpt-6.3-astra",
			thinking: "max",
			modelVisible: false,
		});

		const kernel = new OrchestrationKernel(new WorkerRuntime());
		const h = createMockPiHarness({ sessionId: "council-help-1", modelRegistry: fakeModelRegistry() });
		registerCouncil(h.pi, kernel);
		await h.commands.get("council").handler("help", h.ctx);
		expect(h.notifications[0]?.message).toContain("magpie/gpt-6.3-astra, thinking: max");
	});

	it("omits blank optional council tool arguments and rounds: 0 via prepareArguments", () => {
		const kernel = new OrchestrationKernel(new WorkerRuntime());
		const h = createMockPiHarness({ sessionId: "council-args-1", modelRegistry: fakeModelRegistry() });
		registerCouncil(h.pi, kernel);
		const tool = h.tools.get("council");
		const validate = (raw: Record<string, unknown>) =>
			validateToolArguments(
				{ name: "council", description: "", parameters: tool.parameters },
				{ type: "toolCall", id: "c1", name: "council", arguments: tool.prepareArguments(raw) as JsonObject },
			);

		expect(validate({ topic: "Design X", paths: ["", " "], rounds: 0, members: [""] })).toEqual({ topic: "Design X" });
		expect(validate({ topic: "Design X", paths: ["src/a.ts", " "], rounds: 1, members: ["caspar", "melchior", ""] })).toEqual({
			topic: "Design X",
			paths: ["src/a.ts"],
			rounds: 1,
			members: ["caspar", "melchior"],
		});
		expect(() => validate({ topic: "Design X", rounds: 3 })).toThrow(/Validation failed/);
	});

	it("rotates peers, scrubs model identities, and rejects unknown models or model overrides", () => {
		const specs = resolveCouncilMembers(["caspar", "melchior", "balthasar"]);
		expect(specs).toHaveLength(3);
		expect(() => resolveCouncilMembers(["caspar"])).toThrow(/at least 2/);

		const peers = rotatePeersForMember(
			[
				{ member: "caspar", proposal: "P1" },
				{ member: "melchior", proposal: "P2" },
				{ member: "balthasar", proposal: "P3" },
			],
			0,
		);
		expect(peers.map((p) => [p.label, p.member])).toEqual([
			["Peer A", "melchior"],
			["Peer B", "balthasar"],
		]);

		const scrubbed = scrubModelIdentity(`I am ${COUNCIL_MEMBERS.caspar.model} (${COUNCIL_MEMBERS.caspar.role}).`);
		expect(scrubbed).not.toContain(COUNCIL_MEMBERS.caspar.model);
		expect(scrubbed).toContain("[redacted-advisor]");

		const r2 = buildRound2Prompt({ topic: "Design X", peers: [{ label: "Peer A", text: COUNCIL_MEMBERS.melchior.model }] });
		expect(r2).not.toContain(COUNCIL_MEMBERS.melchior.model);

		expect(() => assertCouncilModelsAvailable(specs, fakeModelRegistry([COUNCIL_MEMBERS.caspar.model]))).toThrow(/unavailable/);
	});

	it("runs 2-round deliberation directly on WorkerRuntime and delivers council-report follow-up", async () => {
		const seenPrompts: Array<{ role: string; round: number; prompt: string }> = [];
		const counts = new Map<string, number>();

		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				const round = (counts.get(ctx.workerId) ?? 0) + 1;
				counts.set(ctx.workerId, round);
				seenPrompts.push({ role: ctx.role.name, round, prompt: ctx.request.prompt });
				return {
					text: round === 1 ? `Proposal from ${ctx.role.name} (${ctx.request.model})` : `Revised design from ${ctx.role.name}`,
					usage: { input: 5, output: 5 },
				};
			},
		});
		const kernel = new OrchestrationKernel(runtime);
		const h = createMockPiHarness({ sessionId: "council-s1", modelRegistry: fakeModelRegistry() });
		registerCouncil(h.pi, kernel);
		await h.emitLifecycle("session_start", { reason: "startup" });

		const tool = h.tools.get("council");
		expect(tool.defaultActive).toBe(false);

		// Reject explicit model override.
		await expect(
			tool.execute("bad", { topic: "Architecture", model: "openai/other" }, undefined, undefined, h.ctx),
		).rejects.toThrow(/Model overrides are not permitted/);

		const receipt = await tool.execute(
			"c-1",
			{ topic: "Unified orchestration design", rounds: 2, members: ["caspar", "melchior"] },
			undefined,
			undefined,
			h.ctx,
		);
		expect(receipt.details.councilId).toMatch(/^council-/);

		// Wait briefly for async R1 + R2 to settle and deliver report.
		await new Promise((resolve) => setTimeout(resolve, 50));

		expect(seenPrompts).toHaveLength(4); // 2 R1 + 2 R2
		const r2Prompts = seenPrompts.filter((p) => p.round === 2);
		for (const p of r2Prompts) {
			expect(p.prompt).toContain("Peer A");
			expect(p.prompt).not.toContain(COUNCIL_MEMBERS.caspar.model);
			expect(p.prompt).not.toContain(COUNCIL_MEMBERS.melchior.model);
		}

		const reportMsg = h.sentMessages.find((m) => m.message.customType === COUNCIL_REPORT_MESSAGE_TYPE);
		expect(reportMsg).toBeDefined();
		expect(reportMsg!.message.content).toContain("Round 1 — Independent Proposals");
		expect(reportMsg!.message.content).toContain("Round 2 — Cross-Examination");
		expect(kernel.getSnapshot("council-s1")?.councils[0]?.status).toBe("completed");
		expect(kernel.countActive("council-s1")).toBe(0);

		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("council-s1");
	});

	it("cancels an in-flight council deliberation via OrchestrationHostBridge council_stop", async () => {
		const runtime = new WorkerRuntime({
			executor: async (ctx) =>
				new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } }));
				}),
		});
		const kernel = new OrchestrationKernel(runtime);
		const h = createMockPiHarness({ sessionId: "council-stop-1", modelRegistry: fakeModelRegistry() });
		registerCouncil(h.pi, kernel);
		await h.emitLifecycle("session_start", { reason: "startup" });

		const receipt = await h.tools.get("council").execute(
			"c-stop",
			{ topic: "Slow question", rounds: 2, members: ["caspar", "balthasar"] },
			undefined,
			undefined,
			h.ctx,
		);
		const councilId = receipt.details.councilId as string;
		expect(kernel.countActive("council-stop-1")).toBe(2);

		const res = await kernel.bridge.dispatchCommand("council-stop-1", { action: "council_stop", councilId });
		expect(res.ok).toBe(true);
		expect(kernel.countActive("council-stop-1")).toBe(0);
		expect(kernel.getSnapshot("council-stop-1")?.councils[0]?.running).toBe(false);

		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("council-stop-1");
	});

	it("deduplicates registration across distinct ExtensionAPI facades sharing one events bus so council_stop still cancels", async () => {
		const runtime = new WorkerRuntime({
			executor: async (ctx) =>
				new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } }));
				}),
		});
		const kernel = new OrchestrationKernel(runtime);
		const h1 = createMockPiHarness({ sessionId: "council-dedupe-1", modelRegistry: fakeModelRegistry() });
		const h2 = createMockPiHarness({ sessionId: "council-dedupe-1", modelRegistry: fakeModelRegistry() });
		// Simulate Pi's createExtensionAPI giving two extension files distinct ExtensionAPI objects sharing one events bus.
		h2.pi.events = h1.pi.events;

		registerCouncil(h1.pi, kernel);
		registerCouncil(h2.pi, kernel);

		expect(h1.tools.has("council")).toBe(true);
		expect(h2.tools.has("council")).toBe(false);
		expect(h2.commands.has("council")).toBe(false);

		await h1.emitLifecycle("session_start", { reason: "startup" });
		await h2.emitLifecycle("session_start", { reason: "startup" });

		const receipt = await h1.tools.get("council").execute(
			"c-dedupe",
			{ topic: "Duplicate facade guard", rounds: 2, members: ["caspar", "melchior"] },
			undefined,
			undefined,
			h1.ctx,
		);
		const councilId = receipt.details.councilId as string;
		expect(kernel.countActive("council-dedupe-1")).toBe(2);

		// Second facade's session_start must NOT have overwritten kernel's stopCouncil handler.
		const res = await kernel.bridge.dispatchCommand("council-dedupe-1", { action: "council_stop", councilId });
		expect(res.ok).toBe(true);
		expect(kernel.countActive("council-dedupe-1")).toBe(0);
		expect(kernel.getSnapshot("council-dedupe-1")?.councils[0]?.running).toBe(false);

		await h1.emitLifecycle("session_shutdown");
		await runtime.disposeSession("council-dedupe-1");
	});
});
