import { describe, expect, it, vi } from "vitest";
import { collapse, type WorkflowEntry } from "../src/workflow/progress.js";
import type { WorkflowControl } from "../src/workflow/runtime.js";
import {
	completeWorkflowTask,
	createWorkflowTask,
	failWorkflowTask,
	pauseWorkflowTask,
	resumeWorkflowTask,
	updateWorkflowProgressBatch,
} from "../src/workflow/task.js";

function runningTask() {
	const task = createWorkflowTask({ id: "wf_abc123", script: "", startTime: 1_000 });
	const control = {
		pause: vi.fn(),
		resume: vi.fn(),
		isPaused: vi.fn(() => false),
		skip: vi.fn(() => true),
		retry: vi.fn(() => true),
	} as unknown as WorkflowControl & { pause: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn> };
	task.control = control;
	return { task, control };
}

describe("pausing and settling a run", () => {
	const completedResult = {
		status: "completed" as const,
		value: 1,
		meta: { name: "wf", description: "d" },
		progress: [],
		agentCount: 0,
		replayedCount: 0,
	};

	it("forwards pause/resume to control, banks paused time across pauses, and guards invalid transitions", () => {
		const { task, control } = runningTask();
		expect(pauseWorkflowTask(task, 5_000)).toBe(true);
		expect(control.pause).toHaveBeenCalledTimes(1);
		expect(task).toMatchObject({ status: "paused", pausedAt: 5_000 });

		expect(pauseWorkflowTask(task, 6_000)).toBe(false);
		expect(control.pause).toHaveBeenCalledTimes(1);
		expect(task.pausedAt).toBe(5_000);

		expect(resumeWorkflowTask(task, 9_000)).toBe(true);
		expect(control.resume).toHaveBeenCalledTimes(1);
		expect(task).toMatchObject({ status: "running", totalPausedMs: 4_000, pausedAt: undefined });
		expect(resumeWorkflowTask(task, 10_000)).toBe(false);
		expect(control.resume).toHaveBeenCalledTimes(1);

		pauseWorkflowTask(task, 12_000);
		resumeWorkflowTask(task, 15_000);
		expect(task.totalPausedMs).toBe(7_000);

		const bare = createWorkflowTask({ id: "wf_abc123", script: "" });
		expect(pauseWorkflowTask(bare)).toBe(false);
		expect(bare.status).toBe("running");
	});

	it("drops control on complete/fail and banks an open pause on complete", () => {
		const { task: t1 } = runningTask();
		completeWorkflowTask(t1, completedResult);
		expect(t1.control).toBeUndefined();
		expect(pauseWorkflowTask(t1)).toBe(false);

		const { task: t2 } = runningTask();
		pauseWorkflowTask(t2, Date.now() - 3_000);
		completeWorkflowTask(t2, completedResult);
		expect(t2.pausedAt).toBeUndefined();
		expect(t2.totalPausedMs).toBeGreaterThanOrEqual(3_000);
		expect(t2.status).toBe("completed");

		const { task: t3 } = runningTask();
		failWorkflowTask(t3, "bad meta");
		expect(t3).toMatchObject({ control: undefined, status: "failed" });
	});
});

describe("updateWorkflowProgressBatch", () => {
	const agent = (index: number, state: "start" | "done", tokens: number): WorkflowEntry => ({
		type: "workflow_agent",
		index,
		label: `a${index}`,
		state,
		tokens,
	});

	it("keeps one entry per agent across live re-emissions (#298)", () => {
		const task = createWorkflowTask({ id: "wf-1", script: "" });
		const all: WorkflowEntry[] = [];
		const apply = (entries: WorkflowEntry[]) => {
			all.push(...entries);
			updateWorkflowProgressBatch(task, entries);
		};
		apply([{ type: "workflow_phase", index: 0, title: "scan" }, agent(0, "start", 0), agent(1, "start", 0)]);
		for (let i = 1; i <= 50; i++) apply([agent(0, "start", i), agent(1, "start", i * 2)]);
		apply([{ type: "workflow_log", message: "halfway" }, agent(0, "done", 60), agent(1, "done", 120)]);

		expect(task.workflowProgress).toHaveLength(4);
		expect(collapse(task.workflowProgress)).toEqual(collapse(all));
		expect(task).toMatchObject({ totalTokens: 180, doneCount: 2 });
	});
});
