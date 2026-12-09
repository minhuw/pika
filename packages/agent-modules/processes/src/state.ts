import type { AgentHostContext } from "../../host-context.ts";
import type { ProcessManager } from "./types.ts";

export interface SharedState {
	manager: ProcessManager | undefined;
	root: symbol | undefined;
	handoff: boolean;
	exitHookInstalled: boolean;
	userStops: Map<string, number>;
	waits: Map<string, string>;
	reportedReady: Set<string>;
}

const STATE_KEY = "processes.state";

export function createProcessesState(): SharedState {
	return {
		manager: undefined,
		root: undefined,
		handoff: false,
		exitHookInstalled: false,
		userStops: new Map(),
		waits: new Map(),
		reportedReady: new Set(),
	};
}

let defaultState: SharedState = createProcessesState();

export function resetDefaultProcessesState(): void {
	defaultState = createProcessesState();
}

export function sharedState(host?: AgentHostContext): SharedState {
	return host ? host.getOrCreateState(STATE_KEY, createProcessesState) : defaultState;
}

export function requireManager(state: SharedState = defaultState): ProcessManager {
	const manager = state.manager;
	if (!manager) throw new Error("The process manager is not running: no session has started in this Pi process.");
	return manager;
}

export async function withUserStop<T>(
	processId: string,
	run: () => Promise<T>,
	state: SharedState = defaultState,
): Promise<T> {
	const { userStops } = state;
	userStops.set(processId, (userStops.get(processId) ?? 0) + 1);
	try {
		return await run();
	} finally {
		const remaining = (userStops.get(processId) ?? 0) - 1;
		if (remaining > 0) userStops.set(processId, remaining);
		else userStops.delete(processId);
	}
}
