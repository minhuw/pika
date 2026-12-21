// Contract between process substrate (src/manager.ts, src/core/) and Pi facade.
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
	env?: Record<string, string>;
	ready?: ReadinessSpec | false;
	errorPattern?: string;
	owner: string;
	reuse?: boolean;
	attached?: boolean;
	onOutput?: (chunk: Buffer) => void;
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
export interface LogQuery { cursor?: number; tail?: number; filter?: string; maxBytes?: number }
export interface StopResult { process: ProcessInfo; outcome: "terminated" | "killed" | "already" | "stuck" }

export interface ProcessManager {
	start(options: StartOptions): Promise<{ process: ProcessInfo; reused: boolean }>;
	list(): ProcessInfo[];
	get(idOrName: string): ProcessInfo;
	logs(idOrName: string, query?: LogQuery): Promise<LogRead>;
	stop(idOrName: string, graceMs?: number): Promise<StopResult>;
	restart(idOrName: string): Promise<ProcessInfo>;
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
	shell: { shell: string; args: string[] };
	maxLive?: number;
	maxExited?: number;
	maxLogBytes?: number;
	retentionMs?: number;
	errorCooldownMs?: number;
}
