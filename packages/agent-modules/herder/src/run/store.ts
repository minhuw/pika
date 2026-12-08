import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HERDER_VERSION } from "../config.ts";
import { fold, type RunState } from "../journal/fold.ts";
import { Journal } from "../journal/journal.ts";
import { sha256Hex } from "../journal/keys.ts";
import { renderProgress } from "../journal/render.ts";
import type { OutputStore } from "../types.ts";
import { isFinishedStatus } from "../utils.ts";
import { syncDir, writeAtomic, writeSynced } from "./files.ts";
import { isRunId, newRunId, runPaths, runsDir, type RunPaths } from "./paths.ts";

interface PlanTask { id: string; text: string }

export interface RunStore {
	readonly runId: string;
	readonly paths: RunPaths;
	readonly journal: Journal;
	readonly outputs: OutputStore;
	state(): RunState;
	renderProgress(tasks?: readonly PlanTask[]): void;
	writeScript(source: string): { launch: number; path: string };
}

const OUTPUT_REF = /^outputs\/([0-9a-f]{64})\.txt$/;

export function createOutputStore(dir: string): OutputStore {
	return {
		put(content) {
			const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
			const sha = sha256Hex(bytes), path = join(dir, `${sha}.txt`);
			if (!existsSync(path)) { mkdirSync(dir, { recursive: true }); writeAtomic(path, bytes); }
			return `outputs/${sha}.txt`;
		},
		read(ref) {
			const match = OUTPUT_REF.exec(ref);
			if (!match) throw new Error(`invalid output ref: ${JSON.stringify(ref)}`);
			return readFileSync(join(dir, `${match[1]}.txt`), "utf8");
		},
	};
}

function store(runId: string, paths: RunPaths): RunStore {
	const journal = new Journal(paths.journal);
	const self: RunStore = {
		runId, paths, journal, outputs: createOutputStore(paths.outputs),
		state: () => fold(journal.read()),
		renderProgress(tasks) { writeAtomic(paths.progress, renderProgress(self.state(), tasks)); },
		writeScript(source) {
			mkdirSync(paths.scripts, { recursive: true });
			let launch = 1;
			for (const name of readdirSync(paths.scripts)) {
				const m = /^(\d+)\.js$/.exec(name);
				if (m) launch = Math.max(launch, Number(m[1]) + 1);
			}
			for (const n of self.state().launches.keys()) launch = Math.max(launch, n + 1);
			for (;; launch++) {
				const path = join(paths.scripts, `${launch}.js`);
				try { writeSynced(path, source, "wx"); return { launch, path }; }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
			}
		},
	};
	return self;
}

export const storeFs = { mkdirSync, newRunId };

export function createRun(commonDir: string, init: { title: string; base: string; repo: string; goal?: string; runId?: string; sessionId?: string }): RunStore {
	const parent = runsDir(commonDir);
	storeFs.mkdirSync(parent, { recursive: true });
	let runId!: string, paths!: RunPaths;
	for (let attempt = 1; ; attempt++) {
		runId = init.runId ?? storeFs.newRunId();
		paths = runPaths(commonDir, runId);
		try { storeFs.mkdirSync(paths.dir); break; }
		catch (error) { if (init.runId !== undefined || (error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 64) throw error; }
	}
	storeFs.mkdirSync(paths.scripts);
	storeFs.mkdirSync(paths.outputs);
	syncDir(parent);
	writeSynced(paths.goal, init.goal ?? "", "wx");
	writeSynced(paths.plan, "", "wx");
	writeSynced(paths.notes, "", "wx");
	const run = store(runId, paths);
	run.journal.append({ t: "run.started", runId, title: init.title, base: init.base, runtime: HERDER_VERSION, repo: init.repo, sessionId: init.sessionId });
	run.renderProgress();
	return run;
}

export function openRun(commonDir: string, runId: string): RunStore {
	if (!isRunId(runId)) throw new Error(`nothing to resume: invalid run id ${JSON.stringify(runId)}`);
	const paths = runPaths(commonDir, runId);
	if (!existsSync(paths.dir)) throw new Error(`nothing to resume: run ${runId} does not exist`);
	if (!existsSync(paths.journal)) throw new Error(`nothing to resume: run ${runId} has no journal`);
	return store(runId, paths);
}

export function listRuns(commonDir: string): string[] {
	const dir = runsDir(commonDir);
	return existsSync(dir) ? readdirSync(dir).filter(isRunId).sort() : [];
}

function unfinishedState(commonDir: string, runId: string, onError?: (runId: string, error: Error) => void): RunState | undefined {
	const paths = runPaths(commonDir, runId);
	if (!existsSync(paths.journal)) return undefined;
	let state: RunState;
	try { state = fold(new Journal(paths.journal).read()); }
	catch (error) { onError?.(runId, error instanceof Error ? error : new Error(String(error))); return undefined; }
	return state.runId !== undefined && !isFinishedStatus(state.status) ? state : undefined;
}

export function activeRun(commonDir: string, onError?: (runId: string, error: Error) => void): string | null {
	for (const runId of listRuns(commonDir).reverse()) if (unfinishedState(commonDir, runId, onError)) return runId;
	return null;
}

export function unfinishedRuns(commonDir: string, onError?: (runId: string, error: Error) => void): Array<{ runId: string; state: RunState }> {
	const runs: Array<{ runId: string; state: RunState }> = [];
	for (const runId of listRuns(commonDir)) {
		const state = unfinishedState(commonDir, runId, onError);
		if (state) runs.push({ runId, state });
	}
	return runs;
}
