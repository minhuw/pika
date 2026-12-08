import { describe, expect, it } from "vitest";
import { DEFAULT_AGENTS } from "../src/default-agents.js";
import * as w from "../src/ui/agent-widget.js";

it("scopes extensions on recon, analyst, and worker while retaining built-in search tools across the default fleet", () => {
	for (const name of ["recon", "analyst"]) {
		expect(DEFAULT_AGENTS.get(name)?.extensions).toEqual(["fff", "selfdrive"]);
		expect(DEFAULT_AGENTS.get(name)?.extSelectors).toEqual(["ext:fff"]);
		expect(DEFAULT_AGENTS.get(name)?.excludeExtensions).toBeUndefined();
	}
	const a = DEFAULT_AGENTS.get("analyst");
	expect([a?.model, a?.thinking, a?.serviceTier, a?.allowedSubagents]).toEqual([undefined, undefined, undefined, undefined]);
	expect(DEFAULT_AGENTS.get("worker")?.extensions).toBe(true);
	const ex =
		"pi-fff,statusline-footer,orca-bridge,pika-node-bridge,session-name,spokesman,delegation,molt,language,autoresearch,herder,council,goal,pika";
	expect(DEFAULT_AGENTS.get("worker")?.excludeExtensions).toEqual(ex.split(","));
	for (const name of ["council-caspar", "council-melchior", "council-balthasar"]) {
		expect(DEFAULT_AGENTS.get(name)?.extensions).toBe(true);
		expect(DEFAULT_AGENTS.get(name)?.excludeExtensions).toBeUndefined();
	}
	for (const name of ["recon", "analyst", "council-caspar", "council-melchior", "council-balthasar"]) {
		expect(DEFAULT_AGENTS.get(name)?.builtinToolNames).toEqual(["read", "bash", "grep", "find", "ls"]);
	}
});

describe("foreground agent metadata", () => {
	const luna = { provider: "openai", id: "gpt-6-luna", name: "GPT-6 Luna" };
	const lunaId = "openai/gpt-6-luna";

	it("formats exact effective model names and compact model · thinking · tier identity", () => {
		expect(w.formatModelName(luna)).toBe(lunaId);
		const sonnet = { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" };
		expect(w.formatModelName(sonnet)).toBe("anthropic/claude-sonnet-4-6");
		expect(w.formatModelName({ id: "custom-model" })).toBe("custom-model");
		expect(w.formatAgentIdentity({ modelName: lunaId, thinking: "xhigh", serviceTier: "fast" })).toBe(`${lunaId} · xhigh · fast`);
		expect(w.formatAgentIdentity({ modelName: lunaId, thinking: "max" })).toBe(`${lunaId} · max`);
		expect(w.formatAgentIdentity({ modelName: lunaId })).toBe(lunaId);
		expect(w.formatAgentIdentity({})).toBeUndefined();
	});

	it("recovers resumed and record invocation metadata", () => {
		const rIn = {
			session: { model: luna, thinkingLevel: "xhigh" as const },
			serviceTier: "fast" as const,
			maxTurns: 30,
			isBackground: true,
		};
		const rExp = { modelName: lunaId, thinking: "xhigh", serviceTier: "fast", maxTurns: 30, runInBackground: true };
		expect(w.buildResumedInvocation(rIn)).toEqual(rExp);
		const r1 = { invocation: undefined, session: { model: { provider: "openai", id: "gpt-6-luna" }, thinkingLevel: "max" } };
		const rec: any = {
			...r1,
			model: "openai/stale-model",
			thinking: "high",
			serviceTier: "fast",
			maxTurns: 12,
			isBackground: true,
			worktree: undefined,
		};
		const expected = { modelName: lunaId, thinking: "max", serviceTier: "fast", maxTurns: 12, runInBackground: true, isolation: undefined };
		expect(w.buildRecordInvocation(rec)).toEqual(expected);
	});

	it("keeps an inherited model visible next to the name, leaves flags as tags, and avoids duplicating max turns", () => {
		const shared = { serviceTier: "fast" as const, thinking: "xhigh" as const, maxTurns: 30 };
		const inv = w.buildInvocationTags({ modelName: w.formatModelName(luna), ...shared, isolation: "worktree" });
		const expInv = { modelName: lunaId, modelId: undefined, thinking: "xhigh", identity: `${lunaId} · xhigh · fast`, tags: ["worktree"] };
		expect(inv).toEqual(expInv);
		const s1 = { displayName: "Worker", description: "Draft dashboard read plan", subagentType: "worker", modelName: inv.modelName };
		const s2 = { ...shared, identity: inv.identity, tags: inv.tags, toolUses: 54, tokens: "146.1k token" };
		const s3 = { durationMs: 0, status: "running" as const, turnCount: 13 };
		expect(w.getAgentStatsParts({ ...s1, ...s2, ...s3 })).toEqual([`${lunaId} · xhigh · fast`, "worktree", "↻13≤30", " 54", " 146.1k"]);
	});
});
