import { createContext, type ReactNode, useContext, useSyncExternalStore } from "react";
import type { WorkspaceShellSnapshot, WorkspaceShellStore } from "./store";

const WorkspaceShellContext = createContext<WorkspaceShellStore | null>(null);

export function WorkspaceShellProvider({ store, children }: { store: WorkspaceShellStore; children: ReactNode }) {
	return <WorkspaceShellContext.Provider value={store}>{children}</WorkspaceShellContext.Provider>;
}

/** Returns the active `WorkspaceShellStore` instance from context (throws if used outside `WorkspaceShellProvider`). */
export function useWorkspaceShell(): WorkspaceShellStore {
	const store = useContext(WorkspaceShellContext);
	if (!store) throw new Error("useWorkspaceShell must be used inside <WorkspaceShellProvider>.");
	return store;
}

/** Subscribes to the entire immutable `WorkspaceShellSnapshot` via React 19 `useSyncExternalStore`. */
export function useWorkspaceShellState(): WorkspaceShellSnapshot {
	const store = useWorkspaceShell();
	return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * Granular selector subscription into `WorkspaceShellStore` using React 19 `useSyncExternalStore`.
 * Selectors must return primitives or referentially stable fields from `WorkspaceShellSnapshot`.
 */
export function useWorkspaceShellSelector<T>(selector: (state: WorkspaceShellSnapshot) => T): T {
	const store = useWorkspaceShell();
	return useSyncExternalStore(store.subscribe, () => selector(store.getSnapshot()));
}
