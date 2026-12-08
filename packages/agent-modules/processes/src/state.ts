import { getOrCreateProcessSingleton } from "../../runtime-registry.ts";
import type { ProcessManager } from "./types.ts";

export const MANAGER_KEY = Symbol.for("pi-extensions.processes.manager");

type LegacyStop = { by: "agent" | "user" };

export interface SharedState {
	manager: ProcessManager | undefined;
	root: symbol | undefined;
	handoff: boolean;
	exitHookInstalled: boolean;
	userStops: Map<string, number>;
	requested?: Map<string, LegacyStop>;
	waits: Map<string, string>;
	reportedReady: Set<string>;
}

export function sharedState(): SharedState {
	type LegacyState = Omit<SharedState, "userStops" | "requested"> & { requested: Map<string, LegacyStop> };
	const state = getOrCreateProcessSingleton<SharedState | LegacyState>(MANAGER_KEY, (): SharedState => ({
		manager: undefined, root: undefined, handoff: false, exitHookInstalled: false,
		userStops: new Map(), waits: new Map(), reportedReady: new Set(),
	}));
	if ("userStops" in state) return state;
	const userStops = new Map<string, number>();
	const legacyGet = state.requested.get.bind(state.requested);
	state.requested.get = (id) => legacyGet(id) ?? (userStops.has(id) ? { by: "user" } : undefined);
	return Object.assign(state, { userStops });
}

export function requireManager(): ProcessManager {
	const manager = sharedState().manager;
	if (!manager) throw new Error("The process manager is not running: no session has started in this Pi process.");
	return manager;
}

export async function withUserStop<T>(processId: string, run: () => Promise<T>): Promise<T> {
	const { userStops } = sharedState();
	userStops.set(processId, (userStops.get(processId) ?? 0) + 1);
	try {
		return await run();
	} finally {
		const remaining = (userStops.get(processId) ?? 0) - 1;
		if (remaining > 0) userStops.set(processId, remaining);
		else userStops.delete(processId);
	}
}
