// Contract between process substrate (src/manager.ts, src/core/) and Pi facade.
import type { LaunchGate } from "../../sandbox-contract.ts";

export type { LaunchGate };
export type ProcessStatus = "starting" | "running" | "ready" | "stopping" | "exited" | "stopped";

export const isLiveStatus = (status: ProcessStatus): boolean =>
	status === "starting" || status === "running" || status === "ready" || status === "stopping";

export interface ReadinessSpec {
	pattern?: string;
	port?: number;
	url?: string;
	timeoutSeconds?: number;
}

export interface StartOptions {
	name?: string;
	command: string;
	cwd: string;
	kind?: "service" | "task";
	env?: Record<string, string>;
	ready?: ReadinessSpec | false;
	errorPattern?: string;
	owner: string;
	reuse?: boolean;
	attached?: boolean;
	onOutput?: (chunk: Buffer) => void;
	/** Canonical sandbox policy key; reuse/restart must match it exactly. */
	sandboxKey?: string;
	/**
	 * Unified sandbox launch gate (RFC-013 §7.1): when present, EVERY launch
	 * (start/restart) routes through prepare -> locked revalidation -> spawn
	 * of the prepared executable/argv. No parallel ad-hoc spawn path exists.
	 */
	launchGate?: import("../../sandbox-contract.ts").LaunchGate;
}

export interface ProcessInfo {
	id: string;
	name: string;
	command: string;
	cwd: string;
	owner: string;
	pid: number | undefined;
	status: ProcessStatus;
	startedAt: number;
	readyAt?: number;
	endedAt?: number;
	exitCode?: number | null;
	signal?: string | null;
	urls: string[];
	logPath: string;
	logBytes: number;
	restarts: number;
	attached: boolean;
	kind: "service" | "task";
	/** Canonical sandbox policy key the process was launched under, when sandboxed. */
	sandboxKey?: string;
}

export type WaitUntil = "ready" | "exit" | "match";

export type ProcessEvent =
	| { type: "ready"; process: ProcessInfo; via: string }
	| { type: "ready_timeout"; process: ProcessInfo; tail: string[] }
	| { type: "error_output"; process: ProcessInfo; lines: string[]; suppressed: number }
	| { type: "exit"; process: ProcessInfo; requested: boolean; tail: string[] }
	| { type: "wait_done"; process: ProcessInfo; waitId: string; until: WaitUntil; outcome: "satisfied" | "timeout" | "exited"; line?: string; tail: string[] }
	| { type: "changed"; process: ProcessInfo };

export interface WaitOptions { until: WaitUntil; pattern?: string; timeoutSeconds?: number }
export interface LogRead { lines: string[]; nextCursor: number; truncated: boolean; more: boolean }
export interface LogTailRead { text: string; truncated: boolean; nextCursor: number; totalBytes: number }
export interface LogQuery { cursor?: number; tail?: number; filter?: string; maxBytes?: number }
export interface StopResult { process: ProcessInfo; outcome: "terminated" | "killed" | "already" | "stuck" }

export interface ProcessManager {
	/** Sandbox substrate version; the sandbox adapter fails closed on mismatch. */
	readonly sandboxVersion: 1;
	start(options: StartOptions): Promise<{ process: ProcessInfo; reused: boolean }>; 
	list(): ProcessInfo[];
	get(idOrName: string): ProcessInfo;
	logs(idOrName: string, query?: LogQuery): Promise<LogRead>;
	/** Reads only the bounded byte tail of the process log (zero-symlink, UTF-8 safe). */
	tailLog(idOrName: string, maxBytes: number): Promise<LogTailRead>;
	stop(idOrName: string, graceMs?: number): Promise<StopResult>;
	/**
	 * Restart after `prepare` authorizes the replacement launch, and the
	 * freshly resolved `launchGate` for THIS call. Both run BEFORE the running
	 * process is stopped, so a refused authorization (or a gate whose owner
	 * no longer matches the process's) leaves the live service untouched.
	 * Restarts never reuse the gate captured at the original start. Pass `null` when
	 * the owning session's current live policy is explicitly unsandboxed (no gate).
	 */
	restart(idOrName: string, prepare?: () => Promise<void> | void, launchGate?: LaunchGate | null): Promise<ProcessInfo>;
	wait(idOrName: string, options: WaitOptions): string;
	cancelWait(waitId: string): boolean;
	detach(idOrName: string): ProcessInfo;
	discard(idOrName: string): void;
	clear(): number;
	subscribe(listener: (event: ProcessEvent) => void): () => void;
	killAllSync(): void;
	shutdown(): Promise<void>;
}

export interface ManagerOptions {
	stateDir: string;
	/** Default unified launch gate for authority-required sessions (fail-closed when required but missing). */
	launchGate?: import("../../sandbox-contract.ts").LaunchGate;
	/** True when the session owner requires an OS sandbox (missing gate then fails closed). */
	sandboxRequired?: boolean;
	shell: { shell: string; args: string[] };
	maxLive?: number;
	maxExited?: number;
	maxLogBytes?: number;
	retentionMs?: number;
	errorCooldownMs?: number;
}
