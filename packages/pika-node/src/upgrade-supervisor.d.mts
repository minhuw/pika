export interface SupervisedActivationOptions {
	home: string;
	targetDir: string;
	targetVersion: string;
	targetBuildNumber: number;
	previousDir?: string;
	previousEntry?: string;
	previousPid?: number;
	previousVersion?: string;
	previousBuildNumber?: number;
	delayMs?: number;
	stopTimeoutMs?: number;
	readyTimeoutMs?: number;
	restoreTimeoutMs?: number;
	stopIfPreviouslyStopped?: boolean;
	nodeExecPath?: string;
	platform?: NodeJS.Platform;
	homeDir?: string;
	uid?: number;
	execFn?: (cmd: string, args: string[]) => string | undefined;
	serviceConfigPath?: string;
	disableServiceIntegration?: boolean;
	log?: (line: string) => void;
}

export interface SupervisedActivationResult {
	status: "committed";
	version: string;
	buildNumber: number;
}

export interface SocketWelcomeProbe {
	reachable: boolean;
	version?: string;
	buildNumber?: number;
	activeRuns?: number;
	error?: string;
}

export function resolveRunnableEntry(rootDir: string | undefined): { entry: string; needsNode: boolean } | null;
export function probeDaemonSocketWelcome(socketPath: string, timeoutMs?: number): Promise<SocketWelcomeProbe>;
export function runSupervisedActivation(options: SupervisedActivationOptions): Promise<SupervisedActivationResult>;
