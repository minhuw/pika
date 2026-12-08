import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disableInContent, enableInContent } from "../src/agent-file-toggle.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { createTempEnv } from "./helpers/suite-a-fixtures.js";

const BOM = "\uFEFF";
const AGENT = `${BOM}---\ndescription: 代码审查员\ntools: none\nmodel: anthropic/claude-haiku-4-5\n---\n\n你是一位资深的代码审查员。请仔细检查代码。`;

describe("BOM-prefixed agent files", () => {
	let env: ReturnType<typeof createTempEnv>;

	beforeEach(() => {
		env = createTempEnv("pi-bom-", { isolateHome: true });
	});

	afterEach(() => env.restore());

	const writeBomAgent = (name: string, content: string): string => {
		env.writeAgent(name, content, ".agents");
		return join(env.dir, ".agents", "agents", `${name}.md`);
	};

	it("loads all fields and honors tools: none behind a BOM, and round-trips disable/enable byte-identically", () => {
		const path = writeBomAgent("审查员", AGENT);
		const agent = loadCustomAgents(env.dir).get("审查员");
		expect(agent).toMatchObject({
			description: "代码审查员",
			model: "anthropic/claude-haiku-4-5",
			systemPrompt: "你是一位资深的代码审查员。请仔细检查代码。",
			builtinToolNames: [],
		});
		expect(agent?.systemPrompt).not.toContain("---");

		writeFileSync(path, disableInContent(readFileSync(path, "utf-8")).content, "utf-8");
		expect(loadCustomAgents(env.dir).get("审查员")?.enabled).toBe(false);
		expect(readFileSync(path, "utf-8").startsWith(BOM)).toBe(true);

		writeFileSync(path, enableInContent(readFileSync(path, "utf-8")).content, "utf-8");
		expect(loadCustomAgents(env.dir).get("审查员")?.enabled).not.toBe(false);
		expect(readFileSync(path, "utf-8")).toBe(AGENT);
	});

	it("handles BOM + CRLF preservation and refuses BOM files with no frontmatter", () => {
		const crlf = `${BOM}---\r\ndescription: 代码审查员\r\ntools: none\r\n---\r\n\r\n你是审查员。\r\n`;
		const path = writeBomAgent("审查员", crlf);
		expect(loadCustomAgents(env.dir).get("审查员")?.description).toBe("代码审查员");

		const { content, outcome } = disableInContent(readFileSync(path, "utf-8"));
		expect(outcome).toBe("disabled");
		expect(content.startsWith(BOM)).toBe(true);
		expect(/[^\r]\n/.test(content)).toBe(false);
		expect(enableInContent(content).content).toBe(crlf);

		expect(disableInContent(`${BOM}没有前置数据。\n`)).toEqual({ content: `${BOM}没有前置数据。\n`, outcome: "no-frontmatter" });
	});
});
