import { createContext, useContext } from "react";

/**
 * Where the primitives' popups (menus, tooltips, dialogs, toasts) portal to. Workspace sets its root element, so a
 * popup sits inside `[data-workspace]` and inherits its density overrides; without a provider they go to `<body>`.
 */
export const PortalContainer = createContext<HTMLElement | null>(null);

export const usePortalContainer = (): HTMLElement | undefined => useContext(PortalContainer) ?? undefined;
