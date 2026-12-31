import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router";
import { AuthGate } from "./components/AuthGate";
import { DesktopPairing } from "./components/DesktopPairing";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Layout } from "./components/Layout";
import { PublicLayout } from "./components/PublicLayout";
import { Button, Skeleton, SkeletonLines } from "./components/ui";
import { PortalContainer } from "./components/ui/portal";
import { AppToastProvider } from "./components/ui/toast";
import { ApiContext, ApiError, PikaApi } from "./lib/api";
import {
	type DesktopConfig,
	DesktopContext,
	type DesktopState,
	desktopConfigChanged,
	getDesktopBridge,
	parseApiBaseMeta,
	setApiBaseMeta,
	syncDesktopMeta,
	useDesktop as useDesktopState,
} from "./lib/desktop";
import { askBeforeLeaving } from "./lib/leaveGuard";
import { latePart } from "./lib/onDemand";
import { hasWorkspaceFeature, useHealth } from "./lib/relay";
import { isDashboardPath, isWorkspacePath, WorkspaceModeContext, type WorkspaceModeState } from "./lib/workspaceMode";
import { LoginPage } from "./pages/Login";
import { NotFoundPage } from "./pages/NotFound";
import type { SettingsPageProps } from "./pages/Settings";

// Route-level code splitting: every primary page loads on demand so the initial `index.js` entry stays lean.
// One that does not load says so in its own place (`latePart`).
const ActiveSessionsPage = latePart(() => import("./pages/ActiveSessions").then((module) => module.ActiveSessionsPage), {
	name: "The list of active sessions",
});
const ArenaPage = latePart(() => import("./pages/Arena").then((module) => module.ArenaPage), { name: "Arena" });
const ChatroomsPage = latePart(() => import("./pages/Chatrooms").then((module) => module.ChatroomsPage), { name: "The chatrooms" });
const DocsPage = latePart(() => import("./pages/Docs").then((module) => module.DocsPage), { name: "The documentation" });
const ExtensionsPage = latePart(() => import("./pages/Extensions").then((module) => module.ExtensionsPage), { name: "Extensions" });
const HerderRunPage = latePart(() => import("./pages/HerderRuns").then((module) => module.HerderRunPage), { name: "The Herder run" });
const HerderRunsPage = latePart(() => import("./pages/HerderRuns").then((module) => module.HerderRunsPage), { name: "The Herder runs" });
const MemoryPage = latePart(() => import("./pages/Memory").then((module) => module.MemoryPage), { name: "Memory" });
const SearchPage = latePart(() => import("./pages/Search").then((module) => module.SearchPage), { name: "Search" });
const SessionListPage = latePart(() => import("./pages/SessionList").then((module) => module.SessionListPage), {
	name: "The list of sessions",
});
const SessionViewPage = latePart(() => import("./pages/SessionView").then((module) => module.SessionViewPage), { name: "The session" });
const SettingsPage = latePart<SettingsPageProps>(() => import("./pages/Settings").then((module) => module.SettingsPage), {
	name: "Settings",
});
const StatisticsPage = latePart(() => import("./pages/Statistics").then((module) => module.StatisticsPage), { name: "Statistics" });
// Workspace bundles Ghostty VT and its renderers; it loads on demand too.
const WorkspacePage = latePart(() => import("./pages/Workspace").then((module) => module.WorkspacePage), { name: "Workspace" });
const PairPage = latePart(() => import("./pages/Pair").then((module) => module.PairPage), { name: "Pair" });
// Dev-only Live Design Studio (`/__design`); strictly dead-code eliminated in production builds.
const DevDesignPlayground = import.meta.env.DEV
	? lazy(() => import("./dev/DesignPlayground").then((module) => ({ default: module.DesignPlayground })))
	: null;
// Dev-only: the document modes on in-memory documents (`/__documents/<type>`).
const DevDocuments = import.meta.env.DEV
	? lazy(() => import("./documents/dev/DocumentsDev").then((module) => ({ default: module.DocumentsDev })))
	: null;

function PageLoading() {
	return (
		<div className="mx-auto w-full max-w-[1280px] px-6 pt-6" aria-busy="true" aria-label="Loading page">
			<Skeleton className="h-6 w-44" />
			<div className="mt-6">
				<SkeletonLines lines={4} />
			</div>
		</div>
	);
}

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
		<div className="flex h-full flex-col bg-page" aria-busy="true" aria-label="Loading Workspace" data-workspace="">
			<div className="h-11 shrink-0 border-b border-line bg-sidebar" />
		</div>
	);
}

function WorkspaceErrorFallback({ error, reset }: { error: unknown; reset: () => void }) {
	const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "Unexpected rendering error.";
	return (
		<div className="flex h-full items-center justify-center bg-page p-6 text-ink" role="alert" data-workspace-error="">
			<div className="w-full max-w-[420px] rounded-md border border-line bg-raised p-5 shadow-float">
				<h1 className="text-ui font-semibold text-ink">Workspace failed to render</h1>
				<p className="mt-1.5 break-words font-mono text-meta text-muted">{detail}</p>
				<div className="mt-4 flex items-center gap-2">
					<Button type="button" onClick={reset}>
						Try again
					</Button>
					<Button type="button" variant="secondary" onClick={() => window.location.reload()}>
						Reload window
					</Button>
				</div>
			</div>
		</div>
	);
}

function WorkspaceRoute() {
	return (
		<ErrorBoundary label="the workspace" fallback={({ error, reset }) => <WorkspaceErrorFallback error={error} reset={reset} />}>
			<Suspense fallback={<WorkspaceLoading />}>
				<WorkspacePage />
			</Suspense>
		</ErrorBoundary>
	);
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

function WorkspaceModeHealth({ onNodes }: { onNodes: (enabled: boolean) => void }) {
	const health = useHealth();
	const workspaceEnabled = hasWorkspaceFeature(health.data);
	useEffect(() => {
		onNodes(workspaceEnabled);
	}, [workspaceEnabled, onNodes]);
	return null;
}

/** A dialog in front holds the switch. The settings of a Bot do not: they ask themselves when something would be lost. */
const HOLDS_SWITCH = "[aria-modal='true']:not([data-bot-settings-drawer])";

export function WorkspaceModeBridge({ children }: { children: ReactNode }) {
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
	const [lastDashboardRoute, setLastDashboardRoute] = useState(defaultDashboard);
	const [lastWorkspaceRoute, setLastWorkspaceRoute] = useState("/workspace");
	const lastDashboardRef = useRef(defaultDashboard);
	const lastWorkspaceRef = useRef("/workspace");

	const fullRoute = location.pathname + location.search;
	const isTrackableDashboard =
		isDashboardPath(location.pathname) &&
		!(isDesktop && location.pathname === "/") &&
		location.pathname !== "/settings" &&
		!location.pathname.startsWith("/settings/");

	useLayoutEffect(() => {
		if (isWorkspacePath(location.pathname)) {
			lastWorkspaceRef.current = fullRoute;
			setLastWorkspaceRoute(fullRoute);
		} else if (isTrackableDashboard) {
			lastDashboardRef.current = fullRoute;
			setLastDashboardRoute(fullRoute);
		}
	}, [fullRoute, isTrackableDashboard, location.pathname]);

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
	const canSwitchRef = useRef(canSwitch);
	const pathnameRef = useRef(location.pathname);
	useLayoutEffect(() => {
		toggleRef.current = toggleWorkspace;
		canSwitchRef.current = canSwitch;
		pathnameRef.current = location.pathname;
	}, [canSwitch, location.pathname, toggleWorkspace]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			if (!canSwitchRef.current) return;
			if (document.querySelector(HOLDS_SWITCH)) return;
			if (event.metaKey === event.ctrlKey || !event.shiftKey || event.altKey) return;
			if (event.key.toLowerCase() !== "d" && event.code !== "KeyD") return;
			event.preventDefault();
			event.stopPropagation();
			askBeforeLeaving(() => toggleRef.current());
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, []);

	useEffect(() => {
		const bridge = desktop.bridge;
		if (!bridge) return;
		const offNav = bridge.onNavigate((route) => {
			if (typeof route !== "string" || !route.startsWith("/")) return;
			if ((route === "/settings" || route.startsWith("/settings/")) && isWorkspacePath(pathnameRef.current)) {
				const section = route.startsWith("/settings/") ? route.slice("/settings/".length).split("/")[0] : "general";
				window.dispatchEvent(new CustomEvent("pika:open-settings", { detail: { section } }));
				return;
			}
			askBeforeLeaving(() => navigate(route));
		});
		const offToggle = bridge.onToggleWorkspace(() => {
			if (!canSwitchRef.current || document.querySelector(HOLDS_SWITCH)) return;
			askBeforeLeaving(() => toggleRef.current());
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
			lastDashboardRoute,
			lastWorkspaceRoute,
			toggleWorkspace,
			switchToWorkspace,
			switchToDashboard,
		}),
		[canSwitch, lastDashboardRoute, lastWorkspaceRoute, mode, switchToDashboard, switchToWorkspace, toggleWorkspace],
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

	if (import.meta.env.DEV && DevDesignPlayground && location.pathname === "/__design") {
		return (
			<Suspense fallback={null}>
				<DevDesignPlayground />
			</Suspense>
		);
	}

	const devDocuments = DevDocuments ? /^\/__documents(?:\/([a-z]+))?\/?$/.exec(location.pathname) : null;
	if (DevDocuments && devDocuments) {
		return (
			<Suspense fallback={null}>
				<DevDocuments key={devDocuments[1]} type={devDocuments[1] ?? "sample"} />
			</Suspense>
		);
	}

	if (desktop.bridge && desktop.loading && !isDocs) {
		return null;
	}
	if (desktop.bridge && desktop.config && !desktop.config.paired && !isDocs) {
		return <DesktopPairing bridge={desktop.bridge} config={desktop.config} />;
	}

	return (
		<WorkspaceModeBridge>
			<Routes>
				<Route
					path="docs/*"
					element={
						<Suspense
							fallback={
								<main className="p-8" role="status">
									Loading documentation…
								</main>
							}
						>
							<DocsPage />
						</Suspense>
					}
				/>
				<Route path="login" element={isDesktop ? <Navigate to="/workspace" replace /> : <LoginPage />} />
				<Route path="public" element={<PublicLayout />}>
					<Route
						index
						element={
							<Suspense fallback={<PageLoading />}>
								<SessionListPage />
							</Suspense>
						}
					/>
					<Route
						path="s/:id"
						element={
							<Suspense fallback={<SessionPageLoading />}>
								<SessionViewPage />
							</Suspense>
						}
					/>
					<Route
						path="statistics"
						element={
							<Suspense fallback={<SessionPageLoading />}>
								<StatisticsPage />
							</Suspense>
						}
					/>
					<Route
						path="search"
						element={
							<Suspense fallback={<PageLoading />}>
								<SearchPage />
							</Suspense>
						}
					/>
					<Route path="*" element={<NotFoundPage />} />
				</Route>
				<Route element={<AuthGate />}>
					{/*
					 * Workspace fills the window with its own app bar instead of the masthead band. One route tree keeps
					 * the socket and channels alive across node and terminal switches.
					 */}
					<Route path="workspace/active" element={<WorkspaceRoute />} />
					<Route path="workspace/chatrooms" element={<WorkspaceRoute />} />
					<Route path="workspace/chatrooms/:room" element={<WorkspaceRoute />} />
					<Route path="workspace/cloud/:conversationId?" element={<WorkspaceRoute />} />
					<Route path="workspace/documents/:documentId?" element={<WorkspaceRoute />} />
					<Route path="workspace/:node?/:terminal?" element={<WorkspaceRoute />} />
					<Route
						path="pair/:nodeId"
						element={
							<Suspense fallback={<WorkspaceLoading />}>
								<PairPage />
							</Suspense>
						}
					/>
					{/* Full-viewport unified Settings shell (shared with Workspace ClientSettingsView, no Dashboard masthead). */}
					<Route
						path="settings"
						element={
							<Suspense fallback={<WorkspaceLoading />}>
								<SettingsPage />
							</Suspense>
						}
					/>
					<Route
						path="settings/nodes/:nodeId"
						element={
							<Suspense fallback={<WorkspaceLoading />}>
								<SettingsPage initialTab="nodes" />
							</Suspense>
						}
					/>
					<Route
						path="settings/:section"
						element={
							<Suspense fallback={<WorkspaceLoading />}>
								<SettingsPage />
							</Suspense>
						}
					/>
					<Route element={<Layout />}>
						<Route
							index
							element={
								isDesktop ? (
									<Navigate to="/workspace" replace />
								) : (
									<Suspense fallback={<PageLoading />}>
										<SessionListPage />
									</Suspense>
								)
							}
						/>
						<Route
							path="sessions"
							element={
								<Suspense fallback={<PageLoading />}>
									<SessionListPage />
								</Suspense>
							}
						/>
						<Route
							path="s/:id"
							element={
								<Suspense fallback={<SessionPageLoading />}>
									<SessionViewPage />
								</Suspense>
							}
						/>
						<Route
							path="statistics"
							element={
								<Suspense fallback={<SessionPageLoading />}>
									<StatisticsPage />
								</Suspense>
							}
						/>
						<Route
							path="extensions"
							element={
								<Suspense fallback={<PageLoading />}>
									<ExtensionsPage />
								</Suspense>
							}
						/>
						<Route
							path="arena"
							element={
								<Suspense fallback={<PageLoading />}>
									<ArenaPage />
								</Suspense>
							}
						/>
						<Route
							path="runs"
							element={
								<Suspense fallback={<PageLoading />}>
									<HerderRunsPage />
								</Suspense>
							}
						/>
						<Route
							path="runs/:id"
							element={
								<Suspense fallback={<PageLoading />}>
									<HerderRunPage />
								</Suspense>
							}
						/>
						<Route
							path="active"
							element={
								<Suspense fallback={<PageLoading />}>
									<ActiveSessionsPage />
								</Suspense>
							}
						/>
						<Route
							path="chatrooms"
							element={
								<Suspense fallback={<PageLoading />}>
									<ChatroomsPage />
								</Suspense>
							}
						/>
						<Route
							path="chatrooms/:room"
							element={
								<Suspense fallback={<PageLoading />}>
									<ChatroomsPage />
								</Suspense>
							}
						/>
						<Route
							path="memory"
							element={
								<Suspense fallback={<PageLoading />}>
									<MemoryPage />
								</Suspense>
							}
						/>
						<Route
							path="search"
							element={
								<Suspense fallback={<PageLoading />}>
									<SearchPage />
								</Suspense>
							}
						/>
						<Route path="*" element={<NotFoundPage />} />
					</Route>
				</Route>
			</Routes>
		</WorkspaceModeBridge>
	);
}

function useDesktopController(queryClient: QueryClient, initialDesktopConfig?: DesktopConfig) {
	const bridge = getDesktopBridge();
	const metaApi = parseApiBaseMeta();
	const [config, setConfigState] = useState<DesktopConfig | undefined>(() => {
		if (initialDesktopConfig) {
			syncDesktopMeta(initialDesktopConfig);
			return initialDesktopConfig;
		}
		if (!bridge) return undefined;
		return metaApi ? { origin: metaApi.origin, basePath: metaApi.basePath, paired: false } : undefined;
	});
	const configRef = useRef<DesktopConfig | undefined>(config);
	const [loading, setLoading] = useState(() => Boolean(bridge) && !initialDesktopConfig);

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
		if (!initialDesktopConfig) {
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
		}
		const unsub = bridge.onConfigChange((next) => {
			if (!active) return;
			applyConfig(next);
			setLoading(false);
		});
		return () => {
			active = false;
			unsub();
		};
	}, [applyConfig, bridge, initialDesktopConfig]);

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

	return { bridge, metaApi, config, state };
}

function AutoDesktopProvider({ queryClient, children }: { queryClient: QueryClient; children: ReactNode }) {
	const { state } = useDesktopController(queryClient);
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
				<PortalContainer.Provider value={defaultPortal}>
					<AppToastProvider>{children}</AppToastProvider>
				</PortalContainer.Provider>
			</QueryClientProvider>
		</ApiContext.Provider>
	);
	if (desktop) {
		return <DesktopContext.Provider value={desktop}>{inner}</DesktopContext.Provider>;
	}
	return <AutoDesktopProvider queryClient={queryClient}>{inner}</AutoDesktopProvider>;
}

export function App({ base, initialDesktopConfig }: { base: string; initialDesktopConfig?: DesktopConfig }) {
	const [queryClient] = useState(createQueryClient);
	const { bridge, metaApi, config: desktopConfig, state: desktopState } = useDesktopController(queryClient, initialDesktopConfig);

	const effectiveOrigin = desktopConfig?.origin || metaApi?.origin || "";
	const effectiveBase = desktopConfig?.basePath || (bridge && metaApi?.basePath) || base;
	const api = useMemo(
		() => new PikaApi(effectiveBase, undefined, false, effectiveOrigin, Boolean(bridge)),
		[bridge, effectiveBase, effectiveOrigin],
	);

	return (
		<AppProviders api={api} queryClient={queryClient} desktop={desktopState}>
			<BrowserRouter basename={bridge ? "/" : base}>
				<AppRoutes />
			</BrowserRouter>
		</AppProviders>
	);
}
