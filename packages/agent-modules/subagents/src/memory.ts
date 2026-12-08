/**
 * memory.ts — Persistent per-agent memory directories (user, project, local scopes) and prompt blocks.
 */

import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { MemoryScope } from "./types.js";

const MAX_MEMORY_LINES = 200;

/** Whitelist check for safe agent/skill/workflow names (no path traversal or leading dot). */
export function isUnsafeName(name: string): boolean {
	return !name || name.length > 128 || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
}

export function isSymlink(filePath: string): boolean {
	try {
		return lstatSync(filePath).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Read a file if it exists and is not a symlink (including dangling symlinks). */
export function safeReadFile(filePath: string): string | undefined {
	try {
		if (lstatSync(filePath).isSymbolicLink()) return undefined;
		return readFileSync(filePath, "utf-8");
	} catch {
		return undefined;
	}
}

type PathCheckResult =
	| { status: "ok"; exists: boolean; isDirectory: boolean }
	| { status: "symlink"; symlinkPath: string }
	| { status: "outside-root" }
	| { status: "error"; error: unknown };

function inferScopeRoot(memoryDir: string): string {
	const parent = dirname(resolve(memoryDir));
	const parentName = basename(parent);
	if (parentName === "agent-memory" || parentName === "agent-memory-local") {
		const grandParent = dirname(parent);
		if (basename(grandParent) === ".pi") return dirname(grandParent);
		if (parentName === "agent-memory") return grandParent;
	}
	return parent;
}

function inspectPathBeneathRoot(targetPath: string, scopeRoot: string): PathCheckResult {
	const resolvedRoot = resolve(scopeRoot);
	const resolvedTarget = resolve(targetPath);
	const rel = relative(resolvedRoot, resolvedTarget);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { status: "outside-root" };

	const segments = rel === "" ? [] : rel.split(sep).filter(Boolean);
	const pathsToCheck = segments.length === 0 ? [resolvedTarget] : segments.map((_, i) => join(resolvedRoot, ...segments.slice(0, i + 1)));

	let lastStat: ReturnType<typeof lstatSync> | undefined;
	for (const currentPath of pathsToCheck) {
		try {
			const stat = lstatSync(currentPath);
			if (stat.isSymbolicLink()) return { status: "symlink", symlinkPath: currentPath };
			lastStat = stat;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "ok", exists: false, isDirectory: false };
			return { status: "error", error: err };
		}
	}
	return { status: "ok", exists: true, isDirectory: lastStat?.isDirectory() ?? false };
}

function resolveMemoryLocation(agentName: string, scope: MemoryScope, cwd: string): { memoryDir: string; scopeRoot: string } {
	if (isUnsafeName(agentName)) throw new Error(`Unsafe agent name for memory directory: "${agentName}"`);
	switch (scope) {
		case "user": {
			const agentDir = getAgentDir();
			const current = join(agentDir, "agent-memory", agentName);
			const home = homedir();
			const legacy = join(home, ".pi", "agent-memory", agentName);
			const currentCheck = inspectPathBeneathRoot(current, agentDir);
			if (currentCheck.status === "ok" && !currentCheck.exists) {
				const legacyCheck = inspectPathBeneathRoot(legacy, home);
				if (legacyCheck.status === "ok" && legacyCheck.exists) return { memoryDir: legacy, scopeRoot: home };
			}
			return { memoryDir: current, scopeRoot: agentDir };
		}
		case "project":
			return { memoryDir: join(cwd, ".pi", "agent-memory", agentName), scopeRoot: cwd };
		case "local":
			return { memoryDir: join(cwd, ".pi", "agent-memory-local", agentName), scopeRoot: cwd };
	}
}

export function resolveMemoryDir(agentName: string, scope: MemoryScope, cwd: string): string {
	return resolveMemoryLocation(agentName, scope, cwd).memoryDir;
}

/** Ensure `memoryDir` exists without traversing symlinks beneath `scopeRoot`. */
export function ensureMemoryDir(memoryDir: string, scopeRoot?: string): void {
	const check = inspectPathBeneathRoot(memoryDir, scopeRoot ?? inferScopeRoot(memoryDir));
	if (check.status === "symlink") {
		const detail = check.symlinkPath === resolve(memoryDir) ? memoryDir : `${memoryDir} (symlink component: ${check.symlinkPath})`;
		throw new Error(`Refusing to use symlinked memory directory: ${detail}`);
	}
	if (check.status === "outside-root") throw new Error(`Memory directory escapes scope root: ${memoryDir}`);
	if (check.status === "error") throw check.error;
	if (check.exists) {
		if (!check.isDirectory) throw new Error(`Memory path exists and is not a directory: ${memoryDir}`);
		return;
	}
	mkdirSync(memoryDir, { recursive: true });
}

/** Read the first 200 lines of `MEMORY.md` inside `memoryDir` if present and safe. */
export function readMemoryIndex(memoryDir: string, scopeRoot?: string): string | undefined {
	const memoryFile = join(memoryDir, "MEMORY.md");
	const check = inspectPathBeneathRoot(memoryFile, scopeRoot ?? inferScopeRoot(memoryDir));
	if (check.status !== "ok" || !check.exists || check.isDirectory) return undefined;
	const content = safeReadFile(memoryFile);
	if (content === undefined) return undefined;
	const lines = content.split("\n");
	return lines.length > MAX_MEMORY_LINES ? `${lines.slice(0, MAX_MEMORY_LINES).join("\n")}\n... (truncated at 200 lines)` : content;
}

export function buildMemoryBlock(agentName: string, scope: MemoryScope, cwd: string): string {
	const { memoryDir, scopeRoot } = resolveMemoryLocation(agentName, scope, cwd);
	ensureMemoryDir(memoryDir, scopeRoot);
	const existingMemory = readMemoryIndex(memoryDir, scopeRoot);

	const header = `# Agent Memory

You have a persistent memory directory at: ${memoryDir}/
Memory scope: ${scope}

This memory persists across sessions. Use it to build up knowledge over time.`;

	const memoryContent = existingMemory
		? `\n\n## Current MEMORY.md\n${existingMemory}`
		: `\n\nNo MEMORY.md exists yet. Create one at ${join(memoryDir, "MEMORY.md")} to start building persistent memory.`;

	const instructions = `

## Memory Instructions
- MEMORY.md is an index file — keep it concise (under 200 lines). Lines after 200 are truncated.
- Store detailed memories in separate files within ${memoryDir}/ and link to them from MEMORY.md.
- Each memory file should use this frontmatter format:
  \`\`\`markdown
  ---
  name: <memory name>
  description: <one-line description>
  type: <user|feedback|project|reference>
  ---
  <memory content>
  \`\`\`
- Update or remove memories that become outdated. Check for existing memories before creating duplicates.
- You have Read, Write, and Edit tools available for managing memory files.`;

	return header + memoryContent + instructions;
}

export function buildReadOnlyMemoryBlock(agentName: string, scope: MemoryScope, cwd: string): string {
	const { memoryDir, scopeRoot } = resolveMemoryLocation(agentName, scope, cwd);
	const existingMemory = readMemoryIndex(memoryDir, scopeRoot);
	const header = `# Agent Memory (read-only)

Memory scope: ${scope}
You have read-only access to memory. You can reference existing memories but cannot create or modify them.`;
	const memoryContent = existingMemory
		? `\n\n## Current MEMORY.md\n${existingMemory}`
		: `\n\nNo memory is available yet. Other agents or sessions with write access can create memories for you to consume.`;
	return header + memoryContent;
}
