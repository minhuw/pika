import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { ProposeOnlyPolicyStore } from "../../../host-context.ts";
import type { Vcs } from "../vcs.ts";
import { worktreePath } from "../worktree.ts";
import { CHECK_ERROR_LINES, CHECK_TAIL_LINES, type CheckPurpose, type CheckResult, type CheckSpec, type OutputStore } from "./config.ts";
import type { RunStore } from "./journal.ts";

export interface OutputLimits {
	headBytes: number;
	tailBytes: number;
}

export interface CheckRunOptions {
	cwd: string;
	commit: string;
	outputs: OutputStore;
	signal?: AbortSignal;
	outputLimits?: OutputLimits;
	onCheck?: (id: string) => void;
	proposeOnly?: ProposeOnlyPolicyStore;
}

export interface WorktreeCheckRunOptions {
	runId: string;
	vcs: Vcs;
	store: Pick<RunStore, "journal" | "outputs">;
	slot: string;
	commit: string;
	purpose: CheckPurpose;
	key?: string;
	signal?: AbortSignal;
	outputLimits?: OutputLimits;
	activeSlots?: Set<string>;
	cleanWhenEmpty?: boolean;
	onCheck?: (id: string) => void;
	onProgress?: () => void;
	progressOn?: "each" | "end";
	proposeOnly?: ProposeOnlyPolicyStore;
}

type Outcome = { exitCode: number | null; timedOut: boolean; aborted: boolean };

const CHECK_OUTPUT_LIMITS: Readonly<OutputLimits> = Object.freeze({
	headBytes: 1024 * 1024,
	tailBytes: 8 * 1024 * 1024,
});
const KILL_GRACE_MS = 1_000;
const PIPE_GRACE_MS = 200;
const SUMMARY_LINE_CHARS = 1_000;
const ERROR_LINE = /error|fail/i;

const liveGroups = new Set<number>();
let exitHookInstalled = false;

export function killAllChecks(): void {
	for (const pgid of liveGroups) {
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {}
	}
}

class OutputCapture {
	private head: Buffer[] = [];
	private headLength = 0;
	private tail: Buffer[] = [];
	private tailLength = 0;
	private omitted = 0;
	private readonly limits: OutputLimits;

	constructor(limits: OutputLimits) {
		this.limits = limits;
	}

	push(chunk: Buffer): void {
		const room = this.limits.headBytes - this.headLength;
		if (room > 0) {
			const taken = chunk.subarray(0, room);
			this.head.push(taken);
			this.headLength += taken.length;
			chunk = chunk.subarray(taken.length);
		}
		if (!chunk.length) return;
		this.tail.push(chunk);
		this.tailLength += chunk.length;
		while (this.tailLength > this.limits.tailBytes) {
			const first = this.tail[0]!;
			const dropped = Math.min(first.length, this.tailLength - this.limits.tailBytes);
			if (dropped === first.length) this.tail.shift();
			else this.tail[0] = Buffer.from(first.subarray(dropped));
			this.tailLength -= dropped;
			this.omitted += dropped;
		}
	}

	toBuffer(): Buffer {
		const marker = this.omitted ? [Buffer.from(`\n… ${this.omitted} bytes omitted …\n`)] : [];
		return Buffer.concat([...this.head, ...marker, ...this.tail]);
	}
}

export async function runCheck(spec: CheckSpec, options: CheckRunOptions): Promise<CheckResult> {
	const { signal } = options;
	signal?.throwIfAborted();
	options.onCheck?.(spec.id);
	const started = performance.now();
	const output = new OutputCapture(options.outputLimits ?? CHECK_OUTPUT_LIMITS);
	let outcome: Outcome = { exitCode: null, timedOut: false, aborted: false };

	const blocked = options.proposeOnly?.hasActive() ? options.proposeOnly.checkCommand(spec.command, options.cwd) : undefined;
	if (blocked) {
		output.push(Buffer.from(`${blocked}\n`));
		outcome = { exitCode: 126, timedOut: false, aborted: false };
	} else if (existsSync(options.cwd)) {
		outcome = await execute(spec, options, output);
	} else {
		output.push(Buffer.from(`check directory ${options.cwd} does not exist\n`));
	}

	if (outcome.aborted) throw signal?.reason ?? new Error("check aborted");
	const log = output.toBuffer();
	const { exitCode, timedOut } = outcome;
	return {
		id: spec.id,
		commit: options.commit,
		exitCode,
		timedOut,
		durationMs: Math.round(performance.now() - started),
		tail: summarizeOutput(log.toString("utf8")),
		logRef: options.outputs.put(log),
		passed: exitCode === 0 && !timedOut,
	};
}

function execute(spec: CheckSpec, { cwd, signal }: CheckRunOptions, output: OutputCapture): Promise<Outcome> {
	return new Promise((resolvePromise) => {
		const child = spawn("/bin/sh", ["-c", spec.command], {
			cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let exitCode: number | null = null;
		let timedOut = false;
		let aborted = false;
		let exited = false;
		let done = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let pipeTimer: ReturnType<typeof setTimeout> | undefined;
		const pgid = child.pid;
		if (pgid !== undefined) {
			liveGroups.add(pgid);
			if (!exitHookInstalled) {
				exitHookInstalled = true;
				process.on("exit", killAllChecks);
			}
		}
		const killGroup = (sig: NodeJS.Signals) => {
			if (pgid !== undefined) {
				try {
					process.kill(-pgid, sig);
				} catch {}
			}
		};
		const stop = () => {
			killGroup("SIGTERM");
			killTimer ??= setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
		};
		const finish = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			if (killTimer !== undefined) clearTimeout(killTimer);
			if (pipeTimer !== undefined) clearTimeout(pipeTimer);
			signal?.removeEventListener("abort", onAbort);
			killGroup("SIGKILL");
			if (pgid !== undefined) liveGroups.delete(pgid);
			child.stdout.destroy();
			child.stderr.destroy();
			resolvePromise({ exitCode: timedOut || aborted ? null : exitCode, timedOut, aborted });
		};
		const onAbort = () => {
			aborted = true;
			stop();
		};
		const timer = setTimeout(
			() => {
				timedOut = true;
				stop();
			},
			Math.min(Math.max(spec.timeoutMs, 0), 2 ** 31 - 1),
		);
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
		child.on("error", (error) => {
			output.push(Buffer.from(`${error.message}\n`));
			exitCode = null;
			finish();
		});
		child.on("exit", (code) => {
			exited = true;
			exitCode = code;
			clearTimeout(timer);
			pipeTimer = setTimeout(finish, PIPE_GRACE_MS);
		});
		child.on("close", () => {
			if (exited) finish();
		});
	});
}

export async function runChecks(specs: readonly CheckSpec[], options: CheckRunOptions): Promise<CheckResult[]> {
	const results: CheckResult[] = [];
	for (const spec of specs) {
		results.push(await runCheck(spec, options));
	}
	return results;
}

export async function runChecksInWorktree(specs: readonly CheckSpec[], options: WorktreeCheckRunOptions): Promise<CheckResult[]> {
	const {
		runId,
		vcs,
		store,
		slot,
		commit,
		purpose,
		key,
		signal,
		outputLimits,
		activeSlots,
		cleanWhenEmpty,
		onCheck,
		onProgress,
		progressOn = "end",
		proposeOnly,
	} = options;
	let path = worktreePath(vcs.commonDir(), runId, slot);
	if (!specs.length) {
		if (cleanWhenEmpty && !activeSlots?.has(path)) await vcs.removeWorktree(path);
		return [];
	}
	if (activeSlots) {
		let n = 0;
		while (activeSlots.has(path)) path = worktreePath(vcs.commonDir(), runId, `${slot}-${++n}`);
		activeSlots.add(path);
	}
	try {
		await vcs.removeWorktree(path);
		try {
			await vcs.addWorktree(path, commit);
			const results: CheckResult[] = [];
			for (const spec of specs) {
				const r = await runCheck(spec, { cwd: path, commit, outputs: store.outputs, signal, outputLimits, onCheck, proposeOnly });
				results.push(r);
				store.journal.append({
					t: "check.completed",
					checkId: r.id,
					commit,
					exitCode: r.exitCode,
					timedOut: r.timedOut,
					durationMs: r.durationMs,
					logRef: r.logRef,
					tail: r.tail,
					purpose,
					...(key !== undefined ? { key } : {}),
				});
				if (progressOn === "each") onProgress?.();
			}
			if (progressOn === "end") onProgress?.();
			return results;
		} finally {
			try {
				await vcs.removeWorktree(path);
			} catch {}
		}
	} finally {
		activeSlots?.delete(path);
	}
}

const cleanLine = (line: string) => {
	const s = line.endsWith("\r") ? line.slice(0, -1) : line;
	return s.length > SUMMARY_LINE_CHARS ? `${s.slice(0, SUMMARY_LINE_CHARS)}…` : s;
};

export function summarizeOutput(output: string): string {
	const text = output.endsWith("\n") ? output.slice(0, -1) : output;
	if (!text) return "";
	let tailStart = 0;
	for (let n = 0, pos = text.length; n < CHECK_TAIL_LINES; n++) {
		const nl = pos > 0 ? text.lastIndexOf("\n", pos - 1) : -1;
		tailStart = nl + 1;
		if (nl < 0) break;
		pos = nl;
	}
	const kept: string[] = [];
	let gap = 0;
	let matches = 0;
	const omit = () => {
		if (gap) kept.push(`… ${gap} line${gap === 1 ? "" : "s"} omitted`);
		gap = 0;
	};
	for (let i = 0; i < tailStart; ) {
		let end = text.indexOf("\n", i);
		if (end < 0 || end >= tailStart) end = tailStart - 1;
		const line = matches < CHECK_ERROR_LINES ? text.slice(i, end) : undefined;
		if (line !== undefined && ERROR_LINE.test(line)) {
			omit();
			kept.push(cleanLine(line));
			matches++;
		} else {
			gap++;
		}
		i = end + 1;
	}
	omit();
	for (const line of text.slice(tailStart).split("\n")) kept.push(cleanLine(line));
	return kept.join("\n");
}
