/**
 * The workspace shell's subscriptions, one per subscribing component. Each picks only the fields its component
 * renders from, and callers wrap them in `useShallow` so a change to any other field never re-renders them.
 * Event handlers that only *read* a field (e.g. `domain` inside `QuickOpen`'s `onPick`) use `shell.getState()`
 * instead of subscribing.
 */
import type { WorkspaceShellSnapshot } from "./store";

type Shell = WorkspaceShellSnapshot;

/** `NodesWorkspaceContent` (`Workspace.tsx`). */
export const selectWorkspaceContent = ({ layout, domain, codeTermOpen, busy }: Shell) => ({ layout, domain, codeTermOpen, busy });

/** `WorkspaceMainCanvas` (`WorkspaceCanvas.tsx`). */
export const selectWorkspaceCanvas = ({
	domain,
	layout,
	pikaSection,
	machineOverviewNodeId,
	codeTermOpen,
	actionError,
	actionErrorRequestId,
}: Shell) => ({
	domain,
	layout,
	pikaSection,
	machineOverviewNodeId,
	codeTermOpen,
	actionError,
	actionErrorRequestId,
});

/** `ClientSettingsOverlay` (`WorkspaceDialogsLayer.tsx`). */
export const selectClientSettingsOverlay = ({ clientSettingsSection, settingsDirectNodeId }: Shell) => ({
	clientSettingsSection,
	settingsDirectNodeId,
});

/** `WorkspaceDialogsLayer` (`WorkspaceDialogsLayer.tsx`): every dialog's own field, never `domain`. */
export const selectWorkspaceDialogs = ({
	quickOpen,
	killing,
	spawningAgent,
	closing,
	deletingAgent,
	cloningCheckout,
	addingCheckout,
	creatingWorktree,
	removingWorktree,
	removingProject,
	editingSettings,
	repairing,
	creatingWorkspace,
	renamingWorkspace,
	deletingWorkspace,
	addNodeOpen,
	notice,
	busy,
}: Shell) => ({
	quickOpen,
	killing,
	spawningAgent,
	closing,
	deletingAgent,
	cloningCheckout,
	addingCheckout,
	creatingWorktree,
	removingWorktree,
	removingProject,
	editingSettings,
	repairing,
	creatingWorkspace,
	renamingWorkspace,
	deletingWorkspace,
	addNodeOpen,
	notice,
	busy,
});

/** `WorkspaceSidebar` (`WorkspaceSidebars.tsx`). */
export const selectWorkspaceSidebar = ({ layout, domain, pikaSection, busy }: Shell) => ({ layout, domain, pikaSection, busy });

/** `WorkspaceActivityRail` (`WorkspaceTopBar.tsx`). */
export const selectWorkspaceActivityRail = ({ domain, clientSettingsSection, machineOverviewFromFleet }: Shell) => ({
	domain,
	clientSettingsSection,
	machineOverviewFromFleet,
});

/** `WorkspaceTopBar` (`WorkspaceTopBar.tsx`). */
export const selectWorkspaceTopBar = ({
	domain,
	layout,
	pikaSection,
	machineOverviewNodeId,
	modeSwitcherOpen,
	codeTermOpen,
	busy,
}: Shell) => ({
	domain,
	layout,
	pikaSection,
	machineOverviewNodeId,
	modeSwitcherOpen,
	codeTermOpen,
	busy,
});

/** All seven subscriptions, keyed by component, for the render-count tests. */
export const SHELL_SELECTORS = {
	NodesWorkspaceContent: selectWorkspaceContent,
	WorkspaceMainCanvas: selectWorkspaceCanvas,
	ClientSettingsOverlay: selectClientSettingsOverlay,
	WorkspaceDialogsLayer: selectWorkspaceDialogs,
	WorkspaceSidebar: selectWorkspaceSidebar,
	WorkspaceActivityRail: selectWorkspaceActivityRail,
	WorkspaceTopBar: selectWorkspaceTopBar,
} as const;
