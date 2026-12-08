import { describe, expect, it } from "vitest";
import type { StepActivity } from "../../src/steps/executor.ts";
import { type Harness, withRun } from "./harness.ts";

const track = (h: Harness, extra: Parameters<Harness["executor"]>[0] = {}) => {
	const activities: StepActivity[] = [];
	return { activities, executor: h.executor({ ...extra, onActivity: (a) => activities.push(a) }) };
};

describe("step activity", () => {
	it("tracks live sessions, retries, gate checks (adopted and live), and settled statuses", () => withRun(async (h) => {
		const live = { id: "session" }, t1 = track(h);
		h.runner.add(
			{ match: "add the feature", files: { "feature.txt": "feature\n" }, text: "added", edit: (_c, r) => r.onLiveSession?.(live) },
			{ match: "flaky", fail: "transient", times: 1, edit: (_c, r) => r.onLiveSession?.({}) }, { match: "flaky", text: "done" },
			{ match: "broken", fail: "fatal" }, { match: "gated", files: { "feature.txt": "feature\n" }, text: "added" },
		);
		const r = await t1.executor.run("add the feature", { task: "T1", label: "impl" }), running = t1.activities.filter((a) => a.state === "running");
		expect([r.status, running[0]!.session, running.at(-1)!.session]).toEqual(["ok", undefined, live]);
		expect(running[0]).toMatchObject({ key: r.key, label: "impl", task: "T1", role: "worker", prompt: "add the feature", attempt: 1, startedAt: expect.any(Number) });
		expect(running.at(-1)).toMatchObject({ attempt: 1, startedAt: running[0]!.startedAt });
		expect(t1.activities.at(-1)).toEqual({ key: r.key, label: "impl", task: "T1", state: "settled", role: "worker", status: "ok" });

		const t2 = track(h);
		expect((await t2.executor.run("flaky", { write: false })).status).toBe("ok");
		const second = t2.activities.filter((a) => a.state === "running" && a.attempt === 2);
		expect([second.length > 0, second.every((a) => a.session === undefined), second[0]!.startedAt! >= t2.activities.find((a) => a.attempt === 1)!.startedAt!]).toEqual([true, true, true]);

		const t3 = track(h);
		expect((await t3.executor.run("broken", { write: false })).status).toBe("failed");
		expect(t3.activities.at(-1)).toMatchObject({ state: "settled", status: "failed" });

		const opts = { task: "T1", label: "implement", gate: "has-feature" };
		await expect(h.executor({ faults: { hit: (p) => { if (p === "after-ref") throw new Error("crash"); } } }).run("gated", opts)).rejects.toThrow("crash");
		const adopted = track(h, { store: h.reopen() });
		expect(await adopted.executor.run("gated", opts)).toMatchObject({ status: "ok", reused: true });
		expect(adopted.activities).toEqual(expect.arrayContaining([expect.objectContaining({ task: "T1", label: "implement", state: "running", stage: "gate has-feature" })]));
		expect(adopted.activities.at(-1)).toMatchObject({ state: "settled", status: "ok" });
		const liveGate = track(h);
		expect((await liveGate.executor.run("gated again", opts)).status).toBe("ok");
		expect(liveGate.activities).toEqual(expect.arrayContaining([expect.objectContaining({ state: "running", stage: "gate has-feature", attempt: 1 })]));
		expect(liveGate.activities.at(-1)).toMatchObject({ state: "settled", status: "ok" });
	}));
});
