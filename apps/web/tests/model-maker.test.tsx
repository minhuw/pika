import { cleanup, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ModelMark, ModelName, modelMaker } from "../src/components/ModelName";
import { MODEL_LOGO_MAKERS, ModelLogo } from "../src/components/model-icons/registry";
import { modelMaker as canonicalModelMaker } from "../src/lib/modelMaker";
import { inferMaker, MakerLogo } from "../src/nodes/workspace/hud/modelIcons";
import { modelFamily } from "../src/pages/Statistics";

describe("canonical bare-model maker matcher", () => {
	it.each([
		["claude/claude-opus-5", "claude"],
		["anthropic/claude-sonnet-5-5", "claude"],
		["google/gemini-3.7-flash", "gemini"],
		["gemma-3-27b", "gemma"],
		["xai/grok-4.7@500k", "grok"],
		["deepseek/deepseek-v4-pro", "deepseek"],
		["a/b/k3.1-pro", "kimi"],
		["moonshot/kimi-k3", "kimi"],
		["zhipu/glm-5.4", "zai"],
		["zai/glm-5.4@200k", "zai"],
		["openai-compatible/qwen4-coder", "qwen"],
		["qwq-32b", "qwen"],
		["alibaba/MiniMax-M4", "minimax"],
		["abab-7", "minimax"],
		["mistral/devstral-small", "mistral"],
		["mixtral-8x22b", "mistral"],
		["codex/muse-ember-1.1", "muse"],
		["google-vertex/llama-4-maverick", "meta"],
		["doubao/seed-1.6", "doubao"],
		["hunyuan/hunyuan-t1", "hunyuan"],
		["wenxin/ernie-5", "wenxin"],
		["mimo-7b", "mimo"],
		["stepfun/step-2", "stepfun"],
		["longcat-flash", "longcat"],
		["nova-pro", "nova"],
		["cohere/command-r-plus", "cohere"],
		["aya-expanse", "cohere"],
		["nvidia/nemotron-4", "nvidia"],
		["microsoft/phi-4", "microsoft"],
		["ibm/granite-3", "ibm"],
		["perplexity/sonar-pro", "perplexity"],
		["codex/gpt-6-luna", "openai"],
		["openai/o3-mini", "openai"],
		["chatgpt-4o", "openai"],
		["cursor-small", "cursor"],
		["github-copilot", "copilot"],
		["fireworks/fireworks-v1", "fireworks"],
		["openrouter/auto", undefined],
		["mock-model", undefined],
		["test", undefined],
		["local", undefined],
	] as const)("maps %s to %s from its bare name only", (id, maker) => {
		expect([canonicalModelMaker(id), modelMaker(id), modelFamily(id)]).toEqual([maker, maker, maker]);
	});

	it("never inspects a gateway or provider route prefix", () => {
		expect(inferMaker("codex", "muse-ember-1.1")).toBe("muse");
		expect(inferMaker("google-vertex", "llama-4-maverick")).toBe("meta");
		expect(inferMaker("openai", "qwen4-coder")).toBe("qwen");
		expect(inferMaker("alibaba", "MiniMax-M4")).toBe("minimax");
		expect(inferMaker("magpie", "claude-opus-5-5")).toBe("claude");
	});
});

describe("official 25-maker Lobe icon registry", () => {
	it("ships all 25 verified official marks and renders them with isolated gradient ids", () => {
		expect(MODEL_LOGO_MAKERS).toHaveLength(25);
		const { container } = render(
			<>
				{MODEL_LOGO_MAKERS.map((maker) => (
					<ModelLogo key={maker} maker={maker} dim={18} />
				))}
				<ModelLogo maker="gemini" dim={18} />
				<ModelLogo maker="gemini" dim={18} />
				<ModelLogo maker="minimax" dim={18} />
				<ModelLogo maker="meta" dim={18} />
			</>,
		);
		expect(container.querySelectorAll("svg[data-model-logo]")).toHaveLength(29);
		const ids = [...container.querySelectorAll("linearGradient, radialGradient, clipPath")].map((el) => el.id);
		expect(ids.length).toBeGreaterThan(0);
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) expect(container.innerHTML).toContain(`url(#${id})`);
	});

	it("uses currentColor for monochrome marks and official brand colors for color marks", () => {
		const { container } = render(
			<>
				{["openai", "grok", "cursor", "copilot", "openrouter", "groq", "ollama"].map((maker) => (
					<ModelLogo key={maker} maker={maker as "openai"} dim={14} />
				))}
				<ModelLogo maker="claude" dim={14} />
				<ModelLogo maker="qwen" dim={14} />
				<ModelLogo maker="zai" dim={14} />
			</>,
		);
		for (const maker of ["openai", "grok", "cursor", "copilot", "openrouter", "groq", "ollama"]) {
			const svg = container.querySelector(`svg[data-model-logo='${maker}']`)!;
			expect(svg.getAttribute("fill")).toBe("currentColor");
			expect(svg.querySelector("path")?.getAttribute("fill")).toBe("currentColor");
		}
		expect(container.querySelector("svg[data-model-logo='claude'] path")?.getAttribute("fill")).toBe("#D97757");
		expect(container.querySelector("svg[data-model-logo='qwen'] path")?.getAttribute("fill")).toBe("#082dff");
		expect(container.querySelector("svg[data-model-logo='zai'] path")?.getAttribute("fill")).toBe("#3859FF");
	});

	it("renders the official mark in ModelName/MakerLogo and keeps unknown models as plain text", () => {
		render(
			<>
				<ModelName model="openai-compatible/qwen4-coder" keepName />
				<ModelName model="mock-model" />
				<MakerLogo maker="zai" size={14} />
				<ModelMark model="deepseek-v4-pro" size={14} />
			</>,
		);
		expect(document.querySelector("span[title='openai-compatible/qwen4-coder, by Alibaba']")).not.toBeNull();
		expect(document.querySelector("[data-model-logo='qwen']")).not.toBeNull();
		expect(document.querySelector("[data-model-logo='zai']")).not.toBeNull();
		expect(document.querySelector("[data-model-mark='deepseek'] path")?.getAttribute("fill")).toBe("#4D6BFE");
		cleanup();
	});
});
