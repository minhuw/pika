import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useApi } from "../lib/api";
import { withBase } from "../lib/base";
import { useDesktop } from "../lib/desktop";
import { shortUserAgent } from "../lib/devices";
import { indexedDbName, readStorageBase } from "../lib/storage";
import { NodesClient, type NodesClientOptions } from "./client";
import { createDevLatencySocketFactory } from "./dev-latency";
import { IndexedDbKeyStore } from "./identity";
import { nodeSocketUrl, type WebSocketLike } from "./socket";
import { RecentTerminals } from "./workspace/recent";
import { WorkspaceHub } from "./workspace/store";

/** Makes Workspace's client; tests give one with an in-memory socket and key store. */
export const NodesClientFactory = createContext<((options: NodesClientOptions) => NodesClient) | null>(null);

export interface WorkspaceRuntime {
	client: NodesClient | null;
	ensureClient: () => void;
	hub: WorkspaceHub;
	recentTerminals: RecentTerminals;
}

const WorkspaceRuntimeContext = createContext<WorkspaceRuntime | null>(null);

export function WorkspaceRuntimeProvider({ children }: { children: ReactNode }) {
	const api = useApi();
	const desktop = useDesktop();
	const factory = useContext(NodesClientFactory);
	const hub = useMemo(() => new WorkspaceHub(), []);
	const recentTerminals = useMemo(() => new RecentTerminals(), []);
	const [client, setClient] = useState<NodesClient | null>(null);
	const clientRef = useRef<NodesClient | null>(null);
	const configKey = `${api.origin}|${api.base}`;
	const activeKeyRef = useRef<string>(configKey);

	useEffect(() => {
		if (activeKeyRef.current !== configKey && clientRef.current) {
			clientRef.current.dispose();
			clientRef.current = null;
			setClient(null);
		}
		activeKeyRef.current = configKey;
	}, [configKey]);

	useEffect(() => {
		return () => {
			clientRef.current?.dispose();
			clientRef.current = null;
		};
	}, [factory]);

	const ensureClient = useCallback(() => {
		if (clientRef.current) return;
		const bridge = desktop.bridge;
		const storageScope = desktop.config?.basePath ?? readStorageBase();
		const serverOrigin = api.origin || window.location.origin;
		const serverUrl = `${serverOrigin}${api.base === "/" ? "" : api.base}`.replace(/\/+$/, "");
		const trustClientKey = bridge?.localNode?.trustClientKey;
		const baseSocketCreate: ((url: string) => WebSocketLike) | undefined = bridge ? (url) => bridge.createWebSocket(url) : undefined;
		const socketCreate = import.meta.env.DEV ? createDevLatencySocketFactory(baseSocketCreate) : baseSocketCreate;
		const options: NodesClientOptions = {
			socketUrl: nodeSocketUrl(withBase(api.base, "api/v1/node/connect?v=2"), api.origin ? { href: api.origin } : window.location),
			store: new IndexedDbKeyStore(indexedDbName(storageScope)),
			label: (desktop.config?.clientName || shortUserAgent(navigator.userAgent)).slice(0, 64),
			...(socketCreate ? { socket: { create: socketCreate } } : {}),
			...(trustClientKey
				? {
						localTrust: {
							serverUrl,
							trustClientKey: (publicKey, label) => trustClientKey(publicKey, label),
						},
					}
				: {}),
		};
		const next = factory ? factory(options) : new NodesClient(options);
		clientRef.current = next;
		setClient(next);
		void next.start();
	}, [api.base, api.origin, desktop.bridge, desktop.config?.basePath, desktop.config?.clientName, factory]);

	const value = useMemo<WorkspaceRuntime>(() => ({ client, ensureClient, hub, recentTerminals }), [client, ensureClient, hub, recentTerminals]);
	return <WorkspaceRuntimeContext.Provider value={value}>{children}</WorkspaceRuntimeContext.Provider>;
}

export function EnsureWorkspaceRuntime({ children }: { children: ReactNode }) {
	const existing = useContext(WorkspaceRuntimeContext);
	if (existing) return <>{children}</>;
	return <WorkspaceRuntimeProvider>{children}</WorkspaceRuntimeProvider>;
}

export function useWorkspaceRuntime(): WorkspaceRuntime {
	const runtime = useContext(WorkspaceRuntimeContext);
	if (!runtime) throw new Error("useWorkspaceRuntime needs a WorkspaceRuntimeProvider");
	return runtime;
}

export function useOptionalWorkspaceRuntime(): WorkspaceRuntime | null {
	return useContext(WorkspaceRuntimeContext);
}
