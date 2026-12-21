import { createContext, useCallback, useContext, useSyncExternalStore, type ReactNode } from "react";
import type { AgentThreadState } from "../client/types";
import { useOptionalWorkspaceRuntime } from "../runtime";
import { EMPTY_AGENT_STREAM_SNAPSHOT, type AgentStreamSnapshot } from "../stream-store";

/** Minimal read/subscribe contract implemented by `NodesClient` for per-agent stream and thread isolation. */
export interface AgentStreamSource {
	subscribeAgentStream: (node: string, agentId: string, listener: () => void) => () => void;
	getAgentStreamSnapshot: (node: string, agentId: string) => AgentStreamSnapshot;
	subscribeAgentThread?: (node: string, agentId: string, listener: () => void) => () => void;
	getAgentThreadSnapshot?: (node: string, agentId: string) => AgentThreadState | undefined;
	recordAgentHandoffKey?: (node: string, agentId: string, entryId: string, liveKey: string) => void;
}

export interface AgentStreamTarget {
	readonly source: AgentStreamSource;
	readonly node: string;
	readonly agentId: string;
}

const AgentStreamSourceContext = createContext<AgentStreamSource | null>(null);
const AgentStreamTargetContext = createContext<AgentStreamTarget | null>(null);

const NOOP_UNSUBSCRIBE = () => {};
const NOOP_SUBSCRIBE = () => NOOP_UNSUBSCRIBE;
const GET_EMPTY_SNAPSHOT = (): AgentStreamSnapshot => EMPTY_AGENT_STREAM_SNAPSHOT;
const GET_UNDEFINED_THREAD = (): AgentThreadState | undefined => undefined;

export function AgentStreamProvider({
	value,
	children,
}: {
	value: AgentStreamSource | null;
	children: ReactNode;
}) {
	return <AgentStreamSourceContext.Provider value={value}>{children}</AgentStreamSourceContext.Provider>;
}

export function AgentStreamTargetProvider({
	value,
	children,
}: {
	value: AgentStreamTarget | null;
	children: ReactNode;
}) {
	return <AgentStreamTargetContext.Provider value={value}>{children}</AgentStreamTargetContext.Provider>;
}

/** Resolves the active `AgentStreamSource` from explicit prop -> `AgentStreamProvider` -> `WorkspaceRuntimeProvider`. */
export function useAgentStreamSource(explicitSource?: AgentStreamSource | null): AgentStreamSource | null {
	const contextSource = useContext(AgentStreamSourceContext);
	const runtime = useOptionalWorkspaceRuntime();
	return explicitSource ?? contextSource ?? runtime?.client ?? null;
}

export function useAgentStreamTarget(): AgentStreamTarget | null {
	return useContext(AgentStreamTargetContext);
}

/**
 * Subscribes a thread view directly to one `(node, agentId)` `AgentThreadState` in `NodesClient`
 * so `entry_appended` updates that don't affect rail-visible agent fields skip root `NodesSnapshot` rebuilds.
 */
export function useAgentThread(
	source: AgentStreamSource | null,
	node: string | undefined,
	agentId: string | undefined,
	fallbackThread: AgentThreadState | undefined,
): AgentThreadState | undefined {
	const active = Boolean(source?.subscribeAgentThread && source?.getAgentThreadSnapshot && node && agentId);

	const subscribe = useCallback(
		(listener: () => void) => {
			if (!active || !source?.subscribeAgentThread || !node || !agentId) return NOOP_UNSUBSCRIBE;
			return source.subscribeAgentThread(node, agentId, listener);
		},
		[active, agentId, node, source],
	);

	const getSnapshot = useCallback((): AgentThreadState | undefined => {
		if (!active || !source?.getAgentThreadSnapshot || !node || !agentId) return undefined;
		return source.getAgentThreadSnapshot(node, agentId);
	}, [active, agentId, node, source]);

	const liveThread = useSyncExternalStore(
		active ? subscribe : NOOP_SUBSCRIBE,
		active ? getSnapshot : GET_UNDEFINED_THREAD,
		GET_UNDEFINED_THREAD,
	);

	return active ? (liveThread ?? fallbackThread) : fallbackThread;
}

/**
 * Subscribes a leaf component (`AgentLiveStreamRegion`, `HudBezel`, `FloatingHighlightsCard`) directly to
 * one agent's isolated `AgentStreamStore` via `useSyncExternalStore`, causing 0 re-renders in parent trees.
 * Returns `null` when no live `AgentStreamSource` is available (e.g. prop-only unit tests).
 */
export function useAgentStream(
	source: AgentStreamSource | null,
	node: string | undefined,
	agentId: string | undefined,
	enabled = true,
): AgentStreamSnapshot | null {
	const active = Boolean(enabled && source && node && agentId);

	const subscribe = useCallback(
		(listener: () => void) => {
			if (!active || !source || !node || !agentId) return NOOP_UNSUBSCRIBE;
			return source.subscribeAgentStream(node, agentId, listener);
		},
		[active, agentId, node, source],
	);

	const getSnapshot = useCallback((): AgentStreamSnapshot => {
		if (!active || !source || !node || !agentId) return EMPTY_AGENT_STREAM_SNAPSHOT;
		return source.getAgentStreamSnapshot(node, agentId);
	}, [active, agentId, node, source]);

	const snapshot = useSyncExternalStore(
		active ? subscribe : NOOP_SUBSCRIBE,
		active ? getSnapshot : GET_EMPTY_SNAPSHOT,
		GET_EMPTY_SNAPSHOT,
	);

	return active ? snapshot : null;
}

/**
 * Convenience hook for leaf widgets (`HudBezel`, `FloatingHighlightsCard`, live HUD popovers)
 * rendered inside an `AgentStreamTargetProvider`.
 */
export function useOptionalTargetAgentStream(
	enabled = true,
	explicitTarget?: AgentStreamTarget | null,
): AgentStreamSnapshot | null {
	const contextTarget = useContext(AgentStreamTargetContext);
	const target = explicitTarget ?? contextTarget;
	return useAgentStream(target?.source ?? null, target?.node, target?.agentId, enabled);
}
