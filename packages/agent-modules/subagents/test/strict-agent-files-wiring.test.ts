import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import {
	clearSubagentGlobals,
	ctx,
	type Hermetic,
	hermeticDir,
	makePi,
	writeAgentFile,
	writeSubagentsSettings,
} from "./helpers/suite-b-fixtures.js";

const BROKEN = "---\nname: broken\ndescription: Use this: that\n---\n\nBroken.\n";

describe("strictAgentFiles gates extension activation", () => {
	let env: Hermetic;
	let warn: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		env = hermeticDir();
		warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		warn.mockRestore();
		clearSubagentGlobals();
		registerAgents(new Map());
		env.restore();
	});

	it("aborts activation naming the file when enabled", () => {
		const path = writeAgentFile(env.dir, "broken", BROKEN);
		writeSubagentsSettings(env.dir, { strictAgentFiles: true });
		expect(() => subagentsExtension(makePi().pi)).toThrow(path);
	});

	it("skips the file and activates when disabled (the default)", () => {
		writeAgentFile(env.dir, "broken", BROKEN);
		expect(() => subagentsExtension(makePi().pi)).not.toThrow();
		expect(String(warn.mock.calls[0]?.[0])).toContain("Skipping agent file");
	});

	it("is a startup decision: a later reload of the same file does not throw", async () => {
		const path = writeAgentFile(env.dir, "broken", "---\ndescription: Fixed\n---\n\nFixed.\n");
		writeSubagentsSettings(env.dir, { strictAgentFiles: true });

		const { pi, tools } = makePi();
		expect(() => subagentsExtension(pi)).not.toThrow();
		writeFileSync(path, BROKEN);

		const agentTool = tools.get("Agent");
		expect(agentTool).toBeDefined();
		const result = await agentTool.execute("call-1", { subagent_type: "nope", prompt: "x" }, undefined, vi.fn(), ctx({ cwd: env.dir }));
		expect(JSON.stringify(result)).not.toContain("Nested mappings");
	});
});
