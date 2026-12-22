/**
 * RFC-011 Prerequisite B tests:
 * - `files.ts`:
 *   1. Synchronous per-peer watch quota reservation BEFORE `await stat(path)` (`63 + 2` concurrent race).
 *   2. Internal `#closedPeers` WeakSet fence + `#disposed` guard across mid-`stat` disconnect, `stat` rejection,
 *      watcher throw, and `shutdown()` during reservation (zero slot leaks, zero zombie watchers).
 *   3. Delayed rename rearming across transient `ENOENT` (unlink + recreate before coalesce timer) AND
 *      peer-close fencing during delayed rename rearming.
 *   4. `onFileWritten(requestedPath)` hook firing strictly after successful `fs.write` (including symlink paths)
 *      and degrading gracefully when the hook throws.
 * - `checkouts.ts`:
 *   1. `Checkouts.rawWorkspaceRoots()` awaiting initial scan and capturing hidden checkouts, internal orchestration
 *      worktrees, configured non-Git folders (`folderCheckout()`), and linked worktree #257+ beyond `LIMITS.maxWorktrees`.
 *   2. Retaining last-known-good roots on transient `locate` / `git worktree list` failures, while pruning removed roots
 *      on subsequent clean scans.
 */

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { type FSWatcher, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { LIMITS, type NodeMessage } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Checkouts, checkoutId, execGit } from "../src/checkouts.ts";
import type { Peer } from "../src/daemon.ts";
import { Files } from "../src/files.ts";
import type { Config } from "../src/store.ts";
import { errorCode, git, tempHome, tempWorkspace, until } from "./support.ts";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function makePeer(name = "peer-1"): { peer: Peer; messages: NodeMessage[]; setClosed: (v: boolean) => void } {
	const messages: NodeMessage[] = [];
	let closed = false;
	const peer: Peer = {
		name,
		get closed() {
			return closed;
		},
		send(message: NodeMessage) {
			messages.push(message);
		},
		buffered: () => 0,
	};
	return {
		peer,
		messages,
		setClosed: (v: boolean) => {
			closed = v;
		},
	};
}

interface FakeWatcher extends EventEmitter {
	closed: boolean;
	close(): void;
}

function createFakeWatcher(): FakeWatcher {
	const emitter = new EventEmitter() as FakeWatcher;
	emitter.closed = false;
	emitter.close = () => {
		emitter.closed = true;
	};
	return emitter;
}

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

describe("RFC-011 Prerequisite B — Files watch hardening & onFileWritten hook", () => {
	it("enforces 64-watch quota synchronously before await stat (63 + 2 concurrent race)", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(
			() => home.cleanup(),
			() => ws.cleanup(),
		);

		const gate = deferred<void>();
		let pauseStat = false;
		const watchers: FakeWatcher[] = [];
		const files = new Files({
			uploads: home.uploads,
			nodeHome: home.home,
			log: () => {},
			statFn: (async (p: Parameters<typeof stat>[0], opts?: Parameters<typeof stat>[1]) => {
				if (pauseStat) await gate.promise;
				return await stat(p, opts as never);
			}) as typeof stat,
			watchFn: (() => {
				const w = createFakeWatcher();
				watchers.push(w);
				return w as unknown as FSWatcher;
			}) as never,
		});
		cleanups.push(() => files.shutdown());

		const { peer } = makePeer();
		const filePaths: string[] = [];
		for (let i = 0; i < LIMITS.maxWatchesPerChannel + 2; i++) {
			const p = join(ws.dir, `f-${i}.txt`);
			writeFileSync(p, `v${i}`);
			filePaths.push(p);
		}

		// Open 63 watches normally.
		const openedIds: string[] = [];
		for (let i = 0; i < LIMITS.maxWatchesPerChannel - 1; i++) {
			openedIds.push(await files.watch(peer, filePaths[i]!));
		}
		expect(files.activeWatchCount).toBe(LIMITS.maxWatchesPerChannel - 1);

		// Pause stat() and launch 2 concurrent watch calls (63 + 2 = 65 > 64).
		pauseStat = true;
		const p64 = files.watch(peer, filePaths[63]!);
		const p65 = files.watch(peer, filePaths[64]!);

		// The second concurrent call MUST fail immediately with "limit" BEFORE stat() resolves!
		await expect(p65).rejects.toMatchObject({ code: "limit" });

		// Resolve stat() -> the 64th call succeeds cleanly.
		gate.resolve();
		const id64 = await p64;
		expect(typeof id64).toBe("string");
		expect(files.activeWatchCount).toBe(LIMITS.maxWatchesPerChannel);
		expect(watchers).toHaveLength(LIMITS.maxWatchesPerChannel);

		// Unwatching one frees a slot so another watch succeeds.
		pauseStat = false;
		await files.request(peer, { type: "fs.unwatch", id: "u1", watch: openedIds[0]! });
		expect(files.activeWatchCount).toBe(LIMITS.maxWatchesPerChannel - 1);
		await files.watch(peer, filePaths[64]!);
		expect(files.activeWatchCount).toBe(LIMITS.maxWatchesPerChannel);
	});

	it("releases watch reservations on stat rejection, watchPath throw, mid-stat closePeer, and mid-stat shutdown", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(
			() => home.cleanup(),
			() => ws.cleanup(),
		);

		const target = join(ws.dir, "ok.txt");
		writeFileSync(target, "hello");
		const missing = join(ws.dir, "missing.txt");

		// 1. stat rejection & watchPath throw must release reservation cleanly (no quota leak).
		let throwOnWatch = true;
		let watchCalls = 0;
		const files1 = new Files({
			uploads: home.uploads,
			nodeHome: home.home,
			log: () => {},
			watchFn: (() => {
				watchCalls++;
				if (throwOnWatch) throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
				return createFakeWatcher() as unknown as FSWatcher;
			}) as never,
		});
		cleanups.push(() => files1.shutdown());

		const { peer: p1 } = makePeer("p1");
		await expect(files1.watch(p1, missing)).rejects.toThrow();
		await expect(files1.watch(p1, target)).rejects.toThrow("EMFILE");
		expect(files1.activeWatchCount).toBe(0);

		// Now verify all 64 slots are still available (zero leaked pending reservations).
		throwOnWatch = false;
		for (let i = 0; i < LIMITS.maxWatchesPerChannel; i++) {
			await files1.watch(p1, target);
		}
		expect(files1.activeWatchCount).toBe(LIMITS.maxWatchesPerChannel);

		// 2. Mid-stat closePeer(peer) via internal #closedPeers WeakSet prevents watcher creation.
		const gate2 = deferred<void>();
		let watchCalls2 = 0;
		const files2 = new Files({
			uploads: home.uploads,
			nodeHome: home.home,
			log: () => {},
			statFn: (async (p: Parameters<typeof stat>[0], opts?: Parameters<typeof stat>[1]) => {
				await gate2.promise;
				return await stat(p, opts as never);
			}) as typeof stat,
			watchFn: (() => {
				watchCalls2++;
				return createFakeWatcher() as unknown as FSWatcher;
			}) as never,
		});
		cleanups.push(() => files2.shutdown());

		// Note: peer.closed intentionally stays false to verify internal #closedPeers WeakSet alone fences it!
		const { peer: p2 } = makePeer("p2");
		const inflightWatch = files2.watch(p2, target);
		files2.closePeer(p2);
		gate2.resolve();
		await expect(inflightWatch).rejects.toMatchObject({ code: "exited" });
		expect(watchCalls2).toBe(0);
		expect(files2.activeWatchCount).toBe(0);

		// 3. Mid-stat shutdown() prevents watcher creation and leaks zero watchers.
		const gate3 = deferred<void>();
		let watchCalls3 = 0;
		const files3 = new Files({
			uploads: home.uploads,
			nodeHome: home.home,
			log: () => {},
			statFn: (async (p: Parameters<typeof stat>[0], opts?: Parameters<typeof stat>[1]) => {
				await gate3.promise;
				return await stat(p, opts as never);
			}) as typeof stat,
			watchFn: (() => {
				watchCalls3++;
				return createFakeWatcher() as unknown as FSWatcher;
			}) as never,
		});
		const { peer: p3 } = makePeer("p3");
		const inflightShutdown = files3.watch(p3, target);
		files3.shutdown();
		gate3.resolve();
		await expect(inflightShutdown).rejects.toMatchObject({ code: "exited" });
		expect(watchCalls3).toBe(0);
		expect(files3.activeWatchCount).toBe(0);
		expect(watchCalls).toBe(LIMITS.maxWatchesPerChannel + 1);
	});

	it("re-arms file watches cleanly across transient ENOENT rename and fences delayed rearm after closePeer", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(
			() => home.cleanup(),
			() => ws.cleanup(),
		);

		const watchers: FakeWatcher[] = [];
		const files = new Files({
			uploads: home.uploads,
			nodeHome: home.home,
			log: () => {},
			watchFn: (() => {
				const w = createFakeWatcher();
				watchers.push(w);
				return w as unknown as FSWatcher;
			}) as never,
		});
		cleanups.push(() => files.shutdown());

		// Case A: transient ENOENT during rename -> recreated before coalesce timer -> re-arms on new inode!
		const fileA = join(ws.dir, "rearm.ts");
		writeFileSync(fileA, "v1");
		const { peer: peerA, messages: msgA } = makePeer("peerA");
		const watchIdA = await files.watch(peerA, fileA);
		expect(watchers).toHaveLength(1);
		const w1 = watchers[0]!;

		// Unlink fileA (transient ENOENT), emit rename while fileA does not exist yet.
		rmSync(fileA);
		w1.emit("change", "rename");
		// Must NOT have re-armed yet (still only 1 watcher).
		expect(watchers).toHaveLength(1);

		// Recreate fileA before timing.watchCoalesceMs (100 ms) fires.
		writeFileSync(fileA, "v2");

		// Wait for #fire to deliver "rename" AND re-arm watcher #2.
		await until(
			() => msgA.some((m) => m.type === "fs.changed" && m.watch === watchIdA && m.kind === "rename"),
			3_000,
			"delayed rename event",
		);
		expect(w1.closed).toBe(true);
		expect(watchers).toHaveLength(2);
		expect(files.activeWatchCount).toBe(1);
		expect(msgA.some((m) => m.type === "fs.changed" && m.kind === "gone")).toBe(false);

		// Subsequent edits on the newly re-armed watcher #2 MUST still fire!
		const w2 = watchers[1]!;
		w2.emit("change", "change");
		await until(
			() => msgA.filter((m) => m.type === "fs.changed" && m.watch === watchIdA).length >= 2,
			3_000,
			"subsequent change after delayed rearm",
		);

		// Case B: peer disconnects while delayed rename rearm timer is pending -> zero rearm & zero events!
		const fileB = join(ws.dir, "rearm-closed.ts");
		writeFileSync(fileB, "v1");
		const { peer: peerB, messages: msgB } = makePeer("peerB");
		await files.watch(peerB, fileB);
		const countBeforeClose = watchers.length;
		const wB = watchers.at(-1)!;
		rmSync(fileB);
		wB.emit("change", "rename");
		writeFileSync(fileB, "v2");
		files.closePeer(peerB);

		// Wait past coalesce interval -> must NOT create a new watcher or send fs.changed to peerB.
		await new Promise((r) => setTimeout(r, 180));
		expect(watchers).toHaveLength(countBeforeClose);
		expect(wB.closed).toBe(true);
		expect(msgB).toHaveLength(0);
	});

	it("fires onFileWritten after successful fs.write (including symlink paths) and isolates hook errors", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(
			() => home.cleanup(),
			() => ws.cleanup(),
		);

		const writtenPaths: string[] = [];
		const logs: string[] = [];
		let shouldThrow = false;
		const files = new Files({
			uploads: home.uploads,
			nodeHome: home.home,
			log: (line) => logs.push(line),
			onFileWritten: (requestedPath) => {
				writtenPaths.push(requestedPath);
				if (shouldThrow) throw new Error("hook boom");
			},
		});
		cleanups.push(() => files.shutdown());

		const realTarget = join(ws.dir, "real.ts");
		const linkPath = join(ws.dir, "link.ts");
		writeFileSync(realTarget, "old");
		symlinkSync(realTarget, linkPath);

		// Conflict must NOT trigger onFileWritten.
		await expect(files.write(linkPath, Buffer.from("new"), { hash: sha("wrong") })).rejects.toMatchObject({
			code: "conflict",
		});
		expect(writtenPaths).toEqual([]);

		// Successful write triggers onFileWritten with the exact requestedPath.
		const stat1 = await files.write(linkPath, Buffer.from("new"), { hash: sha("old") });
		expect(writtenPaths).toEqual([linkPath]);

		// Throwing hook is caught, logged, and does NOT fail fs.write.
		shouldThrow = true;
		const stat2 = await files.write(linkPath, Buffer.from("newer"), { hash: stat1.hash! });
		expect(stat2.hash).toBe(sha("newer"));
		expect(writtenPaths).toEqual([linkPath, linkPath]);
		expect(logs.some((line) => line.includes("onFileWritten hook failed") && line.includes("hook boom"))).toBe(true);
	});
});

describe("RFC-011 Prerequisite B — Checkouts.rawWorkspaceRoots() pre-truncation & resilience", () => {
	const initRepo = (dir: string) => {
		mkdirSync(dir, { recursive: true });
		git(dir, "init", "-q");
		git(dir, "commit", "-q", "--allow-empty", "-m", "init");
		return realpathSync(dir);
	};

	it("captures hidden checkouts, internal orchestration worktrees, and non-Git configured folders before filtering", async () => {
		const ws = tempWorkspace();
		cleanups.push(() => ws.cleanup());

		const scanRoot = join(ws.dir, "projects");
		const repoMain = initRepo(join(scanRoot, "app"));
		const userWtPath = join(ws.dir, "app-feat");
		git(repoMain, "worktree", "add", "-q", "-b", "feat/demo", userWtPath);
		const userWt = realpathSync(userWtPath);

		// Internal orchestration worktree under <commonDir>/herder/worktrees/ and branch pika/worker/*
		const internalWtDir = join(repoMain, ".git", "herder", "worktrees", "run-1", "rw-0");
		mkdirSync(join(repoMain, ".git", "herder", "worktrees", "run-1"), { recursive: true });
		git(repoMain, "worktree", "add", "-q", "-b", "pika/worker/w-1-abcdef", internalWtDir);
		const internalWt = realpathSync(internalWtDir);

		// Hidden git checkout
		const repoHidden = initRepo(join(scanRoot, "hidden-repo"));
		const hiddenId = checkoutId(realpathSync(join(repoHidden, ".git")));

		// Non-Git configured folder
		const plainFolderRaw = join(ws.dir, "notes-folder");
		mkdirSync(plainFolderRaw, { recursive: true });
		const plainFolder = realpathSync(plainFolderRaw);

		const cfg: Config = {
			version: 1,
			roots: [scanRoot],
			checkouts: [plainFolderRaw],
			hiddenCheckouts: [hiddenId],
		};

		const checkouts = new Checkouts({
			config: () => cfg,
			save: () => {},
			terminalCwds: () => [],
			scanned: () => {},
			log: () => {},
			rescanMs: 600_000,
		});
		cleanups.push(() => checkouts.dispose());

		// Calling rawWorkspaceRoots() before any manual scan() MUST await the initial scan!
		const rawRoots = await checkouts.rawWorkspaceRoots();

		// Visible list omits hidden-repo AND omits internal orchestration worktree.
		expect(checkouts.list.checkouts.map((c) => c.path)).not.toContain(repoHidden);
		const listedMain = checkouts.list.checkouts.find((c) => c.path === repoMain);
		expect(listedMain?.worktrees.map((w) => w.path)).toEqual([repoMain, userWt]);
		expect(listedMain?.worktrees.map((w) => w.path)).not.toContain(internalWt);

		// rawWorkspaceRoots() MUST contain ALL 5 canonical roots!
		expect(rawRoots.has(repoMain)).toBe(true);
		expect(rawRoots.has(userWt)).toBe(true);
		expect(rawRoots.has(internalWt)).toBe(true);
		expect(rawRoots.has(repoHidden)).toBe(true);
		expect(rawRoots.has(plainFolder)).toBe(true);
	});

	it("captures linked worktree #257+ beyond LIMITS.maxWorktrees and retains roots across transient git failures", async () => {
		const ws = tempWorkspace();
		cleanups.push(() => ws.cleanup());

		const repoMain = initRepo(join(ws.dir, "many-wt"));
		const plainFolderRaw = join(ws.dir, "plain-keep");
		mkdirSync(plainFolderRaw, { recursive: true });
		const plainFolder = realpathSync(plainFolderRaw);

		const shaHead = "a".repeat(40);
		const totalWorktrees = LIMITS.maxWorktrees + 1; // 257 worktrees
		const syntheticPaths = [repoMain, ...Array.from({ length: LIMITS.maxWorktrees }, (_, i) => join(ws.dir, `wt-${i + 1}`))];
		const porcelain257 = `${syntheticPaths
			.map((p, i) => `worktree ${p}\0HEAD ${shaHead}\0branch refs/heads/${i === 0 ? "main" : `b-${i}`}\0`)
			.join("\0")}\0`;

		let mode: "ok_257" | "transient_revparse" | "transient_worktree" | "ok_real" = "ok_257";
		let cfg: Config = {
			version: 1,
			roots: [],
			checkouts: [repoMain, plainFolderRaw],
		};

		const checkouts = new Checkouts({
			config: () => cfg,
			save: () => {},
			terminalCwds: () => [],
			scanned: () => {},
			log: () => {},
			rescanMs: 600_000,
			execGit: async (args, options) => {
				if (mode === "transient_revparse" && args.includes("rev-parse")) {
					return { code: null, stdout: Buffer.alloc(0), stderr: Buffer.from("timeout") };
				}
				if (mode === "transient_worktree" && args.includes("worktree")) {
					return { code: 128, stdout: Buffer.alloc(0), stderr: Buffer.from("transient lock error") };
				}
				if (mode === "ok_257" && args.includes("worktree")) {
					return { code: 0, stdout: Buffer.from(porcelain257, "utf8"), stderr: Buffer.alloc(0) };
				}
				return await execGit(args, options);
			},
		});
		cleanups.push(() => checkouts.dispose());

		// 1. Initial scan with 257 worktrees: UI list truncates to 256, rawWorkspaceRoots() keeps all 257 + plainFolder!
		const roots1 = await checkouts.rawWorkspaceRoots();
		const listedRepo = checkouts.list.checkouts.find((c) => c.path === repoMain);
		expect(listedRepo?.truncated).toBe(true);
		expect(listedRepo?.worktrees).toHaveLength(LIMITS.maxWorktrees);
		expect(listedRepo?.worktrees.map((w) => w.path)).not.toContain(syntheticPaths[totalWorktrees - 1]!);

		expect(roots1.has(repoMain)).toBe(true);
		expect(roots1.has(syntheticPaths[totalWorktrees - 1]!)).toBe(true); // worktree #257!
		expect(roots1.has(plainFolder)).toBe(true);
		expect(roots1.size).toBe(totalWorktrees + 1);

		// 2. Transient rev-parse timeout (code: null) MUST retain all last-known-good roots!
		mode = "transient_revparse";
		await checkouts.scan();
		const rootsAfterTimeout = await checkouts.rawWorkspaceRoots();
		expect(rootsAfterTimeout.has(syntheticPaths[totalWorktrees - 1]!)).toBe(true);
		expect(rootsAfterTimeout.has(plainFolder)).toBe(true);
		expect(rootsAfterTimeout.size).toBe(totalWorktrees + 1);

		// 3. Transient git worktree list error (code: 128) MUST also retain last-known-good roots!
		mode = "transient_worktree";
		await checkouts.scan();
		const rootsAfterWtErr = await checkouts.rawWorkspaceRoots();
		expect(rootsAfterWtErr.has(syntheticPaths[totalWorktrees - 1]!)).toBe(true);
		expect(rootsAfterWtErr.has(plainFolder)).toBe(true);
		expect(rootsAfterWtErr.size).toBe(totalWorktrees + 1);

		// 4. Clean scan after removing plainFolder & synthetic worktrees prunes removed roots cleanly.
		mode = "ok_real";
		cfg = { version: 1, roots: [], checkouts: [repoMain] };
		await checkouts.scan();
		const rootsClean = await checkouts.rawWorkspaceRoots();
		expect([...rootsClean]).toEqual([repoMain]);
		expect(errorCode(new Error("sanity"))).toBe("io");
	});
});
