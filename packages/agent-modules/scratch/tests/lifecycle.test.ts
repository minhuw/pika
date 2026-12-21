import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseAndCollectScratch, runScheduledSweep } from "../gc.ts";
import { getScratchState, isChildSession, settleScratchSweeps } from "../index.ts";
import {
	allowProjectPath,
	denyProjectPath,
	inspectBashCommand,
	policyFilePath,
	readProjectPolicy,
	resolveCanonicalPath,
	scratchDir,
} from "../policy.ts";
import {
	assertScratchQuota,
	hasLiveOtherOwner,
	inspectScratchSafety,
	isPidAlive,
	markSessionScratchClosed,
	readRegistry,
	readRegistryState,
	recordScratchSweep,
	registryLockFilePath,
	SCRATCH_LIMITS,
	ScratchOwnershipError,
	ScratchQuotaError,
	setScratchPin,
	syncScratchDirs,
	validateScratchName,
	withRegistryLock,
} from "../registry.ts";
import {
	commitFile,
	createBareRemote,
	createScratchSandbox,
	expectContains,
	git,
	initGitRepo,
	type ScratchSandbox,
	type ScratchSessionHarness,
	sc,
	sh,
	w,
} from "./support/session-harness.ts";

const registryModuleUrl = new URL("../registry.ts", import.meta.url).href;

let sb: ScratchSandbox;
beforeEach(async () => {
	sb = await createScratchSandbox({ prefix: "pi-workspace-lifecycle-", createOutsideDir: false });
});
afterEach(async () => sb.cleanup());

const sharedState = () => getScratchState(sb.host);
const create = (name: string) => sc("create", { name });
const release = (name: string) => sc("release", { name });
const leftoverLocks = () => fs.readdirSync(sb.ws()).filter((n) => n.includes(".registry.lock") || n.endsWith(".tmp"));
const sessionOpts = (child = false) => ({
	binding: (child ? "child" : "ui") as "child" | "ui",
	api: "workspace-lifecycle-api",
	provider: "workspace-lifecycle",
	settleSweeps: false,
});
const withSession = <T>(child: boolean, fn: (h: ScratchSessionHarness) => Promise<T>) => sb.withSession(sessionOpts(child), fn);
const createEvents = (h: ScratchSessionHarness) => h.telemetry().filter((d) => d.event === "create");

describe("workspace names", () => {
	it("rejects glob metacharacters so bash-parsed globs are never registered", () => {
		for (const name of ["processes-test-*", "a?", "[ab]", "x]", "{a,b}", "y}"])
			expect(() => validateScratchName(name), name).toThrow(/glob characters/);
		expect(validateScratchName("exp-parser_2")).toBe("exp-parser_2");
	});
});

describe("pid lease", () => {
	it("treats a foreign live pid as ACTIVE and this process's pid without an active session as saying nothing", async () => {
		const { entry: foreign } = await sb.touch({ name: "foreign", pid: process.ppid });
		expect(await inspectScratchSafety(foreign)).toMatchObject({
			status: "ACTIVE",
			reasons: [`owning process (pid ${process.ppid}) is still running`],
		});
		const { entry: own } = await sb.touch({ name: "own", sessionId: "ended", pid: process.pid });
		expect((await inspectScratchSafety(own, { activeSessionIds: new Set() })).status).toBe("SAFE");
		expect((await inspectScratchSafety(own, { activeSessionIds: new Set(["ended"]) })).status).toBe("ACTIVE");
	});

	it("records process.pid from the tool and the guard, and keeps a reloaded session's workspaces active and unclosed", async () => {
		await withSession(false, async (h) => {
			await h.runTurns([create("by-tool"), sh("mkdir -p .pi/scratch/by-guard/sub")]);
			const entries = await readRegistry(sb.projectCwd);
			for (const name of ["by-tool", "by-guard"])
				expect(
					entries.find((e) => e.name === name),
					name,
				).toMatchObject({ pid: process.pid, sessionId: h.session.sessionId });
			await h.session.reload();
			await settleScratchSweeps(sb.host);
			const afterReload = await readRegistry(sb.projectCwd);
			expect(sharedState().activeSessionIds.has(h.session.sessionId)).toBe(true);
			expect(afterReload.map((e) => e.name).sort()).toEqual(["by-guard", "by-tool"]);
			for (const entry of afterReload) {
				expect(entry.closedAt, entry.name).toBeUndefined();
				expect((await inspectScratchSafety(entry, { activeSessionIds: sharedState().activeSessionIds })).status).toBe("ACTIVE");
			}
			expect(h.telemetry().find((d) => d.event === "session_end")).toEqual({
				event: "session_end",
				reason: "reload",
				held: ["by-tool", "by-guard"],
			});
		});
	});
});

describe("per-session quota", () => {
	it("counts only workspaces the session holds, and child sessions separately", async () => {
		const entries = [
			(await sb.touch({ name: "a", sessionId: "s" })).entry,
			(await sb.touch({ name: "b", sessionId: "s" })).entry,
			(await sb.touch({ name: "pinned", sessionId: "s", pinned: true })).entry,
			(await sb.touch({ name: "other", sessionId: "child" })).entry,
		];
		assertScratchQuota(entries, "s", ["c"], 3);
		assertScratchQuota(entries, "s", ["a", "b", "pinned"], 2);
		assertScratchQuota(entries, "child", ["c", "d"], 3);
		expect(() => assertScratchQuota(entries, "s", ["c", "d"], 3)).toThrow(ScratchQuotaError);
		expect(() => assertScratchQuota(entries, "s", ["other"], 2)).toThrow(ScratchQuotaError);
		assertScratchQuota(entries, "s", ["other"], 2, { activeSessionIds: new Set(["child"]) });
	});

	it("tells a live other owner (open session or foreign live pid) from a gone one", async () => {
		const { entry: open } = await sb.touch({ name: "open", sessionId: "p", pid: process.pid });
		const { entry: foreign } = await sb.touch({ name: "foreign", sessionId: "q", pid: process.ppid });
		const now = new Date().toISOString();
		expect([
			hasLiveOtherOwner(open, "c", new Set(["p"])),
			hasLiveOtherOwner(open, "c", new Set()),
			hasLiveOtherOwner(open, "p", new Set(["p"])),
			hasLiveOtherOwner(foreign, "c"),
			hasLiveOtherOwner({ ...foreign, closedAt: now }, "c"),
			hasLiveOtherOwner({ ...foreign, releasedAt: now }, "c"),
		]).toEqual([true, false, false, true, false, false]);
	});

	it("refuses a tool create past the limit, never counts a re-touch, and frees a slot on release", async () => {
		expect(SCRATCH_LIMITS.maxHeldPerSession).toBe(3);
		await withSession(false, async (h) => {
			await h.runTurns([create("one"), create("two"), create("three"), create("one"), create("four")]);
			const results = h.toolResults();
			expect(results.map((r) => r.isError)).toEqual([false, false, false, false, true]);
			expect(fs.existsSync(sb.ws("four"))).toBe(false);
			expectContains(results[4]!.text, ['cannot start holding "four"', "(one, two, three)", 'scratch({action: "release", name})']);
			expect(createEvents(h)).toEqual([
				{ event: "create", name: "one", source: "tool", held: 1, projectTotal: 1 },
				{ event: "create", name: "two", source: "tool", held: 2, projectTotal: 2 },
				{ event: "create", name: "three", source: "tool", held: 3, projectTotal: 3 },
			]);
			expect(h.telemetry().filter((d) => d.event === "quota_refused")).toEqual([
				{ event: "quota_refused", name: "four", held: ["one", "two", "three"], limit: 3 },
			]);

			await h.runTurns([release("one"), create("four")]);
			const [rel, four] = h.toolResults().slice(-2);
			expect(rel!.text).toContain('Released and removed scratch "one"');
			expect(four!.isError).toBe(false);
		});
	});

	it("blocks a guarded write that would auto-register a new workspace past the limit, allows held ones, and lets a child hold its own", async () => {
		await withSession(false, async (h) => {
			await h.runTurns([create("one"), create("two"), create("three")]);
			await h.runTurns([
				sh("mkdir -p .pi/scratch/four/x .pi/scratch/one/y"),
				w(".pi/scratch/two/f.txt", "x"),
				sh("touch .pi/scratch/processes-test-*"),
			]);
			const [blocked, held, glob] = h.toolResults().slice(-3);
			expect([blocked!.isError, held!.isError, glob!.isError]).toEqual([true, false, false]);
			expect([fs.existsSync(sb.ws("four")), fs.existsSync(sb.ws("one", "y"))]).toEqual([false, false]);
			expect((await readRegistry(sb.projectCwd)).map((e) => e.name).sort()).toEqual(["one", "three", "two"]);
			expectContains(blocked!.text, ['cannot start holding "four"', 'scratch({action: "release", name})']);
			expect(h.telemetry().filter((d) => d.event === "quota_refused")).toEqual([
				{ event: "quota_refused", name: "four", held: ["one", "two", "three"], limit: 3 },
			]);

			await withSession(true, async (child) => {
				await child.runTurns([sh("mkdir -p .pi/scratch/child-ws")]);
				expect(child.toolResults().at(-1)!.isError).toBe(false);
				expect((await readRegistry(sb.projectCwd)).find((e) => e.name === "child-ws")?.sessionId).toBe(child.session.sessionId);
				expect(createEvents(child)[0]).toMatchObject({ name: "child-ws", source: "guard", held: 1 });
			});
		});
	});
});

describe("removal is never a touch", () => {
	it("tags rm and rmdir targets as deletions unless the same command also writes them", () => {
		const cmd = "rm -rf .pi/scratch/a; rmdir .pi/scratch/b; rm -rf .pi/scratch/c && mkdir .pi/scratch/c; rm x > .pi/scratch/d/log";
		expect(inspectBashCommand(cmd, sb.projectCwd).writeTargets).toEqual([
			{ path: sb.ws("a"), deletes: true },
			{ path: sb.ws("b"), deletes: true },
			{ path: sb.ws("c"), deletes: false },
			{ path: sb.ws("d", "log"), deletes: false },
			{ path: path.join(resolveCanonicalPath(sb.projectCwd), "x"), deletes: true },
		]);
	});

	it("lets a session at quota rm -rf any workspace without registering it, while the write guard still sees the targets", async () => {
		await sb.touch({ name: "unheld" });
		await mkdir(sb.ws("unregistered", "sub"), { recursive: true });
		await recordScratchSweep(sb.projectCwd, new Date());
		const outside = path.join(sb.sandboxRoot, "outside");
		await mkdir(outside);

		await withSession(false, async (h) => {
			await h.runTurns([create("one"), create("two"), create("three")]);
			await h.runTurns([
				sh("rm -rf .pi/scratch/unheld .pi/scratch/unregistered"),
				sh("rm -rf .pi/scratch/one"),
				sh("rmdir .pi/scratch/two"),
				sh("rm .pi/scratch/.registry.json"),
				sh(`rm -rf ${outside}`),
			]);
			const [unheld, one, two, stateFile, external] = h.toolResults().slice(-5);
			for (const r of [unheld, one, two]) expect(r!.isError, r!.text).toBe(false);
			for (const name of ["unheld", "unregistered", "one", "two"]) expect(fs.existsSync(sb.ws(name)), name).toBe(false);
			expect(stateFile!.text).toContain("managed by the scratch extension");
			expect(external!.text).toContain("Blocked write outside project working directory");
			expect(fs.existsSync(outside)).toBe(true);

			const reg = await readRegistry(sb.projectCwd);
			expect([reg.find((e) => e.name === "unheld")?.sessionId, reg.some((e) => e.name === "unregistered")]).toEqual([undefined, false]);
			expect(createEvents(h).map((d) => d.name)).toEqual(["one", "two", "three"]);
			expect(h.telemetry().some((d) => d.event === "quota_refused")).toBe(false);
		});
	});
});

describe("ownership", () => {
	it("keeps a live owner when a child touches its workspace, and transfers ownership once the owner ends", async () => {
		const [parent, child] = [await sb.startSession(sessionOpts(false)), await sb.startSession(sessionOpts(true))];
		try {
			await parent.runTurns([create("p-ws")]);
			await child.runTurns([sh("touch .pi/scratch/p-ws/f"), create("p-ws"), create("c1"), create("c2"), create("c3")]);
			expect(child.toolResults().map((r) => r.isError)).toEqual([false, false, false, false, false]);
			expect(child.toolResults()[1]!.text).toContain("Another active session owns it");
			expect(createEvents(child).map((d) => d.name)).toEqual(["c1", "c2", "c3"]);
			expect((await readRegistry(sb.projectCwd)).find((e) => e.name === "p-ws")).toMatchObject({
				sessionId: parent.session.sessionId,
				pid: process.pid,
			});

			await parent.dispose();
			await child.runTurns([sh("touch .pi/scratch/p-ws/g")]);
			expect(child.toolResults().at(-1)!.text).toContain('cannot start holding "p-ws"');
			await child.runTurns([release("c1"), sh("touch .pi/scratch/p-ws/g")]);
			const transferred = (await readRegistry(sb.projectCwd)).find((e) => e.name === "p-ws");
			expect(child.toolResults().at(-1)!.isError).toBe(false);
			expect([transferred?.sessionId, transferred?.closedAt]).toEqual([child.session.sessionId, undefined]);
		} finally {
			await child.dispose();
			await parent.dispose();
		}
	});
});

describe("release", () => {
	it("removes a SAFE workspace (including a clean linked worktree) and keeps a REVIEW one with its reasons", async () => {
		initGitRepo(sb.projectCwd);
		commitFile(sb.projectCwd, "a.txt", "a\n", "init");

		await withSession(false, async (h) => {
			const wtPath = sb.ws("wt");
			await h.runTurns([
				sh(`git worktree add -b wt-branch ${wtPath} HEAD`),
				w(".pi/scratch/scratch/notes.md", "draft\n"),
				release("wt"),
				release("scratch"),
			]);
			const [, , relWt, relScratch] = h.toolResults();
			expect(relWt!.text).toContain('Released and removed scratch "wt"');
			expect([fs.existsSync(wtPath), git(sb.projectCwd, ["worktree", "list"]).includes("wt-branch"), relScratch!.isError]).toEqual([
				false,
				false,
				false,
			]);
			expectContains(relScratch!.text, ['Released scratch "scratch" but kept it', "REVIEW — contains non-git files", "release it again"]);
			const reg = await readRegistry(sb.projectCwd);
			expect([reg.map((e) => e.name), Boolean(reg[0]!.releasedAt)]).toEqual([["scratch"], true]);

			const releases = h.telemetry().filter((d) => d.event === "release");
			expect(releases).toMatchObject([
				{ name: "wt", status: "SAFE", removed: true },
				{ name: "scratch", status: "REVIEW", removed: false, reasons: ["contains non-git files"], sizeBytes: 6 },
			]);
			expect(typeof releases[1]!.ageMs).toBe("number");

			await rm(sb.ws("scratch", "notes.md"));
			await h.runTurns([release("scratch")]);
			expect(h.toolResults().at(-1)!.text).toContain('Released and removed scratch "scratch"');
		});
	});

	it("keeps a clean pushed git workspace with gitignored files on release and sweep, while collecting a truly clean one", async () => {
		const bareRemote = createBareRemote(sb.sandboxRoot, "release-ignored", { ".gitignore": ".env\n", "README.md": "seeded\n" });
		const [ignoredPath, cleanPath] = [sb.ws("with-env"), sb.ws("clean-clone")];

		await withSession(false, async (h) => {
			await h.runTurns([
				sh(`git clone ${bareRemote} ${ignoredPath}`),
				w(".pi/scratch/with-env/.env", "TOKEN=local-only\n"),
				sh(`git clone ${bareRemote} ${cleanPath}`),
				release("with-env"),
				release("clean-clone"),
			]);
			const [, , , relIgnored, relClean] = h.toolResults();
			expect([relIgnored!.isError, relClean!.isError]).toEqual([false, false]);
			expect([fs.existsSync(path.join(ignoredPath, ".env")), fs.existsSync(cleanPath)]).toEqual([true, false]);
			expectContains(relIgnored!.text, ['Released scratch "with-env" but kept it', "REVIEW — gitignored files present"]);
			expect(relClean!.text).toContain('Released and removed scratch "clean-clone"');
			expect(h.telemetry().filter((d) => d.event === "release")).toMatchObject([
				{ name: "with-env", status: "REVIEW", removed: false, reasons: ["gitignored files present"] },
				{ name: "clean-clone", status: "SAFE", removed: true },
			]);
		});

		await settleScratchSweeps(sb.host);
		const { entry: sweepClean } = await sb.touch({ name: "sweep-clean" });
		git(sb.projectCwd, ["clone", bareRemote, sweepClean.path]);
		const sweep = await runScheduledSweep({
			cwd: sb.projectCwd,
			intervalMs: SCRATCH_LIMITS.sweepIntervalMs,
			agentDir: sb.agentDir,
			now: Date.now() + SCRATCH_LIMITS.sweepIntervalMs + 1_000,
		});
		expect(sweep?.result.removed.map((r) => r.entry.name)).toEqual(["sweep-clean"]);
		expect(sweep?.result.kept.map((r) => r.entry.name)).toEqual(["with-env"]);
		expect([fs.existsSync(sweepClean.path), fs.existsSync(path.join(ignoredPath, ".env"))]).toEqual([false, true]);

		await rm(path.join(ignoredPath, ".env"));
		const after = await releaseAndCollectScratch({ cwd: sb.projectCwd, name: "with-env", agentDir: sb.agentDir });
		expect([after?.report.status, after?.removed, fs.existsSync(ignoredPath)]).toEqual(["SAFE", true, false]);
	});

	it("refuses to release another active session's SAFE workspace, allows owner release, and allows release once the owner ends", async () => {
		const [parent, child] = [await sb.startSession(sessionOpts(false)), await sb.startSession(sessionOpts(true))];
		try {
			await parent.runTurns([create("parent-keep"), create("parent-self")]);
			const [keepPath, selfPath] = [sb.ws("parent-keep"), sb.ws("parent-self")];
			expect([fs.existsSync(keepPath), fs.existsSync(selfPath)]).toEqual([true, true]);

			await child.runTurns([release("parent-keep")]);
			const refused = child.toolResults().at(-1)!;
			expect(refused.isError).toBe(true);
			expectContains(refused.text, ['Refusing to release scratch directory "parent-keep"', "another active session"]);
			const keepEntry = (await readRegistry(sb.projectCwd)).find((e) => e.name === "parent-keep");
			expect(keepEntry).toMatchObject({ name: "parent-keep", sessionId: parent.session.sessionId, pid: process.pid });
			expect([fs.existsSync(keepPath), keepEntry?.releasedAt, keepEntry?.closedAt]).toEqual([true, undefined, undefined]);
			expect(child.telemetry().filter((d) => d.event === "release")).toEqual([]);

			await parent.runTurns([release("parent-self")]);
			expect(parent.toolResults().at(-1)!.isError).toBe(false);
			expect(parent.toolResults().at(-1)!.text).toContain('Released and removed scratch "parent-self"');
			expect([fs.existsSync(selfPath), (await readRegistry(sb.projectCwd)).map((e) => e.name)]).toEqual([false, ["parent-keep"]]);

			await parent.dispose();
			await child.runTurns([release("parent-keep")]);
			expect(child.toolResults().at(-1)!.isError).toBe(false);
			expect(child.toolResults().at(-1)!.text).toContain('Released and removed scratch "parent-keep"');
			expect([fs.existsSync(keepPath), await readRegistry(sb.projectCwd)]).toEqual([false, []]);
		} finally {
			await child.dispose();
			await parent.dispose();
		}
	});

	it("refuses to release a workspace owned by another live process and allows release once that pid is dead", async () => {
		const { entry: liveForeign } = await sb.touch({ name: "foreign-live", sessionId: "remote-session", pid: process.ppid });
		const deadPid = spawnSync(process.execPath, ["-e", ""]).pid!;
		expect(isPidAlive(deadPid)).toBe(false);
		const { entry: deadForeign } = await sb.touch({ name: "foreign-dead", sessionId: "dead-session", pid: deadPid });
		await recordScratchSweep(sb.projectCwd, new Date());

		await withSession(false, async (h) => {
			await h.runTurns([release("foreign-live"), release("foreign-dead")]);
			const [liveRes, deadRes] = h.toolResults().slice(-2);
			expect([liveRes!.isError, deadRes!.isError]).toEqual([true, false]);
			expect([fs.existsSync(liveForeign.path), fs.existsSync(deadForeign.path)]).toEqual([true, false]);
			expectContains(liveRes!.text, ['Refusing to release scratch directory "foreign-live"', `pid ${process.ppid}`]);
			expect(deadRes!.text).toContain('Released and removed scratch "foreign-dead"');
			const untouched = (await readRegistry(sb.projectCwd)).find((e) => e.name === "foreign-live");
			expect(untouched).toMatchObject({ name: "foreign-live", sessionId: "remote-session", pid: process.ppid });
			expect([untouched?.releasedAt, untouched?.closedAt]).toEqual([undefined, undefined]);

			await expect(
				releaseAndCollectScratch({
					cwd: sb.projectCwd,
					name: "foreign-live",
					sessionId: h.session.sessionId,
					activeSessionIds: sharedState().activeSessionIds,
					agentDir: sb.agentDir,
				}),
			).rejects.toThrow(ScratchOwnershipError);
			expect(fs.existsSync(liveForeign.path)).toBe(true);

			const compat = await releaseAndCollectScratch({ cwd: sb.projectCwd, name: "foreign-live", agentDir: sb.agentDir });
			expect([compat?.removed, fs.existsSync(liveForeign.path)]).toEqual([true, false]);
		});
	});
});

describe("automatic sweep", () => {
	it("runs at most once per interval per project and stamps lastSweepAt only after it runs", async () => {
		const interval = SCRATCH_LIMITS.sweepIntervalMs;
		await sb.touch({ name: "orphan-1" });
		const first = await runScheduledSweep({ cwd: sb.projectCwd, intervalMs: interval, agentDir: sb.agentDir, now: 1_000_000 });
		expect(first?.result.removed.map((r) => r.entry.name)).toEqual(["orphan-1"]);
		expect((await readRegistryState(sb.projectCwd)).lastSweepAt).toBe(new Date(1_000_000).toISOString());

		await sb.touch({ name: "orphan-2" });
		const tooSoon = await runScheduledSweep({
			cwd: sb.projectCwd,
			intervalMs: interval,
			agentDir: sb.agentDir,
			now: 1_000_000 + interval - 1,
		});
		expect([tooSoon, fs.existsSync(sb.ws("orphan-2"))]).toEqual([undefined, true]);
		const later = await runScheduledSweep({ cwd: sb.projectCwd, intervalMs: interval, agentDir: sb.agentDir, now: 1_000_000 + interval });
		expect(later?.result.removed.map((r) => r.entry.name)).toEqual(["orphan-2"]);
	});

	it("sweeps SAFE workspaces at a top-level session start, keeps REVIEW ones, records telemetry, and notifies past the review threshold", async () => {
		await sb.touch({ name: "orphan" });
		for (let i = 0; i < SCRATCH_LIMITS.reviewNoticeThreshold; i += 1) {
			const { entry } = await sb.touch({ name: `draft-${i}` });
			await writeFile(path.join(entry.path, "notes.md"), "x", "utf8");
		}

		await withSession(true, async () => {
			await settleScratchSweeps(sb.host);
			expect([fs.existsSync(sb.ws("orphan")), (await readRegistryState(sb.projectCwd)).lastSweepAt]).toEqual([true, undefined]);
		});

		await withSession(false, async (h) => {
			await settleScratchSweeps(sb.host);
			expect(fs.existsSync(sb.ws("orphan"))).toBe(false);
			expect((await readRegistry(sb.projectCwd)).filter((e) => e.name.startsWith("draft-"))).toHaveLength(
				SCRATCH_LIMITS.reviewNoticeThreshold,
			);
			const n = SCRATCH_LIMITS.reviewNoticeThreshold;
			expect(h.ui.notes).toEqual([
				{
					message: `${n} scratch directories in ${scratchDir(sb.projectCwd)} need review (${n} B); run /scratch gc to review them.`,
					type: "info",
				},
			]);
			expect(h.errors).toEqual([]);
			expect(h.telemetry().find((d) => d.event === "sweep")).toMatchObject({
				trigger: "session_start",
				removed: ["orphan"],
				bytesFreed: 0,
				counts: { PINNED: 0, ACTIVE: 0, SAFE: 1, REVIEW: n },
			});
			await h.session.prompt("/scratch gc --yes");
			expect(
				h
					.telemetry()
					.filter((d) => d.event === "sweep")
					.map((d) => d.trigger),
			).toEqual(["session_start", "manual"]);
		});

		await sb.touch({ name: "orphan-late" });
		await withSession(false, async (again) => {
			await settleScratchSweeps(sb.host);
			expect([fs.existsSync(sb.ws("orphan-late")), again.telemetry().some((d) => d.event === "sweep")]).toEqual([true, false]);
		});
	});
});

function runChildRegistryScript(script: string, args: string[]): Promise<{ code: number; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "-e", script, ...args], {
			env: { ...process.env, PI_CODING_AGENT_DIR: sb.agentDir },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
		child.on("error", reject);
		child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
	});
}

describe("registry concurrency and locking", () => {
	it("serializes concurrent in-process touch, pin, close, sync, sweep, and release updates without lost writes or leftover locks", async () => {
		for (let i = 0; i < 4; i += 1) {
			await sb.touch({ name: `pin-target-${i}`, sessionId: `pin-sess-${i}`, pid: process.pid });
			await sb.touch({ name: `close-target-${i}`, sessionId: `close-sess-${i}`, pid: process.pid });
		}
		await sb.touch({ name: "gc-release-target" });

		const [closeTime, sweepTime] = [new Date(5_000_000), new Date(6_000_000)];
		await Promise.all([
			...Array.from({ length: 12 }, (_, i) => sb.touch({ name: `concurrent-${i}`, sessionId: `touch-sess-${i}`, pid: process.pid })),
			...Array.from({ length: 4 }, (_, i) => setScratchPin(sb.projectCwd, `pin-target-${i}`, true, sb.agentDir)),
			...Array.from({ length: 4 }, (_, i) => markSessionScratchClosed(sb.projectCwd, `close-sess-${i}`, closeTime, sb.agentDir)),
			syncScratchDirs(sb.projectCwd, undefined, sb.agentDir),
			recordScratchSweep(sb.projectCwd, sweepTime),
			releaseAndCollectScratch({ cwd: sb.projectCwd, name: "gc-release-target", agentDir: sb.agentDir }),
		]);

		const state = await readRegistryState(sb.projectCwd);
		const byName = new Map(state.entries.map((e) => [e.name, e]));
		for (let i = 0; i < 12; i += 1)
			expect(byName.get(`concurrent-${i}`), `concurrent-${i}`).toMatchObject({ name: `concurrent-${i}`, sessionId: `touch-sess-${i}` });
		for (let i = 0; i < 4; i += 1) {
			expect(byName.get(`pin-target-${i}`)?.pinned).toBe(true);
			expect([byName.get(`close-target-${i}`)?.closedAt, byName.get(`close-target-${i}`)?.pid]).toEqual([
				closeTime.toISOString(),
				undefined,
			]);
		}
		expect([byName.has("gc-release-target"), state.lastSweepAt, leftoverLocks()]).toEqual([false, sweepTime.toISOString(), []]);
	});

	it("serializes concurrent cross-process registry mutations without lost writes or leftover locks", async () => {
		await sb.touch({ name: "shared-pin", sessionId: "owner-pin", pid: process.pid });
		await sb.touch({ name: "shared-close", sessionId: "owner-close", pid: process.pid });

		const workerScript = `
			const [cwd, agentDir, workerIdx] = process.argv.slice(1);
			const mod = await import(${JSON.stringify(registryModuleUrl)});
			const idx = Number(workerIdx);
			await mod.touchScratch(cwd, { name: \`proc-\${idx}-a\`, sessionId: \`ps-\${idx}\`, pid: process.pid }, agentDir);
			await mod.touchScratch(cwd, { name: \`proc-\${idx}-b\`, sessionId: \`ps-\${idx}\`, pid: process.pid }, agentDir);
			if (idx === 0) await mod.setScratchPin(cwd, "shared-pin", true, agentDir);
			if (idx === 1) await mod.markSessionScratchClosed(cwd, "owner-close", new Date(7_000_000), agentDir);
		`;
		const results = await Promise.all(
			Array.from({ length: 6 }, (_, i) => runChildRegistryScript(workerScript, [sb.projectCwd, sb.agentDir, String(i)])),
		);
		for (const res of results) expect(res.code, res.stderr).toBe(0);

		const byName = new Map((await readRegistry(sb.projectCwd)).map((e) => [e.name, e]));
		for (let i = 0; i < 6; i += 1) expect([byName.has(`proc-${i}-a`), byName.has(`proc-${i}-b`)]).toEqual([true, true]);
		expect(byName.get("shared-pin")?.pinned).toBe(true);
		expect(byName.get("shared-close")?.closedAt).toBe(new Date(7_000_000).toISOString());
		expect(leftoverLocks()).toEqual([]);
	});

	it("recovers stale locks (dead PID and expired age), supports nested re-entry, and verifies ownership before unlinking", async () => {
		const lockPath = registryLockFilePath(sb.projectCwd);
		await mkdir(sb.ws(), { recursive: true });

		const deadPid = spawnSync(process.execPath, ["-e", ""]).pid!;
		expect(isPidAlive(deadPid)).toBe(false);
		await writeFile(lockPath, JSON.stringify({ pid: deadPid, token: "dead-owner", ts: Date.now() }), "utf8");
		await sb.touch({ name: "after-dead-lock", sessionId: "s-dead" });
		expect([(await readRegistry(sb.projectCwd)).some((e) => e.name === "after-dead-lock"), fs.existsSync(lockPath)]).toEqual([true, false]);

		await writeFile(lockPath, JSON.stringify({ pid: process.ppid, token: "aged-owner", ts: Date.now() - 60_000 }), "utf8");
		const reentered = await withRegistryLock(sb.projectCwd, async () => withRegistryLock(sb.projectCwd, async () => "re-entered"), {
			staleMs: 1_000,
			timeoutMs: 2_000,
		});
		expect([reentered, fs.existsSync(lockPath)]).toEqual(["re-entered", false]);

		const replacement = JSON.stringify({ pid: process.ppid, token: "foreign-replacement", ts: Date.now() });
		await withRegistryLock(sb.projectCwd, async () => {
			expect(fs.existsSync(lockPath)).toBe(true);
			await writeFile(lockPath, replacement, "utf8");
		});
		expect([fs.existsSync(lockPath), fs.readFileSync(lockPath, "utf8")]).toEqual([true, replacement]);
		fs.unlinkSync(lockPath);
		expect(leftoverLocks()).toEqual([]);
	});
});

describe("performance optimizations", () => {
	it("skips recursive directory size walks for PINNED, ACTIVE, and includeSize: false inspections", async () => {
		const { entry: pinned } = await sb.touch({ name: "pinned-big", pinned: true });
		await writeFile(path.join(pinned.path, "blob.bin"), "x".repeat(4096), "utf8");
		const pinnedReport = await inspectScratchSafety(pinned);
		expect(pinnedReport).toMatchObject({ status: "PINNED", sizeBytes: 0, isGitRepo: false, isWorktree: false });

		const { entry: active } = await sb.touch({ name: "active-big", sessionId: "live-sess" });
		await writeFile(path.join(active.path, "blob.bin"), "y".repeat(4096), "utf8");
		const activeReport = await inspectScratchSafety(active, { activeSessionIds: new Set(["live-sess"]) });
		expect(activeReport).toMatchObject({ status: "ACTIVE", sizeBytes: 0, isGitRepo: false, isWorktree: false });

		const { entry: review } = await sb.touch({ name: "review-big" });
		await writeFile(path.join(review.path, "draft.txt"), "hello world", "utf8");
		expect(await inspectScratchSafety(review, { includeSize: false })).toMatchObject({ status: "REVIEW", sizeBytes: 0 });
		expect(await inspectScratchSafety(review, { includeSize: true })).toMatchObject({ status: "REVIEW", sizeBytes: 11 });
	});

	it("pipes worktree refs over stdin to git rev-list --max-count=1 and handles many refs without argv explosion", async () => {
		initGitRepo(sb.projectCwd);
		commitFile(sb.projectCwd, "base.txt", "base\n", "init");
		for (let i = 0; i < 60; i++) {
			git(sb.projectCwd, ["branch", `ref-branch-${i}`]);
		}
		const cleanWt = sb.ws("many-refs-clean");
		const unmergedWt = sb.ws("many-refs-unmerged");
		git(sb.projectCwd, ["worktree", "add", "-b", "wt-clean-many", cleanWt, "HEAD"]);
		git(sb.projectCwd, ["worktree", "add", "-b", "wt-unmerged-many", unmergedWt, "HEAD"]);
		git(unmergedWt, ["config", "user.email", "test@example.com"]);
		git(unmergedWt, ["config", "user.name", "Test User"]);
		commitFile(unmergedWt, "one.txt", "1\n", "unmerged 1");
		commitFile(unmergedWt, "two.txt", "2\n", "unmerged 2");

		const synced = await syncScratchDirs(sb.projectCwd, undefined, sb.agentDir);
		expect(await inspectScratchSafety(synced.find((e) => e.name === "many-refs-clean")!, { includeSize: false })).toMatchObject({
			status: "SAFE",
			isWorktree: true,
			sizeBytes: 0,
		});
		expect(await inspectScratchSafety(synced.find((e) => e.name === "many-refs-unmerged")!, { includeSize: false })).toMatchObject({
			status: "REVIEW",
			isWorktree: true,
			reasons: expect.arrayContaining(["unmerged or unpushed commits in worktree"]),
		});
	});

	it("mtime-caches readProjectPolicy with defensive copies and invalidates on updates or removal", async () => {
		const outside = path.join(sb.sandboxRoot, "cached-outside");
		await mkdir(outside, { recursive: true });
		const canonical = await allowProjectPath(sb.projectCwd, outside);

		const first = await readProjectPolicy(sb.projectCwd);
		expect(first.allowedPaths).toEqual([canonical]);
		// Mutating returned allowedPaths must not corrupt the cache.
		first.allowedPaths.push("/mutated/path");
		const second = await readProjectPolicy(sb.projectCwd);
		expect(second.allowedPaths).toEqual([canonical]);

		await denyProjectPath(sb.projectCwd, outside);
		expect((await readProjectPolicy(sb.projectCwd)).allowedPaths).toEqual([]);

		// External write & deletion invalidate via stat metadata.
		await writeFile(policyFilePath(sb.projectCwd), JSON.stringify({ allowedPaths: [outside], defaultTtlMs: 5000 }), "utf8");
		expect(await readProjectPolicy(sb.projectCwd)).toEqual({ allowedPaths: [canonical], defaultTtlMs: 5000 });
		await rm(policyFilePath(sb.projectCwd), { force: true });
		expect(await readProjectPolicy(sb.projectCwd)).toEqual({ allowedPaths: [], defaultTtlMs: 0 });
	});

	it("prefilters bash words cheaply while preserving managed state-file detection", async () => {
		const stateFiles = [policyFilePath(sb.projectCwd)];
		await mkdir(sb.ws(), { recursive: true });
		const clean = inspectBashCommand("pnpm --filter @pika/agent-modules run test:scratch --reporter=verbose", sb.projectCwd, sb.projectCwd, stateFiles);
		expect(clean.namedStateFile).toBeUndefined();

		const flagged = inspectBashCommand("python3 script.py --out=.pi/scratch/POLICY.JSON", sb.projectCwd, sb.projectCwd, stateFiles);
		expect(flagged.namedStateFile).toBe(policyFilePath(sb.projectCwd));
	});

	it("caches isChildSession per sessionManager and invalidates on sessionId change", () => {
		let sid = "s-parent";
		let linked = false;
		const getEntries = vi.fn(() =>
			linked ? [{ type: "custom", customType: "pi-extensions.session-link", data: { parentSessionId: "root" } }] : [],
		);
		const ctx = {
			mode: "rpc",
			sessionManager: {
				getSessionId: () => sid,
				getHeader: () => undefined,
				getEntries,
			},
		} as unknown as Parameters<typeof isChildSession>[0];

		expect(isChildSession(ctx)).toBe(false);
		expect(isChildSession(ctx)).toBe(false);
		expect(getEntries).toHaveBeenCalledTimes(1);

		sid = "s-child";
		linked = true;
		expect(isChildSession(ctx)).toBe(true);
		expect(isChildSession(ctx)).toBe(true);
		expect(getEntries).toHaveBeenCalledTimes(2);
	});
});
