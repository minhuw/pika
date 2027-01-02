import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useApi } from "../lib/api";
import { withBase } from "../lib/base";
import { useDesktop } from "../lib/desktop";
import { shortUserAgent } from "../lib/devices";
import { connectionIsBack } from "../lib/late";
import { indexedDbName, readStorageBase } from "../lib/storage";
import { NodesClient, type NodesClientOptions } from "./client";
import { useDesktopNotifications } from "./desktopNotifications";
import { createDevLatencySocketFactory } from "./dev-latency";
import { EditorStores } from "./editor-stores";
import { IndexedDbKeyStore } from "./identity";
import { MessageDraftsProvider } from "./MessageDraftsProvider";
import { nodeSocketUrl, type WebSocketLike } from "./socket";
import { type UseAttentionResult, useAttention } from "./useAttention";
import { RecentTerminals } from "./workspace/recent";
import { WorkspaceHub } from "./workspace/store";

/** Makes Workspace's client; tests give one with an in-memory socket and key store. */
export const NodesClientFactory = createContext<((options: NodesClientOptions) => NodesClient) | null>(null);

export interface WorkspaceRuntime {
	client: NodesClient | null;
	attention: UseAttentionResult;
	ensureClient: () => void;
	hub: WorkspaceHub;
	recentTerminals: RecentTerminals;
	editors: EditorStores;
}

const WorkspaceRuntimeContext = createContext<WorkspaceRuntime | null>(null);

export function WorkspaceRuntimeProvider({ children }: { children: ReactNode }) {
	return (
		<MessageDraftsProvider>
			<WorkspaceRuntimeProviderInner>{children}</WorkspaceRuntimeProviderInner>
		</MessageDraftsProvider>
	);
}

function WorkspaceRuntimeProviderInner({ children }: { children: ReactNode }) {
	const api = useApi();
	const desktop = useDesktop();
	const factory = useContext(NodesClientFactory);
	const hub = useMemo(() => new WorkspaceHub(), []);
	const recentTerminals = useMemo(() => new RecentTerminals(), []);
	const [client, setClient] = useState<NodesClient | null>(null);
	const clientRef = useRef<NodesClient | null>(null);
	const configKey = `${api.origin}|${api.base}`;
	const activeKeyRef = useRef<string>(configKey);
	// The address of the API names the server and, in its base path, the user, as for cloud documents.
	const scope = new URL(api.url(""), window.location.href).href;
	const editors = useMemo(() => new EditorStores(scope), [scope]);
	// Declared before the client's own effects: on the way out the tabs still have a channel to write to.
	useEffect(() => () => editors.dispose(), [editors]);
	useEffect(() => editors.follow(client), [editors, client]);
	useEffect(() => {
		if (!client) return;
		let open = client.getSnapshot().status === "open";
		return client.subscribe(() => {
			const was = open;
			open = client.getSnapshot().status === "open";
			if (open && !was) connectionIsBack();
		});
	}, [client]);
	const unsaved = useSyncExternalStore(editors.subscribeDirty, editors.getDirty);
	useEffect(() => {
		if (!unsaved) return;
		const warn = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			editors.save();
		};
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [editors, unsaved]);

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

	useEffect(() => {
		if (desktop.bridge || api.desktopMode) ensureClient();
	}, [desktop.bridge, api.desktopMode, ensureClient]);

	const attention = useAttention({ api, client, enabled: !!client });
	useDesktopNotifications(desktop.bridge, client, attention);
	const value: WorkspaceRuntime = { client, attention, ensureClient, hub, recentTerminals, editors };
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
