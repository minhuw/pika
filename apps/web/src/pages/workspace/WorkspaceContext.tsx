import { createContext, type ReactNode, useContext } from "react";
import { useStore } from "zustand";
import type { WorkspaceShellSnapshot, WorkspaceShellStore } from "./store";

const WorkspaceShellContext = createContext<WorkspaceShellStore | null>(null);

/** Hands one `<NodesWorkspace>` mount's own shell store (Zustand `createStore`) down to its subtree. */
export function WorkspaceShellProvider({ store, children }: { store: WorkspaceShellStore; children: ReactNode }) {
	return <WorkspaceShellContext.Provider value={store}>{children}</WorkspaceShellContext.Provider>;
}

/** Returns the active `WorkspaceShellStore` instance from context (throws if used outside `WorkspaceShellProvider`). */
export function useWorkspaceShell(): WorkspaceShellStore {
	const store = useContext(WorkspaceShellContext);
	if (!store) throw new Error("useWorkspaceShell must be used inside <WorkspaceShellProvider>.");
	return store;
}

/**
 * Granular Zustand subscription into this mount's shell store. Selectors return a primitive, a referentially
 * stable field, or an object wrapped in `useShallow` (`zustand/react/shallow`) so unrelated shell changes never
 * re-render the caller.
 */
export function useWorkspaceShellSelector<T>(selector: (state: WorkspaceShellSnapshot) => T): T {
	return useStore(useWorkspaceShell().store, selector);
}
