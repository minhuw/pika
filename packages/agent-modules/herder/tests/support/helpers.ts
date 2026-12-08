// Vitest-free test helpers shared across Herder suites and child processes.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RUNTIME_REGISTRY_KEYS, type StructuredUiRequestFn } from "../../../runtime-registry.ts";
import { standingRegistry, type StandingApproval } from "../../src/adapter/standing.ts";
import { loadRoles } from "../../src/agents/roles.ts";
import { baseRef, integrationRef, refPrefix, worktreePath } from "../../src/run/paths.ts";
import { createRun, type RunStore } from "../../src/run/store.ts";
import type { CheckSpec, JournalEvent, JournalEventType, OutputStore, RoleDefinition, Vcs } from "../../src/types.ts";
import { openVcs } from "../../src/vcs/git.ts";
import type { GitFixture } from "./git-fixture.ts";

export interface Deferred<T = void> { promise: Promise<T>; resolve(value: T): void; reject(error?: unknown): void }

export function deferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void, reject!: (error?: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

export interface UntilOptions { what?: string; timeoutMs?: number; intervalMs?: number }

export async function until(condition: () => boolean, optionsOrWhat?: string | number | UntilOptions, timeoutMs?: number): Promise<void> {
	const opts: UntilOptions = typeof optionsOrWhat === "string" ? { what: optionsOrWhat, timeoutMs } : typeof optionsOrWhat === "number" ? { timeoutMs: optionsOrWhat } : { ...optionsOrWhat, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
	const ms = opts.timeoutMs ?? (opts.what !== undefined ? 20_000 : 10_000), deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(opts.what ? `timed out waiting for ${opts.what}` : `timed out waiting (${ms} ms)`);
		await new Promise((done) => setTimeout(done, opts.intervalMs ?? 5));
	}
}

const NO_ROLE_OVERRIDES = join(tmpdir(), "herder-no-overrides");
export const builtinRoles = (): Map<string, RoleDefinition> => loadRoles({ overrideDir: NO_ROLE_OVERRIDES });

export const RUN_ID = "20260101-000000-abcd";
export const check = (id: string, command: string, integrate = true): CheckSpec => ({ id, command, timeoutMs: 20_000, integrate });

export interface Run { fixture: GitFixture; vcs: Vcs; store: RunStore; base: string; runId: string; checks: CheckSpec[] }

export function setupRun(fixture: GitFixture, checks: CheckSpec[] = [], title = "Add the feature"): Run {
	const vcs = openVcs(fixture.dir), base = fixture.head();
	const store = createRun(fixture.commonDir, { title, base, repo: fixture.dir, runId: RUN_ID });
	store.journal.append({ t: "goal.approved", sha256: "0".repeat(64), checks, approvedBy: "user" });
	vcs.updateRef(baseRef(RUN_ID), base, null);
	vcs.updateRef(integrationRef(RUN_ID), base, null);
	return { fixture, vcs, store, base, runId: RUN_ID, checks };
}

let slots = 0;

export function stepCommit(run: Run, base: string, files: Record<string, string | null>, message = "herder step s-0\n\nHerder-Step: s-0\n"): string {
	const path = worktreePath(run.vcs.commonDir(), run.runId, `src${slots++}`);
	run.vcs.addWorktree(path, base);
	try {
		for (const [file, content] of Object.entries(files)) {
			if (content === null) run.fixture.git("-C", path, "rm", "-q", file);
			else { mkdirSync(dirname(join(path, file)), { recursive: true }); writeFileSync(join(path, file), content); }
		}
		const commit = run.vcs.snapshot(path, message, base);
		if (!commit) throw new Error("stepCommit: no changes");
		return commit;
	} finally { run.vcs.removeWorktree(path); }
}

export const events = <T extends JournalEventType>(store: RunStore, t: T): Extract<JournalEvent, { t: T }>[] =>
	store.journal.read().filter((event): event is Extract<JournalEvent, { t: T }> => event.t === t);

export const show = (run: Run, commit: string, file: string) => run.fixture.git("show", `${commit}:${file}`);

export function tempOutputs(dir: string): OutputStore {
	return {
		put(content) {
			const ref = `outputs/${createHash("sha256").update(content).digest("hex")}.txt`;
			mkdirSync(join(dir, "outputs"), { recursive: true });
			writeFileSync(join(dir, ref), content);
			return ref;
		},
		read: (ref) => readFileSync(join(dir, ref), "utf8"),
	};
}

export function makeGoal(opts: { title?: string; intent?: string; criteria?: readonly string[]; checks?: readonly string[]; constraints?: readonly string[]; outOfScope?: readonly string[]; budget?: readonly string[] } = {}): string {
	const sections = [
		`# Goal: ${opts.title ?? "Add a greeting"}`, `## Intent\n${opts.intent ?? "Users want a friendly greeting."}`,
		`## Acceptance criteria\n${(opts.criteria ?? ["- AC-1: WHEN the program runs THE SYSTEM SHALL print hello. verify: check:unit"]).join("\n")}`,
		`## Checks\n| id | command | timeout | integrate |\n| --- | --- | --- | --- |\n${(opts.checks ?? ["| unit | true | 1m | yes |"]).join("\n")}`,
		...(opts.constraints?.length ? [`## Constraints\n${opts.constraints.join("\n")}`] : []),
		...(opts.outOfScope?.length ? [`## Out of scope\n${opts.outOfScope.join("\n")}`] : []),
		...(opts.budget?.length ? [`## Budget\n${opts.budget.join("\n")}`] : []),
	];
	return `${sections.join("\n\n")}\n`;
}

export async function withGlobalKey<T>(key: symbol, value: unknown, fn: () => Promise<T> | T): Promise<T> {
	const g = globalThis as Record<symbol, unknown>, had = Object.prototype.hasOwnProperty.call(g, key), prev = g[key];
	if (value === undefined) delete g[key]; else g[key] = value;
	try { return await fn(); } finally { if (had) g[key] = prev; else delete g[key]; }
}

export const withStructuredUi = <T>(handler: StructuredUiRequestFn | undefined, fn: () => Promise<T> | T): Promise<T> =>
	withGlobalKey(RUNTIME_REGISTRY_KEYS.structuredUi, handler, fn);

export function publishGrant(commonDir: string, overrides: Partial<StandingApproval> = {}): StandingApproval {
	const grant: StandingApproval = { id: "grant-1", commonDir, toplevel: dirname(commonDir), text: "self-driving mode", since: "2020-01-01T00:00:00.000Z", ...overrides };
	standingRegistry().grants.set(grant.id, grant);
	return grant;
}

export function createTempDir(prefix: string, files: Record<string, string> = {}): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	for (const [file, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), content);
	}
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const refsOf = (fixture: GitFixture, runId: string) => fixture.git("for-each-ref", "--format=%(refname)", `${refPrefix(runId)}/`);
export const listWorktrees = (fixture: GitFixture) => fixture.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "));
