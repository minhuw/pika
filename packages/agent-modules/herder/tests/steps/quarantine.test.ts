import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { describeStep } from "../../src/adapter/format.ts";
import { cleanupRun } from "../../src/deliver/deliver.ts";
import { stepRef, worktreePath } from "../../src/run/paths.ts";
import { healRunWorktrees, releaseRunPoolWorktrees } from "../../src/steps/worktrees.ts";
import type { FakeRule } from "../support/fake-runner.ts";
import { events, listWorktrees } from "../support/helpers.ts";
import { type Harness, withRun } from "./harness.ts";

const RULES: FakeRule[] = [{ match: "first", files: { "work.txt": "precious\n" } }, { match: "second", files: { "two.txt": "2\n" } }];
const slot = (h: Harness, name: string) => worktreePath(h.vcs.commonDir(), h.store.runId, name);
const work = (rw0: string) => readFileSync(join(rw0, "work.txt"), "utf8");

describe("a write step whose work is not captured in a step ref", () => {
	it("quarantines rw-0 across snapshot/updateRef/reply failures, survives heal/release until cleanup, and resets on agent retry", async () => {
		await withRun(async (h) => {
			h.runner.add(...RULES);
			const rw0 = slot(h, "rw-0"), msg = `index.lock exists; work kept at ${rw0} (slot quarantined)`;
			const r = await h.executor({ vcs: { ...h.vcs, snapshot() { throw new Error("index.lock exists"); } } }).run("first", { id: "first" });
			expect(r).toMatchObject({ status: "failed", error: { class: "fatal", message: msg } });
			expect(events(h.store, "step.failed")).toMatchObject([{ errorClass: "fatal", final: true, message: msg }]);
			expect([work(rw0), h.runner.calls.length, describeStep(r).includes(`work kept at ${rw0}`)]).toEqual(["precious\n", 1, true]);
			healRunWorktrees(h.vcs, h.store.runId); expect(work(rw0)).toBe("precious\n");
			releaseRunPoolWorktrees(h.vcs, h.store.runId);
			expect([work(rw0), (await h.executor().run("second", { id: "second" })).status, h.runner.calls[1]!.cwd, work(rw0)]).toEqual(["precious\n", "ok", slot(h, "rw-1"), "precious\n"]);
			cleanupRun(h.vcs, h.vcs.commonDir(), h.store.runId);
			expect([existsSync(h.store.paths.worktrees), listWorktrees(h.fixture).length]).toEqual([false, 1]);
		});
		await withRun(async (h) => {
			h.runner.add(...RULES);
			const rw0 = slot(h, "rw-0"), updateRef: typeof h.vcs.updateRef = (ref, val, old) => { if (ref.includes("/steps/")) throw new Error(`ref ${ref} moved`); h.vcs.updateRef(ref, val, old); };
			const r = await h.executor({ vcs: { ...h.vcs, updateRef } }).run("first", { id: "first" });
			const commit = h.vcs.worktreeHead(rw0), ref = stepRef(h.store.runId, r.key), msg = `ref ${ref} moved; work kept at ${rw0}, commit ${commit} (slot quarantined)`;
			expect([r.status, commit !== h.head, h.fixture.git("show", `${commit}:work.txt`), h.vcs.readRef(ref), r.error!.message, events(h.store, "step.failed")[0]!.message]).toEqual(["failed", true, "precious", null, msg, msg]);
			expect([(await h.executor().run("second", { id: "second" })).status, h.runner.calls[1]!.cwd, h.vcs.worktreeHead(rw0)]).toEqual(["ok", slot(h, "rw-1"), commit]);
		});
		await withRun(async (h) => {
			h.runner.add(RULES[0]!); const rw0 = slot(h, "rw-0");
			vi.spyOn(h.store.outputs, "put").mockImplementationOnce(() => { throw new Error("disk full"); });
			expect([(await h.executor().run("first", { id: "first" })).error!.message, work(rw0)]).toEqual([`disk full; work kept at ${rw0} (slot quarantined)`, "precious\n"]);
		});
		await withRun(async (h) => {
			h.runner.add({ match: "first", files: { "junk.txt": "partial" }, fail: "transient", times: 1 }, { match: "first", files: { "work.txt": "w\n" } });
			const r = await h.executor().run("first", { id: "first" });
			expect([r.status, h.runner.calls.map((c) => c.cwd), h.fixture.git("ls-tree", "--name-only", r.commit!).includes("junk.txt")]).toEqual(["ok", [slot(h, "rw-0"), slot(h, "rw-0")], false]);
			h.assertClean();
		});
	});
});
