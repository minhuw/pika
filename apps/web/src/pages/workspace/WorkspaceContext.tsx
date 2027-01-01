import { createContext, type ReactNode, useCallback, useContext } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { usePhoneViewport } from "../../lib/phone";
import type { SidebarColumnState } from "../../nodes/chrome/SidebarColumn";
import { UsageStripProvider } from "../../nodes/workspace/hud/UsageStripContext";
import type { WorkspaceShellSnapshot, WorkspaceShellStore } from "./store";

const WorkspaceShellContext = createContext<WorkspaceShellStore | null>(null);

/** Hands one `<NodesWorkspace>` mount's own shell store (Zustand `createStore`) down to its subtree. */
export function WorkspaceShellProvider({ store, children }: { store: WorkspaceShellStore; children: ReactNode }) {
	const usageStripOpen = useStore(store.store, (state) => state.layout.usageStripOpen);
	const setUsageStripOpen = useCallback((next: boolean) => store.setLayout({ usageStripOpen: next }), [store]);
	return (
		<WorkspaceShellContext.Provider value={store}>
			<UsageStripProvider open={usageStripOpen} onOpenChange={setUsageStripOpen}>
				{children}
			</UsageStripProvider>
		</WorkspaceShellContext.Provider>
	);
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

/** The sidebar's column as this mount's stored layout has it, or an ephemeral full-width sheet below 640 px. */
export function useSidebarColumn(waiting?: string): SidebarColumnState {
	const shell = useWorkspaceShell();
	const phone = usePhoneViewport();
	const { open, width, phoneSheet } = useWorkspaceShellSelector(
		useShallow(({ layout, phoneSheet }) => ({ open: layout.railOpen, width: layout.rail, phoneSheet })),
	);
	return {
		open: phone ? phoneSheet === "sidebar" : open,
		width,
		onOpenChange: (railOpen) => (phone ? shell.setPhoneSheet(railOpen ? "sidebar" : null) : shell.setLayout({ railOpen })),
		onWidthChange: (rail, commit) => shell.setLayout({ rail }, commit),
		...(waiting ? { waiting } : {}),
	};
}

/** Whether the docked agent is open: isolated from desktop persistence below 640 px. */
export function useCompanionOpen(): { open: boolean; setOpen: (open: boolean) => void; toggle: () => void } {
	const shell = useWorkspaceShell();
	const phone = usePhoneViewport();
	const { companionOpen, phoneSheet } = useWorkspaceShellSelector(
		useShallow(({ layout, phoneSheet }) => ({ companionOpen: layout.companionOpen, phoneSheet })),
	);
	const open = phone ? phoneSheet === "agent" : companionOpen;
	return {
		open,
		setOpen: (next) => (phone ? shell.setPhoneSheet(next ? "agent" : null) : shell.setLayout({ companionOpen: next })),
		toggle: () =>
			phone ? shell.setPhoneSheet(phoneSheet === "agent" ? null : "agent") : shell.setLayout({ companionOpen: !companionOpen }),
	};
}
