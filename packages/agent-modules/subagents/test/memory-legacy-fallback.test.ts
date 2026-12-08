import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock homedir with a valid default string: pi-coding-agent calls getAgentDir() at module load.
const mockHomedir = vi.hoisted(() => vi.fn(() => "/tmp"));
vi.mock("node:os", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:os")>()), homedir: mockHomedir }));

import { resolveMemoryDir } from "../src/memory.js";
import { createTempDirs, saveEnv } from "./helpers/suite-b-fixtures.js";

describe("resolveMemoryDir user-scope legacy fallback", () => {
	const temps = createTempDirs("pi-mem-legacy-test-");
	let tmpDir: string;
	let fakeHome: string;
	let agentDir: string;
	let restoreEnv: () => void;

	beforeEach(() => {
		tmpDir = temps.dir();
		fakeHome = join(tmpDir, "home");
		agentDir = join(tmpDir, "agent-dir");
		mkdirSync(fakeHome, { recursive: true });
		mockHomedir.mockReturnValue(fakeHome);
		restoreEnv = saveEnv(["PI_CODING_AGENT_DIR"]);
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		restoreEnv();
		temps.cleanup();
	});

	it("uses agentDir by default, falls back to legacy ~/.pi/agent-memory, and prefers agentDir when both exist", () => {
		const current = join(agentDir, "agent-memory", "chronicler");
		const legacy = join(fakeHome, ".pi", "agent-memory", "chronicler");
		expect(resolveMemoryDir("chronicler", "user", "/workspace")).toBe(current);
		mkdirSync(legacy, { recursive: true });
		expect(resolveMemoryDir("chronicler", "user", "/workspace")).toBe(legacy);
		mkdirSync(current, { recursive: true });
		expect(resolveMemoryDir("chronicler", "user", "/workspace")).toBe(current);
	});

	it("ignores a symlinked legacy directory and scopes fallback per agent name", () => {
		const target = join(tmpDir, "elsewhere");
		mkdirSync(target, { recursive: true });
		mkdirSync(join(fakeHome, ".pi", "agent-memory"), { recursive: true });
		symlinkSync(target, join(fakeHome, ".pi", "agent-memory", "chronicler"));
		expect(resolveMemoryDir("chronicler", "user", "/workspace")).toBe(join(agentDir, "agent-memory", "chronicler"));

		const legacyOther = join(fakeHome, ".pi", "agent-memory", "other-agent");
		mkdirSync(legacyOther, { recursive: true });
		expect(resolveMemoryDir("other-agent", "user", "/workspace")).toBe(legacyOther);
		expect(resolveMemoryDir("chronicler", "user", "/workspace")).toBe(join(agentDir, "agent-memory", "chronicler"));
	});
});
