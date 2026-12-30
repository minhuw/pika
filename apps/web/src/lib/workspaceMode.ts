import { createContext, useContext } from "react";

export type WorkspaceMode = "dashboard" | "workspace";

export function isWorkspacePath(pathname: string): boolean {
	return pathname === "/workspace" || pathname.startsWith("/workspace/");
}

export function isDashboardPath(pathname: string): boolean {
	if (isWorkspacePath(pathname)) return false;
	if (
		pathname === "/login" ||
		pathname.startsWith("/public") ||
		pathname.startsWith("/docs") ||
		pathname === "/pair" ||
		pathname.startsWith("/pair/")
	)
		return false;
	return true;
}

export interface WorkspaceModeState {
	mode: WorkspaceMode;
	canSwitch: boolean;
	lastDashboardRoute: string;
	lastWorkspaceRoute: string;
	toggleWorkspace: () => void;
	switchToWorkspace: (target?: string) => void;
	switchToDashboard: (target?: string) => void;
}

export const WorkspaceModeContext = createContext<WorkspaceModeState>({
	mode: "dashboard",
	canSwitch: false,
	lastDashboardRoute: "/",
	lastWorkspaceRoute: "/workspace",
	toggleWorkspace: () => {},
	switchToWorkspace: () => {},
	switchToDashboard: () => {},
});

export function useWorkspaceMode(): WorkspaceModeState {
	return useContext(WorkspaceModeContext);
}
