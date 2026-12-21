import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { GrepCursor, GrepResult } from "@ff-labs/fff-node";
import { afterEach, describe, expect, it } from "vitest";
import { fffFileAnnotation } from "../index.ts";
import {
	createBackendTracker,
	createTempDirTracker,
	expectOk,
	gatePauseCode,
	git,
	initGitRepo,
	isPidAlive,
	sleep,
	spawnMockedSidecar,
	waitForCondition,
	waitForPidExit,
	writeFiles,
} from "./support/test-helpers.ts";

const tempDirs = createTempDirTracker("pi-fff-sidecar-");
const backends = createBackendTracker();
const makeTempDir = (label: string) => tempDirs.make(`pi-fff-sidecar-${label}-`);

function initTempGitRepo(repoDir: string): void {
	const tsMetric = (n: number, val: number) =>
		`export const SHARED_MARKER = 'SHARED_MARKER_TOKEN';\nexport function computeMetric${n}(): number {\n\treturn ${val};\n}\n`;
	initGitRepo(
		repoDir,
		{
			"src/alpha.ts": tsMetric(1, 101),
			"src/beta.ts": tsMetric(2, 202),
			"src/nested/gamma.ts": tsMetric(3, 303),
			"docs/architecture.md": "# Architecture\n\nReference token: SHARED_MARKER_TOKEN\n",
			"docs/changelog.md": "# Changelog\n\nReference token: SHARED_MARKER_TOKEN\n",
		},
		{ commitMessage: "init" },
	);
	fs.appendFileSync(path.join(repoDir, "src", "alpha.ts"), "\nexport const UNSTAGED_DIRTY_EDIT = true;\n");
}

function makeAuxDir(baseDir: string, index: number, tokenPrefix: string): string {
	const dir = path.join(baseDir, `aux-${index}`);
	writeFiles(dir, { [`item-${index}.ts`]: `export const token${index} = "${tokenPrefix}_${index}";\n` });
	return dir;
}

afterEach(async () => {
	await backends.cleanup();
	tempDirs.cleanup();
});

describe("SidecarFffBackend", () => {
	it("shares a single @ff-labs/fff-node sidecar and root across 20 concurrent callers (real + symlink paths)", async () => {
		const baseDir = makeTempDir("concurrent");
		const repoDir = path.join(baseDir, "repo");
		const symlinkDir = path.join(baseDir, "repo-symlink");
		const frecencyDbPath = path.join(baseDir, "db", "frecency");
		const historyDbPath = path.join(baseDir, "db", "history");

		initTempGitRepo(repoDir);
		fs.symlinkSync(repoDir, symlinkDir, "dir");

		const canonicalRepo = fs.realpathSync.native(repoDir);
		const backend = backends.make();
		const results = await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				backend.ensureRoot({ basePath: i % 2 === 0 ? repoDir : symlinkDir, kind: "workspace", frecencyDbPath, historyDbPath }),
			),
		);
		expect(results).toHaveLength(20);
		for (const res of results) {
			expect(res.root).toBe(canonicalRepo);
			expect(res.dbFallbackError).toBeUndefined();
		}
		expect(results.filter((r) => r.created === true)).toHaveLength(1);
		expect(results.filter((r) => r.created === false)).toHaveLength(19);

		const pid = backends.trackPid(backend.getPid());
		expect(isPidAlive(pid)).toBe(true);
		expect(expectOk(await backend.healthCheck(canonicalRepo))).toMatchObject({
			pid,
			sharedRoots: 1,
			git: { repositoryFound: true },
			filePicker: { initialized: true },
		});

		let modifiedAlphaAnnotation = "";
		expect(
			await waitForCondition(async () => {
				const search = await backend.fileSearch(canonicalRepo, "alpha.ts");
				const alpha = search.ok ? search.value.items.find((i) => i.relativePath === "src/alpha.ts") : undefined;
				if (!alpha) return false;
				modifiedAlphaAnnotation = fffFileAnnotation(alpha);
				return alpha.gitStatus === "modified" && modifiedAlphaAnnotation.includes("[modified in git]");
			}, 3_000),
		).toBe(true);
		expect(modifiedAlphaAnnotation).toContain("[modified in git]");

		const collected: string[] = [];
		let cursor: GrepCursor | null = null;
		let pages = 0;
		do {
			const page: GrepResult = expectOk(await backend.grep(canonicalRepo, "SHARED_MARKER_TOKEN", { mode: "plain", pageSize: 2, cursor }));
			if (++pages === 1) expect(page.nextCursor).not.toBeNull();
			collected.push(...page.items.map((m) => m.relativePath));
			cursor = page.nextCursor;
		} while (cursor !== null && pages < 10);

		expect(pages).toBeGreaterThanOrEqual(2);
		expect(new Set(collected)).toEqual(
			new Set(["src/alpha.ts", "src/beta.ts", "src/nested/gamma.ts", "docs/architecture.md", "docs/changelog.md"]),
		);

		const regexGrep = expectOk(await backend.grep(canonicalRepo, "computeMetric\\d+\\(\\)", { mode: "regex" }));
		expect(new Set(regexGrep.items.map((m) => m.relativePath))).toEqual(new Set(["src/alpha.ts", "src/beta.ts", "src/nested/gamma.ts"]));

		const mixed = expectOk(await backend.mixedSearch(canonicalRepo, "src"));
		expect(mixed.items.some((e) => e.type === "file")).toBe(true);
		expect(mixed.items.some((e) => e.type === "directory")).toBe(true);
		expect(await backend.scanFiles(canonicalRepo)).toEqual({ ok: true, value: true });
	});

	it("reuses covering parent aux root by default and initializes nested root with exact: true", async () => {
		const baseDir = makeTempDir("aux-covering");
		const parentDir = path.join(baseDir, "parent");
		const nestedDir = path.join(parentDir, "packages", "sub");
		writeFiles(parentDir, { "root-only.ts": "export const rootOnly = 1;\n", "packages/sub/sub-only.ts": "export const subOnly = 2;\n" });

		const canonicalParent = fs.realpathSync.native(parentDir);
		const canonicalNested = fs.realpathSync.native(nestedDir);
		const backend = backends.make();

		expect(await backend.ensureRoot({ basePath: parentDir, kind: "aux" })).toMatchObject({ root: canonicalParent, created: true });
		backends.trackPid(backend.getPid());
		expect(expectOk(await backend.healthCheck(canonicalParent)).sharedRoots).toBe(1);

		expect(await backend.ensureRoot({ basePath: nestedDir, kind: "aux" })).toMatchObject({ root: canonicalParent, created: false });
		expect(expectOk(await backend.healthCheck(canonicalParent)).sharedRoots).toBe(1);

		const exact = await backend.ensureRoot({ basePath: nestedDir, kind: "aux", exact: true });
		expect(exact).toMatchObject({ root: canonicalNested, created: true });
		expect(exact.root).not.toBe(canonicalParent);
		expect(expectOk(await backend.healthCheck(canonicalNested)).sharedRoots).toBe(2);

		const items = expectOk(await backend.fileSearch(canonicalNested, "sub-only.ts")).items.map((i) => i.relativePath);
		expect(items).toContain("sub-only.ts");
		expect(items).not.toContain("root-only.ts");
	});

	it("falls back to db-less mode with persistent dbFallbackError until DB config changes", async () => {
		const baseDir = makeTempDir("db-fallback");
		const repoA = path.join(baseDir, "repo-a");
		const repoB = path.join(baseDir, "repo-b");
		const badDb = path.join(baseDir, "not-a-directory.lmdb");
		const historyDbPath = path.join(baseDir, "history-db");
		writeFiles(baseDir, {
			"repo-a/one.ts": "export const one = 1;\n",
			"repo-b/two.ts": "export const two = 2;\n",
			"not-a-directory.lmdb": "corrupt regular file",
		});

		const backend = backends.make();
		const ensure = (basePath: string, frecencyDbPath = badDb) =>
			backend.ensureRoot({ basePath, kind: "workspace", frecencyDbPath, historyDbPath });

		const first = await ensure(repoA);
		backends.trackPid(backend.getPid());
		expect(first).toMatchObject({ root: fs.realpathSync.native(repoA), created: true });
		expect(first.dbFallbackError?.length).toBeGreaterThan(0);
		expect(expectOk(await backend.healthCheck(first.root)).frecency.initialized).toBe(false);

		expect(await ensure(repoA)).toMatchObject({ created: false, dbFallbackError: first.dbFallbackError });
		expect(await ensure(repoB)).toMatchObject({
			root: fs.realpathSync.native(repoB),
			created: true,
			dbFallbackError: first.dbFallbackError,
		});

		const recovered = await ensure(repoA, path.join(baseDir, "valid-frecency-db"));
		expect(recovered).toMatchObject({ root: first.root, created: true });
		expect(recovered.dbFallbackError).toBeUndefined();
		expect(expectOk(await backend.healthCheck(first.root)).frecency.initialized).toBe(true);
		expect(expectOk(await backend.fileSearch(first.root, "one.ts")).items.map((i) => i.relativePath)).toContain("one.ts");
	});

	it("seamlessly re-ensures and retries once in callWithRoot when an aux root was evicted", async () => {
		const baseDir = makeTempDir("aux-eviction");
		const backend = backends.make();
		const auxRoots: string[] = [];
		for (let i = 0; i < 18; i++) {
			const res = await backend.ensureRoot({ basePath: makeAuxDir(baseDir, i, "EVICTED_TOKEN"), kind: "aux", exact: true });
			expect(res.created).toBe(true);
			auxRoots.push(res.root);
		}
		const pid = backends.trackPid(backend.getPid());
		expect(expectOk(await backend.grep(auxRoots[0]!, "EVICTED_TOKEN_0", { mode: "plain" })).items.map((m) => m.relativePath)).toContain(
			"item-0.ts",
		);
		expect(backend.getPid()).toBe(pid);
	});

	it("recovers from a deadlocked/hung sidecar via watchdog kill, respawn, and automatic root re-ensure", async () => {
		const baseDir = makeTempDir("watchdog");
		const repoDir = path.join(baseDir, "repo");
		const markerPath = path.join(baseDir, "hung-once.marker");
		const fakeSidecarPath = path.join(baseDir, "fake-sidecar.mjs");
		writeFiles(baseDir, {
			"repo/target.ts": "export const needle = 42;\n",
			"fake-sidecar.mjs": `import fs from "node:fs";
const markerPath = ${JSON.stringify(markerPath)};
const ensured = new Set();
process.on("SIGTERM", () => {});
process.on("disconnect", () => {});
setInterval(() => {}, 60_000).unref();
process.on("message", ({ id, method, params } = {}) => {
	if (method === "ensure") { const root = fs.realpathSync.native(params.basePath); ensured.add(root); return process.send({ id, ok: true, value: { root } }); }
	if (method !== "grep") return;
	if (!ensured.has(params.root)) return process.send({ id, ok: false, error: \`FFF root not initialized: \${params.root}\` });
	if (!fs.existsSync(markerPath)) { fs.writeFileSync(markerPath, String(process.pid)); return void setInterval(() => {}, 60_000); }
	process.send({ id, ok: true, value: { ok: true, value: { items: [{ relativePath: "target.ts", fileName: "target.ts", gitStatus: "clean", size: 27, modified: 0, isBinary: false, totalFrecencyScore: 0, accessFrecencyScore: 0, modificationFrecencyScore: 0, lineNumber: 1, col: 13, byteOffset: 0, lineContent: "export const needle = 42;", matchRanges: [[13, 19]] }], totalMatched: 1, totalFilesSearched: 1, totalFiles: 1, filteredFileCount: 1, nextCursor: null } } });
});`,
		});

		const backend = backends.make({ sidecarPath: fakeSidecarPath, callTimeoutMs: 120, ensureTimeoutMs: 2_000 });
		const { root } = await backend.ensureRoot({ basePath: repoDir, kind: "workspace" });
		const hungPid = backends.trackPid(backend.getPid());

		let eventLoopTicks = 0;
		const ticker = setInterval(() => {
			eventLoopTicks++;
		}, 15);
		const startMs = performance.now();
		try {
			await expect(backend.grep(root, "needle")).rejects.toThrow(/timed out/);
		} finally {
			clearInterval(ticker);
		}

		expect(performance.now() - startMs).toBeLessThan(500);
		expect(eventLoopTicks).toBeGreaterThanOrEqual(2);
		expect(await waitForPidExit(hungPid)).toBe(true);
		expect(backend.getPid()).toBeUndefined();

		const recovered = expectOk(await backend.grep(root, "needle"));
		const respawnedPid = backends.trackPid(backend.getPid());
		expect(respawnedPid).not.toBe(hungPid);
		expect(isPidAlive(respawnedPid)).toBe(true);
		expect(recovered.items).toHaveLength(1);
		expect(recovered.items[0]?.relativePath).toBe("target.ts");
	});

	it("handles pre-aborted and mid-flight AbortSignal without killing a healthy sidecar, and respawns after SIGKILL", async () => {
		const baseDir = makeTempDir("crash-and-abort");
		const repoDir = path.join(baseDir, "repo");
		writeFiles(repoDir, { "survivor.ts": "export const alive = true;\n" });

		const backend = backends.make();
		const { root } = await backend.ensureRoot({ basePath: repoDir, kind: "workspace" });
		const originalPid = backends.trackPid(backend.getPid());

		await expect(backend.fileSearch(root, "survivor", undefined, AbortSignal.abort())).rejects.toThrow("Operation aborted");
		await expect(backend.ensureRoot({ basePath: repoDir, kind: "workspace" }, AbortSignal.abort())).rejects.toThrow("Operation aborted");
		expect(backend.getPid()).toBe(originalPid);
		expect(isPidAlive(originalPid)).toBe(true);

		const controller = new AbortController();
		const midFlight = backend.grep(root, "alive", undefined, controller.signal);
		controller.abort();
		await expect(midFlight).rejects.toThrow("Operation aborted");
		expect(backend.getPid()).toBe(originalPid);
		expect(isPidAlive(originalPid)).toBe(true);
		expectOk(await backend.fileSearch(root, "survivor.ts"));
		expect(backend.getPid()).toBe(originalPid);

		process.kill(originalPid, "SIGKILL");
		expect(await waitForPidExit(originalPid)).toBe(true);
		expect(await waitForCondition(() => backend.getPid() === undefined)).toBe(true);

		const respawnedSearch = expectOk(await backend.fileSearch(root, "survivor.ts"));
		const respawnedPid = backends.trackPid(backend.getPid());
		expect(respawnedPid).not.toBe(originalPid);
		expect(isPidAlive(respawnedPid)).toBe(true);
		expect(respawnedSearch.items.map((i) => i.relativePath)).toContain("survivor.ts");
	});

	it("clears the watchdog of an aborted request so a slow sidecar survives past the call deadline", async () => {
		const baseDir = makeTempDir("abort-watchdog");
		const repoDir = path.join(baseDir, "repo");
		const fakeSidecarPath = path.join(baseDir, "fake-sidecar.mjs");
		writeFiles(baseDir, {
			"repo/target.ts": "export const needle = 42;\n",
			"fake-sidecar.mjs": `import fs from "node:fs";\nprocess.on("message", ({ id, method, params } = {}) => { if (method === "ensure") process.send({ id, ok: true, value: { root: fs.realpathSync.native(params.basePath) } }); });\n`,
		});

		const callTimeoutMs = 120;
		const backend = backends.make({ sidecarPath: fakeSidecarPath, callTimeoutMs, ensureTimeoutMs: 2_000 });
		const { root } = await backend.ensureRoot({ basePath: repoDir, kind: "workspace" });
		const pid = backends.trackPid(backend.getPid());

		const controller = new AbortController();
		const aborted = backend.grep(root, "needle", undefined, controller.signal);
		controller.abort();
		await expect(aborted).rejects.toThrow("Operation aborted");

		await sleep(callTimeoutMs * 3);
		expect(backend.getPid()).toBe(pid);
		expect(isPidAlive(pid)).toBe(true);
	});

	it("triggers HEAD-change scanFiles() automatically when a reused git worktree switches commits", async () => {
		const baseDir = makeTempDir("worktree-head-rescan");
		const repoDir = path.join(baseDir, "repo");
		const worktreeDir = path.join(baseDir, "rw-0");
		initGitRepo(repoDir, { "src/commit1.ts": "export const COMMIT_1_MARKER = 'COMMIT_1_ONLY';\n" }, { commitMessage: "commit 1" });
		const commit1 = git(repoDir, "rev-parse", "HEAD");

		writeFiles(repoDir, { "src/commit2-added.ts": "export const COMMIT_2_MARKER = 'COMMIT_2_EXCLUSIVE_TOKEN';\n" });
		git(repoDir, "add", ".");
		git(repoDir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "commit 2");
		const commit2 = git(repoDir, "rev-parse", "HEAD");

		git(repoDir, "worktree", "add", "-q", "--detach", worktreeDir, commit1);
		expect(fs.statSync(path.join(worktreeDir, ".git")).isFile()).toBe(true);

		const backend = backends.make();
		const initial = await backend.ensureRoot({ basePath: worktreeDir, kind: "workspace" });
		const pid = backends.trackPid(backend.getPid());
		expect(initial.created).toBe(true);
		expect(expectOk(await backend.fileSearch(initial.root, "commit2-added.ts")).items.map((i) => i.relativePath)).not.toContain(
			"src/commit2-added.ts",
		);

		git(worktreeDir, "checkout", "-q", commit2);
		const reusedResults = await Promise.all(
			Array.from({ length: 5 }, () => backend.ensureRoot({ basePath: worktreeDir, kind: "workspace" })),
		);
		for (const res of reusedResults) expect(res).toMatchObject({ root: initial.root, created: false });
		expect(backend.getPid()).toBe(pid);

		expect(expectOk(await backend.fileSearch(initial.root, "commit2-added.ts")).items.map((i) => i.relativePath)).toContain(
			"src/commit2-added.ts",
		);
		expect(
			expectOk(await backend.grep(initial.root, "COMMIT_2_EXCLUSIVE_TOKEN", { mode: "plain" })).items.map((m) => m.relativePath),
		).toContain("src/commit2-added.ts");
		expect(expectOk(await backend.healthCheck(initial.root))).toMatchObject({ pid, sharedRoots: 1 });
	});

	it("prunes deleted worktree entries and transparently recycles the idle sidecar once PI_FFF_MAX_DEAD_HANDLES is reached", async () => {
		const baseDir = makeTempDir("dead-worktree-recycle");
		const mainRepo = path.join(baseDir, "main-repo");
		const wt1 = path.join(baseDir, "temp-wt-1");
		const wt2 = path.join(baseDir, "temp-wt-2");
		initTempGitRepo(mainRepo);
		git(mainRepo, "worktree", "add", "-q", "--detach", wt1, "HEAD");
		git(mainRepo, "worktree", "add", "-q", "--detach", wt2, "HEAD");

		const backend = backends.make({ env: { ...process.env, PI_FFF_MAX_DEAD_HANDLES: "2" } });
		const [mainEnsure, wt1Ensure, wt2Ensure] = await Promise.all([
			backend.ensureRoot({ basePath: mainRepo, kind: "workspace" }),
			backend.ensureRoot({ basePath: wt1, kind: "workspace" }),
			backend.ensureRoot({ basePath: wt2, kind: "workspace" }),
		]);
		const oldPid = backends.trackPid(backend.getPid());
		expect(expectOk(await backend.healthCheck(mainEnsure.root))).toMatchObject({ pid: oldPid, sharedRoots: 3 });

		fs.rmSync(wt1, { recursive: true, force: true });
		expect(expectOk(await backend.healthCheck(mainEnsure.root))).toMatchObject({ pid: oldPid, sharedRoots: 2 });
		expect(isPidAlive(oldPid)).toBe(true);

		fs.rmSync(wt2, { recursive: true, force: true });
		expect(expectOk(await backend.healthCheck(mainEnsure.root)).sharedRoots).toBe(1);
		expect(expectOk(await backend.fileSearch(mainEnsure.root, "alpha.ts")).items.map((i) => i.relativePath)).toContain("src/alpha.ts");
		expect(await waitForPidExit(oldPid)).toBe(true);

		expect(expectOk(await backend.grep(mainEnsure.root, "SHARED_MARKER_TOKEN", { mode: "plain" })).items.length).toBeGreaterThan(0);
		const newPid = backends.trackPid(backend.getPid());
		expect(newPid).not.toBe(oldPid);
		expect(isPidAlive(newPid)).toBe(true);
		expect(expectOk(await backend.healthCheck(mainEnsure.root))).toMatchObject({ pid: newPid, sharedRoots: 1 });

		for (const root of [wt1Ensure.root, wt2Ensure.root]) {
			await expect(backend.fileSearch(root, "alpha.ts")).rejects.toThrow(/FFF root not initialized/);
		}
	});

	it("keeps linked git worktrees unpinned/evictable and does not kill the shared sidecar after deleting 10 ephemeral worktrees", async () => {
		const baseDir = makeTempDir("ephemeral-worktrees-no-kill");
		const mainRepo = path.join(baseDir, "main-repo");
		initTempGitRepo(mainRepo);

		// Default PI_FFF_MAX_DEAD_HANDLES (unset): deleting 10 ephemeral worktrees must NOT kill the shared sidecar.
		const envWithoutLimit = { ...process.env };
		delete envWithoutLimit.PI_FFF_MAX_DEAD_HANDLES;
		const backend = backends.make({ env: envWithoutLimit });
		const mainEnsure = await backend.ensureRoot({ basePath: mainRepo, kind: "workspace" });
		const initialPid = backends.trackPid(backend.getPid());

		for (let i = 1; i <= 10; i++) {
			const wt = path.join(baseDir, `ephemeral-wt-${i}`);
			git(mainRepo, "worktree", "add", "-q", "--detach", wt, "HEAD");
			const ensured = await backend.ensureRoot({ basePath: wt, kind: "aux", exact: true });
			expect(ensured.created).toBe(true);
			expect(expectOk(await backend.healthCheck(mainEnsure.root))).toMatchObject({
				pid: initialPid,
				pinnedRoots: 1,
				auxRoots: 1,
			});
			fs.rmSync(wt, { recursive: true, force: true });
			expect(expectOk(await backend.healthCheck(mainEnsure.root))).toMatchObject({
				pid: initialPid,
				sharedRoots: 1,
				pinnedRoots: 1,
				auxRoots: 0,
			});
		}

		await sleep(50);
		expect(backend.getPid()).toBe(initialPid);
		expect(isPidAlive(initialPid)).toBe(true);
		expect(expectOk(await backend.fileSearch(mainEnsure.root, "alpha.ts")).items.map((i) => i.relativePath)).toContain("src/alpha.ts");

		// Even if a caller passes kind="workspace" for >16 live linked worktrees, sidecar keeps them unpinned and LRU-evicts them while keeping mainRepo pinned.
		for (let i = 1; i <= 18; i++) {
			const wt = path.join(baseDir, `live-wt-${i}`);
			git(mainRepo, "worktree", "add", "-q", "--detach", wt, "HEAD");
			await backend.ensureRoot({ basePath: wt, kind: "workspace" });
		}
		const cappedHealth = expectOk(await backend.healthCheck(mainEnsure.root));
		expect(cappedHealth).toMatchObject({ pid: initialPid, pinnedRoots: 1, auxRoots: 16, sharedRoots: 17 });
		expect(backend.getPid()).toBe(initialPid);
	});

	it("counts evicted auxiliary entries in deadHandleCount and recycles the idle sidecar once PI_FFF_MAX_DEAD_HANDLES is reached", async () => {
		const baseDir = makeTempDir("aux-eviction-recycle");
		const workspaceDir = path.join(baseDir, "workspace");
		writeFiles(workspaceDir, { "main.ts": "export const workspaceToken = true;\n" });

		const backend = backends.make({ env: { ...process.env, PI_FFF_MAX_DEAD_HANDLES: "2" } });
		const workspaceEnsure = await backend.ensureRoot({ basePath: workspaceDir, kind: "workspace" });
		const oldPid = backends.trackPid(backend.getPid());
		const ensureAux = (i: number) =>
			backend.ensureRoot({ basePath: makeAuxDir(baseDir, i, "AUX_RECYCLE_TOKEN"), kind: "aux", exact: true });

		for (let i = 0; i < 16; i++) expect((await ensureAux(i)).created).toBe(true);
		expect(expectOk(await backend.healthCheck(workspaceEnsure.root))).toMatchObject({ pid: oldPid, sharedRoots: 17 });
		expect(isPidAlive(oldPid)).toBe(true);

		expect((await ensureAux(16)).created).toBe(true);
		await sleep(50);
		expect(expectOk(await backend.healthCheck(workspaceEnsure.root))).toMatchObject({ pid: oldPid, sharedRoots: 17 });
		expect(isPidAlive(oldPid)).toBe(true);

		const aux17 = await ensureAux(17);
		expect(aux17.created).toBe(true);
		expect(await waitForPidExit(oldPid)).toBe(true);

		expect(expectOk(await backend.grep(aux17.root, "AUX_RECYCLE_TOKEN_17", { mode: "plain" })).items.map((m) => m.relativePath)).toContain(
			"item-17.ts",
		);
		const newPid = backends.trackPid(backend.getPid());
		expect(newPid).not.toBe(oldPid);
		expect(isPidAlive(newPid)).toBe(true);
		expect(expectOk(await backend.healthCheck(workspaceEnsure.root)).pid).toBe(newPid);
	});

	it("counts replaced entries in ensureEntry() on config mismatch and recycles once PI_FFF_MAX_DEAD_HANDLES is reached", async () => {
		const baseDir = makeTempDir("replace-entry-recycle");
		const repoDir = path.join(baseDir, "repo");
		writeFiles(repoDir, { "entry.ts": "export const marker = 'REPLACE_TOKEN';\n" });

		const backend = backends.make({ env: { ...process.env, PI_FFF_MAX_DEAD_HANDLES: "2" } });
		const ensure = (followSymlinks: boolean) => backend.ensureRoot({ basePath: repoDir, kind: "workspace", followSymlinks });

		const initial = await ensure(true);
		expect(initial.created).toBe(true);
		const oldPid = backends.trackPid(backend.getPid());

		expect((await ensure(true)).created).toBe(false);
		expect(backend.getPid()).toBe(oldPid);

		expect((await ensure(false)).created).toBe(true);
		await sleep(50);
		expect(expectOk(await backend.healthCheck(initial.root))).toMatchObject({ pid: oldPid, sharedRoots: 1 });
		expect(isPidAlive(oldPid)).toBe(true);

		expect((await ensure(true)).created).toBe(true);
		expect(await waitForPidExit(oldPid)).toBe(true);

		expect(expectOk(await backend.fileSearch(initial.root, "entry.ts")).items.map((i) => i.relativePath)).toContain("entry.ts");
		const newPid = backends.trackPid(backend.getPid());
		expect(newPid).not.toBe(oldPid);
		expect(isPidAlive(newPid)).toBe(true);
		expect(expectOk(await backend.healthCheck(initial.root))).toMatchObject({ pid: newPid, sharedRoots: 1 });
	});

	it("counts replaced destroyed handles in ensureEntry() without double-counting and recycles once PI_FFF_MAX_DEAD_HANDLES is reached", async () => {
		const baseDir = makeTempDir("destroyed-handle-replace");
		const repoDir = path.join(baseDir, "repo");
		writeFiles(repoDir, { "sample.ts": "export const ok = true;\n" });

		const sidecar = spawnMockedSidecar({
			baseDir,
			env: { PI_FFF_MAX_DEAD_HANDLES: "2" },
			trackPid: backends.trackPid,
			fakeModuleCode: `export class FileFinder {
	constructor() { this._destroyed = false; }
	static create() { return { ok: true, value: new FileFinder() }; }
	get isDestroyed() { return this._destroyed; }
	async waitForScan() { return { ok: true, value: true }; }
	scanFiles() { this._destroyed = true; return { ok: true }; }
	healthCheck() { return { ok: true, value: { version: "test", git: { repositoryFound: false }, filePicker: { initialized: true }, frecency: { initialized: false } } }; }
}`,
		});

		try {
			const ensure = () => sidecar.rpcOk<{ root: string; created: boolean }>("ensure", { basePath: repoDir, kind: "workspace" });
			const { root, created } = await ensure();
			expect(created).toBe(true);

			await sidecar.rpcOk("scanFiles", { root });
			expect((await ensure()).created).toBe(true);

			await sleep(50);
			await sidecar.rpcOk("healthCheck", { root });
			expect(isPidAlive(sidecar.pid)).toBe(true);

			await sidecar.rpcOk("scanFiles", { root });
			expect((await ensure()).created).toBe(true);
			expect(await Promise.race([sidecar.exitPromise, sleep(2_000).then(() => null)])).toEqual({ code: 0, signal: null });
		} finally {
			sidecar.kill();
		}
	});

	async function withHeadScanSidecar(
		label: string,
		pauseOnWaitNumbers: number[],
		fn: (ctx: {
			ensure: () => Promise<{ root: string; created: boolean }>;
			scanHeads: (root: string) => Promise<string[]>;
			waitForGateStart: (n: number) => Promise<void>;
			releaseGate: (n: number) => void;
			setHead: (head: string) => void;
		}) => Promise<void>,
	) {
		const baseDir = makeTempDir(label);
		const repoDir = path.join(baseDir, "repo");
		const headPath = path.join(repoDir, ".git", "HEAD");
		writeFiles(repoDir, { "sample.ts": "export const ok = true;\n", ".git/HEAD": "commit-A\n" });

		const sidecar = spawnMockedSidecar({
			baseDir,
			trackPid: backends.trackPid,
			fakeModuleCode: `import fs from "node:fs";
import path from "node:path";
const headPath = ${JSON.stringify(headPath)};
const pauses = new Set(${JSON.stringify(pauseOnWaitNumbers)});
${gatePauseCode(path.join(baseDir, "gates"))}
export class FileFinder {
	constructor() { this._destroyed = false; this._scanHeads = []; this._waitCount = 0; }
	static create() { return { ok: true, value: new FileFinder() }; }
	get isDestroyed() { return this._destroyed; }
	scanFiles() { this._scanHeads.push(fs.readFileSync(headPath, "utf8").trim()); return { ok: true }; }
	async waitForScan() { const n = ++this._waitCount; if (pauses.has(n)) await waitGate(\`wait-\${n}\`); return { ok: true, value: true }; }
	healthCheck() { return { ok: true, value: { version: "test", scanHeads: [...this._scanHeads], waitCount: this._waitCount, git: { repositoryFound: true }, filePicker: { initialized: true }, frecency: { initialized: false } } }; }
}`,
		});

		try {
			await fn({
				ensure: () => sidecar.rpcOk<{ root: string; created: boolean }>("ensure", { basePath: repoDir, kind: "workspace" }),
				scanHeads: async (root) =>
					(await sidecar.rpcOk<{ ok: boolean; value: { scanHeads: string[] } }>("healthCheck", { root })).value.scanHeads,
				waitForGateStart: (n) => sidecar.waitForGate(`wait-${n}`),
				releaseGate: (n) => sidecar.releaseGate(`wait-${n}`),
				setHead: (head) => fs.writeFileSync(headPath, `${head}\n`),
			});
		} finally {
			sidecar.kill();
		}
	}

	it("defers headState update and triggers a follow-up rescan when HEAD changes during an in-flight scan with a concurrent caller", async () => {
		await withHeadScanSidecar("head-race-concurrent", [2], async (ctx) => {
			const { root, created } = await ctx.ensure();
			expect(created).toBe(true);
			expect(await ctx.scanHeads(root)).toEqual([]);

			ctx.setHead("commit-B");
			const ensureB = ctx.ensure();
			await ctx.waitForGateStart(2);

			ctx.setHead("commit-C");
			const ensureC = ctx.ensure();
			expect(await ctx.scanHeads(root)).toEqual(["commit-B"]);

			ctx.releaseGate(2);
			await Promise.all([ensureB, ensureC]);
			expect(await ctx.scanHeads(root)).toEqual(["commit-B", "commit-C"]);

			await ctx.ensure();
			expect(await ctx.scanHeads(root)).toEqual(["commit-B", "commit-C"]);

			ctx.setHead("commit-D");
			await ctx.ensure();
			expect(await ctx.scanHeads(root)).toEqual(["commit-B", "commit-C", "commit-D"]);
		});
	});

	it("rechecks HEAD after an in-flight scan completes even with no concurrent caller", async () => {
		await withHeadScanSidecar("head-race-single-caller", [2], async (ctx) => {
			const { root } = await ctx.ensure();
			ctx.setHead("commit-B");
			const ensureB = ctx.ensure();
			await ctx.waitForGateStart(2);

			ctx.setHead("commit-C");
			ctx.releaseGate(2);
			await ensureB;
			expect(await ctx.scanHeads(root)).toEqual(["commit-B", "commit-C"]);

			await ctx.ensure();
			expect(await ctx.scanHeads(root)).toEqual(["commit-B", "commit-C"]);
		});
	});

	it("rechecks HEAD after initial create scan completes if HEAD changed during startup scan", async () => {
		await withHeadScanSidecar("head-race-initial-scan", [1], async (ctx) => {
			const ensureInit = ctx.ensure();
			await ctx.waitForGateStart(1);

			ctx.setHead("commit-B");
			ctx.releaseGate(1);
			const { root, created } = await ensureInit;
			expect(created).toBe(true);
			expect(await ctx.scanHeads(root)).toEqual(["commit-B"]);

			await ctx.ensure();
			expect(await ctx.scanHeads(root)).toEqual(["commit-B"]);
		});
	});

	it("rescans cleanly if HEAD flips away and back while an in-flight scan is observed by another caller", async () => {
		await withHeadScanSidecar("head-race-flip-back", [2], async (ctx) => {
			const { root } = await ctx.ensure();
			ctx.setHead("commit-B");
			const ensureB = ctx.ensure();
			await ctx.waitForGateStart(2);

			ctx.setHead("commit-C");
			const ensureC = ctx.ensure();
			await ctx.scanHeads(root);

			ctx.setHead("commit-B");
			ctx.releaseGate(2);
			await Promise.all([ensureB, ensureC]);
			expect(await ctx.scanHeads(root)).toEqual(["commit-B", "commit-B"]);

			await ctx.ensure();
			expect(await ctx.scanHeads(root)).toEqual(["commit-B", "commit-B"]);
		});
	});

	it("coalesces concurrent callers with a new config after awaiting a mismatched in-flight creation", async () => {
		const baseDir = makeTempDir("mismatched-config-coalesce");
		const repoDir = path.join(baseDir, "repo");
		const barrierDir = path.join(baseDir, "barrier");
		writeFiles(baseDir, { "repo/sample.ts": "export const ok = true;\n", "barrier/barrier.ts": "export const barrier = true;\n" });
		const canonicalRepo = fs.realpathSync.native(repoDir);

		const sidecar = spawnMockedSidecar({
			baseDir,
			trackPid: backends.trackPid,
			fakeModuleCode: `import fs from "node:fs";
import path from "node:path";
const targetRepo = ${JSON.stringify(canonicalRepo)};
const repoCreations = [];
let nextId = 0;
${gatePauseCode(path.join(baseDir, "gates"))}
export class FileFinder {
	constructor(options, id) { this._destroyed = false; this._followSymlinks = Boolean(options.followSymlinks); this._id = id; }
	static create(options) {
		const id = options.basePath === targetRepo ? ++nextId : null;
		if (id) repoCreations.push({ id, followSymlinks: Boolean(options.followSymlinks) });
		return { ok: true, value: new FileFinder(options, id) };
	}
	get isDestroyed() { return this._destroyed; }
	async waitForScan() { if (this._id === 1 || this._id === 2) await waitGate(\`create-\${this._id}\`); return { ok: true, value: true }; }
	healthCheck() { return { ok: true, value: { version: "test", repoCreationId: this._id, followSymlinks: this._followSymlinks, repoCreations: [...repoCreations], git: { repositoryFound: false }, filePicker: { initialized: true }, frecency: { initialized: false } } }; }
}`,
		});

		type FakeHealth = {
			ok: boolean;
			value: { repoCreationId: number | null; followSymlinks: boolean; repoCreations: Array<{ id: number; followSymlinks: boolean }> };
		};
		const inFlight: Promise<unknown>[] = [];
		try {
			const ensureOld = sidecar.rpcOk<{ root: string; created: boolean }>("ensure", {
				basePath: repoDir,
				kind: "workspace",
				followSymlinks: true,
			});
			inFlight.push(ensureOld);
			await sidecar.waitForGate("create-1");

			const ensureNewCallers = Array.from({ length: 3 }, () =>
				sidecar.rpcOk<{ root: string; created: boolean }>("ensure", { basePath: repoDir, kind: "workspace", followSymlinks: false }),
			);
			inFlight.push(...ensureNewCallers);

			const { root: barrierRoot } = await sidecar.rpcOk<{ root: string }>("ensure", { basePath: barrierDir, kind: "aux", exact: true });
			sidecar.releaseGate("create-1");
			await sidecar.waitForGate("create-2");

			const expectedCreations = [
				{ id: 1, followSymlinks: true },
				{ id: 2, followSymlinks: false },
			];
			expect((await sidecar.rpcOk<FakeHealth>("healthCheck", { root: barrierRoot })).value.repoCreations).toEqual(expectedCreations);

			sidecar.releaseGate("create-2");
			const [oldRes, ...newResults] = await Promise.all([ensureOld, ...ensureNewCallers]);
			expect(oldRes).toMatchObject({ root: canonicalRepo, created: true });
			for (const res of newResults) expect(res.root).toBe(canonicalRepo);
			expect(newResults.filter((r) => r.created)).toHaveLength(1);
			expect(newResults.filter((r) => !r.created)).toHaveLength(2);

			expect((await sidecar.rpcOk<FakeHealth>("healthCheck", { root: canonicalRepo })).value).toMatchObject({
				repoCreationId: 2,
				followSymlinks: false,
				repoCreations: expectedCreations,
			});
		} finally {
			for (const p of inFlight) p.catch(() => {});
			sidecar.kill();
		}
	});
});
