import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir as realTmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakeTmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, tmpdir: () => fakeTmp.dir || actual.tmpdir() };
});

import { createOutputFilePath } from "../src/output-file.js";

const UID = process.getuid?.() ?? 0;

describe("createOutputFilePath", () => {
	let root: string;

	beforeEach(() => {
		// realpath: macOS /var -> /private/var must match the joined path
		fakeTmp.dir = realpathSync(mkdtempSync(join(realTmpdir(), "pi-outpath-")));
		root = join(fakeTmp.dir, `pi-subagents-${UID}`);
	});

	afterEach(() => {
		rmSync(fakeTmp.dir, { recursive: true, force: true });
		fakeTmp.dir = "";
	});

	it("builds layout, creates directory chain, and isolates distinct cwds", () => {
		const a = createOutputFilePath("/home/user/project", "agent-xyz", "session-123");
		expect(a).toBe(join(root, "home-user-project", "session-123", "tasks", "agent-xyz.output"));
		expect(existsSync(join(a, ".."))).toBe(true);
		expect(statSync(join(a, "..")).isDirectory()).toBe(true);

		const b = createOutputFilePath("/home/user/other", "agent-2", "session-123");
		expect(a).toContain("home-user-project");
		expect(b).toContain("home-user-other");
		expect(a).not.toBe(b);
	});

	it.skipIf(process.platform === "win32")("creates root owner-only and re-tightens a world-readable root", () => {
		createOutputFilePath("/home/user/project", "agent-xyz", "session-123");
		expect(statSync(root).mode & 0o777).toBe(0o700);
		mkdirSync(root, { recursive: true, mode: 0o755 });
		chmodSync(root, 0o755);
		expect(statSync(root).mode & 0o777).toBe(0o755);
		createOutputFilePath("/home/user/project", "agent-xyz", "session-123");
		expect(statSync(root).mode & 0o777).toBe(0o700);
	});
});
