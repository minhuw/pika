export interface DaemonSocketIdleResult {
	reachable: boolean;
	activeRuns?: number;
}

export interface DaemonIdleProbeResult {
	running: boolean;
	confirmedIdle: boolean;
	activeRuns?: number;
	reason: "not-running" | "confirmed-idle" | "active-runs" | "unconfirmed-idle";
}

export function idleResultFromCount(activeRuns: number): DaemonIdleProbeResult;

export function probeDaemonSocketIdle(
	socketPath: string,
	options?: { timeoutMs?: number; clientVersion?: string },
): Promise<DaemonSocketIdleResult>;

export function probeDaemonIdleState(options: {
	socketPath: string;
	statePath: string;
	running: boolean;
	livePid?: number;
	isPidAlive: (pid: number) => boolean;
	exists?: (path: string) => boolean;
	readFile?: (path: string, encoding: BufferEncoding) => string;
	probeSocket?: (socketPath: string) => Promise<DaemonSocketIdleResult>;
}): Promise<DaemonIdleProbeResult>;
