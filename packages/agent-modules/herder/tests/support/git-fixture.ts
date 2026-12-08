import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect } from "vitest";
import { runPaths } from "../../src/run/paths.ts";
import { POOL_SLOT } from "../../src/steps/worktrees.ts";
import type { Vcs } from "../../src/types.ts";

export interface GitFixture {
	readonly dir: string;
	readonly commonDir: string;
	git(...args: string[]): string;
	write(path: string, content: string): void;
	read(path: string): string;
	commit(message: string, files?: Record<string, string>): string;
	head(): string;
	status(): string;
	cleanup(): void;
}

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

export function createGitFixture(files: Record<string, string> = { "README.md": "# fixture\n" }): GitFixture {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "herder-git-")));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
	const write = (path: string, content: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); };
	try {
		git("init", "-q", "-b", "main");
		for (const [k, v] of [["user.name", "Herder Test"], ["user.email", "herder@example.test"], ["commit.gpgsign", "false"], ["core.hooksPath", "/dev/null"]]) git("config", k, v);
	} catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
	const fixture: GitFixture = {
		dir, commonDir: join(dir, ".git"), git, write,
		read: (path) => readFileSync(join(dir, path), "utf8"),
		commit(message, more = {}) {
			for (const [p, c] of Object.entries(more)) write(p, c);
			git("add", "-A");
			git("commit", "-q", "--allow-empty", "-m", message);
			return git("rev-parse", "HEAD");
		},
		head: () => git("rev-parse", "HEAD"),
		status: () => git("status", "--porcelain", "--ignored"),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
	fixture.commit("initial", files);
	return fixture;
}

export async function withGitFixture<T>(fn: (fixture: GitFixture) => T | Promise<T>, files?: Record<string, string>): Promise<T> {
	const fixture = createGitFixture(files);
	try { return await fn(fixture); } finally { fixture.cleanup(); }
}

export interface GitFixtureLifecycle {
	create(files?: Record<string, string>): GitFixture;
	cleanup(fn: () => Promise<void> | void): void;
}
export interface GitFixtureLifecycleOptions { beforeCleanup?: () => Promise<void> | void; afterCleanup?: () => Promise<void> | void }

export function useGitFixtures(options?: GitFixtureLifecycleOptions): GitFixtureLifecycle {
	const created: GitFixture[] = [], cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		try {
			await options?.beforeCleanup?.();
			for (const fn of cleanups.splice(0)) await fn();
		} finally {
			for (const fixture of created.splice(0)) fixture.cleanup();
			await options?.afterCleanup?.();
		}
	});
	return {
		create(files) { const fixture = createGitFixture(files); created.push(fixture); return fixture; },
		cleanup(fn) { cleanups.push(fn); },
	};
}

export function useTempDirs(prefix: string): (files?: Record<string, string>) => string {
	const dirs: string[] = [];
	afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
	return (files = {}) => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		dirs.push(dir);
		for (const [file, content] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, file)), { recursive: true });
			writeFileSync(join(dir, file), content);
		}
		return dir;
	};
}

export function assertPoolClean(fixture: GitFixture, vcs: Vcs, runId: string, expectedHead?: string): void {
	const dir = runPaths(vcs.commonDir(), runId).worktrees;
	const slots = existsSync(dir) ? readdirSync(dir) : [];
	for (const slot of slots) {
		expect(slot).toMatch(POOL_SLOT);
		const wt = join(dir, slot);
		expect(vcs.isClean(wt)).toBe(true);
		if (slot.startsWith("ro-")) expect(vcs.worktreeHead(wt).startsWith(slot.slice(3))).toBe(true);
	}
	expect(fixture.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1 + slots.length);
	expect(fixture.status()).toBe("");
	if (expectedHead !== undefined) expect(fixture.head()).toBe(expectedHead);
}

export interface CheckoutSnapshot { status: string; head: string; branch: string; branches: string; index: string }

export function checkout(fixture: GitFixture): CheckoutSnapshot {
	return {
		status: fixture.status(),
		head: fixture.head(),
		branch: fixture.git("symbolic-ref", "-q", "--short", "HEAD"),
		branches: fixture.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"),
		index: createHash("sha256").update(readFileSync(join(fixture.commonDir, "index"))).digest("hex"),
	};
}
