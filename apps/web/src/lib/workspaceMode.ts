import { createContext, useContext } from "react";

export type WorkspaceMode = "dashboard" | "deck";

export function isDeckPath(pathname: string): boolean {
	return pathname === "/deck" || pathname.startsWith("/deck/");
}

export function isDashboardPath(pathname: string): boolean {
	if (isDeckPath(pathname)) return false;
	if (pathname === "/login" || pathname.startsWith("/public") || pathname.startsWith("/docs")) return false;
	return true;
}

export interface WorkspaceModeState {
	mode: WorkspaceMode;
	canSwitch: boolean;
	lastDashboardRoute: string;
	lastDeckRoute: string;
	toggleWorkspace: () => void;
	switchToDeck: (target?: string) => void;
	switchToDashboard: (target?: string) => void;
}

export const WorkspaceModeContext = createContext<WorkspaceModeState>({
	mode: "dashboard",
	canSwitch: false,
	lastDashboardRoute: "/",
	lastDeckRoute: "/deck",
	toggleWorkspace: () => {},
	switchToDeck: () => {},
	switchToDashboard: () => {},
});

export function useWorkspaceMode(): WorkspaceModeState {
	return useContext(WorkspaceModeContext);
}
