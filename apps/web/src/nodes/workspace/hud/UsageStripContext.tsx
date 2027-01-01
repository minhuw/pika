import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";

/** App-wide open state of the composer usage strip; false folds it to the ring or compact meter. */
export interface UsageStripState {
	open: boolean;
	toggle: () => void;
}

const UsageStripContext = createContext<UsageStripState | null>(null);

export function UsageStripProvider({
	open,
	onOpenChange,
	children,
}: {
	open: boolean;
	onOpenChange: (next: boolean) => void;
	children: ReactNode;
}) {
	const toggle = useCallback(() => onOpenChange(!open), [onOpenChange, open]);
	const value = useMemo<UsageStripState>(() => ({ open, toggle }), [open, toggle]);
	return <UsageStripContext.Provider value={value}>{children}</UsageStripContext.Provider>;
}

/** The workspace's usage strip state, or a local one for a composer mounted on its own. */
export function useUsageStripState(): UsageStripState {
	const context = useContext(UsageStripContext);
	const [localOpen, setLocalOpen] = useState(true);
	const toggle = useCallback(() => setLocalOpen((current) => !current), []);
	const local = useMemo<UsageStripState>(() => ({ open: localOpen, toggle }), [localOpen, toggle]);
	return context ?? local;
}
