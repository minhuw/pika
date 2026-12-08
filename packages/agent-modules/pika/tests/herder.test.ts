import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sha256 } from "../blocks.ts";
import pikaExtension from "../index.ts";
import { acquireUploader, currentUploader } from "../uploader.ts";
import { ingestSuite, readText, sleep, waitFor } from "./support/runtime.ts";

const env = ingestSuite();
const streamFile = (key: string) => join(env.workspace.pikaDir, "streams", `${encodeURIComponent(key)}.json`);
const waitJournal = (run: { runId: string; journalPath: string }, extra = () => true) =>
	waitFor(async () => env.ingest.data(`herder:${run.runId}`) === await readText(run.journalPath) && extra(), 5_000, "journal");

async function herderRun(runId: string, opts: { dir?: string; repo?: string; title?: string; goal?: string; journal?: object } = {}) {
	const runDir = opts.dir ?? join(env.workspace.root, "herder", runId);
	await mkdir(runDir, { recursive: true });
	const run = { runId, runDir, journalPath: join(runDir, "journal.jsonl"), goalPath: join(runDir, "goal.md"), planPath: join(runDir, "plan.md"), repo: opts.repo ?? "project", title: opts.title ?? "Again" };
	await Promise.all([writeFile(run.journalPath, `${JSON.stringify(opts.journal ?? { seq: 1, t: "run.started" })}\n`), writeFile(run.goalPath, opts.goal ?? "# Goal\n"), writeFile(run.planPath, "# Plan\n")]);
	return run;
}
async function openWithApi(opts: Parameters<typeof env.open>[0] = {}) {
	let api!: ExtensionAPI;
	const h = await env.open({ ...opts, extensions: [(pi) => { api = pi; }, pikaExtension] });
	return { h, api };
}

it("uploads a Herder journal and its goal and plan, and re-uploads the goal when it changes", async () => {
	await env.workspace.enable(env.ingest.url);
	const run = await herderRun("20261025-200721-3af4", { title: "Ship pika", goal: "# Goal\n\nFirst version.\n", journal: { seq: 1, t: "run.started", sessionId: "parent" } });
	const [key, { h, api }] = [`herder:${run.runId}`, await openWithApi()];
	api.events.emit("herder:run", run);
	await waitJournal(run, () => env.ingest.documents.size === 2);
	expect([env.ingest.streams.get(key), env.ingest.documents.get(`${key}:goal.md`), env.ingest.documents.get(`${key}:plan.md`)]).toEqual([
		expect.objectContaining({ kind: "herder-journal", path: run.journalPath, meta: expect.objectContaining({ runId: run.runId, repo: "project", title: "Ship pika" }) }),
		expect.objectContaining({ kind: "herder-goal", runId: run.runId, content: "# Goal\n\nFirst version.\n" }),
		expect.objectContaining({ kind: "herder-plan", runId: run.runId, content: "# Plan\n" }),
	]);
	await appendFile(run.journalPath, `${JSON.stringify({ seq: 2, t: "step.started", sessionId: "child", sessionFile: "/tmp/child.jsonl" })}\n{"seq":3,`);
	api.events.emit("herder:run", run); api.events.emit("herder:run", run);
	const raw = await readText(run.journalPath);
	const complete = raw.slice(0, raw.lastIndexOf("\n") + 1);
	await waitFor(() => env.ingest.data(key) === complete, 5_000, "complete lines");
	await sleep(300);
	expect(env.ingest.data(key)).toBe(complete);

	await appendFile(run.journalPath, `"t":"run.completed"}\n`);
	await writeFile(run.goalPath, "# Goal\n\nSecond version.\n");
	api.events.emit("herder:run", run);
	await waitJournal(run, () => env.ingest.documents.get(`${key}:goal.md`)?.content === "# Goal\n\nSecond version.\n");
	const uploads = (name: string) => env.ingest.documentUploads.filter((d) => d.key === `${key}:${name}`).length;
	expect([uploads("goal.md"), uploads("plan.md"), env.ingest.conflicts, h.errors]).toEqual([2, 1, [], []]);
});

it("ignores Herder runs from an excluded session or with an excluded run directory", async () => {
	const secret = join(env.workspace.root, "secret");
	await env.workspace.enable(env.ingest.url, { exclude: [secret] });
	const excludedRun = await herderRun("run-1", { dir: join(secret, ".git", "herder", "run-1"), repo: "secret", title: "Secret" });
	const otherRun = await herderRun("run-2", { repo: "secret", title: "Secret" });
	const [excluded, main] = [await openWithApi({ cwd: secret }), await openWithApi()];
	excluded.api.events.emit("herder:run", otherRun); main.api.events.emit("herder:run", excludedRun);
	await sleep(1_500);
	expect([[...env.ingest.streams.keys()].filter((k) => k.startsWith("herder:")), env.ingest.documents.size, excluded.h.errors, main.h.errors]).toEqual([[], 0, [], []]);
});

it("does not upload an acknowledged goal and plan again from a fresh uploader or a new session for the same server", async () => {
	await env.workspace.enable(env.ingest.url);
	const run = await herderRun("20261026-130000-a11c");
	const [key, first] = [`herder:${run.runId}`, await openWithApi()];
	first.api.events.emit("herder:run", run);
	await waitJournal(run, () => env.ingest.documents.size === 2);
	await waitFor(async () => Object.keys(JSON.parse(await readText(streamFile(key))).docs ?? {}).length === 2, 5_000, "acknowledged docs");
	expect(JSON.parse(await readText(streamFile(key))).docsUrl).toBe(env.ingest.url);
	await acquireUploader(currentUploader()!.options, true).ready;
	first.api.events.emit("herder:run", run);
	await appendFile(run.journalPath, `${JSON.stringify({ seq: 2, t: "step.started" })}\n`);
	await waitJournal(run); await first.h.shutdown();
	const second = await openWithApi({ faux: first.h.faux });
	second.api.events.emit("herder:run", run);
	await appendFile(run.journalPath, `${JSON.stringify({ seq: 3, t: "run.completed" })}\n`);
	await waitJournal(run); await sleep(500);
	expect([env.ingest.documentUploads.map((d) => d.key).sort(), second.h.errors]).toEqual([[`${key}:goal.md`, `${key}:plan.md`], []]);
});

it("counts documents acknowledged before docsUrl existed as the server's that recorded the acknowledged hashes", async () => {
	for (const [i, { ackedBy, uploads }] of [{ ackedBy: env.ingest.url, uploads: 0 }, { ackedBy: "http://127.0.0.1:9/pika", uploads: 2 }].entries()) {
		await env.workspace.enable(env.ingest.url);
		const run = await herderRun(`20261026-14000${i}-0ld${i}`);
		const key = `herder:${run.runId}`;
		await mkdir(join(env.workspace.pikaDir, "streams"), { recursive: true });
		await writeFile(join(env.workspace.pikaDir, "acked.log"), `# ${ackedBy}\n`);
		await writeFile(streamFile(key), JSON.stringify({
			key, kind: "herder-journal", path: run.journalPath, length: 0, meta: { runId: run.runId, goalPath: run.goalPath, planPath: run.planPath },
			docs: { [`${key}:goal.md`]: sha256("# Goal\n"), [`${key}:plan.md`]: sha256("# Plan\n") }, updatedAt: new Date().toISOString(),
		}));
		const [before, { h, api }] = [env.ingest.documentUploads.length, await openWithApi()];
		api.events.emit("herder:run", run); await waitJournal(run); await sleep(500);
		expect([env.ingest.documentUploads.length - before, JSON.parse(await readText(streamFile(key))).docsUrl, h.errors]).toEqual([uploads, env.ingest.url, []]);
		await h.shutdown();
	}
});
