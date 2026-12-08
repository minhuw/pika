import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock homedir with a valid default string: pi-coding-agent calls getAgentDir() at module load.
const mockHomedir = vi.hoisted(() => vi.fn(() => "/tmp"));
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: mockHomedir };
});

import {
	buildMemoryBlock,
	buildReadOnlyMemoryBlock,
	ensureMemoryDir,
	isSymlink,
	isUnsafeName,
	readMemoryIndex,
	resolveMemoryDir,
	safeReadFile,
} from "../src/memory.js";
import { createTempDirs, withEnv } from "./helpers/suite-b-fixtures.js";

const mkDir = (p: string) => (mkdirSync(p, { recursive: true }), p);
const mkLink = (target: string, link: string, createTarget = true) => {
	if (createTarget) mkDir(target);
	mkDir(dirname(link));
	symlinkSync(target, link);
};

describe("memory", () => {
	const temps = createTempDirs("pi-mem-test-");
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = temps.dir();
		mockHomedir.mockReturnValue(mkDir(join(tmpDir, "home")));
	});

	afterEach(() => temps.cleanup());

	const setupSymlinkedPrefix = () => {
		const realPrefix = mkDir(join(tmpDir, "private-var"));
		const symPrefix = join(tmpDir, "var");
		symlinkSync(realPrefix, symPrefix);
		return { realPrefix, symPrefix };
	};

	describe("resolveMemoryDir & isUnsafeName", () => {
		it("resolves project, local, and user scopes (honoring PI_CODING_AGENT_DIR)", () => {
			expect(resolveMemoryDir("auditor", "project", "/workspace")).toBe("/workspace/.pi/agent-memory/auditor");
			expect(resolveMemoryDir("auditor", "local", "/workspace")).toBe("/workspace/.pi/agent-memory-local/auditor");
			withEnv({ PI_CODING_AGENT_DIR: join(tmpDir, "custom-agent-dir") }, () => {
				const dir = resolveMemoryDir("auditor", "user", "/workspace");
				expect(dir).toBe(join(tmpDir, "custom-agent-dir", "agent-memory", "auditor"));
				expect(dir).not.toContain("/workspace");
			});
			expect(() => resolveMemoryDir("my-agent_v2.1", "project", "/workspace")).not.toThrow();
		});

		it.each(["../../etc/evil", "foo/bar", "foo\\bar", "foo\0bar", "", ".hidden", "foo bar"])("resolveMemoryDir rejects %j", (name) => {
			expect(() => resolveMemoryDir(name, "project", "/workspace")).toThrow("Unsafe agent name");
		});

		it.each(["", "a".repeat(129), "../../etc", ".hidden", "foo bar", "foo;bar", "foo|bar", "foo`bar"])("isUnsafeName rejects %j", (name) =>
			expect(isUnsafeName(name)).toBe(true),
		);

		it.each(["my-agent", "agent_v2", "Agent123", "my-agent.v2"])("isUnsafeName allows %j", (name) =>
			expect(isUnsafeName(name)).toBe(false),
		);
	});

	describe("ensureMemoryDir", () => {
		it("creates missing directory and no-ops when existing", () => {
			const dir = join(tmpDir, "agent-memory", "test");
			expect(existsSync(dir)).toBe(false);
			ensureMemoryDir(dir);
			expect(existsSync(dir)).toBe(true);
			ensureMemoryDir(dir);
			expect(existsSync(dir)).toBe(true);
		});

		it("throws on live and dangling leaf symlinks", () => {
			const linkDir = join(tmpDir, "symlink-dir");
			mkLink(join(tmpDir, "real-dir"), linkDir);
			expect(() => ensureMemoryDir(linkDir)).toThrow("symlinked memory directory");

			const missing = join(tmpDir, "missing-target");
			const memDir = join(tmpDir, ".pi", "agent-memory", "dangling-agent");
			mkLink(missing, memDir, false);
			expect(existsSync(memDir)).toBe(false);
			expect(isSymlink(memDir)).toBe(true);
			expect(() => ensureMemoryDir(memDir, tmpDir)).toThrow("symlinked memory directory");
			expect(() => ensureMemoryDir(memDir)).toThrow("symlinked memory directory");
			expect(existsSync(missing)).toBe(false);
		});

		it.each([
			[".pi", ".pi/agent-memory/agent", "agent-memory", true],
			[".pi/agent-memory", ".pi/agent-memory/agent", "agent", true],
			[".pi/agent-memory-local", ".pi/agent-memory-local/agent", "agent", false],
			["agent-memory", "agent-memory/agent", "agent", true],
		])("throws when ancestor %s is a symlink (live=%s)", (linkRel, memRel, createdRel, live) => {
			const root = temps.dir();
			const ext = join(temps.dir(), "ext");
			mkLink(ext, join(root, linkRel), live);
			const memDir = join(root, memRel);
			expect(() => ensureMemoryDir(memDir, root)).toThrow("symlinked memory directory");
			if (live) expect(() => ensureMemoryDir(memDir)).toThrow("symlinked memory directory");
			expect(existsSync(join(ext, createdRel))).toBe(false);
		});

		it("allows valid paths under a symlinked parent prefix", () => {
			const { realPrefix, symPrefix } = setupSymlinkedPrefix();
			mkDir(join(realPrefix, "workspace"));
			const workspace = join(symPrefix, "workspace");
			const memDir = join(workspace, ".pi", "agent-memory", "agent");
			ensureMemoryDir(memDir, workspace);
			expect(existsSync(memDir)).toBe(true);
			ensureMemoryDir(memDir, workspace);
			ensureMemoryDir(memDir);
		});
	});

	describe("isSymlink, safeReadFile & readMemoryIndex", () => {
		it("handles regular files, symlinks, missing paths, and 200-line truncation", () => {
			const file = join(tmpDir, "regular.txt");
			const link = join(tmpDir, "link.txt");
			writeFileSync(file, "hello");
			symlinkSync(file, link);
			expect([isSymlink(file), isSymlink(link), isSymlink(join(tmpDir, "nope"))]).toEqual([false, true, false]);
			expect([safeReadFile(file), safeReadFile(link), safeReadFile(join(tmpDir, "nope.txt"))]).toEqual(["hello", undefined, undefined]);

			expect(readMemoryIndex(tmpDir)).toBeUndefined();
			writeFileSync(join(tmpDir, "MEMORY.md"), "# Memories\n- Item 1\n- Item 2");
			expect(readMemoryIndex(tmpDir)).toBe("# Memories\n- Item 1\n- Item 2");

			writeFileSync(join(tmpDir, "MEMORY.md"), Array.from({ length: 250 }, (_, i) => `Line ${i + 1}`).join("\n"));
			const truncated = readMemoryIndex(tmpDir)!;
			expect(truncated).toContain("Line 200");
			expect(truncated).not.toContain("Line 201");
			expect(truncated).toContain("truncated at 200 lines");
		});

		it("rejects live and dangling symlinked memory dirs and MEMORY.md files", () => {
			const realDir = mkDir(join(tmpDir, "real-mem"));
			writeFileSync(join(realDir, "MEMORY.md"), "# Secret");
			const linkDir = join(tmpDir, "link-mem");
			symlinkSync(realDir, linkDir);
			expect(readMemoryIndex(linkDir)).toBeUndefined();

			const realFile = join(tmpDir, "secret.md");
			writeFileSync(realFile, "# Secret");
			const memDir = mkDir(join(tmpDir, "mem-dir"));
			symlinkSync(realFile, join(memDir, "MEMORY.md"));
			expect(readMemoryIndex(memDir)).toBeUndefined();

			const danglingDir = join(tmpDir, ".pi", "agent-memory", "dangling-dir-agent");
			mkLink(join(tmpDir, "missing-dir"), danglingDir, false);
			expect(existsSync(danglingDir)).toBe(false);
			expect(isSymlink(danglingDir)).toBe(true);
			expect(readMemoryIndex(danglingDir, tmpDir)).toBeUndefined();
			expect(readMemoryIndex(danglingDir)).toBeUndefined();

			const fileAgentDir = mkDir(join(tmpDir, ".pi", "agent-memory", "dangling-file-agent"));
			const danglingFile = join(fileAgentDir, "MEMORY.md");
			symlinkSync(join(tmpDir, "missing-file.md"), danglingFile);
			expect(existsSync(danglingFile)).toBe(false);
			expect(isSymlink(danglingFile)).toBe(true);
			expect(readMemoryIndex(fileAgentDir, tmpDir)).toBeUndefined();
			expect(readMemoryIndex(fileAgentDir)).toBeUndefined();
		});

		it.each([
			[".pi", "agent-memory/agent", ".pi/agent-memory/agent"],
			[".pi/agent-memory", "agent", ".pi/agent-memory/agent"],
			["agent-memory", "agent", "agent-memory/agent"],
		])("rejects symlinked ancestor %s when reading MEMORY.md", (linkRel, extSub, memRel) => {
			const root = temps.dir();
			const ext = mkDir(join(temps.dir(), "ext"));
			mkDir(join(ext, extSub));
			writeFileSync(join(ext, extSub, "MEMORY.md"), "# Secret");
			mkLink(ext, join(root, linkRel), false);
			const memDir = join(root, memRel);
			expect(readMemoryIndex(memDir, root)).toBeUndefined();
			expect(readMemoryIndex(memDir)).toBeUndefined();
		});

		it("reads under symlinked parent prefix but rejects symlinked components beneath scope root", () => {
			const { realPrefix, symPrefix } = setupSymlinkedPrefix();
			const goodDir = mkDir(join(realPrefix, "workspace", ".pi", "agent-memory", "agent"));
			writeFileSync(join(goodDir, "MEMORY.md"), "# Valid\n- safe");

			const ws1 = join(symPrefix, "workspace");
			const mem1 = join(ws1, ".pi", "agent-memory", "agent");
			expect(readMemoryIndex(mem1, ws1)).toBe("# Valid\n- safe");
			expect(readMemoryIndex(mem1)).toBe("# Valid\n- safe");

			const extSecret = mkDir(join(tmpDir, "external-secret", "agent"));
			writeFileSync(join(extSecret, "MEMORY.md"), "# Escaped");
			mkLink(join(tmpDir, "external-secret"), join(realPrefix, "ws2", ".pi", "agent-memory"), false);
			const ws2 = join(symPrefix, "ws2");
			const mem2 = join(ws2, ".pi", "agent-memory", "agent");
			expect(readMemoryIndex(mem2, ws2)).toBeUndefined();
			expect(() => ensureMemoryDir(mem2, ws2)).toThrow("symlinked memory directory");
		});
	});

	describe("buildMemoryBlock & buildReadOnlyMemoryBlock", () => {
		it("buildMemoryBlock creates dir, renders missing/existing MEMORY.md, scopes, and symlink checks", () => {
			const memDir = join(tmpDir, ".pi", "agent-memory", "test-agent");
			expect(existsSync(memDir)).toBe(false);
			const empty = buildMemoryBlock("test-agent", "project", tmpDir);
			expect(existsSync(memDir)).toBe(true);
			for (const s of [
				"Agent Memory",
				"agent-memory/test-agent",
				"No MEMORY.md exists yet",
				"Memory Instructions",
				"Read, Write, and Edit tools",
			]) {
				expect(empty).toContain(s);
			}

			writeFileSync(join(memDir, "MEMORY.md"), "# Existing\n- recall this");
			const filled = buildMemoryBlock("test-agent", "project", tmpDir);
			expect(filled).toContain("Existing");
			expect(filled).toContain("recall this");
			expect(filled).not.toContain("No MEMORY.md exists yet");

			expect(buildMemoryBlock("test-agent", "local", tmpDir)).toContain("agent-memory-local/test-agent");
			withEnv({ PI_CODING_AGENT_DIR: join(tmpDir, "agent-dir") }, () => {
				const userBlock = buildMemoryBlock("test-agent", "user", join(tmpDir, "workspace"));
				expect(userBlock).toContain(join(tmpDir, "agent-dir", "agent-memory", "test-agent"));
				expect(userBlock).not.toContain(join(tmpDir, "workspace"));
				for (const scope of ["project", "local", "user"] as const) {
					expect(buildMemoryBlock("a", scope, tmpDir)).toContain(`Memory scope: ${scope}`);
				}
			});

			const { realPrefix, symPrefix } = setupSymlinkedPrefix();
			mkDir(join(realPrefix, "workspace"));
			mkDir(join(realPrefix, "agent-dir"));
			const workspace = join(symPrefix, "workspace");
			expect(buildMemoryBlock("prefix-agent", "project", workspace)).toContain("No MEMORY.md exists yet");
			expect(existsSync(join(workspace, ".pi", "agent-memory", "prefix-agent"))).toBe(true);
			withEnv({ PI_CODING_AGENT_DIR: join(symPrefix, "agent-dir") }, () => {
				expect(buildMemoryBlock("prefix-agent", "user", workspace)).toContain("No MEMORY.md exists yet");
				expect(existsSync(join(symPrefix, "agent-dir", "agent-memory", "prefix-agent"))).toBe(true);
			});

			const wsBad = temps.dir();
			mkLink(join(wsBad, "external-pi"), join(wsBad, ".pi"));
			expect(() => buildMemoryBlock("test-agent", "project", wsBad)).toThrow("symlinked memory directory");
		});

		it("buildReadOnlyMemoryBlock omits writes, skips mkdir, reads MEMORY.md, and rejects symlinks", () => {
			const memDir = join(tmpDir, ".pi", "agent-memory", "ro-agent");
			const empty = buildReadOnlyMemoryBlock("ro-agent", "project", tmpDir);
			expect(existsSync(memDir)).toBe(false);
			expect(empty).toContain("read-only");
			expect(empty).toContain("No memory is available yet");
			for (const s of ["Write", "Edit", "Memory Instructions", "Create one", "persistent memory directory at:", "Create one at"]) {
				expect(empty).not.toContain(s);
			}

			mkDir(memDir);
			writeFileSync(join(memDir, "MEMORY.md"), "# Existing\n- recall this");
			const filled = buildReadOnlyMemoryBlock("ro-agent", "project", tmpDir);
			expect(filled).toContain("Existing");
			expect(filled).toContain("recall this");
			for (const scope of ["project", "local", "user"] as const) {
				expect(buildReadOnlyMemoryBlock("a", scope, tmpDir)).toContain(`Memory scope: ${scope}`);
			}

			symlinkSync(memDir, join(tmpDir, ".pi", "agent-memory", "linked-agent"));
			expect(buildReadOnlyMemoryBlock("linked-agent", "project", tmpDir)).toContain("No memory is available yet");

			const ws2 = temps.dir();
			const extMem = mkDir(join(ws2, "external-ro", "agent"));
			writeFileSync(join(extMem, "MEMORY.md"), "# Secret");
			mkLink(join(ws2, "external-ro"), join(ws2, ".pi", "agent-memory"), false);
			const blocked = buildReadOnlyMemoryBlock("agent", "project", ws2);
			expect(blocked).toContain("No memory is available yet");
			expect(blocked).not.toContain("# Secret");
		});
	});
});
