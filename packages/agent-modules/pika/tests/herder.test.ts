import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ingestSuite, sleep } from "./support/runtime.ts";

const env = ingestSuite();

async function herderRun(runId: string, opts: { dir?: string; repo?: string; title?: string; goal?: string; journal?: object } = {}) {
	const runDir = opts.dir ?? join(env.workspace.root, "herder", runId);
	await mkdir(runDir, { recursive: true });
	const run = {
		runId, runDir,
		journalPath: join(runDir, "journal.jsonl"),
		goalPath: join(runDir, "goal.md"),
		planPath: join(runDir, "plan.md"),
		repo: opts.repo ?? "project",
		title: opts.title ?? "Again",
	};
	await Promise.all([
		writeFile(run.journalPath, `${JSON.stringify(opts.journal ?? { seq: 1, t: "run.started" })}\n`),
		writeFile(run.goalPath, opts.goal ?? "# Goal\n"),
		writeFile(run.planPath, "# Plan\n"),
	]);
	return run;
}

async function openWithApi(opts: Parameters<typeof env.open>[0] = {}) {
	let api!: ExtensionAPI;
	const h = await env.open({ ...opts, extensions: [(pi) => { api = pi; }, env.pikaExtension()] });
	return { h, api };
}

it("forwards herder:run events with journal, goal, plan paths and metadata to daemon ingest IPC", async () => {
	env.workspace.enable();
	const run = await herderRun("20261025-200721-3af4", { title: "Ship pika", goal: "# Goal\n\nFirst version.\n", journal: { seq: 1, t: "run.started", sessionId: "parent" } });
	const { h, api } = await openWithApi();
	api.events.emit("herder:run", run);
	expect(env.ingest.herderRuns).toEqual([
		{
			runId: run.runId,
			journalPath: run.journalPath,
			goalPath: run.goalPath,
			planPath: run.planPath,
			meta: expect.objectContaining({ repo: "project", title: "Ship pika" }),
		},
	]);
	api.events.emit("herder:run", run);
	expect(env.ingest.herderRuns).toHaveLength(2);
	expect(h.errors).toEqual([]);
});

it("ignores Herder runs from an excluded session or with an excluded run directory", async () => {
	const secret = join(env.workspace.root, "secret");
	env.workspace.enable({ config: { exclude: [secret] } });
	const excludedRun = await herderRun("run-1", { dir: join(secret, ".git", "herder", "run-1"), repo: "secret", title: "Secret" });
	const otherRun = await herderRun("run-2", { repo: "secret", title: "Secret" });
	const [excluded, main] = [await openWithApi({ cwd: secret }), await openWithApi()];
	excluded.api.events.emit("herder:run", otherRun);
	main.api.events.emit("herder:run", excludedRun);
	await sleep(50);
	expect([env.ingest.herderRuns, excluded.h.errors, main.h.errors]).toEqual([[], [], []]);
});
