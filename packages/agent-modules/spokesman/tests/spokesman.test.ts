import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	buildSpokesmanPrompt,
	HIDDEN_ORIGINAL_MARKER,
	isMainModelEnabled,
	matchesModelPattern,
	SPOKESMAN_REWRITE_ENTRY,
	SPOKESMAN_STATE_ENTRY,
	type SpokesmanRewriteData,
} from "../index.ts";
import {
	createSpokesmanSessionRuntime,
	createSpokesmanTestEnv,
	textOf,
	type TestMessage,
} from "./support/session-harness.ts";

describe("spokesman helpers", () => {
	it("buildSpokesmanPrompt includes request, dialogue, work record, draft, and language", () => {
		const prompt = buildSpokesmanPrompt({
			userRequest: "Explain the parser change",
			recentDialogue: "User: Hi\nAssistant: Ready.",
			workItems: [{ toolName: "bash", summary: "pnpm test", outputExcerpt: "12 passed" }],
			draftReply: "parser fixed; 12/12 ok",
			originalModel: "gpt-6-sol",
			language: "Simplified Chinese",
		});
		expect(prompt.systemPrompt).toContain("Write the prose in Simplified Chinese.");
		expect(prompt.userPrompt).toContain("[User's latest request]\nExplain the parser change");
		expect(prompt.userPrompt).toContain("[Recent conversation]\nUser: Hi\nAssistant: Ready.");
		expect(prompt.userPrompt).toContain("1. bash: pnpm test\n   Output: 12 passed");
		expect(prompt.userPrompt).toContain("[Draft response from gpt-6-sol]\nparser fixed; 12/12 ok");
	});

	it("matchesModelPattern and isMainModelEnabled support exact ids, globs, and provider prefixes", () => {
		expect(matchesModelPattern("gpt-6-*", { id: "gpt-6-sol", provider: "openai" })).toBe(true);
		expect(matchesModelPattern("openai/*", { id: "gpt-6-sol", provider: "openai" })).toBe(true);
		expect(matchesModelPattern("anthropic/*", { id: "gpt-6-sol", provider: "openai" })).toBe(false);
		expect(isMainModelEnabled(undefined, { id: "gpt-6-sol", provider: "openai" })).toBe(true);
		expect(isMainModelEnabled(["gpt-6-*"], { id: "gpt-6-sol", provider: "openai" })).toBe(true);
		expect(isMainModelEnabled(["claude-*"], { id: "gpt-6-sol", provider: "openai" })).toBe(false);
	});
});

describe("spokesman extension lifecycle", () => {
	const env = createSpokesmanTestEnv("pi-spokesman-");

	beforeEach(async () => {
		await env.setup();
	});

	afterEach(async () => {
		await env.teardown();
	});

	async function startSession(options?: {
		initialModelId?: string;
		mode?: "rpc" | "tui" | "print";
		responses?: Array<(context: { systemPrompt?: string; messages: TestMessage[] }, model: { id: string }) => ReturnType<typeof fauxAssistantMessage>>;
	}) {
		const notes: Array<{ message: string; type?: string }> = [];
		const statuses: Array<{ key: string; text: string | undefined }> = [];
		const widgets: Array<{ key: string; value: unknown }> = [];
		const calls: Array<{ model: string; systemPrompt?: string; messages: TestMessage[] }> = [];
		let idx = 0;

		const { runtime, faux } = await createSpokesmanSessionRuntime({
			env,
			models: [{ id: "gpt-6-sol" }, { id: "gpt-5.4" }],
			initialModelId: options?.initialModelId ?? "gpt-6-sol",
			configureFaux: (provider) => {
				const responder = (context: { systemPrompt?: string; messages: unknown[] }, _options: unknown, _state: unknown, model: { id: string }) => {
					const messages = JSON.parse(JSON.stringify(context.messages)) as TestMessage[];
					const systemPrompt = context.systemPrompt ?? messages.filter((m) => m.role === "system").map(textOf).join("\n");
					calls.push({ model: model.id, systemPrompt, messages });
					provider.appendResponses([responder]);
					const handler = options?.responses?.[idx++];
					if (handler) return handler({ systemPrompt: context.systemPrompt, messages }, model);
					return model.id === "gpt-5.4"
						? fauxAssistantMessage("Clear rewritten answer for the developer.")
						: fauxAssistantMessage("raw dense draft answer");
				};
				provider.setResponses([responder]);
			},
		});

		const uiContext = {
			notify(message: string, type?: string) {
				notes.push({ message, type });
			},
			setStatus(key: string, text: string | undefined) {
				statuses.push({ key, text });
			},
			setWidget(key: string, value: unknown) {
				widgets.push({ key, value });
			},
		} as unknown as ExtensionUIContext;

		const errors: unknown[] = [];
		await runtime.session.bindExtensions({
			mode: options?.mode ?? "rpc",
			uiContext,
			onError: (err) => errors.push(err),
		});

		return { runtime, faux, notes, statuses, widgets, calls, errors };
	}

	it("stays completely idle with zero pin entries and zero TUI calls when unconfigured", async () => {
		const h = await startSession();
		await h.runtime.session.prompt("Hello");
		await h.runtime.session.waitForIdle();

		expect(h.errors).toEqual([]);
		expect(h.calls).toHaveLength(1);
		expect(h.statuses).toEqual([]);
		expect(h.widgets).toEqual([]);
		const customTypes = h.runtime.session.sessionManager
			.getBranch()
			.filter((e) => e.type === "custom")
			.map((e) => e.customType);
		expect(customTypes).not.toContain(SPOKESMAN_STATE_ENTRY);
		expect(customTypes).not.toContain(SPOKESMAN_REWRITE_ENTRY);
	});

	it("rewrites final replies when enabled, persists spokesman-rewrite, and strips internal marker on next turn", async () => {
		const h = await startSession();
		await h.runtime.session.prompt("/spokesman gpt-5.4");
		await h.runtime.session.waitForIdle();
		expect(h.notes.at(-1)?.message).toContain("Spokesman set to gpt-5.4");

		await h.runtime.session.prompt("Explain what changed");
		await h.runtime.session.waitForIdle();

		expect(h.errors).toEqual([]);
		expect(h.calls.map((c) => c.model)).toEqual(["gpt-6-sol", "gpt-5.4"]);
		expect(h.statuses).toEqual([]);
		expect(h.widgets).toEqual([]);

		const branch = h.runtime.session.sessionManager.getBranch();
		const assistantEntry = branch.findLast((e) => e.type === "message" && e.message.role === "assistant");
		expect(assistantEntry?.type).toBe("message");
		if (assistantEntry?.type === "message") {
			expect(textOf(assistantEntry.message as TestMessage)).toBe(
				`${HIDDEN_ORIGINAL_MARKER}Clear rewritten answer for the developer.`,
			);
		}
		const rewriteEntry = branch.findLast((e) => e.type === "custom" && e.customType === SPOKESMAN_REWRITE_ENTRY);
		expect(rewriteEntry?.type).toBe("custom");
		if (rewriteEntry?.type === "custom") {
			const data = rewriteEntry.data as SpokesmanRewriteData;
			expect(data.targetEntryId).toBe(assistantEntry?.id);
			expect(data.originalText).toBe("raw dense draft answer");
			expect(data.rewrittenText).toBe("Clear rewritten answer for the developer.");
			expect(data.originalModel).toBe("gpt-6-sol");
			expect(data.spokesmanModel).toBe("gpt-5.4");
		}

		// Next turn sends clean text without the internal HTML marker to the main model.
		await h.runtime.session.prompt("Follow up");
		await h.runtime.session.waitForIdle();
		const secondMainCall = h.calls.filter((c) => c.model === "gpt-6-sol")[1]!;
		const prevAssistant = secondMainCall.messages.find((m) => m.role === "assistant");
		expect(textOf(prevAssistant!)).toBe("Clear rewritten answer for the developer.");
	});

	it("supports default config, /spokesman for main-model filter, same-model skip, and /spokesman off", async () => {
		const h = await startSession();
		await h.runtime.session.prompt("/spokesman default gpt-5.4");
		await h.runtime.session.prompt("/spokesman for claude-*");
		await h.runtime.session.waitForIdle();

		const saved = JSON.parse(await readFile(join(env.agentDir(), "spokesman.json"), "utf8")) as {
			default?: string;
			mainModels?: string[];
		};
		expect(saved).toEqual({ default: "gpt-5.4", mainModels: ["claude-*"] });

		// Main model gpt-6-sol does not match claude-*, so no rewrite occurs.
		await h.runtime.session.prompt("First");
		await h.runtime.session.waitForIdle();
		expect(h.calls.map((c) => c.model)).toEqual(["gpt-6-sol"]);

		// Allow all main models, then disable in current session via /spokesman off.
		await h.runtime.session.prompt("/spokesman for all");
		await h.runtime.session.prompt("/spokesman off");
		await h.runtime.session.prompt("Second");
		await h.runtime.session.waitForIdle();
		expect(h.calls.map((c) => c.model)).toEqual(["gpt-6-sol", "gpt-6-sol"]);
	});

	it("supports manual /spokesman rewrite and honors active language branch entry", async () => {
		const h = await startSession();
		h.runtime.session.sessionManager.appendCustomEntry("language", { base: "Simplified Chinese" });
		await h.runtime.session.prompt("Summarize");
		await h.runtime.session.waitForIdle();
		expect(h.calls).toHaveLength(1);

		await h.runtime.session.prompt("/spokesman rewrite gpt-5.4");
		await h.runtime.session.waitForIdle();

		expect(h.calls.map((c) => c.model)).toEqual(["gpt-6-sol", "gpt-5.4"]);
		expect(h.calls[1]!.systemPrompt).toContain("Write the prose in Simplified Chinese.");
		expect(h.notes.at(-1)?.message).toContain("Rewrote the latest response with gpt-5.4.");
	});

	it("stays listed in manifest after language and before orchestration, with pika strictly last", async () => {
		const { AGENT_RUNTIME_MODULES } = await import("../../manifest.ts");
		const languageIdx = AGENT_RUNTIME_MODULES.indexOf("./language/index.ts");
		expect(AGENT_RUNTIME_MODULES.slice(languageIdx, languageIdx + 3)).toEqual([
			"./language/index.ts",
			"./spokesman/index.ts",
			"./orchestration/index.ts",
		]);
		expect(AGENT_RUNTIME_MODULES.at(-1)).toBe("./pika/index.ts");
	});
});
