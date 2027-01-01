import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { matchPath, Navigate, Outlet, useLocation, useNavigate } from "react-router";
import { useApi } from "../lib/api";
import { useDesktop } from "../lib/desktop";
import { latePart } from "../lib/onDemand";
import { forgetDocuments, invalidateHealthCache, rememberDocuments, useHealth } from "../lib/relay";
import { storageKey } from "../lib/storage";
import type { Me } from "../lib/types";
import { isWorkspacePath } from "../lib/workspaceMode";
import { MessageDraftsProvider } from "../nodes/MessageDraftsProvider";
import { stashPendingPair } from "../nodes/pair";

const LazyWorkspaceRuntimeProvider = latePart(() => import("../nodes/runtime").then((module) => module.WorkspaceRuntimeProvider), {
	name: "Workspace",
});

function needsWorkspaceRuntime(pathname: string): boolean {
	return (
		isWorkspacePath(pathname) ||
		pathname === "/settings" ||
		pathname.startsWith("/settings/") ||
		pathname === "/pair" ||
		pathname.startsWith("/pair/")
	);
}

function WorkspaceRuntimeLoading() {
	return (
		<div className="flex h-full flex-col bg-page" aria-busy="true" aria-label="Loading workspace runtime" data-workspace="">
			<div className="h-11 shrink-0 border-b border-line bg-sidebar" />
		</div>
	);
}

export const ME_KEY = ["me"] as const;

export function useMe() {
	const api = useApi();
	return useQuery({ queryKey: ME_KEY, queryFn: () => api.me(), staleTime: 60_000, retry: false });
}

/** What `me` reads as once this browser has been signed out. */
export const SIGNED_OUT: Me = { authenticated: false, passwordRequired: true, authMode: "password" };

/** Only password mode signs browsers in; a proxy or no authentication never shows the login page. */
export function needsLogin(me: Me | undefined): boolean {
	return me?.authMode === "password" && !me.authenticated;
}

function stashPairFragmentIfPresent(location: { pathname: string; hash?: string }): string | undefined {
	const pairNodeId = matchPath("/pair/:nodeId", location.pathname)?.params.nodeId;
	if (!pairNodeId) return undefined;
	const hash = location.hash || (typeof window !== "undefined" ? window.location.hash : "");
	if (hash && hash !== "#") stashPendingPair(pairNodeId, hash);
	return pairNodeId;
}

function loginPath(location: { pathname: string; search: string; hash?: string }): string {
	const pairNodeId = matchPath("/pair/:nodeId", location.pathname)?.params.nodeId;
	// NEVER put `location.hash` (or query params on `/pair/:nodeId`) into `?next=`, which is sent to the server.
	if (pairNodeId) return `/login?next=${encodeURIComponent(`/pair/${pairNodeId}`)}`;
	return `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
}

/** The anonymous client, for asking what a signed-out visitor may see; it learns nothing the public API doesn't serve. */
function usePublicApi() {
	const api = useApi();
	return useMemo(() => api.forPublic(), [api]);
}

/** Whether any project is published, so the public gallery has something to show. */
export function useGalleryOpen(enabled = true) {
	const publicApi = usePublicApi();
	return useQuery({
		queryKey: ["guest", "gallery"],
		queryFn: () =>
			publicApi.sessions({}, undefined, 1).then(
				(page) => page.items.length > 0,
				() => false,
			),
		enabled,
	});
}

/** Whether a session is published; the public API answers 404 alike for private and missing sessions. */
function usePublishedSession(id: string | undefined) {
	const publicApi = usePublicApi();
	return useQuery({
		queryKey: ["guest", "session", id],
		queryFn: () =>
			publicApi.session(id!).then(
				() => true,
				() => false,
			),
		enabled: id !== undefined,
	});
}

/**
 * Sends a signed-out visitor on: the home page opens the public gallery when a project is published, and a link to a
 * published session opens its public page. Statistics are always public; everything else asks for the password.
 */
function GuestRedirect() {
	const location = useLocation();
	const home = location.pathname === "/";
	const sessionId = matchPath("/s/:id", location.pathname)?.params.id;
	const pairNodeId = matchPath("/pair/:nodeId", location.pathname)?.params.nodeId;
	const gallery = useGalleryOpen(home);
	const published = usePublishedSession(sessionId);
	useLayoutEffect(() => {
		if (pairNodeId) stashPairFragmentIfPresent(location);
	}, [location, pairNodeId]);
	if (pairNodeId) {
		stashPairFragmentIfPresent(location);
		return <Navigate to={loginPath(location)} replace />;
	}
	if (location.pathname === "/statistics") return <Navigate to={{ pathname: "/public/statistics", search: location.search }} replace />;
	const probe = home ? gallery : sessionId !== undefined ? published : undefined;
	if (probe?.isPending) return null;
	if (probe?.data) {
		const pathname = home ? "/public" : `/public/s/${encodeURIComponent(sessionId!)}`;
		return <Navigate to={{ pathname, search: location.search }} replace />;
	}
	return <Navigate to={loginPath(location)} replace />;
}

const RELOAD_KEY = "pika-auth-reload";
/** At most one reload this often, so a proxy that keeps answering 401 can't put the page in a reload loop. */
const RELOAD_INTERVAL_MS = 10_000;

/** The browser's page; tests replace `reload`. */
export const browserPage = { reload: () => window.location.reload() };

/** Reloads the page so the reverse proxy can authenticate it again, unless it reloaded for that moments ago. */
function reloadForProxy(): void {
	try {
		const key = storageKey(RELOAD_KEY);
		const last = Number(sessionStorage.getItem(key));
		if (Date.now() - last < RELOAD_INTERVAL_MS) return;
		sessionStorage.setItem(key, String(Date.now()));
	} catch {
		// Without storage, reload anyway.
	}
	browserPage.reload();
}

/**
 * Sends a signed-out browser to the public pages it may see or to the login page when the server needs a password, and
 * to the login page when any request gets a 401 in password mode.
 * Behind an authenticating proxy (or with no authentication) the 401 comes from the proxy, so the page reloads instead.
 */
export function AuthGate() {
	const api = useApi();
	const desktop = useDesktop();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const location = useLocation();
	const locationRef = useRef(location);
	useLayoutEffect(() => {
		locationRef.current = location;
	}, [location]);
	const isDesktop = Boolean(desktop.bridge) || api.desktopMode;
	const me = useMe();
	const health = useHealth();
	// Only for a browser that may come in. A 401 of a proxy reloads the page and does not forget: it is only the server's address.
	useEffect(() => {
		if (!me.isFetched) return;
		if (needsLogin(me.data)) forgetDocuments();
		else if (health.data) rememberDocuments(api, health.data);
	}, [api, health.data, me.data, me.isFetched]);

	// Desktop needs live notifications even on a Dashboard landing. Browsers defer the runtime until
	// a route needs it, then keep it mounted so switching views preserves live channels.
	const routeNeedsRuntime = isDesktop || needsWorkspaceRuntime(location.pathname);
	const [runtimeMounted, setRuntimeMounted] = useState(routeNeedsRuntime);
	useEffect(() => {
		if (routeNeedsRuntime && !runtimeMounted) setRuntimeMounted(true);
	}, [routeNeedsRuntime, runtimeMounted]);
	const mountRuntime = runtimeMounted || routeNeedsRuntime;

	useEffect(
		() =>
			api.onUnauthorized(() => {
				void invalidateHealthCache(queryClient);
				if (isDesktop) {
					queryClient.setQueryData<Me>(ME_KEY, SIGNED_OUT);
					void desktop.bridge?.signOut().catch(() => {});
					desktop.markUnpaired();
					return;
				}
				// The last known mode: pika's password form is useless when the proxy signs users in.
				const mode = queryClient.getQueryData<Me>(ME_KEY)?.authMode;
				if (mode === "proxy" || mode === "none") return reloadForProxy();
				// Before navigating: /login unmounts this gate, so an effect after the state update may never run.
				forgetDocuments();
				queryClient.setQueryData<Me>(ME_KEY, SIGNED_OUT);
				stashPairFragmentIfPresent(locationRef.current);
				navigate(loginPath(locationRef.current), { replace: true });
			}),
		[api, desktop, isDesktop, queryClient, navigate],
	);

	useEffect(() => {
		if (isDesktop && me.isFetched && needsLogin(me.data)) {
			desktop.markUnpaired();
		}
	}, [desktop, isDesktop, me.data, me.isFetched]);

	// Pages query the read API as they mount; before `me` first answers, a signed-out browser would get 401s.
	if (!me.isFetched) return null;
	if (needsLogin(me.data)) return isDesktop ? null : <GuestRedirect />;
	// Above the runtime: the chatrooms of the Dashboard have drafts too, and a message can be on its way while the runtime comes.
	return (
		<MessageDraftsProvider>
			{mountRuntime ? (
				<Suspense fallback={<WorkspaceRuntimeLoading />}>
					<LazyWorkspaceRuntimeProvider>
						<Outlet />
					</LazyWorkspaceRuntimeProvider>
				</Suspense>
			) : (
				<Outlet />
			)}
		</MessageDraftsProvider>
	);
}
