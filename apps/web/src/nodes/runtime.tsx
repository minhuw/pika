import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useApi } from "../lib/api";
import { withBase } from "../lib/base";
import { useDesktop } from "../lib/desktop";
import { shortUserAgent } from "../lib/devices";
import { indexedDbName, readStorageBase } from "../lib/storage";
import { NodesClient, type NodesClientOptions } from "./client";
import { IndexedDbKeyStore } from "./identity";
import { nodeSocketUrl } from "./socket";
import { RecentTerminals } from "./workspace/recent";
import { WorkspaceHub } from "./workspace/store";

/** Makes Deck's client; tests give one with an in-memory socket and key store. */
export const NodesClientFactory = createContext<((options: NodesClientOptions) => NodesClient) | null>(null);

export interface DeckRuntime {
	client: NodesClient | null;
	ensureClient: () => void;
	hub: WorkspaceHub;
	recentTerminals: RecentTerminals;
}

const DeckRuntimeContext = createContext<DeckRuntime | null>(null);

export function DeckRuntimeProvider({ children }: { children: ReactNode }) {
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
		const options: NodesClientOptions = {
			socketUrl: nodeSocketUrl(withBase(api.base, "api/v1/node/connect"), api.origin ? { href: api.origin } : window.location),
			store: new IndexedDbKeyStore(indexedDbName(storageScope)),
			label: shortUserAgent(navigator.userAgent).slice(0, 64),
			...(bridge ? { socket: { create: (url) => bridge.createWebSocket(url) } } : {}),
		};
		const next = factory ? factory(options) : new NodesClient(options);
		clientRef.current = next;
		setClient(next);
		void next.start();
	}, [api.base, api.origin, desktop.bridge, desktop.config?.basePath, factory]);

	const value = useMemo<DeckRuntime>(() => ({ client, ensureClient, hub, recentTerminals }), [client, ensureClient, hub, recentTerminals]);
	return <DeckRuntimeContext.Provider value={value}>{children}</DeckRuntimeContext.Provider>;
}

export function EnsureDeckRuntime({ children }: { children: ReactNode }) {
	const existing = useContext(DeckRuntimeContext);
	if (existing) return <>{children}</>;
	return <DeckRuntimeProvider>{children}</DeckRuntimeProvider>;
}

export function useDeckRuntime(): DeckRuntime {
	const runtime = useContext(DeckRuntimeContext);
	if (!runtime) throw new Error("useDeckRuntime needs a DeckRuntimeProvider");
	return runtime;
}
