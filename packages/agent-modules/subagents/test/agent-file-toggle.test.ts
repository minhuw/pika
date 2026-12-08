import { join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildNewAgentFile,
	disableInContent,
	enableInContent,
	findAgentFile,
	isDisabledContent,
	isEmptyStub,
	locateAgentFile,
} from "../src/agent-file-toggle.js";
import { parseAgentFrontmatter } from "../src/custom-agents.js";
import { createTempEnv, writeFiles } from "./helpers/suite-a-fixtures.js";

const loaderSeesDisabled = (content: string) => parseFrontmatter<Record<string, unknown>>(content).frontmatter.enabled === false;
const HAND_AUTHORED_DISABLED = "---\ndescription: Scout the repo\nenabled: false\n---\n\nYou are a scout.\n";
const EXTENSION_WRITTEN_DISABLED = "---\nenabled: false\ndescription: Scout the repo\n---\n\nYou are a scout.\n";
const ENABLED = "---\ndescription: Scout the repo\n---\n\nYou are a scout.\n";
const LAST_LINE_DISABLED = "---\ndescription: Scout\ndisplay_name: Scout\nenabled: false\n---\n\nBody.\n";
const CRLF_DISABLED = "---\r\ndescription: Scout\r\nenabled: false\r\n---\r\n\r\nBody.\r\n";

describe("enableInContent", () => {
	it.each([
		["first frontmatter line", EXTENSION_WRITTEN_DISABLED],
		["mid-block after another key", HAND_AUTHORED_DISABLED],
		["last frontmatter line", LAST_LINE_DISABLED],
		["CRLF line endings", CRLF_DISABLED],
	])("strips enabled: false (%s) and agrees with loader", (_label, src) => {
		expect(loaderSeesDisabled(src)).toBe(true);
		const { content, changed } = enableInContent(src);
		expect(changed).toBe(true);
		expect(loaderSeesDisabled(content)).toBe(false);
	});

	it("reports changed: false when already enabled and preserves comments, other keys, and body", () => {
		expect(enableInContent(ENABLED)).toEqual({ content: ENABLED, changed: false });
		const src = "---\ndescription: Scout\nenabled: false\n# a comment\nmodel: haiku\n---\n\nLine 1.\n\nLine 2.\n";
		const { content } = enableInContent(src);
		expect(content).toContain("# a comment");
		expect(content).toContain("model: haiku");
		expect(content).toContain("Line 1.\n\nLine 2.\n");
		expect(loaderSeesDisabled(content)).toBe(false);
	});
});

describe("disableInContent & round-trip", () => {
	it.each([
		["LF file", ENABLED, "disabled", true],
		["CRLF file", "---\r\ndescription: Scout\r\n---\r\n\r\nBody.\r\n", "disabled", true],
		["already first", EXTENSION_WRITTEN_DISABLED, "already-disabled", true],
		["already mid-block", HAND_AUTHORED_DISABLED, "already-disabled", true],
		["fence-less file", "Just a body, no frontmatter at all.\n", "no-frontmatter", false],
	])("handles %s", (_label, src, expectedOutcome, expectedDisabled) => {
		const { content, outcome } = disableInContent(src);
		expect(outcome).toBe(expectedOutcome);
		if (expectedDisabled) expect(loaderSeesDisabled(content)).toBe(true);
		else expect(content).toBe(src);
	});

	it("never writes a file the loader cannot parse and round-trips LF and BOM files", () => {
		for (const src of [
			"---\ndescription: x\nenabled: false  \n---\nbody\n",
			"---\ndescription: x\nenabled: false\t\n---\nbody\n",
			HAND_AUTHORED_DISABLED,
			EXTENSION_WRITTEN_DISABLED,
			ENABLED,
		]) {
			const { content } = disableInContent(src);
			expect(() => parseFrontmatter(content), JSON.stringify(src)).not.toThrow();
			expect(loaderSeesDisabled(content), JSON.stringify(src)).toBe(true);
		}
		const disabled = disableInContent(ENABLED);
		expect(disabled.outcome).toBe("disabled");
		expect(enableInContent(disabled.content).content).toBe(ENABLED);

		const bomSrc = "\uFEFF---\ndescription: 侦察\n---\n\n本文。\n";
		const bomDisabled = disableInContent(bomSrc);
		expect(bomDisabled.outcome).toBe("disabled");
		expect(isDisabledContent(bomDisabled.content)).toBe(true);
		expect(bomDisabled.content.startsWith("\uFEFF")).toBe(true);
		expect(enableInContent(bomDisabled.content).content).toBe(bomSrc);
	});
});

describe("parseAgentFrontmatter & isEmptyStub", () => {
	it("normalises BOM-prefixed files while leaving non-BOM files identical to parseFrontmatter", () => {
		const { frontmatter, body } = parseAgentFrontmatter<Record<string, unknown>>(
			"\uFEFF---\ndescription: 侦察\ntools: none\n---\n\n本文。\n",
		);
		expect(frontmatter).toEqual({ description: "侦察", tools: "none" });
		expect(body).toBe("本文。");

		const plain = "---\ndescription: Scout\n---\n\nBody.\n";
		expect(parseAgentFrontmatter<Record<string, unknown>>(plain)).toEqual(parseFrontmatter<Record<string, unknown>>(plain));
	});

	it.each([
		["BOM stub", "\uFEFF---\n---", true],
		["empty stub", "---\n---\n", true],
		["re-enabled disabled stub", enableInContent("---\nenabled: false\n---\n").content, true],
		["real frontmatter", ENABLED, false],
	])("isEmptyStub(%s) -> %s", (_label, content, expected) => {
		expect(isEmptyStub(content)).toBe(expected);
	});
});

describe("isDisabledContent", () => {
	it.each([
		["first line", EXTENSION_WRITTEN_DISABLED, true],
		["mid-block", HAND_AUTHORED_DISABLED, true],
		["CRLF", CRLF_DISABLED, true],
		["enabled", ENABLED, false],
		["lowercase bare false", "---\ndescription: x\nenabled: false\n---\nbody\n", true],
		["False", "---\ndescription: x\nenabled: False\n---\nbody\n", true],
		["FALSE", "---\ndescription: x\nenabled: FALSE\n---\nbody\n", true],
		["trailing comment", "---\ndescription: x\nenabled: false # off for now\n---\nbody\n", true],
		["quoted key", '---\ndescription: x\n"enabled": false\n---\nbody\n', true],
		["trailing whitespace", "---\ndescription: x\nenabled: false  \n---\nbody\n", true],
		["'----' closes block early", "---\ndescription: x\n----\nenabled: false\n---\nbody\n", false],
		["'--- x' closes block early", "---\ndescription: x\n--- x\nenabled: false\n---\nbody\n", false],
		["quoted string, not boolean", '---\ndescription: x\nenabled: "false"\n---\nbody\n', false],
		["YAML 1.1 'no' is a string", "---\ndescription: x\nenabled: no\n---\nbody\n", false],
		["key only in body", "---\ndescription: x\n---\nenabled: false\n", false],
	])("agrees with loader: %s", (_label, content, expected) => {
		expect(loaderSeesDisabled(content)).toBe(expected);
		expect(isDisabledContent(content)).toBe(expected);
	});
});

describe("findAgentFile & locateAgentFile", () => {
	let env: ReturnType<typeof createTempEnv>;
	let agentDir: string;

	beforeEach(() => {
		env = createTempEnv("pi-toggle-", { isolateHome: true });
		agentDir = env.makeExtraDir("pi-toggle-agentdir-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => env.restore());

	const writeIn = (dir: string, name: string) => writeFiles(dir, { [`${name}.md`]: ENABLED });

	it.each([
		["prefers .pi/agents over .agents/agents and personal", ["project", "workspace", "personal"], "project"],
		["falls back to .agents/agents", ["workspace", "personal"], "workspace"],
		["falls back to personal agent dir", ["personal"], "personal"],
	] as const)("findAgentFile: %s", (_label, present, expectedLoc) => {
		const dirs = {
			project: join(env.dir, ".pi", "agents"),
			workspace: join(env.dir, ".agents", "agents"),
			personal: join(agentDir, "agents"),
		};
		for (const loc of present) writeIn(dirs[loc], "scout");
		expect(findAgentFile("scout", env.dir)).toEqual({ path: join(dirs[expectedLoc], "scout.md"), location: expectedLoc });
	});

	it("returns undefined when absent, and classifies/resolves source paths via locateAgentFile", () => {
		expect(findAgentFile("nope", env.dir)).toBeUndefined();
		expect(locateAgentFile("nope", join(env.dir, ".pi", "agents", "gone.md"), env.dir)).toBeUndefined();

		writeIn(join(env.dir, ".pi", "agents"), "reviewer");
		writeIn(join(env.dir, ".agents", "agents"), "reviewer");
		writeIn(join(agentDir, "agents"), "auditor");
		const projectReviewer = join(env.dir, ".pi", "agents", "reviewer.md");
		for (const source of ["project", "global", "default", undefined] as const) {
			expect(locateAgentFile("code-reviewer", projectReviewer, env.dir, source)).toEqual({ path: projectReviewer, location: "project" });
		}
		expect(locateAgentFile("code-reviewer", join(env.dir, ".agents", "agents", "reviewer.md"), env.dir)).toMatchObject({
			location: "workspace",
		});
		expect(locateAgentFile("code-auditor", join(agentDir, "agents", "auditor.md"), env.dir)).toMatchObject({ location: "personal" });

		writeIn(join(env.dir, ".pi", "agents"), "scout");
		const expectedScout = { path: join(env.dir, ".pi", "agents", "scout.md"), location: "project" };
		expect(locateAgentFile("scout", undefined, env.dir)).toEqual(expectedScout);
		expect(locateAgentFile("scout", join(env.dir, ".pi", "agents", "gone.md"), env.dir)).toEqual(expectedScout);

		const pkgAgents = join(env.dir, "node_modules", "demo", "agents");
		writeIn(pkgAgents, "researcher");
		expect(locateAgentFile("researcher", join(pkgAgents, "researcher.md"), env.dir, "package")).toBeUndefined();
		writeIn(join(env.dir, ".pi", "agents"), "researcher");
		expect(locateAgentFile("researcher", join(pkgAgents, "researcher.md"), env.dir, "package")).toEqual({
			path: join(env.dir, ".pi", "agents", "researcher.md"),
			location: "project",
		});
	});
});

describe("buildNewAgentFile", () => {
	const base = { tools: "read, grep", systemPrompt: "Do the thing.", description: "Scout" };
	const parse = (content: string) => parseFrontmatter<Record<string, unknown>>(content).frontmatter;

	it.each([
		["ordinary description", { description: "Scout" }, "description", "Scout"],
		["description with colon", { description: "Scout: find things" }, "description", "Scout: find things"],
		["description with #", { description: "audit #security" }, "description", "audit #security"],
		["model with :thinking suffix", { model: "anthropic/claude-sonnet-4-6:high" }, "model", "anthropic/claude-sonnet-4-6:high"],
		["model with colon-space", { model: "anthropic/foo: bar" }, "model", "anthropic/foo: bar"],
		["model with #", { model: "anthropic/x #c" }, "model", "anthropic/x #c"],
	] as const)("round-trips %s without breaking YAML", (_label, patch, field, expected) => {
		const content = buildNewAgentFile({ ...base, ...patch });
		expect(() => parse(content)).not.toThrow();
		expect(parse(content)[field]).toBe(expected);
	});

	it("emits collected fields, omits inherited ones, and keeps system prompt as body", () => {
		expect(parse(buildNewAgentFile({ ...base, model: "anthropic/x", thinking: "high" }))).toMatchObject({
			tools: "read, grep",
			model: "anthropic/x",
			thinking: "high",
			prompt_mode: "replace",
		});
		const minimal = parse(buildNewAgentFile(base));
		expect(minimal.model).toBeUndefined();
		expect(minimal.thinking).toBeUndefined();
		expect(parseFrontmatter<Record<string, unknown>>(buildNewAgentFile({ ...base, systemPrompt: "Line 1.\n\nLine 2." })).body).toBe(
			"Line 1.\n\nLine 2.",
		);
	});
});
