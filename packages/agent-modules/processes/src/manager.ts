import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { groupAlive, pidAlive, signalGroup, spawnWatchdog, terminateGroup } from "./core/group.ts";
import { LogFile, openPrivateAppend } from "./core/logfile.ts";
import { httpUp, pollUntil, tcpOpen } from "./core/probes.ts";
import { compilePattern, findLocalUrls, LineSplitter, redactCommandSecrets, urlPort } from "./core/text.ts";
import { assertTimerLimit } from "./core/timeout.ts";
import { isLiveStatus } from "./types.ts";
import type { GroupHold, PreparedLaunch, ShellLaunch } from "../../sandbox-contract.ts";
import type { LogQuery, LogRead, LogTailRead, ManagerOptions, ProcessEvent, ProcessInfo, ProcessManager, StartOptions, StopResult, WaitOptions } from "./types.ts";

const DEFAULTS = { maxLive: 16, maxExited: 32, maxLogBytes: 32 * 1024 * 1024, retentionMs: 7 * 86_400_000, errorCooldownMs: 30_000, graceMs: 3000, readySec: 120, waitSec: 600 };
const TIMINGS = { startSettleMs: 150, closeGraceMs: 2000, leftoverPauseMs: 100, leftoverPollMs: 20, leftoverGraceMs: 1000 };
const LIMITS = { maxUrls: 5, tailLines: 20, tailBytes: 4096, errorBatch: 10 };

interface Plan { disabled: boolean; pattern?: RegExp; port?: number; url?: string; timeoutMs: number; errorPattern?: RegExp }
interface Run {
	child: ChildProcessByStdio<null, Readable, Readable>;
	pid: number;
	pending: Set<string>;
	autoProbing: boolean;
	stopProbes: Array<() => void>;
	stopWatchdog?: () => void;
	finishHold?: (outcome: "not-started" | "gone" | "unknown") => Promise<void>;
	readyTimer?: NodeJS.Timeout;
	errorLines: string[];
	suppressed: number;
	errorMuted: boolean;
	errorTimer?: NodeJS.Timeout;
	exited: boolean;
	stopping?: Promise<StopResult>;
	finished: Promise<void>;
}
interface ProcessRecord { info: ProcessInfo; options: StartOptions; plan: Plan; log: LogFile; run?: Run; restarting?: Promise<void>; lastByte?: number }
interface Wait { id: string; record: ProcessRecord; options: WaitOptions; pattern?: RegExp; timer: NodeJS.Timeout }

export const createProcessManager = (options: ManagerOptions): ProcessManager => createManagerCore(options).manager;

/** @internal Exposed for deterministic stale-run regression tests. */
export function createProcessManagerForTest(options: ManagerOptions) {
	const core = createManagerCore(options);
	return {
		manager: core.manager,
		async relaunchWithoutStop(idOrName: string): Promise<ProcessInfo> {
			const record = core.find(idOrName);
			await core.launch(record);
			return core.snapshot(record);
		},
	};
}

function assertPositive(value: number, field: string): number {
	if (!Number.isFinite(value) || value <= 0) throw new Error(`${field} must be a positive number, got ${value}.`);
	return value;
}

function createManagerCore(options: ManagerOptions) {
	if (process.platform === "win32") throw new Error("The process manager supports macOS and Linux only.");
	const maxLive = options.maxLive ?? DEFAULTS.maxLive;
	const maxExited = options.maxExited ?? DEFAULTS.maxExited;
	if (!Number.isInteger(maxExited) || maxExited < 0) throw new Error(`maxExited must be a non-negative integer, got ${maxExited}.`);
	const maxLogBytes = options.maxLogBytes ?? DEFAULTS.maxLogBytes;
	const errorCooldownMs = options.errorCooldownMs ?? DEFAULTS.errorCooldownMs;
	const mkdirMode = (dir: string, recursive = false) => { fs.mkdirSync(dir, { recursive, mode: 0o700 }); fs.chmodSync(dir, 0o700); };
	mkdirMode(options.stateDir, true);
	sweep(options.stateDir, options.retentionMs ?? DEFAULTS.retentionMs);
	const runDir = path.join(options.stateDir, `${process.pid}-${Date.now()}`);
	mkdirMode(runDir);
	const ownerPath = path.join(runDir, "owner.json");
	fs.writeFileSync(ownerPath, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`, { mode: 0o600 });
	fs.chmodSync(ownerPath, 0o600);

	const records = new Map<string, ProcessRecord>();
	const exitedOrder = new Set<string>();
	const waits = new Map<string, Wait>();
	const listeners = new Set<(event: ProcessEvent) => void>();
	const inFlight = new Set<Promise<unknown>>();
	const spawningPids = new Set<number>();
	const shutdownController = new AbortController();
	let shuttingDown = false;
	let shutdownPromise: Promise<void> | undefined;

	const assertNotShuttingDown = () => { if (shuttingDown) throw new Error("Process manager is shutting down."); };
	const trackInFlight = <T>(work: () => Promise<T>): Promise<T> => {
		const promise = (async () => work())().finally(() => { inFlight.delete(promise); });
		inFlight.add(promise);
		return promise;
	};
	const attachWatchdog = (pgid: number): (() => void) => {
		const watchdog = spawnWatchdog(process.pid, pgid);
		let stopped = false;
		const reap = () => {
			if (watchdog.exitCode !== null || watchdog.signalCode !== null || watchdog.pid === undefined) return;
			try { if (!signalGroup(watchdog.pid, "SIGKILL")) watchdog.kill("SIGKILL"); }
			catch { try { watchdog.kill("SIGKILL"); } catch {} }
		};
		watchdog.once("spawn", () => { if (stopped) reap(); });
		return () => { stopped = true; reap(); };
	};
	const emit = (event: ProcessEvent) => {
		for (const listener of [...listeners]) try { listener(event); } catch {}
	};
	const snapshot = (r: ProcessRecord): ProcessInfo => ({ ...r.info, urls: [...r.info.urls] });
	const changed = (r: ProcessRecord) => emit({ type: "changed", process: snapshot(r) });
	const tail = (r: ProcessRecord) => {
		try { return r.log.read({ tail: LIMITS.tailLines, maxBytes: LIMITS.tailBytes }, true).lines; }
		catch { return []; }
	};
	const live = () => [...records.values()].filter((r) => isLiveStatus(r.info.status));
	const isBusy = (r: ProcessRecord) => isLiveStatus(r.info.status) || r.restarting !== undefined;
	const current = (r: ProcessRecord, run: Run) => r.run === run;
	const active = (r: ProcessRecord, run: Run) => current(r, run) && !run.exited;
	const forWaits = (r: ProcessRecord, fn: (wait: Wait) => void) => {
		if (waits.size === 0) return;
		for (const wait of [...waits.values()]) if (wait.record === r) fn(wait);
	};
	const removeRecord = (r: ProcessRecord) => {
		exitedOrder.delete(r.info.id);
		r.log.remove();
		records.delete(r.info.id);
	};
	const evictExited = () => {
		while (exitedOrder.size > maxExited) {
			const oldestId = exitedOrder.values().next().value;
			if (oldestId === undefined) break;
			exitedOrder.delete(oldestId);
			const oldest = records.get(oldestId);
			if (!oldest || isBusy(oldest)) continue;
			removeRecord(oldest);
		}
	};
	const destroyPipes = (child: ChildProcessByStdio<null, Readable, Readable>) => { child.stdout.destroy(); child.stderr.destroy(); };
	const closeLogQuietly = async (r: ProcessRecord) => { try { await r.log.close(); } catch {} };
	const addProbe = (r: ProcessRecord, run: Run, probe: () => Promise<boolean>, ms: number, kind: string) => {
		run.stopProbes.push(pollUntil(probe, ms, () => satisfy(r, run, kind)));
	};
	const countedLive = () => live().filter((r) => !r.info.attached);
	const checkCapacity = () => { if (countedLive().length >= maxLive) throw new Error(`Live process limit reached (${maxLive}); stop one first.`); };

	function find(idOrName: string): ProcessRecord {
		const byId = records.get(idOrName);
		if (byId) return byId;
		const named = [...records.values()].filter((r) => r.info.name === idOrName);
		const found = named.find(isBusy) ?? named.at(-1);
		if (!found) throw new Error(`Unknown process "${idOrName}".`);
		return found;
	}

	function uniqueId(prefix: string, taken: (id: string) => boolean): string {
		for (;;) {
			const id = `${prefix}_${randomBytes(2).toString("hex")}`;
			if (!taken(id)) return id;
		}
	}

	function defaultName(command: string): string {
		const first = command.trim().split(/\s+/).find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) ?? "";
		const slug = path.basename(first).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "process";
		const names = new Set([...records.values()].map((r) => r.info.name));
		let name = slug;
		for (let suffix = 2; names.has(name); suffix++) name = `${slug}-${suffix}`;
		return name;
	}

	const shellLaunchFor = (start: StartOptions): ShellLaunch => ({
		file: options.shell.shell,
		args: [...options.shell.args, start.command],
		env: { ...process.env, ...start.env },
	});
	/** Per-start gate wins; the manager default is the retained fallback. */
	const gateFor = (start: StartOptions) => start.launchGate ?? options.launchGate;
	/** Validates a gate-prepared launch; anything malformed (incl. null/empty) refuses to spawn. */
	function checkedPreparedLaunch(prepared: PreparedLaunch, fallbackEnv: NodeJS.ProcessEnv): ShellLaunch {
		if (!prepared || typeof prepared !== "object") throw new Error("Launch gate returned no prepared launch; refusing to spawn.");
		const launch = prepared.launch;
		if (!launch || typeof launch.file !== "string" || launch.file === "" || !Array.isArray(launch.args) || launch.args.some((a) => typeof a !== "string") || (launch.env !== undefined && (typeof launch.env !== "object" || launch.env === null)) || typeof prepared.key !== "string" || prepared.key === "" || typeof prepared.commit !== "function") {
			throw new Error("Launch gate returned a malformed prepared launch; refusing to spawn.");
		}
		return { file: launch.file, args: launch.args, env: launch.env ?? fallbackEnv };
	}

	/** A configured gate whose prepare yields nothing valid fails closed; there is no unsandboxed fallback. */
	async function prepareChecked(gate: import("../../sandbox-contract.ts").LaunchGate, operation: import("../../sandbox-contract.ts").SandboxOperation, shell: ShellLaunch): Promise<PreparedLaunch> {
		const prepared = await gate.prepare(operation, shell);
		checkedPreparedLaunch(prepared, shell.env);
		return prepared;
	}

	function launch(record: ProcessRecord, kind: "start" | "restart" = "start", carried?: PreparedLaunch | null, gateResolved = false): Promise<void> {
		return trackInFlight(async () => {
			assertNotShuttingDown();
			const { options: start, plan } = record;
			const shellLaunch = shellLaunchFor(start);
			let prepared = carried;
			if (prepared === undefined) {
				if (!gateResolved) {
					const gate = gateFor(start);
					if (gate) prepared = await prepareChecked(gate, { kind, command: start.command, cwd: start.cwd }, shellLaunch);
					else if (options.sandboxRequired) throw new Error("Sandbox confinement is required but no launch gate is configured; refusing to spawn an unsandboxed process.");
				} else if (options.sandboxRequired) {
					throw new Error("Sandbox confinement is required but no launch gate is configured; refusing to spawn an unsandboxed process.");
				}
			}
			if (prepared === null) throw new Error("Launch gate returned no prepared launch; refusing to spawn.");
			const launchSpec = prepared ? checkedPreparedLaunch(prepared, shellLaunch.env) : shellLaunch;
			if (prepared) record.info.sandboxKey = prepared.key;
			else delete record.info.sandboxKey;
			let hold: GroupHold | undefined;
			let holdFinished = false;
			const finishHold = async (outcome: "not-started" | "gone" | "unknown"): Promise<void> => {
				if (!hold || holdFinished) return;
				holdFinished = true;
				try { await hold.finish(outcome); } catch {}
			};
			assertNotShuttingDown();
			const spawnChild = (holdArg?: GroupHold) => {
				hold = holdArg;
				return spawn(launchSpec.file, launchSpec.args, {
					cwd: start.cwd, env: launchSpec.env, detached: true, stdio: ["ignore", "pipe", "pipe"],
				});
			};
			// The spawn runs inside the prepared commit: locked revalidation
			// immediately precedes it, and a denied preparation never spawns.
			const child = prepared ? await prepared.commit(spawnChild) : spawnChild();
			const initialPid = child.pid;
			if (initialPid !== undefined) spawningPids.add(initialPid);
			const releaseSpawn = (extraPid?: number, closePipes = true) => {
				if (initialPid !== undefined) spawningPids.delete(initialPid);
				if (extraPid !== undefined) spawningPids.delete(extraPid);
				if (closePipes) destroyPipes(child);
			};
			const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
			const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
			try {
				await new Promise<void>((resolve, reject) => {
					const onError = (error: Error) => reject(new Error(`Failed to start "${redactCommandSecrets(start.command)}" in ${start.cwd}: ${error.message}`));
					child.once("error", onError);
					child.once("spawn", () => { child.off("error", onError); resolve(); });
				});
			} catch (error) { await finishHold("not-started"); releaseSpawn(); throw error; }
			const pid = child.pid;
			if (pid === undefined) { await finishHold("not-started"); releaseSpawn(); throw new Error(`Spawned "${redactCommandSecrets(start.command)}" without a pid.`); }
			if (hold) {
				try { await hold.started(pid); }
				catch (error) {
					try { if ((await terminateGroup(pid, DEFAULTS.graceMs)) !== "stuck") await exited; } catch {}
					await finishHold(groupAlive(pid) ? "unknown" : "gone");
					releaseSpawn(pid);
					throw new Error(`Failed to record the sandbox launch hold for "${redactCommandSecrets(start.command)}" in ${start.cwd}: ${(error as Error).message}`);
				}
			}
			if (shuttingDown) {
				try { if ((await terminateGroup(pid, DEFAULTS.graceMs)) !== "stuck") await exited; }
				finally { releaseSpawn(pid); }
				await finishHold(groupAlive(pid) ? "unknown" : "gone");
				throw new Error("Process manager is shutting down.");
			}
			const pending = new Set<string>([...(plan.pattern ? ["pattern"] : []), ...(plan.port !== undefined ? ["port"] : []), ...(plan.url !== undefined ? ["url"] : [])]);
			if (!plan.disabled && pending.size === 0) pending.add("auto-url");
			const run: Run = {
				child, pid, pending, autoProbing: false, stopProbes: [],
				stopWatchdog: record.info.attached ? undefined : attachWatchdog(pid),
				finishHold: prepared ? finishHold : undefined,
				errorLines: [], suppressed: 0, errorMuted: false, exited: false, finished: Promise.resolve(),
			};
			if (record.run) { stopReadiness(record.run); clearTimeout(record.run.errorTimer); }
			record.run = run;
			exitedOrder.delete(record.info.id);
			const { info } = record;
			Object.assign(info, { pid, status: plan.disabled ? "running" : "starting", startedAt: Date.now(), urls: [] });
			for (const key of ["readyAt", "endedAt", "exitCode", "signal"] as const) delete info[key];
			releaseSpawn(pid, false);

			const splitters = [new LineSplitter(), new LineSplitter()];
			const needsLineScan = () => info.urls.length < LIMITS.maxUrls || plan.pattern !== undefined || plan.errorPattern !== undefined || waits.size > 0;
			const output = (splitter: LineSplitter) => (chunk: Buffer) => {
				if (!current(record, run)) return;
				record.log.append(chunk);
				record.lastByte = chunk.at(-1);
				info.logBytes = record.log.bytes;
				if (active(record, run) && needsLineScan()) {
					for (const line of splitter.push(chunk)) if (active(record, run)) handleLine(record, run, line);
				} else {
					splitter.reset();
				}
				if (info.attached) record.options.onOutput?.(chunk);
			};
			child.stdout.on("data", output(splitters[0]!));
			child.stderr.on("data", output(splitters[1]!));

			if (!plan.disabled) {
				if (plan.port !== undefined) addProbe(record, run, () => tcpOpen(plan.port!), 500, "port");
				if (plan.url !== undefined) addProbe(record, run, () => httpUp(plan.url!), 1000, "url");
				run.readyTimer = setTimeout(() => {
					if (active(record, run) && info.status === "starting") emit({ type: "ready_timeout", process: snapshot(record), tail: tail(record) });
				}, plan.timeoutMs);
			}
			run.finished = track(record, run, exited, closed, splitters).catch(() => {});
			changed(record);
			if (!info.attached && !shuttingDown) {
				await new Promise<void>((resolve) => {
					let settled = false;
					const finish = () => {
						if (settled) return;
						settled = true;
						clearTimeout(settleTimer);
						shutdownController.signal.removeEventListener("abort", finish);
						resolve();
					};
					const settleTimer = setTimeout(finish, TIMINGS.startSettleMs);
					shutdownController.signal.addEventListener("abort", finish, { once: true });
					void run.finished.then(finish);
				});
			}
			if (shuttingDown) { await stop(record, DEFAULTS.graceMs); throw new Error("Process manager is shutting down."); }
		});
	}

	async function track(record: ProcessRecord, run: Run, exited: Promise<[number | null, NodeJS.Signals | null]>, closed: Promise<void>, splitters: LineSplitter[]): Promise<void> {
		const [code, signal] = await exited;
		run.exited = true;
		let timer: NodeJS.Timeout | undefined;
		try {
			stopReadiness(run);
			if (!current(record, run)) return;
			const reap = (async () => {
				if (run.stopping || !groupAlive(run.pid)) return;
				const deadline = Date.now() + TIMINGS.leftoverPauseMs;
				while (Date.now() < deadline) {
					await delay(Math.min(TIMINGS.leftoverPollMs, Math.max(1, deadline - Date.now())));
					if (!current(record, run) || run.stopping || !groupAlive(run.pid)) return;
				}
				if (current(record, run) && !run.stopping && groupAlive(run.pid)) await terminateGroup(run.pid, TIMINGS.leftoverGraceMs);
			})().catch(() => {});
			await Promise.race([closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, TIMINGS.closeGraceMs)))]);
			clearTimeout(timer);
			await reap;
			destroyPipes(run.child);
			if (!current(record, run)) return;
			if (!record.info.attached || record.plan.errorPattern !== undefined || waits.size > 0) {
				for (const splitter of splitters) for (const line of splitter.end()) handleLine(record, run, line);
			}
		} catch {
		} finally {
			clearTimeout(timer);
			clearTimeout(run.errorTimer);
			destroyPipes(run.child);
			const groupDead = !groupAlive(run.pid);
			if (groupDead) run.stopWatchdog?.();
			await run.finishHold?.(groupDead ? "gone" : "unknown");
			if (current(record, run)) await closeLogQuietly(record);
		}
		if (!current(record, run)) return;
		if (run.errorLines.length) emitErrors(record, run);
		const requested = run.stopping !== undefined;
		Object.assign(record.info, { exitCode: code, signal, status: requested ? "stopped" : "exited", endedAt: Date.now() });
		emit({ type: "exit", process: snapshot(record), requested, tail: tail(record) });
		forWaits(record, (wait) => finishWait(wait, wait.options.until === "exit" ? "satisfied" : "exited"));
		changed(record);
		if (records.get(record.info.id) === record && !isBusy(record)) {
			exitedOrder.delete(record.info.id);
			exitedOrder.add(record.info.id);
			evictExited();
		}
	}

	function handleLine(record: ProcessRecord, run: Run, line: string): void {
		if (!current(record, run)) return;
		const { info, plan } = record;
		if (info.urls.length < LIMITS.maxUrls && line.includes("://")) {
			const fresh = findLocalUrls(line).filter((url) => !info.urls.includes(url));
			if (fresh.length) { info.urls.push(...fresh.slice(0, LIMITS.maxUrls - info.urls.length)); changed(record); }
		}
		if (run.pending.has("auto-url") && !run.autoProbing && info.urls.length && !run.exited && !run.stopping) {
			run.autoProbing = true;
			const port = urlPort(info.urls[0]!);
			addProbe(record, run, () => tcpOpen(port), 500, "auto-url");
		}
		if (plan.pattern?.test(line)) satisfy(record, run, "pattern");
		if (plan.errorPattern?.test(line)) onErrorLine(record, run, line);
		forWaits(record, (wait) => { if (wait.pattern?.test(line)) finishWait(wait, "satisfied", line); });
	}

	function onErrorLine(record: ProcessRecord, run: Run, line: string): void {
		if (run.errorMuted) {
			if (run.errorLines.length < LIMITS.errorBatch) run.errorLines.push(line);
			else run.suppressed++;
			return;
		}
		run.errorLines.push(line);
		emitErrors(record, run);
		mute(record, run);
	}

	function mute(record: ProcessRecord, run: Run): void {
		run.errorMuted = true;
		run.errorTimer = setTimeout(() => {
			run.errorMuted = false;
			if (!run.errorLines.length || !active(record, run)) return;
			emitErrors(record, run);
			mute(record, run);
		}, errorCooldownMs);
	}

	function emitErrors(record: ProcessRecord, run: Run): void {
		emit({ type: "error_output", process: snapshot(record), lines: run.errorLines, suppressed: run.suppressed });
		run.errorLines = [];
		run.suppressed = 0;
	}

	function satisfy(record: ProcessRecord, run: Run, kind: string): void {
		if (!active(record, run) || record.info.status !== "starting" || !run.pending.delete(kind) || run.pending.size) return;
		stopReadiness(run);
		Object.assign(record.info, { status: "ready", readyAt: Date.now() });
		emit({ type: "ready", process: snapshot(record), via: kind });
		forWaits(record, (wait) => { if (wait.options.until === "ready") finishWait(wait, "satisfied"); });
		changed(record);
	}

	function stopReadiness(run: Run): void {
		for (const cancel of run.stopProbes) cancel();
		run.stopProbes = [];
		clearTimeout(run.readyTimer);
	}

	function finishWait(wait: Wait, outcome: "satisfied" | "timeout" | "exited", line?: string): void {
		if (!waits.delete(wait.id)) return;
		clearTimeout(wait.timer);
		emit({ type: "wait_done", process: snapshot(wait.record), waitId: wait.id, until: wait.options.until, outcome, ...(line === undefined ? {} : { line }), tail: tail(wait.record) });
	}

	async function stop(record: ProcessRecord, graceMs: number): Promise<StopResult> {
		const run = record.run;
		if (!run || !isLiveStatus(record.info.status)) return { process: snapshot(record), outcome: "already" };
		if (run.exited) { await run.finished; return { process: snapshot(record), outcome: "already" }; }
		run.stopping ??= (async () => {
			stopReadiness(run);
			if (current(record, run)) { record.info.status = "stopping"; changed(record); }
			const outcome = await terminateGroup(run.pid, graceMs);
			if (outcome !== "stuck") { run.stopWatchdog?.(); await run.finished; }
			return { process: snapshot(record), outcome };
		})();
		return run.stopping;
	}

	async function restartRecord(record: ProcessRecord, prepare?: () => Promise<void> | void, freshGate?: import("../../sandbox-contract.ts").LaunchGate | null): Promise<ProcessInfo> {
		assertNotShuttingDown();
		// Authorization first: a refused replacement must never kill the live service.
		if (prepare) await prepare();
		assertNotShuttingDown();
		// THIS call's freshly resolved live gate only; the gate captured at the
		// original start may be stale after a sandbox switch toggle (ON→OFF must
		// not reuse the old gate). `null` explicitly means the current policy is
		// unsandboxed. Prepared (and strictly validated) before the stop; commit()
		// revalidates under lock immediately before spawning.
		const gate = freshGate === null ? undefined : (freshGate ?? options.launchGate);
		let preparedRestart: PreparedLaunch | undefined;
		if (gate) preparedRestart = await prepareChecked(gate, { kind: "restart", command: record.options.command, cwd: record.options.cwd }, shellLaunchFor(record.options));
		else if (options.sandboxRequired) throw new Error("Sandbox confinement is required but no launch gate is configured; refusing to restart unsandboxed.");
		assertNotShuttingDown();
		return trackInFlight(async () => {
			const next = (record.restarting ?? Promise.resolve()).then(async () => {
				assertNotShuttingDown();
				if (records.get(record.info.id) !== record) throw new Error(`Unknown process "${record.info.id}".`);
				const result = await stop(record, DEFAULTS.graceMs);
				assertNotShuttingDown();
				if (result.outcome === "stuck") throw new Error(`Process "${record.info.name}" survived SIGKILL; not restarting.`);
				const oldPid = record.info.pid;
				if (oldPid !== undefined && groupAlive(oldPid)) throw new Error(`Process "${record.info.name}" process group ${oldPid} is still alive; not restarting.`);
				const clash = live().find((other) => other !== record && other.info.name === record.info.name);
				if (clash) throw new Error(`Another live process (${clash.info.id}) is named "${record.info.name}".`);
				checkCapacity();
				record.info.restarts++;
				// The call that waited for an attached run ended with the run this one replaces.
				record.info.attached = false;
				record.log.append(Buffer.from(`${record.lastByte === undefined || record.lastByte === 10 ? "" : "\n"}--- restart ${record.info.restarts} ---\n`));
				record.lastByte = 10;
				record.info.logBytes = record.log.bytes;
				try { await launch(record, "restart", preparedRestart, true); }
				catch (error) { await closeLogQuietly(record); throw error; }
				return snapshot(record);
			});
			const tailPromise = next.then(() => undefined, () => undefined);
			record.restarting = tailPromise;
			try { return await next; }
			finally { if (record.restarting === tailPromise) record.restarting = undefined; }
		});
	}

	const manager: ProcessManager = {
		sandboxVersion: 1,
		async start(start) {
			assertNotShuttingDown();
			return trackInFlight(async () => {
				assertNotShuttingDown();
				if (!start.command.trim()) throw new Error("command must not be empty.");
				if (!path.isAbsolute(start.cwd)) throw new Error(`cwd must be absolute, got "${start.cwd}".`);
				const plan = compile(start);
				// A sandboxed session must never reuse (or start) outside its gate:
				// the gate's prepared key is what a reuse has to match.
				const gate = gateFor(start);
				const preparedForReuse = gate ? await prepareChecked(gate, { kind: "start", command: start.command, cwd: start.cwd }, shellLaunchFor(start)) : undefined;
				if (!gate && options.sandboxRequired) throw new Error("Sandbox confinement is required but no launch gate is configured; refusing to spawn an unsandboxed process.");
				const preparedKey = preparedForReuse?.key;
				const twin = start.reuse === false ? undefined : live().find((r) =>
					!r.info.attached && (start.name === undefined ? r.options.command === start.command && r.options.cwd === start.cwd : r.info.name === start.name),
				);
				if (twin) {
					if (twin.options.command !== start.command || twin.options.cwd !== start.cwd || twin.options.owner !== start.owner || (twin.info.sandboxKey ?? "") !== (preparedKey ?? start.sandboxKey ?? "")) {
						throw new Error(`Process "${twin.info.name}" is already running "${redactCommandSecrets(twin.options.command)}" in ${twin.options.cwd}; stop it or pick another name.`);
					}
					return { process: snapshot(twin), reused: true };
				}
				const name = start.name ?? defaultName(start.command);
				const clash = live().find((other) => other.info.name === name);
				if (clash) throw new Error(`Another live process (${clash.info.id}) is named "${name}".`);
				// An attached run belongs to the call waiting for it; it takes a slot only once detached, even if that exceeds the limit.
				if (!start.attached) checkCapacity();
				const id = uniqueId("p", (c) => records.has(c));
				const logPath = path.join(runDir, `${id}.log`);
				const initialFd = openPrivateAppend(logPath);
				const record: ProcessRecord = {
					info: { id, name, command: start.command, cwd: start.cwd, owner: start.owner, pid: undefined, status: "starting", startedAt: Date.now(), urls: [], logPath, logBytes: 0, restarts: 0, attached: start.attached ?? false, kind: start.kind ?? "service", ...(start.sandboxKey !== undefined ? { sandboxKey: start.sandboxKey } : {}) },
					options: { ...start, env: start.env && { ...start.env } },
					plan,
					log: new LogFile(logPath, maxLogBytes, initialFd),
				};
				records.set(id, record);
				try {
					await launch(record, "start", preparedForReuse);
				} catch (error) {
					if (!record.run || !isLiveStatus(record.info.status)) {
						forWaits(record, (w) => { clearTimeout(w.timer); waits.delete(w.id); });
						removeRecord(record);
					}
					throw error;
				}
				return { process: snapshot(record), reused: false };
			});
		},
		list: () => [...records.values()].map(snapshot),
		get: (idOrName) => snapshot(find(idOrName)),
		async logs(idOrName: string, query: LogQuery = {}): Promise<LogRead> {
			const record = find(idOrName);
			await record.log.flush();
			return record.log.read(query, !isLiveStatus(record.info.status));
		},
		async tailLog(idOrName: string, maxBytes: number): Promise<LogTailRead> {
			const record = find(idOrName);
			return record.log.tail(maxBytes);
		},
		stop: (idOrName, graceMs = DEFAULTS.graceMs) => stop(find(idOrName), graceMs),
		async restart(idOrName, prepare, launchGate) { assertNotShuttingDown(); return restartRecord(find(idOrName), prepare, launchGate); },
		wait(idOrName, waitOptions) {
			const record = find(idOrName);
			const { until } = waitOptions;
			if (until !== "ready" && until !== "exit" && until !== "match") throw new Error(`Unknown wait condition "${String(until)}".`);
			if (until === "ready" && record.plan.disabled) throw new Error(`Process "${record.info.name}" has readiness disabled; wait for "exit" instead.`);
			if (until === "match" && waitOptions.pattern === undefined) throw new Error('A "match" wait needs a pattern.');
			const pattern = until === "match" ? compilePattern(waitOptions.pattern!, "pattern") : undefined;
			const seconds = assertPositive(waitOptions.timeoutSeconds ?? DEFAULTS.waitSec, "timeoutSeconds");
			assertTimerLimit(seconds, "timeoutSeconds");
			const id = uniqueId("w", (c) => waits.has(c));
			const wait: Wait = { id, record, options: { ...waitOptions }, pattern, timer: setTimeout(() => finishWait(wait, "timeout"), seconds * 1000) };
			waits.set(id, wait);
			if (until === "ready" && record.info.status === "ready") process.nextTick(() => finishWait(wait, "satisfied"));
			else if (!isLiveStatus(record.info.status)) process.nextTick(() => finishWait(wait, until === "exit" ? "satisfied" : "exited"));
			return id;
		},
		detach(idOrName) {
			const r = find(idOrName);
			r.info.attached = false;
			if (r.run && !r.run.exited && !r.run.stopping && !r.run.stopWatchdog) {
				r.run.stopWatchdog = attachWatchdog(r.run.pid);
			}
			changed(r);
			return snapshot(r);
		},
		discard(idOrName) {
			const r = find(idOrName);
			if (isBusy(r)) throw new Error(`Process "${r.info.name}" is still ${r.restarting ? "restarting" : r.info.status}; stop it first.`);
			removeRecord(r);
		},
		cancelWait(waitId) { const w = waits.get(waitId); if (!w) return false; clearTimeout(w.timer); return waits.delete(waitId); },
		clear() {
			let count = 0;
			for (const r of [...records.values()]) if (!isBusy(r)) { removeRecord(r); count++; }
			return count;
		},
		subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
		killAllSync() {
			for (const pid of spawningPids) signalGroup(pid, "SIGKILL");
			for (const r of live()) { const pid = r.run?.pid ?? r.info.pid; if (pid !== undefined) signalGroup(pid, "SIGKILL"); }
		},
		shutdown() {
			shuttingDown = true;
			shutdownController.abort();
			shutdownPromise ??= (async () => {
				const stuck = new Set<Run>();
				for (;;) {
					const pending = [...inFlight];
					const toStop = live().filter((r) => r.run !== undefined && !stuck.has(r.run));
					if (pending.length === 0 && toStop.length === 0) break;
					await Promise.all([
						Promise.allSettled(pending),
						Promise.all(toStop.map(async (r) => { const run = r.run!; if ((await stop(r, DEFAULTS.graceMs)).outcome === "stuck") stuck.add(run); })),
					]);
				}
			})();
			return shutdownPromise;
		},
	};

	return { manager, find, launch, snapshot };
}

function compile(start: StartOptions): Plan {
	const errorPattern = start.errorPattern === undefined ? undefined : compilePattern(start.errorPattern, "errorPattern");
	if (start.ready === false) return { disabled: true, timeoutMs: 0, errorPattern };
	const spec = start.ready ?? {};
	if (spec.port !== undefined && !(Number.isInteger(spec.port) && spec.port > 0 && spec.port < 65536)) throw new Error(`ready.port must be a TCP port, got ${spec.port}.`);
	if (spec.url !== undefined && !/^https?:$/.test(URL.canParse(spec.url) ? new URL(spec.url).protocol : "")) throw new Error(`ready.url must be an http(s) URL, got "${spec.url}".`);
	const seconds = assertPositive(spec.timeoutSeconds ?? DEFAULTS.readySec, "ready.timeoutSeconds");
	assertTimerLimit(seconds, "ready.timeoutSeconds");
	return { disabled: false, pattern: spec.pattern === undefined ? undefined : compilePattern(spec.pattern, "ready.pattern"), port: spec.port, url: spec.url, timeoutMs: seconds * 1000, errorPattern };
}

function sweep(stateDir: string, retentionMs: number): void {
	const ignoreEnoent = <T>(fn: () => T): T | undefined => {
		try { return fn(); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
	};
	for (const entry of fs.readdirSync(stateDir, { withFileTypes: true })) {
		const match = /^(\d+)-\d+$/.exec(entry.name);
		if (!entry.isDirectory() || !match || pidAlive(Number(match[1]))) continue;
		const dir = path.join(stateDir, entry.name);
		const dirInfo = ignoreEnoent(() => ({ newest: fs.statSync(dir).mtimeMs, files: fs.readdirSync(dir) }));
		if (!dirInfo) continue;
		let newest = dirInfo.newest;
		for (const file of dirInfo.files) {
			const mtimeMs = ignoreEnoent(() => fs.statSync(path.join(dir, file)).mtimeMs);
			if (mtimeMs !== undefined && mtimeMs > newest) newest = mtimeMs;
		}
		if (Date.now() - newest > retentionMs) ignoreEnoent(() => fs.rmSync(dir, { recursive: true, force: true }));
	}
}
