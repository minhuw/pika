import { cleanup, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ModelMark, ModelName, modelMaker } from "../src/components/ModelName";
import { bareModel, bareModelOf } from "../src/lib/model";
import type { TraceRecord } from "../src/lib/types";
import { buildTimeline } from "../src/session/timeline";
import { KindBadge, KindBullet } from "../src/trace/parts";

const expand = (groups: Record<string, string[]>) =>
	Object.entries(groups).flatMap(([expected, inputs]) => inputs.map((input) => [input, expected] as const));

describe("bare model names", () => {
	it.each(
		expand({
			"gpt-6.1-sol": ["codex/gpt-6.1-sol", "gpt-6.1-sol", "  codex/ gpt-6.1-sol  "],
			"claude-opus-5-5": ["auto/claude-opus-5-5", "mercerrouter/claude-opus-5-5", "claude/claude-opus-5-5"],
			"grok-4.7": ["grok/grok-4.7", "grok-4.7@500k"],
			"deepseek-flash": ["deepseek/deepseek-flash"],
			"k3.1-pro": ["kimi/k3.1-pro"],
			"gemini-3.5-flash": ["google/gemini-3.5-flash"],
			"gpt-6-luna": ["magpie/codex/gpt-6-luna"],
			model: ["model@a@b"],
			"codex/": ["codex/"],
			"@500k": [" @500k "],
			"a/@x": ["a/@x"],
			"": [""],
		}),
	)("names %j %j, as the server does", (id, bare) => {
		expect([bareModel(id), bareModel(bareModel(id))]).toEqual([bare, bare]);
	});
	it("treats a missing or blank id as no model", () => {
		expect([undefined, 42, "  ", "auto/claude-opus-5-5"].map(bareModelOf)).toEqual([undefined, undefined, undefined, "claude-opus-5-5"]);
	});
	it("notes a model switch by the bare model, without the provider", () => {
		const raw = (modelId?: string) => ({
			type: "model_change",
			id: "m",
			parentId: null,
			timestamp: "2026-10-20T09:00:00.000Z",
			provider: "magpie",
			modelId,
		});
		expect(
			buildTimeline([
				{ seq: 1, offset: 0, id: "m", type: "model_change", timestamp: "2026-10-20T09:00:00.000Z", raw: raw("codex/gpt-6.1-sol@1m") },
				{ seq: 2, offset: 1, id: "n", type: "model_change", timestamp: "2026-10-20T09:00:00.000Z", raw: raw() },
			] as never).map((item) => (item.kind === "note" ? item.text : item.kind)),
		).toEqual(["Switched model to gpt-6.1-sol", "Switched model"]);
	});
});

describe("model names", () => {
	it.each(
		expand({
			openai: ["gpt-6-astra", "gpt-6.2-astra", "codex/gpt-6.1-sol", "magpie/codex/gpt-6-luna", "openai/gpt-6", "o3-mini"],
			claude: ["claude-opus-5-5", "claude-fable-5-2", "mercerrouter/claude-opus-5-5", "auto/claude-fable-5"],
			gemini: ["gemini-3.7-flash-high", "gemini-4-neon"],
			grok: ["grok-4.7@500k", "grok/grok-4.7"],
			deepseek: ["deepseek/deepseek-flash", "deepseek-v4-pro"],
			kimi: ["kimi-k3", "k3.1-pro", "kimi/k3.1-pro", "k3"],
			zai: ["glm-5.4", "zai", "zai/glm-5.4", "zai/glm-5.4@200k", "zhipu/glm-4.7-flash"],
		}),
	)("knows who makes %s", (model, maker) => {
		expect(modelMaker(model)).toBe(maker);
	});
	it.each(["test", "mock-model", "local", "openrouter/auto", "kilo-7b", "omni", "claude/omni", "gpt/local"])(
		"leaves %s without a maker",
		(m) => {
			expect(modelMaker(m)).toBeUndefined();
		},
	);
	it("puts the maker's mark after the name, hidden from assistive technology, and names the maker on hover", () => {
		render(<ModelName model="mercerrouter/claude-opus-5-5" />);
		const name = screen.getByText("mercerrouter/claude-opus-5-5");
		const label = name.parentElement!;
		const mark = label.querySelector("svg")!;
		expect([
			label.title,
			label.className.includes("text-model-claude"),
			mark.getAttribute("data-model-mark"),
			mark.getAttribute("aria-hidden"),
			Boolean(name.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING),
		]).toEqual(["mercerrouter/claude-opus-5-5, by Anthropic", true, "claude", "true", true]);
	});
	it("gives each Gemini mark its own gradients", () => {
		render(
			<>
				<ModelName model="gemini-3.7-flash-high" />
				<ModelName model="gemini-2.5-pro" />
			</>,
		);
		const ids = [...document.querySelectorAll("linearGradient")].map((g) => g.id);
		const fills = [...document.querySelectorAll("[data-model-mark='gemini'] path")].map((p) => p.getAttribute("fill"));
		expect([ids.length, new Set(ids).size, ids.every((id) => /^[\w-]+$/.test(id) && fills.includes(`url(#${id})`))]).toEqual([6, 6, true]);
	});
	it("keeps a model it doesn't know as plain text", () => {
		render(<ModelName model="mock-model" />);
		const name = screen.getByText("mock-model");
		expect([name.querySelector("svg"), name.title]).toEqual([null, ""]);
	});
	it("renders Z.ai monochrome mark for glm-5.4 and zai via ModelName and ModelMark", () => {
		render(
			<>
				<ModelName model="glm-5.4" />
				<ModelMark model="zai/glm-5.4" size={14} />
			</>,
		);
		const label = screen.getByText("glm-5.4").parentElement!;
		const marks = [...document.querySelectorAll<SVGSVGElement>("[data-model-mark='zai']")];
		expect([label.title, label.className.includes("text-ink/80"), marks.length]).toEqual(["glm-5.4, by Z.ai", true, 2]);
		for (const svg of marks) {
			const p = svg.querySelector("path")!;
			expect([p.getAttribute("fill"), p.getAttribute("fill-rule"), p.getAttribute("d")]).toEqual([
				"currentColor",
				"evenodd",
				"M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z",
			]);
		}
	});
});

describe("kind bullets", () => {
	const llm = (model?: string): TraceRecord =>
		({ kind: "llm", seq: 1, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }) as TraceRecord;
	const tool = (name: string): TraceRecord => ({ kind: "tool", seq: 1, callId: "c1", name, isError: false }) as TraceRecord;
	const bullet = () => document.querySelector<HTMLElement>("[data-bullet]")!;
	it("shows a model call as its maker's own logo in the maker's colours, and one pika doesn't know as a sparkle bullet", () => {
		for (const [model, mark, fill, extraClass] of [
			["claude-opus-5-5", "claude", "#D97757", undefined],
			["deepseek-flash", "deepseek", "#4D6BFE", undefined],
			["codex/gpt-6-luna", "openai", "currentColor", "text-ink"],
		] as const) {
			render(<KindBadge record={llm(model)} />);
			expect([
				bullet().dataset.bullet,
				bullet().className.includes("bg-k-llm"),
				bullet().querySelector(`[data-model-mark='${mark}'] path`)?.getAttribute("fill"),
				!extraClass || bullet().className.includes(extraClass),
			]).toEqual(["llm", false, fill, true]);
			cleanup();
		}
		render(<KindBadge record={llm("mock-model")} />);
		expect([
			bullet().className.includes("bg-k-llm"),
			bullet().querySelector("[data-model-mark]"),
			bullet().querySelector("[data-glyph]")?.getAttribute("data-glyph"),
		]).toEqual([true, null, "model"]);
	});
	it("keeps a failed model call's red bullet, with the maker's logo in its ink", () => {
		render(<KindBadge record={{ ...llm("claude-opus-5-5"), error: "overloaded" } as TraceRecord} />);
		expect([
			bullet().className.includes("bg-k-error"),
			bullet().querySelector("[data-model-mark='claude'] path")?.getAttribute("fill"),
		]).toEqual([true, "currentColor"]);
	});
	it.each(
		Object.entries({
			bash: "shell",
			read: "read",
			grep: "search",
			ls: "list",
			web_fetch: "web",
			edit: "edit",
			write: "write",
			Agent: "agent",
			SubagentWorkflow: "workflow",
			mcp__github__create_issue: "mcp",
			todo_write: "tool",
		}),
	)("gives a %s call the %s glyph", (name, glyph) => {
		render(<KindBadge record={tool(name)} />);
		expect(bullet().querySelector("[data-glyph]")?.getAttribute("data-glyph")).toBe(glyph);
	});
	it("shows a family's own glyph without a record, and keeps it red when the record failed", () => {
		render(<KindBullet family="agent" error />);
		expect([
			bullet().querySelector("[data-glyph]")?.getAttribute("data-glyph"),
			bullet().className.includes("bg-k-error"),
			bullet().title,
		]).toEqual(["agent", true, "Subagent"]);
	});
});
