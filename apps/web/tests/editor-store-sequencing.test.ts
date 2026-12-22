/**
 * RFC-011 Prerequisite C acceptance tests:
 * Race-free `EditorStore` sequencing, per-operation async guards, authoritative single-BOM extraction/synthesis,
 * hunk-revert BOM unity (`DiffReviewControls.applyDiffHunkRevert`), and decoupled write/echo ownership.
 */

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { NodeRequestError } from "../src/nodes/channel";
import { LIMITS, type NodeEvent, type Requests, type RequestType, type Results, type Stat } from "../src/nodes/contract";
import {
	type DidSaveEvent,
	type DiffTab,
	EditorStore,
	type FileTab,
	isDirty,
	splitLeadingBom,
	synthesizeDiskText,
} from "../src/nodes/editor";
import { type FilesChannel, NodeFiles } from "../src/nodes/files";
import { applyDiffHunkRevert } from "../src/nodes/workspace/DiffReviewControls";
import { computeDiffHunks } from "../src/nodes/workspace/reviewComments";

const sha = (data: string) => createHash("sha256").update(data, "utf8").digest("hex");
const utf8Len = (s: string) => new TextEncoder().encode(s).length;
const reqErr = (code: string, message = code, current?: Stat) =>
	new NodeRequestError({ code: code as never, message, ...(current ? { current } : {}) });

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

interface PendingRpc<K extends RequestType = RequestType> {
	type: K;
	params: Requests[K];
	resolve: (result: Results[K]) => void;
	reject: (error: unknown) => void;
}

/** Deterministic controllable `NodeFiles` mock supporting paused RPCs, watch rejection, and synthetic events. */
class ControllableFs {
	readonly files = new Map<string, { data: string; mtimeMs: number; binary?: boolean }>();
	readonly index = new Map<string, string>();
	readonly head = new Map<string, string>();
	readonly watches = new Map<string, string>();
	readonly writes: Array<{ path: string; data: string; expected: unknown }> = [];
	readonly pending: PendingRpc[] = [];
	pauseTypes = new Set<RequestType>();
	failWatchPaths = new Set<string>();
	enforceMaxReadBytesOnWrite = false;
	#clock = 1_000;
	#watchSeq = 0;
	#listeners = new Set<(event: NodeEvent) => void>();
	readonly nodeFiles: NodeFiles;

	constructor() {
		const channel: FilesChannel = {
			request: <K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> => {
				if (this.pauseTypes.has(type)) {
					const d = deferred<Results[K]>();
					this.pending.push({
						type,
						params,
						resolve: d.resolve as (r: Results[RequestType]) => void,
						reject: d.reject,
					});
					return d.promise;
				}
				return this.execute(type, params);
			},
			onEvent: (listener: (event: NodeEvent) => void) => {
				this.#listeners.add(listener);
				return () => this.#listeners.delete(listener);
			},
		};
		this.nodeFiles = new NodeFiles(channel);
	}

	stat(path: string): Stat | undefined {
		const f = this.files.get(path);
		if (!f) return undefined;
		return { size: utf8Len(f.data), mtimeMs: f.mtimeMs, hash: sha(f.data) };
	}

	put(path: string, data: string, opts: { binary?: boolean; silent?: boolean } = {}): Stat {
		this.files.set(path, { data, mtimeMs: (this.#clock += 10), ...(opts.binary ? { binary: true } : {}) });
		if (!opts.silent) this.emitChanged(path, "change");
		return this.stat(path)!;
	}

	emitChanged(path: string, kind: "change" | "rename" | "gone" = "change"): void {
		for (const [id, watched] of [...this.watches]) {
			if (watched === path) {
				if (kind === "gone") this.watches.delete(id);
				for (const listener of [...this.#listeners]) listener({ type: "fs.changed", watch: id, path, kind });
			}
		}
	}

	takePending<K extends RequestType>(type: K, match?: (params: Requests[K]) => boolean): PendingRpc<K> {
		const idx = this.pending.findIndex((p) => p.type === type && (!match || match(p.params as Requests[K])));
		if (idx < 0) throw new Error(`no pending ${type}`);
		return this.pending.splice(idx, 1)[0] as unknown as PendingRpc<K>;
	}

	async execute<K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> {
		switch (type) {
			case "fs.read": {
				const p = (params as Requests["fs.read"]).path;
				const f = this.files.get(p);
				if (!f) throw reqErr("not_found", `${p} missing`);
				if (utf8Len(f.data) > LIMITS.maxReadBytes) throw reqErr("too_large", `${p} too large`);
				return {
					encoding: f.binary ? "base64" : "utf8",
					data: f.binary ? "AAEC" : f.data,
					stat: this.stat(p)!,
				} as Results[K];
			}
			case "fs.write": {
				const req = params as Requests["fs.write"];
				this.writes.push({ path: req.path, data: req.data, expected: req.expected });
				if (this.enforceMaxReadBytesOnWrite && utf8Len(req.data) > LIMITS.maxReadBytes) {
					throw reqErr("too_large", "payload exceeds maxReadBytes");
				}
				const current = this.stat(req.path);
				const exp = req.expected;
				const ok =
					"absent" in exp
						? !current
						: current !== undefined &&
							("hash" in exp ? current.hash === exp.hash : current.mtimeMs === exp.mtimeMs && current.size === exp.size);
				if (!ok) throw reqErr("conflict", `${req.path} changed`, current);
				const stat = this.put(req.path, req.data);
				return { stat } as Results[K];
			}
			case "fs.watch": {
				const p = (params as Requests["fs.watch"]).path;
				if (this.failWatchPaths.has(p)) throw reqErr("limit", "watch cap reached");
				if (!this.files.has(p)) throw reqErr("not_found", `${p} missing`);
				const watch = `w${++this.#watchSeq}`;
				this.watches.set(watch, p);
				return { watch } as Results[K];
			}
			case "fs.unwatch": {
				this.watches.delete((params as Requests["fs.unwatch"]).watch);
				return {} as Results[K];
			}
			case "fs.gitShow": {
				const req = params as Requests["fs.gitShow"];
				const content = (req.ref === "HEAD" ? this.head : this.index).get(req.path);
				if (content === undefined) throw reqErr("not_found", `${req.path} not in ${req.ref}`);
				return { encoding: "utf8", data: content } as Results[K];
			}
			default:
				throw reqErr("unsupported", `unsupported ${type}`);
		}
	}

	dispose(): void {
		this.nodeFiles.dispose();
		this.#listeners.clear();
	}
}

const flush = async (ticks = 6) => {
	for (let i = 0; i < ticks; i++) await Promise.resolve();
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const A = "/repo/a.ts";
const KA = `file:${A}`;

const fileTab = (store: EditorStore, path = A): FileTab => {
	const t = store.tab(`file:${path}`);
	if (t?.kind !== "file") throw new Error(`missing file tab ${path}`);
	return t;
};

const diffTab = (store: EditorStore, mode: "worktree" | "staged" | "untracked", path = A): DiffTab => {
	const t = store.tab(`diff:${mode}:${path}`);
	if (t?.kind !== "diff") throw new Error(`missing diff tab ${mode}:${path}`);
	return t;
};

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

const track = <T extends { dispose(): void }>(x: T): T => {
	cleanups.push(() => x.dispose());
	return x;
};

describe("RFC-011 Prerequisite C — per-operation async guards & sequencing", () => {
	it("drops older overlapping #verify() and pre-save #verify() while preserving typing during #verify()", async () => {
		const fs = track(new ControllableFs());
		fs.put(A, "v1\n");
		const store = track(new EditorStore({ echoWindowMs: 50 }));
		store.setFiles(fs.nodeFiles);
		await store.open(A);
		expect(fileTab(store).body).toMatchObject({ kind: "text", text: "v1\n", saved: "v1\n" });

		// 1. Overlapping #verify(): #1 (stale v2) resolves AFTER #2 (fresh v3) -> #1 MUST be dropped!
		fs.pauseTypes.add("fs.read");
		fs.put(A, "v2\n"); // triggers verify #1
		const read1 = fs.takePending("fs.read");
		const snapV2 = { encoding: "utf8" as const, data: "v2\n", stat: fs.stat(A)! };

		fs.put(A, "v3\n"); // triggers verify #2
		const read2 = fs.takePending("fs.read");
		const snapV3 = { encoding: "utf8" as const, data: "v3\n", stat: fs.stat(A)! };

		read2.resolve(snapV3);
		await flush();
		expect(fileTab(store).body).toMatchObject({ text: "v3\n", saved: "v3\n" });

		// Now resolve older read #1 -> MUST NOT overwrite v3 with v2!
		read1.resolve(snapV2);
		await flush();
		expect(fileTab(store).body).toMatchObject({ text: "v3\n", saved: "v3\n" });

		// 2. Pre-save #verify() vs save: verify starts before save, save completes, THEN stale verify resolves -> dropped!
		fs.put(A, "v3-disk\n"); // starts pre-save verify
		const preSaveVerify = fs.takePending("fs.read");
		const staleDiskSnap = { encoding: "utf8" as const, data: "v3-disk\n", stat: fs.stat(A)! };

		// Reset disk back to v3 stat so save succeeds with expected stat (simulating verify read racing save)
		const curBody = fileTab(store).body;
		fs.files.set(A, { data: "v3\n", mtimeMs: curBody.kind === "text" ? curBody.stat.mtimeMs : 0 });
		store.edit(KA, "mine-saved\n");
		expect(await store.save(KA)).toBe("saved");
		expect(fileTab(store).body).toMatchObject({ text: "mine-saved\n", saved: "mine-saved\n" });

		// Now stale pre-save verify resolves AFTER save finished -> verifySeq rejects it cleanly!
		preSaveVerify.resolve(staleDiskSnap);
		await flush();
		expect(fileTab(store).body).toMatchObject({ text: "mine-saved\n", saved: "mine-saved\n" });
		expect(fileTab(store).disk).toBeUndefined();

		// 3. Typing during #verify(): edit() must NOT bump verifySeq so external disk change surfaces as disk.changed!
		fs.pauseTypes.delete("fs.read");
		await wait(80); // let save echo window expire and its post-echo verify finish cleanly
		await flush();
		fs.pauseTypes.add("fs.read");
		fs.put(A, "external-v4\n");
		const verifyWhileTyping = fs.takePending("fs.read");
		const snapV4 = { encoding: "utf8" as const, data: "external-v4\n", stat: fs.stat(A)! };

		// User types BEFORE verify resolves!
		store.edit(KA, "my-typing\n");
		verifyWhileTyping.resolve(snapV4);
		await flush();
		expect(fileTab(store)).toMatchObject({
			body: { text: "my-typing\n", saved: "mine-saved\n" },
			disk: { kind: "changed", text: "external-v4\n", hasLeadingBom: false },
		});
	});

	it("guards watch.ready by watch-instance identity during reconnect setFiles(), deletes failed watches, and exposes awaitable barrier", async () => {
		const fs1 = track(new ControllableFs());
		fs1.put(A, "v1\n");
		const store = track(new EditorStore());
		store.setFiles(fs1.nodeFiles);
		await store.open(A);
		expect(fileTab(store).watched).toBe(true);

		// Reconnect onto fs2 where BOTH fs.watch and fs.read run simultaneously!
		const fs2 = track(new ControllableFs());
		fs2.put(A, "v2-on-new-channel\n");
		fs2.pauseTypes.add("fs.watch");
		fs2.pauseTypes.add("fs.read");

		const barrier = store.setFiles(fs2.nodeFiles);
		expect(fileTab(store).watched).toBe(false);

		const watchReq = fs2.takePending("fs.watch");
		const verifyRead = fs2.takePending("fs.read");

		// #verify finishes FIRST (bumping verifySeq!) BEFORE watch.ready resolves!
		verifyRead.resolve(await fs2.execute("fs.read", verifyRead.params));
		await flush();
		expect(fileTab(store).body).toMatchObject({ text: "v2-on-new-channel\n", saved: "v2-on-new-channel\n" });
		expect(fileTab(store).watched).toBe(false);

		// Now watch.ready resolves -> MUST NOT be discarded by #verify's verifySeq!
		watchReq.resolve(await fs2.execute("fs.watch", watchReq.params));
		await barrier;
		await store.whenVerified();
		expect(fileTab(store).watched).toBe(true);

		// Now reconnect onto fs3 where fs.watch FAILS (watch.ready === false) -> #watches.delete(path) runs cleanly!
		const fs3 = track(new ControllableFs());
		fs3.put(A, "v3\n");
		fs3.failWatchPaths.add(A);
		await store.setFiles(fs3.nodeFiles);
		expect(fileTab(store).watched).toBe(false);

		// After failure is cleared, a subsequent save re-establishes the watch cleanly (proving dead entry was deleted!).
		fs3.failWatchPaths.delete(A);
		store.edit(KA, "v3-edited\n");
		expect(await store.save(KA)).toBe("saved");
		await flush();
		expect(fileTab(store).watched).toBe(true);
	});

	it("keeps CompareView working when typing during compare(), and discards stale compare() success & error after reload/save/close-reopen", async () => {
		const fs = track(new ControllableFs());
		fs.put(A, "base\n");
		const store = track(new EditorStore({ echoWindowMs: 50 }));
		store.setFiles(fs.nodeFiles);
		await store.open(A);

		// Trigger conflict (disk.text is initially undefined).
		fs.put(A, "\uFEFFtheirs\n", { silent: true });
		store.edit(KA, "mine-1\n");
		expect(await store.save(KA)).toBe("conflict");
		const conflictDisk = fileTab(store).disk;
		expect(conflictDisk).toMatchObject({ kind: "conflict" });
		expect(conflictDisk?.kind === "conflict" ? conflictDisk.text : undefined).toBeUndefined();

		// 1. Typing while compare() awaits files.read MUST still populate disk.text & hasLeadingBom!
		fs.pauseTypes.add("fs.read");
		const cmp1 = store.compare(KA, true);
		const cmpRead1 = fs.takePending("fs.read");
		store.edit(KA, "mine-2-typed-during-compare\n");
		cmpRead1.resolve(await fs.execute("fs.read", cmpRead1.params));
		await cmp1;
		expect(fileTab(store)).toMatchObject({
			compare: true,
			body: { text: "mine-2-typed-during-compare\n" },
			disk: { kind: "conflict", text: "theirs\n", hasLeadingBom: true },
		});

		// 2. Stale compare() SUCCESS after reload MUST be discarded!
		fs.put(A, "theirs-2\n", { silent: true });
		expect(await store.save(KA)).toBe("conflict"); // clears disk.text
		const cmp2 = store.compare(KA, true);
		const cmpRead2 = fs.takePending("fs.read");

		const reloadPromise = store.reload(KA);
		await flush();
		const reloadRead = fs.takePending("fs.read");
		reloadRead.resolve(await fs.execute("fs.read", reloadRead.params));
		await reloadPromise;
		expect(fileTab(store).disk).toBeUndefined();
		expect(fileTab(store).compare).toBe(false);

		cmpRead2.resolve(await fs.execute("fs.read", cmpRead2.params));
		await cmp2;
		expect(fileTab(store).disk).toBeUndefined();
		expect(fileTab(store).compare).toBe(false);

		// 3. Stale compare() ERROR after close & reopen MUST be discarded!
		fs.put(A, "theirs-3\n", { silent: true });
		store.edit(KA, "mine-3\n");
		expect(await store.save(KA)).toBe("conflict");
		const cmp3 = store.compare(KA, true);
		const cmpRead3 = fs.takePending("fs.read");

		store.close(KA);
		fs.pauseTypes.delete("fs.read");
		await store.open(A);
		expect(fileTab(store).saveError).toBeUndefined();

		cmpRead3.reject(reqErr("io", "stale compare boom"));
		await cmp3;
		expect(fileTab(store).saveError).toBeUndefined();
		expect(fileTab(store).disk).toBeUndefined();
	});

	it("handles typing during reload() without wedging loadInFlight, drains reverifyAfterLoad, and unwatches non-text #load", async () => {
		const fs = track(new ControllableFs());
		fs.put(A, "initial\n");
		const store = track(new EditorStore());
		store.setFiles(fs.nodeFiles);
		await store.open(A);

		// 1. Typing during reload() + fs.changed arriving while loadInFlight === true!
		fs.pauseTypes.add("fs.read");
		const reloadP = store.reload(KA);
		await flush();
		expect(fileTab(store).loadInFlight).toBe(true);
		const reloadRead = fs.takePending("fs.read");

		// External fs.changed arrives while loadInFlight === true -> deferred, NOT triggering a concurrent verify yet!
		fs.put(A, "disk-newer\n");
		await flush();
		expect(fs.pending).toHaveLength(0); // deferred in #reverifyAfterLoad!

		// User types during reload -> bumps mutationEpoch, superseding reload!
		store.edit(KA, "user-typed-during-reload\n");

		// Reload read completes -> must NOT overwrite user's edit, MUST clear loadInFlight, AND MUST drain #reverifyAfterLoad!
		reloadRead.resolve({ encoding: "utf8", data: "initial\n", stat: { size: 8, mtimeMs: 1_000, hash: sha("initial\n") } });
		await reloadP;
		await flush();
		expect(fileTab(store).loadInFlight).toBe(false);
		expect(fileTab(store).activeLoadId).toBeUndefined();
		expect(fileTab(store).body).toMatchObject({ text: "user-typed-during-reload\n" });

		// Deferred #verify MUST now have been dispatched!
		const deferredVerify = fs.takePending("fs.read");
		deferredVerify.resolve(await fs.execute("fs.read", deferredVerify.params));
		await flush();
		expect(fileTab(store).disk).toMatchObject({ kind: "changed", text: "disk-newer\n" });

		// 2. #unwatch on binary / too_large / failed #load releases watch slot cleanly!
		fs.pauseTypes.delete("fs.read");
		fs.put("/repo/pic.png", "bin", { binary: true });
		fs.put("/repo/huge.txt", "x".repeat(LIMITS.maxReadBytes + 1));
		await store.open("/repo/pic.png");
		await store.open("/repo/huge.txt");
		expect(fileTab(store, "/repo/pic.png")).toMatchObject({ body: { kind: "binary" }, watched: false });
		expect(fileTab(store, "/repo/huge.txt")).toMatchObject({ body: { kind: "too_large" }, watched: false });
		expect([...fs.watches.values()]).not.toContain("/repo/pic.png");
		expect([...fs.watches.values()]).not.toContain("/repo/huge.txt");
	});

	it("defeats refreshDiff() run-1 reuse across close & reopen on BOTH success and error", async () => {
		const fs = track(new ControllableFs());
		fs.index.set(A, "orig\n");
		fs.put(A, "mod-1\n");
		const store = track(new EditorStore());
		store.setFiles(fs.nodeFiles);

		fs.pauseTypes.add("fs.read");
		const open1 = store.openDiff(A, "worktree");
		await flush();
		const slowRead1 = fs.takePending("fs.read");

		// Close diff tab and immediately reopen it!
		store.close(`diff:worktree:${A}`);
		fs.put(A, "mod-2\n", { silent: true });
		const open2 = store.openDiff(A, "worktree");
		await flush();
		const fastRead2 = fs.takePending("fs.read");
		fastRead2.resolve(await fs.execute("fs.read", fastRead2.params));
		await open2;
		expect(diffTab(store, "worktree")).toMatchObject({ status: "ready", modified: "mod-2\n" });

		// Now stale first refresh settles with stale content -> MUST be ignored!
		slowRead1.resolve({ encoding: "utf8", data: "mod-1\n", stat: { size: 6, mtimeMs: 1, hash: sha("mod-1\n") } });
		await open1;
		expect(diffTab(store, "worktree")).toMatchObject({ status: "ready", modified: "mod-2\n" });

		// Same test for ERROR completion after close & reopen!
		const ref1 = store.refreshDiff(`diff:worktree:${A}`);
		await flush();
		const errRead1 = fs.takePending("fs.read");

		store.close(`diff:worktree:${A}`);
		fs.pauseTypes.delete("fs.read");
		await store.openDiff(A, "worktree");
		expect(diffTab(store, "worktree")).toMatchObject({ status: "ready", modified: "mod-2\n" });

		errRead1.reject(reqErr("io", "stale diff error"));
		await ref1;
		expect(diffTab(store, "worktree")).toMatchObject({ status: "ready", modified: "mod-2\n" });
		expect(diffTab(store, "worktree").error).toBeUndefined();
	});

	it("decouples write echo ownership from live-tab ownership across close/reopen (with and without W2) and reconnect", async () => {
		const fs = track(new ControllableFs());
		fs.put(A, "v1\n");
		fs.index.set(A, "v0\n");
		const didSaves: DidSaveEvent[] = [];
		const store = track(new EditorStore({ echoWindowMs: 60, onDidSave: (e) => didSaves.push(e) }));
		store.setFiles(fs.nodeFiles);

		// Open BOTH working-tree DiffTab and FileTab so closing FileTab keeps the path's watch (and #echo) alive!
		await store.openDiff(A, "worktree");
		await store.open(A);

		// 1. W1 in flight -> close F -> reopen F2 (NO W2) -> fs.changed arrives -> W1 SUCCEEDS -> echo retires cleanly & triggers verify!
		fs.pauseTypes.add("fs.write");
		store.edit(KA, "w1-body\n");
		const w1 = store.save(KA);
		const w1Rpc = fs.takePending("fs.write");

		store.close(KA);
		await store.open(A); // F2 opened while W1 is still in flight; NO W2 started!
		const f2Incarnation = fileTab(store).tabIncarnation;
		// Disk changed externally while W1 echo is at until=Infinity (marks echo.missed = true).
		fs.put(A, "external-while-w1\n");
		await flush();
		expect(fileTab(store).body).toMatchObject({ text: "v1\n" }); // swallowed by W1's active echo

		// Resolve W1 -> must NOT emit onDidSave or clobber F2, AND MUST arm finite echoWindowMs so echo.missed verifies F2!
		w1Rpc.resolve({ stat: fs.stat(A)! });
		expect(await w1).toBe("saved");
		expect(didSaves).toHaveLength(0);
		expect(fileTab(store).tabIncarnation).toBe(f2Incarnation);
		await wait(100);
		await flush();
		expect(fileTab(store).body).toMatchObject({ text: "external-while-w1\n", saved: "external-while-w1\n" });

		// 2. W1 in flight -> close F -> reopen F3 (NO W2) -> fs.changed arrives -> W1 FAILS -> echo deletes cleanly & verifies F3!
		store.edit(KA, "w1-fail-body\n");
		const w1Fail = store.save(KA);
		const w1FailRpc = fs.takePending("fs.write");

		store.close(KA);
		await store.open(A); // F3 (no W2)
		fs.put(A, "external-while-w1-fail\n");
		await flush();

		w1FailRpc.reject(reqErr("io", "disk full"));
		expect(await w1Fail).toBe("failed");
		await flush();
		// F3 MUST NOT receive W1's saveError, AND echo.missed MUST immediately trigger #verify updating F3!
		expect(fileTab(store).saveError).toBeUndefined();
		expect(fileTab(store).body).toMatchObject({ text: "external-while-w1-fail\n", saved: "external-while-w1-fail\n" });

		// 3. W1 in flight -> close F -> reopen F4 -> start W2 -> W1 settles -> MUST NOT clobber W2's echo or F4's saving flag!
		store.edit(KA, "old-w1\n");
		const oldW1 = store.save(KA);
		const oldW1Rpc = fs.takePending("fs.write");

		store.close(KA);
		await store.open(A);
		store.edit(KA, "new-w2\n");
		const newW2 = store.save(KA);
		const newW2Rpc = fs.takePending("fs.write");
		expect(fileTab(store).saving).toBe(true);

		oldW1Rpc.reject(reqErr("conflict", "stale w1 conflict"));
		expect(await oldW1).toBe("conflict");
		// F4 MUST still be saving W2 with zero conflict banner!
		expect(fileTab(store).saving).toBe(true);
		expect(fileTab(store).disk).toBeUndefined();

		// Typing while W2 is in flight -> onDidSave emits exact submittedLocalRevision vs currentLocalRevision!
		const revBeforeTyping = fileTab(store).localRevision;
		store.edit(KA, "typed-during-w2\n");
		const revAfterTyping = fileTab(store).localRevision;
		expect(revAfterTyping).toBeGreaterThan(revBeforeTyping);

		newW2Rpc.resolve(await fs.execute("fs.write", newW2Rpc.params));
		expect(await newW2).toBe("saved");
		expect(didSaves).toHaveLength(1);
		expect(didSaves[0]).toMatchObject({
			path: A,
			submittedLocalRevision: revBeforeTyping,
			currentLocalRevision: revAfterTyping,
			submittedText: "new-w2\n",
			submittedHasLeadingBom: false,
		});
		expect(isDirty(fileTab(store))).toBe(true);
		expect(fileTab(store).body).toMatchObject({ text: "typed-during-w2\n", saved: "new-w2\n" });

		// 4. Reconnect during in-flight write clears saving, activeWriteId, AND #echo so reconnect verify succeeds cleanly!
		const stuckSave = store.save(KA);
		const stuckRpc = fs.takePending("fs.write");
		expect(fileTab(store).saving).toBe(true);

		const fsNext = track(new ControllableFs());
		fsNext.put(A, "disk-on-reconnected-channel\n");
		await store.setFiles(fsNext.nodeFiles);
		expect(fileTab(store).saving).toBe(false);
		expect(fileTab(store).activeWriteId).toBeUndefined();
		expect(fileTab(store).disk).toMatchObject({ kind: "changed", text: "disk-on-reconnected-channel\n" });

		// Old channel's stuck write resolves late -> ignored cleanly (zero onDidSave, zero clobber)!
		const savesBefore = didSaves.length;
		stuckRpc.resolve({ stat: { size: 1, mtimeMs: 999, hash: sha("x") } });
		await stuckSave;
		expect(didSaves).toHaveLength(savesBefore);
		expect(fileTab(store).disk).toMatchObject({ kind: "changed", text: "disk-on-reconnected-channel\n" });
	});
});

describe("RFC-011 Prerequisite C — authoritative single-BOM & hunk-revert unity", () => {
	it("preserves single/double BOM, tracks BOM-only dirty state across failed save & LRU dehydration, and enforces 524,285 B BOM boundary", async () => {
		expect(splitLeadingBom("plain")).toEqual({ hasLeadingBom: false, bodyText: "plain" });
		expect(splitLeadingBom("\uFEFFone")).toEqual({ hasLeadingBom: true, bodyText: "one" });
		expect(splitLeadingBom("\uFEFF\uFEFFtwo")).toEqual({ hasLeadingBom: true, bodyText: "\uFEFFtwo" });
		expect(synthesizeDiskText("\uFEFFtwo", true)).toBe("\uFEFF\uFEFFtwo");

		const fs = track(new ControllableFs());
		fs.enforceMaxReadBytesOnWrite = true;
		fs.put(A, "\uFEFFfoo\n");
		const store = track(new EditorStore({ maxHydratedTabs: 1 }));
		store.setFiles(fs.nodeFiles);
		await store.open(A);

		expect(fileTab(store).body).toMatchObject({
			kind: "text",
			text: "foo\n",
			saved: "foo\n",
			hasLeadingBom: true,
			savedHasLeadingBom: true,
		});
		expect(isDirty(fileTab(store))).toBe(false);

		// BOM-only change ("\uFEFFfoo\n" -> "foo\n") marks dirty AND blocks LRU dehydration!
		store.replaceRawText(KA, "foo\n");
		expect(isDirty(fileTab(store))).toBe(true);
		expect(fileTab(store).body).toMatchObject({ text: "foo\n", hasLeadingBom: false, savedHasLeadingBom: true });

		// Opening a 2nd tab with maxHydratedTabs=1 MUST NOT LRU-dehydrate the BOM-dirty tab!
		fs.put("/repo/b.ts", "b\n");
		await store.open("/repo/b.ts");
		expect(store.tab(KA)).toBeDefined();

		// Failed save (conflict) preserves BOM-only dirty state!
		fs.put(A, "\uFEFFconflict\n", { silent: true });
		expect(await store.save(KA)).toBe("conflict");
		expect(isDirty(fileTab(store))).toBe(true);

		// Overwrite writes exact BOM-stripped "foo\n" and clears dirty state!
		expect(await store.overwrite(KA)).toBe("saved");
		expect(fs.files.get(A)?.data).toBe("foo\n");
		expect(isDirty(fileTab(store))).toBe(false);

		// 524,285 B vs 524,286 B BOM-adjusted save boundary (3-byte UTF-8 BOM + body <= 524,288 B):
		const bomPath = "/repo/bom-limit.txt";
		fs.put(bomPath, "\uFEFFx");
		await store.open(bomPath);
		const bomKey = `file:${bomPath}`;

		// 524,285 ASCII bytes + 3-byte BOM = 524,288 B -> succeeds!
		store.edit(bomKey, "a".repeat(LIMITS.maxReadBytes - 3));
		expect(await store.save(bomKey)).toBe("saved");
		expect(utf8Len(fs.files.get(bomPath)!.data)).toBe(LIMITS.maxReadBytes);

		// 524,286 ASCII bytes + 3-byte BOM = 524,289 B -> rejected with too_large!
		store.edit(bomKey, "a".repeat(LIMITS.maxReadBytes - 2));
		expect(await store.save(bomKey)).toBe("failed");
		expect(fileTab(store, bomPath).saveError).toMatch(/too_large/);
	});

	it("produces 100% byte-identical disk output between open-file and closed-file applyDiffHunkRevert across 0, 1, 2 BOMs and BOM-only hunks", async () => {
		const cases = [
			{ name: "0 BOMs", orig: "line1\nline2\n", mod: "line1\nchanged\n" },
			{ name: "1 BOM", orig: "\uFEFFline1\nline2\n", mod: "\uFEFFline1\nchanged\n" },
			{ name: "2 BOMs", orig: "\uFEFF\uFEFFline1\nline2\n", mod: "\uFEFF\uFEFFline1\nchanged\n" },
			{ name: "BOM-only removal hunk", orig: "foo\nbar\n", mod: "\uFEFFfoo\nbar\n" },
			{ name: "BOM-only addition hunk", orig: "\uFEFFfoo\nbar\n", mod: "foo\nbar\n" },
		];

		for (const tc of cases) {
			// Run A: open-file hunk revert (goes through store.replaceRawText + store.save)
			const fsOpen = track(new ControllableFs());
			fsOpen.index.set(A, tc.orig);
			fsOpen.put(A, tc.mod);
			const storeOpen = track(new EditorStore({ echoWindowMs: 20 }));
			storeOpen.setFiles(fsOpen.nodeFiles);
			await storeOpen.open(A);
			await storeOpen.openDiff(A, "worktree");
			const dOpen = diffTab(storeOpen, "worktree");
			const hunksOpen = computeDiffHunks(dOpen.original, dOpen.modified);
			expect(hunksOpen.length, `${tc.name} open hunks`).toBeGreaterThan(0);
			expect(await applyDiffHunkRevert(storeOpen, dOpen, hunksOpen[0]!)).toBe(true);
			const openDiskBytes = fsOpen.files.get(A)!.data;

			// Run B: closed-file hunk revert (direct fs.write)
			const fsClosed = track(new ControllableFs());
			fsClosed.index.set(A, tc.orig);
			fsClosed.put(A, tc.mod);
			const storeClosed = track(new EditorStore({ echoWindowMs: 20 }));
			storeClosed.setFiles(fsClosed.nodeFiles);
			await storeClosed.openDiff(A, "worktree");
			const dClosed = diffTab(storeClosed, "worktree");
			const hunksClosed = computeDiffHunks(dClosed.original, dClosed.modified);
			expect(await applyDiffHunkRevert(storeClosed, dClosed, hunksClosed[0]!)).toBe(true);
			const closedDiskBytes = fsClosed.files.get(A)!.data;

			expect(openDiskBytes, `${tc.name} open vs closed byte equality`).toBe(closedDiskBytes);
			expect(openDiskBytes, `${tc.name} matches original`).toBe(tc.orig);
		}
	});
});
