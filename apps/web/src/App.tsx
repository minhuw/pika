import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router";
import { AuthGate } from "./components/AuthGate";
import { DesktopPairing } from "./components/DesktopPairing";
import { WORKSPACE_ROOT } from "./nodes/chrome/tokens";
import { Layout } from "./components/Layout";
import { PublicLayout } from "./components/PublicLayout";
import { Skeleton, SkeletonLines } from "./components/ui";
import { PortalContainer } from "./components/ui-shadcn/portal";
import { ApiContext, ApiError, PikaApi } from "./lib/api";
import { DesktopContext, desktopConfigChanged, getDesktopBridge, parseApiBaseMeta, setApiBaseMeta, syncDesktopMeta, useDesktop as useDesktopState, type DesktopConfig, type DesktopState } from "./lib/desktop";
import { useHealth } from "./lib/relay";
import { isDashboardPath, isWorkspacePath, WorkspaceModeContext, type WorkspaceModeState } from "./lib/workspaceMode";
import { ActiveSessionsPage } from "./pages/ActiveSessions";
import { ChatroomsPage } from "./pages/Chatrooms";
import { DevicesPage } from "./pages/Devices";
import { ExtensionsPage } from "./pages/Extensions";
import { NotFoundPage } from "./pages/NotFound";
import { HerderRunPage, HerderRunsPage } from "./pages/HerderRuns";
import { LoginPage } from "./pages/Login";
import { MemoryPage } from "./pages/Memory";
import { SearchPage } from "./pages/Search";
import { SessionListPage } from "./pages/SessionList";
import { SettingsPage } from "./pages/Settings";

// The session page, with its trajectory, transcript renderers, and context viewer, loads on demand in its own chunk.
const DocsPage = lazy(() => import("./pages/Docs").then((module) => ({ default: module.DocsPage })));
const StatisticsPage = lazy(() => import("./pages/Statistics").then((module) => ({ default: module.StatisticsPage })));
const SessionViewPage = lazy(() => import("./pages/SessionView").then((module) => ({ default: module.SessionViewPage })));
// Workspace bundles xterm.js and its renderers; it loads on demand too.
const WorkspacePage = lazy(() => import("./pages/Workspace").then((module) => ({ default: module.WorkspacePage })));

function SessionPageLoading() {
	return (
		<div className="w-full px-6 pt-6" aria-busy="true" aria-label="Loading session">
			<Skeleton className="h-4 w-40" />
			<Skeleton className="mt-4 h-7 w-2/3" />
			<Skeleton className="mt-3 h-5 w-1/2" />
			<Skeleton className="mt-4 h-[58px] w-full" />
			<div className="mt-8">
				<SkeletonLines lines={4} />
			</div>
		</div>
	);
}

/** Workspace's frame while its chunk loads: the bar's height on the chrome, so nothing jumps when it arrives. */
function WorkspaceLoading() {
	return (
		<div className="flex h-full flex-col bg-page" aria-busy="true" aria-label="Loading Workspace" {...WORKSPACE_ROOT}>
			<div className="h-10 shrink-0 border-b border-line bg-sidebar" />
		</div>
	);
}

function LegacyDeckRedirect() {
	const location = useLocation();
	const nextPath = location.pathname.replace(/^\/deck(?=\/|$)/, "/workspace");
	return <Navigate to={`${nextPath}${location.search}${location.hash}`} replace />;
}

export function createQueryClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 30_000,
				refetchOnWindowFocus: false,
				retry: (failures, error) => failures < 1 && !(error instanceof ApiError && error.status < 500),
			},
		},
	});
}

function LegacyRunRedirect() {
	const { id = "" } = useParams();
	return <Navigate to={`/runs/${encodeURIComponent(id)}`} replace />;
}

function WorkspaceModeHealth({ onNodes }: { onNodes: (enabled: boolean) => void }) {
	const health = useHealth();
	const nodes = Boolean(health.data?.features?.includes("nodes"));
	useEffect(() => {
		onNodes(nodes);
	}, [nodes, onNodes]);
	return null;
}

function WorkspaceModeBridge({ children }: { children: ReactNode }) {
	const location = useLocation();
	const navigate = useNavigate();
	const desktop = useDesktopState();
	const hasApi = Boolean(useContext(ApiContext));
	const hasQueryClient = Boolean(useContext(QueryClientContext));
	const [nodesFeature, setNodesFeature] = useState(false);
	const isPublicOrDocs =
		location.pathname === "/docs" ||
		location.pathname.startsWith("/docs/") ||
		location.pathname === "/login" ||
		location.pathname === "/public" ||
		location.pathname.startsWith("/public/");
	const isDesktop = Boolean(desktop.bridge);
	const mode = isWorkspacePath(location.pathname) ? "workspace" : "dashboard";
	const defaultDashboard = isDesktop ? "/sessions" : "/";
	const lastDashboardRef = useRef(defaultDashboard);
	const lastWorkspaceRef = useRef("/workspace");

	if (isWorkspacePath(location.pathname)) {
		lastWorkspaceRef.current = location.pathname + location.search;
	} else if (isDashboardPath(location.pathname) && !(isDesktop && location.pathname === "/")) {
		lastDashboardRef.current = location.pathname + location.search;
	}

	const canSwitch = !isPublicOrDocs && (isDesktop || mode === "workspace" || nodesFeature);

	const switchToWorkspace = useCallback(
		(target?: string) => {
			navigate(target ?? lastWorkspaceRef.current ?? "/workspace");
		},
		[navigate],
	);

	const switchToDashboard = useCallback(
		(target?: string) => {
			navigate(target ?? lastDashboardRef.current ?? defaultDashboard);
		},
		[defaultDashboard, navigate],
	);

	const toggleWorkspace = useCallback(() => {
		if (isWorkspacePath(location.pathname)) {
			switchToDashboard();
		} else {
			switchToWorkspace();
		}
	}, [location.pathname, switchToDashboard, switchToWorkspace]);

	const toggleRef = useRef(toggleWorkspace);
	toggleRef.current = toggleWorkspace;
	const canSwitchRef = useRef(canSwitch);
	canSwitchRef.current = canSwitch;

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			if (!canSwitchRef.current) return;
			if (document.querySelector("[aria-modal='true']")) return;
			if (event.metaKey === event.ctrlKey || !event.shiftKey || event.altKey) return;
			if (event.key.toLowerCase() !== "d" && event.code !== "KeyD") return;
			event.preventDefault();
			event.stopPropagation();
			toggleRef.current();
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, []);

	useEffect(() => {
		const bridge = desktop.bridge;
		if (!bridge) return;
		const offNav = bridge.onNavigate((route) => {
			if (typeof route === "string" && route.startsWith("/")) navigate(route);
		});
		const offToggle = bridge.onToggleWorkspace(() => {
			if (!canSwitchRef.current || document.querySelector("[aria-modal='true']")) return;
			toggleRef.current();
		});
		return () => {
			offNav();
			offToggle();
		};
	}, [desktop.bridge, navigate]);

	const value = useMemo<WorkspaceModeState>(
		() => ({
			mode,
			canSwitch,
			lastDashboardRoute: lastDashboardRef.current,
			lastWorkspaceRoute: lastWorkspaceRef.current,
			toggleWorkspace,
			switchToWorkspace,
			switchToDashboard,
		}),
		[canSwitch, mode, switchToDashboard, switchToWorkspace, toggleWorkspace],
	);

	return (
		<WorkspaceModeContext.Provider value={value}>
			{!isPublicOrDocs && hasApi && hasQueryClient && <WorkspaceModeHealth onNodes={setNodesFeature} />}
			{children}
		</WorkspaceModeContext.Provider>
	);
}

export function AppRoutes() {
	const desktop = useDesktopState();
	const isDesktop = Boolean(desktop.bridge);
	const location = useLocation();
	const isDocs = location.pathname === "/docs" || location.pathname.startsWith("/docs/");

	if (desktop.bridge && desktop.loading && !isDocs) {
		return null;
	}
	if (desktop.bridge && desktop.config && !desktop.config.paired && !isDocs) {
		return <DesktopPairing bridge={desktop.bridge} config={desktop.config} />;
	}

	return (
		<WorkspaceModeBridge>
			<Routes>
				<Route path="docs/*" element={<Suspense fallback={<main className="p-8" role="status">Loading documentation…</main>}><DocsPage /></Suspense>} />
				<Route path="login" element={isDesktop ? <Navigate to="/workspace" replace /> : <LoginPage />} />
				<Route path="public" element={<PublicLayout />}>
					<Route index element={<SessionListPage />} />
					<Route path="s/:id" element={<Suspense fallback={<SessionPageLoading />}><SessionViewPage /></Suspense>} />
					<Route path="statistics" element={<Suspense fallback={<SessionPageLoading />}><StatisticsPage /></Suspense>} />
					<Route path="search" element={<SearchPage />} />
					<Route path="*" element={<NotFoundPage />} />
				</Route>
				<Route element={<AuthGate />}>
					{/*
					 * Workspace fills the window with its own app bar instead of the masthead band. One route tree keeps
					 * the socket and channels alive across node and terminal switches.
					 */}
					<Route path="workspace/active" element={<Suspense fallback={<WorkspaceLoading />}><WorkspacePage /></Suspense>} />
					<Route path="workspace/chatrooms" element={<Suspense fallback={<WorkspaceLoading />}><WorkspacePage /></Suspense>} />
					<Route path="workspace/chatrooms/:room" element={<Suspense fallback={<WorkspaceLoading />}><WorkspacePage /></Suspense>} />
					<Route path="workspace/:node?/:terminal?" element={<Suspense fallback={<WorkspaceLoading />}><WorkspacePage /></Suspense>} />
					<Route path="deck/*" element={<LegacyDeckRedirect />} />
					<Route path="deck" element={<LegacyDeckRedirect />} />
					<Route element={<Layout />}>
						<Route index element={isDesktop ? <Navigate to="/workspace" replace /> : <SessionListPage />} />
						<Route path="sessions" element={<SessionListPage />} />
						<Route
							path="s/:id"
							element={
								<Suspense fallback={<SessionPageLoading />}>
									<SessionViewPage />
								</Suspense>
							}
						/>
						<Route path="statistics" element={<Suspense fallback={<SessionPageLoading />}><StatisticsPage /></Suspense>} />
						<Route path="extensions" element={<ExtensionsPage />} />
						<Route path="runs" element={<HerderRunsPage />} />
						<Route path="runs/:id" element={<HerderRunPage />} />
						<Route path="herder" element={<Navigate to="/runs" replace />} />
						<Route path="herder/:id" element={<LegacyRunRedirect />} />
						<Route path="active" element={<ActiveSessionsPage />} />
						<Route path="chatrooms" element={<ChatroomsPage />} />
						<Route path="chatrooms/:room" element={<ChatroomsPage />} />
						<Route path="devices" element={<DevicesPage />} />
						<Route path="memory" element={<MemoryPage />} />
						<Route path="settings" element={<SettingsPage />} />
						<Route path="search" element={<SearchPage />} />
						<Route path="*" element={<NotFoundPage />} />
					</Route>
				</Route>
			</Routes>
		</WorkspaceModeBridge>
	);
}

function AutoDesktopProvider({ queryClient, children }: { queryClient: QueryClient; children: ReactNode }) {
	const bridge = getDesktopBridge();
	const [config, setConfigState] = useState<DesktopConfig | undefined>(() => {
		if (!bridge) return undefined;
		const meta = parseApiBaseMeta();
		return meta ? { origin: meta.origin, basePath: meta.basePath, paired: false } : undefined;
	});
	const configRef = useRef<DesktopConfig | undefined>(config);
	const [loading, setLoading] = useState(() => Boolean(bridge));

	const applyConfig = useCallback(
		(next: DesktopConfig) => {
			const prev = configRef.current;
			configRef.current = next;
			if (desktopConfigChanged(prev, next)) {
				queryClient.removeQueries();
			}
			setConfigState(next);
			syncDesktopMeta(next);
		},
		[queryClient],
	);

	const markUnpaired = useCallback(() => {
		setApiBaseMeta("", "/");
		const prev = configRef.current;
		const next = prev ? { ...prev, paired: false } : { origin: "", basePath: "/", paired: false };
		configRef.current = next;
		setConfigState(next);
	}, []);

	useEffect(() => {
		if (!bridge) {
			setLoading(false);
			return;
		}
		let active = true;
		void bridge
			.getConfig()
			.then((next) => {
				if (!active) return;
				applyConfig(next);
				setLoading(false);
			})
			.catch(() => {
				if (active) setLoading(false);
			});
		const unsub = bridge.onConfigChange((next) => {
			if (!active) return;
			applyConfig(next);
			setLoading(false);
		});
		return () => {
			active = false;
			unsub();
		};
	}, [applyConfig, bridge]);

	const state = useMemo<DesktopState>(
		() => ({
			...(bridge ? { bridge } : {}),
			...(config ? { config } : {}),
			loading,
			setConfig: applyConfig,
			markUnpaired,
		}),
		[applyConfig, bridge, config, loading, markUnpaired],
	);

	return <DesktopContext.Provider value={state}>{children}</DesktopContext.Provider>;
}

export function AppProviders({
	api,
	queryClient,
	desktop,
	children,
}: {
	api: PikaApi;
	queryClient: QueryClient;
	desktop?: DesktopState;
	children: ReactNode;
}) {
	useEffect(() => {
		if (desktop?.config) syncDesktopMeta(desktop.config);
	}, [desktop?.config]);
	const defaultPortal = typeof document !== "undefined" ? document.body : null;
	const inner = (
		<ApiContext.Provider value={api}>
			<QueryClientProvider client={queryClient}>
				<PortalContainer.Provider value={defaultPortal}>{children}</PortalContainer.Provider>
			</QueryClientProvider>
		</ApiContext.Provider>
	);
	if (desktop) {
		return <DesktopContext.Provider value={desktop}>{inner}</DesktopContext.Provider>;
	}
	return <AutoDesktopProvider queryClient={queryClient}>{inner}</AutoDesktopProvider>;
}

export function App({ base, initialDesktopConfig }: { base: string; initialDesktopConfig?: DesktopConfig }) {
	const bridge = getDesktopBridge();
	const metaApi = parseApiBaseMeta();
	const [desktopConfig, setDesktopConfig] = useState<DesktopConfig | undefined>(() => {
		if (initialDesktopConfig) {
			syncDesktopMeta(initialDesktopConfig);
			return initialDesktopConfig;
		}
		if (!bridge) return undefined;
		return metaApi ? { origin: metaApi.origin, basePath: metaApi.basePath, paired: false } : undefined;
	});
	const configRef = useRef<DesktopConfig | undefined>(desktopConfig);
	const [desktopLoading, setDesktopLoading] = useState(() => Boolean(bridge) && !initialDesktopConfig);
	const [queryClient] = useState(createQueryClient);

	const applyConfig = useCallback(
		(next: DesktopConfig) => {
			const prev = configRef.current;
			configRef.current = next;
			if (desktopConfigChanged(prev, next)) {
				queryClient.removeQueries();
			}
			setDesktopConfig(next);
			syncDesktopMeta(next);
		},
		[queryClient],
	);

	const markUnpaired = useCallback(() => {
		setApiBaseMeta("", "/");
		const prev = configRef.current;
		const next = prev ? { ...prev, paired: false } : { origin: "", basePath: "/", paired: false };
		configRef.current = next;
		setDesktopConfig(next);
	}, []);

	useEffect(() => {
		if (!bridge) return;
		let active = true;
		if (!initialDesktopConfig) {
			void bridge
				.getConfig()
				.then((next) => {
					if (!active) return;
					applyConfig(next);
					setDesktopLoading(false);
				})
				.catch(() => {
					if (active) setDesktopLoading(false);
				});
		}
		const unsub = bridge.onConfigChange((next) => {
			if (!active) return;
			applyConfig(next);
			setDesktopLoading(false);
		});
		return () => {
			active = false;
			unsub();
		};
	}, [applyConfig, bridge, initialDesktopConfig]);

	const effectiveOrigin = desktopConfig?.origin || metaApi?.origin || "";
	const effectiveBase = desktopConfig?.basePath || (bridge && metaApi?.basePath) || base;
	const api = useMemo(
		() => new PikaApi(effectiveBase, undefined, false, effectiveOrigin, Boolean(bridge)),
		[bridge, effectiveBase, effectiveOrigin],
	);
	const desktopState = useMemo<DesktopState>(
		() => ({
			...(bridge ? { bridge } : {}),
			...(desktopConfig ? { config: desktopConfig } : {}),
			loading: desktopLoading,
			setConfig: applyConfig,
			markUnpaired,
		}),
		[applyConfig, bridge, desktopConfig, desktopLoading, markUnpaired],
	);

	return (
		<AppProviders api={api} queryClient={queryClient} desktop={desktopState}>
			<BrowserRouter basename={bridge ? "/" : base}>
				<AppRoutes />
			</BrowserRouter>
		</AppProviders>
	);
}
