import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link, Outlet, useLocation, useMatch, useNavigate, useResolvedPath } from "react-router";
import { useApi } from "../lib/api";
import { useDesktop } from "../lib/desktop";
import { guestPath, setGuestView } from "../lib/guestView";
import { useShortcuts } from "../lib/keyboard";
import { forgetDocuments, hasWorkspaceFeature, RELAY_BADGE_POLL_MS, useHealth, useOnlineSessions } from "../lib/relay";
import { useTheme, type Theme } from "../lib/theme";
import { useWorkspaceMode } from "../lib/workspaceMode";
import { useMe } from "./AuthGate";
import { DesktopUpdateBanner } from "./DesktopUpdateBanner";
import { PlainInput } from "./PlainField";
import { Icon, PikaLogo, type IconName } from "./icons";
import { Keycap } from "./Keycap";
import { DropdownMenu, DropdownMenuContent, DropdownMenuIcon, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { cn } from "./ui";

export const ScrollRootContext = createContext<HTMLElement | null>(null);

/** The Client Settings pane footer's shrink-0 slot (outside the scroll root); sections portal their `<SaveBar>` here. */
export const SettingsFooterContext = createContext<HTMLElement | null>(null);

/** The settings pane footer slot element, or `null` outside Client Settings. */
export function useSettingsFooterSlot(): HTMLElement | null {
	return useContext(SettingsFooterContext);
}

/** The main pane's scroll element; page virtualizers scroll with it. */
export function useScrollRoot(): HTMLElement | null {
	return useContext(ScrollRootContext);
}

interface SigningOut {
	/** True from the moment this browser starts signing out; pages stop polling so no request races the sign-out. */
	signingOut: boolean;
	setSigningOut: (value: boolean) => void;
}

const SigningOutContext = createContext<SigningOut>({ signingOut: false, setSigningOut: () => {} });

export function useSigningOut(): SigningOut {
	return useContext(SigningOutContext);
}

// Set like the navigation's names (13px, 15px icons), and narrower on phones, where every control is an icon.
export const BAND_CONTROL =
	"flex h-7 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-ui font-medium text-band-muted transition-colors duration-150 hover:bg-band-hover hover:text-band-ink sm:px-2";

/**
 * The app masthead: a crisp 44px cool-slate chrome bar aligned with Workspace and sidebars. It carries the brand wordmark,
 * primary navigation, search, and shared session controls.
 */
export function SignBand({ home, children, controls }: { home: string; children?: ReactNode; controls?: ReactNode }) {
	const desktop = useDesktop();
	const workspace = useWorkspaceMode();
	const darwinDesktop = desktop.bridge?.platform === "darwin";
	return (
		<header
			className={cn(
				"relative flex h-11 shrink-0 items-center gap-1.5 border-b border-line bg-band pr-2 text-band-ink sm:gap-2 sm:pr-3.5",
				darwinDesktop ? "pl-[84px]" : "pl-3 sm:pl-4",
			)}
			data-sign-band=""
			{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
		>
			<Link to={home} className="mr-1 flex h-7 shrink-0 items-center gap-2 rounded-sm pr-1.5 text-heading font-semibold text-band-ink sm:mr-2.5">
				<PikaLogo
					size={22}
					className="shrink-0"
					onClick={(event) => {
						if (!workspace.canSwitch) return;
						event.preventDefault();
						event.stopPropagation();
						workspace.toggleWorkspace();
					}}
				/>
				{/* Phones keep the logo alone, leaving the band's width to the navigation and controls. */}
				<span className="font-brand max-sm:sr-only">pika</span>
			</Link>
			{workspace.canSwitch && (
				<button
					type="button"
					onClick={workspace.toggleWorkspace}
					className={cn(BAND_CONTROL, "border border-line-strong/60 bg-raised/60 px-2 text-band-ink")}
					title="Switch to Workspace (⌘⇧D)"
					aria-label="Switch to Workspace"
					data-workspace-toggle=""
				>
					<Icon name="terminal" size={14} />
					<span className="max-md:sr-only">Workspace</span>
				</button>
			)}
			{children}
			<div className="ml-auto flex shrink-0 items-center gap-1">{controls}</div>
		</header>
	);
}

export function ThemeToggle({ theme, onToggle }: { theme: Theme; onToggle: () => void }) {
	return (
		<button
			type="button"
			onClick={onToggle}
			className={BAND_CONTROL}
			aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
			title={theme === "dark" ? "Light theme" : "Dark theme"}
			data-theme-toggle=""
		>
			<Icon name={theme === "dark" ? "sun" : "moon"} size={16} />
		</button>
	);
}

/**
 * A tab of the band's navigation, underlined in accent while its page is open. `within` lists path prefixes of pages
 * that belong to the tab without being its page, such as a session under Sessions: the tab stays underlined there, so
 * the band still says where you are, and is the current item (`aria-current="true"`) rather than the current page.
 */
export function NavItem({
	to,
	icon,
	children,
	end,
	within,
	badge,
	compact = false,
	className,
}: {
	to: string;
	icon: IconName;
	children: ReactNode;
	end?: boolean;
	within?: string[];
	badge?: ReactNode;
	compact?: boolean;
	className?: string;
}) {
	const { pathname } = useLocation();
	const fit = useContext(BandFitContext);
	const current = useMatch({ path: useResolvedPath(to).pathname, end: end ?? false }) !== null;
	const inside = !current && (within?.some((prefix) => pathname.startsWith(prefix)) ?? false);
	return (
		<Link
			to={to}
			aria-current={current ? "page" : inside ? "true" : undefined}
			title={compact && typeof children === "string" ? children : undefined}
			className={cn(
				// Phones, where the tabs are icons, set them tighter so all of them fit down to a 320px screen.
				"relative flex h-11 shrink-0 items-center gap-1.5 px-1.5 text-ui font-medium whitespace-nowrap transition-colors duration-150 sm:px-2.5",
				"after:absolute after:inset-x-1.5 after:bottom-0 after:h-[2px] after:rounded-t-[1px] sm:after:inset-x-2.5",
				current || inside ? "text-band-ink after:bg-accent" : "text-band-muted hover:text-band-ink hover:after:bg-line-strong",
				className,
			)}
		>
			{/* Phones keep only the icons; the names stay for assistive technology. */}
			<Icon name={icon} size={14} className={cn("shrink-0", !compact && (fit === "names" ? "md:hidden" : fit !== "icons" && "md:max-lg:hidden"))} />
			{/* A crowded band drops the names of the compact tabs first, then of the sections. */}
			<span className={compact ? (fit === "full" ? "max-xl:sr-only" : "sr-only") : fit === "icons" ? "sr-only" : "max-md:sr-only"}>{children}</span>
			{badge}
		</Link>
	);
}

/**
 * Search on the band's right: a field that opens the search page with what was typed, so any page can search. Phones,
 * where the field has no room, get the search page's tab instead, and so does the search page itself, whose own field
 * takes over: the tab is underlined there, like any other open page.
 */
export function BandSearch({ path, label, inputRef }: { path: string; label: string; inputRef: RefObject<HTMLInputElement | null> }) {
	const navigate = useNavigate();
	const open = useMatch({ path: useResolvedPath(path).pathname, end: true }) !== null;
	const [value, setValue] = useState("");
	// A crowded band (see `BandNav`) trades the field for the search page's tab, as phones do.
	const crowded = useContext(BandFitContext) !== "full";
	const tab = (
		<NavItem to={path} icon="search" compact className={open || crowded ? undefined : "sm:hidden"}>
			Search
		</NavItem>
	);
	if (open) return tab;
	const leave = () => {
		setValue("");
		inputRef.current?.blur();
	};
	return (
		<>
			<form
				role="search"
				aria-label={label}
				onSubmit={(event) => {
					event.preventDefault();
					// As typed: on the search page a trailing space marks the last word finished.
					const query = value.trimStart();
					leave();
					navigate(query.trim() ? `${path}?${new URLSearchParams({ q: query })}` : path);
				}}
				className={cn(
					"group flex h-7 max-w-[320px] min-w-[112px] flex-1 cursor-text items-center gap-2 self-center rounded-sm border border-line bg-raised px-2.5 text-muted transition-colors duration-150 hover:border-line-strong focus-within:border-blue-glyph focus-within:text-ink max-sm:hidden",
					crowded && "hidden",
				)}
				onClick={() => inputRef.current?.focus()}
				data-band-search=""
			>
				<Icon name="search" size={14} className="shrink-0" />
				<PlainInput
					ref={inputRef}
					type="search"
					value={value}
					onChange={(event) => setValue(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Escape") leave();
					}}
					placeholder="Search"
					aria-label={label}
					enterKeyHint="search"
					className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-subtle"
				/>
				{/* The shortcut while the field waits, on screens wide enough to have a keyboard; typing hides it. */}
				<Keycap token="/" tone="subtle" className="hidden group-focus-within:hidden lg:inline-flex" />
			</form>
			{tab}
		</>
	);
}

/** `/` focuses the band's search field where it shows, and opens the search page where it doesn't, such as on phones. */
export function useBandSearchShortcut(path: string, inputRef: RefObject<HTMLInputElement | null>) {
	const navigate = useNavigate();
	const { pathname } = useLocation();
	// The search page handles `/` itself by focusing its own input.
	useShortcuts(
		pathname === path
			? {}
			: {
					"/": () => {
						const input = inputRef.current;
						if (input && input.getClientRects().length > 0) input.focus();
						else navigate(path);
					},
				},
	);
}

/** Online sessions in the band; hidden when the server has no relay or it is off. */
function ActiveSessionsItem() {
	const { sessions, availability } = useOnlineSessions(false);
	if (availability !== "on") return null;
	const count = sessions.data?.items.length ?? 0;
	return (
		<NavItem
			to="/active"
			icon="pulse"
			badge={
				count > 0 && (
					// Beside the name; where the tab is only its icon, smaller and on the icon's corner, so the tab stays narrow.
					<span className="shrink-0 max-md:absolute max-md:top-[6px] max-md:left-[calc(50%+2px)]" data-online-count="">
						<span className="inline-flex h-5 min-w-[18px] items-center justify-center rounded-full bg-accent-soft px-1.5 text-meta leading-none font-semibold text-accent max-md:h-[14px] max-md:min-w-[14px] max-md:px-1 max-md:text-meta max-md:ring-2 max-md:ring-band">
							{count}
						</span>
						<span className="sr-only"> online</span>
					</span>
				)
			}
		>
			Active sessions
		</NavItem>
	);
}

/** Workspace in the band; shown when the server supports physical nodes or Cloud Conversations. */
function WorkspaceItem() {
	const { data } = useHealth();
	if (!hasWorkspaceFeature(data)) return null;
	return (
		<NavItem to="/workspace" icon="terminal">
			Workspace
		</NavItem>
	);
}

interface MoreRoute {
	to: string;
	label: string;
	icon: IconName;
	within?: readonly string[];
	group?: "admin";
}

const MORE_ROUTES: readonly MoreRoute[] = [
	{ to: "/chatrooms", label: "Chatrooms", icon: "message", within: ["/chatrooms/"] },
	{ to: "/memory", label: "Memory", icon: "memory" },
	{ to: "/extensions", label: "Extensions", icon: "tool" },
	{ to: "/arena", label: "Arena", icon: "arena" },
	{ to: "/docs", label: "Documentation", icon: "file", within: ["/docs/"], group: "admin" },
	{ to: "/settings", label: "Settings", icon: "settings", within: ["/settings/"], group: "admin" },
];

function matchRoute(pathname: string, route: MoreRoute): "page" | "true" | undefined {
	if (pathname === route.to) return "page";
	if (route.within?.some((prefix) => pathname.startsWith(prefix))) return "true";
	return undefined;
}

/** Secondary and system destinations tucked into a Base UI dropdown menu to keep primary navigation focused. */
function MoreMenu() {
	const { pathname } = useLocation();
	const navigate = useNavigate();
	const fit = useContext(BandFitContext);
	const { availability } = useOnlineSessions(false);
	const relayOn = availability === "on";
	const items = useMemo(
		() => MORE_ROUTES.filter((route) => route.to !== "/chatrooms" || relayOn),
		[relayOn],
	);
	const activeRoute = MORE_ROUTES.find((route) => matchRoute(pathname, route) !== undefined);
	const active = activeRoute !== undefined;

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				type="button"
				aria-current={active ? "true" : undefined}
				data-more-menu=""
				className={cn(
					"relative flex h-11 shrink-0 items-center gap-1 px-1.5 text-ui font-medium whitespace-nowrap transition-colors duration-150 outline-none sm:px-2.5",
					"after:absolute after:inset-x-1.5 after:bottom-0 after:h-[2px] after:rounded-t-[1px] sm:after:inset-x-2.5",
					active
						? "text-ink after:bg-accent"
						: "text-band-muted hover:text-band-ink hover:after:bg-line-strong data-popup-open:text-band-ink",
				)}
			>
				<span className={fit === "icons" ? "sr-only" : undefined}>More</span>
				<svg
					width="10"
					height="10"
					viewBox="0 0 10 10"
					aria-hidden="true"
					className="shrink-0 opacity-75"
				>
					<path
						d="M2.5 3.75 5 6.25l2.5-2.5"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.4"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</svg>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				sideOffset={4}
				data-more-menu-content=""
				className="min-w-[196px] border-menu-line bg-raised text-ink shadow-float"
			>
				{items.map((item, index) => {
					const state = matchRoute(pathname, item);
					const showSeparator = item.group === "admin" && items[index - 1]?.group !== "admin";
					return (
						<div key={item.to} className="contents">
							{showSeparator && <DropdownMenuSeparator className="bg-line" />}
							<DropdownMenuItem
								aria-current={state}
								onClick={() => navigate(item.to)}
								className={cn(
									"cursor-pointer text-ink data-highlighted:bg-menu-hi",
									state && "font-medium text-accent",
								)}
							>
								<DropdownMenuIcon
									className={cn(
										"text-muted group-data-highlighted/menu-item:text-ink",
										state && "text-accent group-data-highlighted/menu-item:text-accent",
									)}
								>
									<Icon name={item.icon} size={14} />
								</DropdownMenuIcon>
								<span className="flex-1 truncate">{item.label}</span>
								{state && <Icon name="check" size={14} className="ml-2 shrink-0 text-accent" />}
							</DropdownMenuItem>
						</div>
					);
				})}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** Opens this page as a visitor who isn't signed in sees it: published trajectories only, loaded anonymously. */
function GuestViewLink() {
	const { pathname, search } = useLocation();
	return (
		<Link
			to={guestPath(pathname, search)}
			onClick={() => setGuestView(true)}
			className={BAND_CONTROL}
			title="See this page as a visitor who isn't signed in sees it"
			data-guest-view=""
		>
			{/* The name only on wide screens: below them the band's width goes to the navigation's names. */}
			<Icon name="eye" size={16} />
			<span className="max-xl:sr-only">View as guest</span>
		</Link>
	);
}

/** Signs this browser out and goes to the login page (or calls Electron signOut); undefined unless signed in. */
export function useSignOut(): (() => Promise<void>) | undefined {
	const api = useApi();
	const desktop = useDesktop();
	const me = useMe();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const { setSigningOut } = useSigningOut();
	if (desktop.bridge) {
		if (!desktop.config?.paired) return undefined;
		return async () => {
			setSigningOut(true);
			forgetDocuments();
			try {
				const next = await desktop.bridge!.signOut();
				desktop.setConfig(next);
			} finally {
				queryClient.removeQueries();
			}
		};
	}
	if (me.data?.authMode !== "password" || !me.data.authenticated) return undefined;
	return async () => {
		setSigningOut(true);
		forgetDocuments();
		try {
			await api.logout();
		} finally {
			queryClient.removeQueries();
			navigate("/login", { replace: true });
		}
	};
}

function SignOutButton() {
	const signOut = useSignOut();
	if (!signOut) return null;
	return (
		// Like View as guest: the icon always, and the name only on wide screens.
		<button type="button" onClick={() => void signOut()} className={BAND_CONTROL} title="Sign out" data-sign-out="">
			<Icon name="signOut" size={16} />
			<span className="max-xl:sr-only">Sign out</span>
		</button>
	);
}

/** The server's version and the commit it was built from, so you can tell whether it runs the latest build. */
export function ServerVersion({ className }: { className?: string }) {
	const { data } = useHealth();
	if (!data?.version) return null;
	const build = data.revision ? `${data.version} (${data.revision})` : data.version;
	return (
		<div
			className={cn("select-text text-meta whitespace-nowrap", className)}
			title={data.revision ? `pika ${data.version}, built from commit ${data.revision}` : `pika ${data.version}`}
			data-server-version=""
		>
			pika {build}
		</div>
	);
}

/**
 * The band's navigation takes the width between the wordmark and the controls: the sections from the left, and search
 * with the pages beside the controls from the right, the search field growing into the room between them.
 */
export const BAND_NAV = "flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:none]";
export const BAND_NAV_END = "ml-auto flex min-w-0 flex-1 items-stretch justify-end gap-1 pl-3 sm:gap-1.5 lg:pl-6";

/**
 * How much the band gives up to fit its tabs, one step at a time: nothing; the search field, which becomes the search
 * page's tab, and the names of the compact tabs beside it (Search, Settings); the sections' icons, as between the md
 * and lg breakpoints; or the sections' names instead, leaving icons. Which tabs show depends on the server (relay, nodes), so the band
 * measures rather than guessing from the screen's width.
 */
export type BandFit = "full" | "search" | "names" | "icons";
const FITS: readonly BandFit[] = ["full", "search", "names", "icons"];

const BandFitContext = createContext<BandFit>("full");

/**
 * The band's tabs overflow their room, or run under the controls at the right (`data-band-end`), whose content
 * spills leftwards over the tabs once the field is at its least width.
 */
export function bandCrowded(nav: HTMLElement): boolean {
	if (nav.scrollWidth > nav.clientWidth + 1) return true;
	const end = nav.querySelector<HTMLElement>(":scope > [data-band-end]");
	if (!end) return false;
	const tabs = [...nav.children].filter((child) => child !== end && child.getClientRects().length > 0);
	const first = [...end.children].find((child) => child.getClientRects().length > 0);
	const last = tabs.at(-1);
	if (!last || !first) return false;
	return last.getBoundingClientRect().right > first.getBoundingClientRect().left;
}

/**
 * The band's navigation, fitted to its width: on every resize and every tab that appears or goes it starts from
 * `full` and gives up one step at a time, before the browser paints, until the tabs fit. Past `icons` it scrolls.
 */
export function BandNav({ label, children }: { label: string; children: ReactNode }) {
	const ref = useRef<HTMLElement>(null);
	const [fit, setFit] = useState<BandFit>("full");
	const [round, setRound] = useState(0);
	const fitRef = useRef<BandFit>(fit);

	useLayoutEffect(() => {
		fitRef.current = fit;
		const nav = ref.current;
		if (!nav) return;
		const next = FITS[FITS.indexOf(fit) + 1];
		if (next && bandCrowded(nav)) setFit(next);
	}, [fit, round]);

	useLayoutEffect(() => {
		const nav = ref.current;
		if (!nav || typeof ResizeObserver === "undefined") return;
		const again = () => {
			if (fitRef.current === "full" && !bandCrowded(nav)) return;
			setFit("full");
			setRound((value) => value + 1);
		};
		// Track observed element widths so re-observing unchanged tabs after childList mutations does not
		// fire a redundant fit pass, and skip work while already at `full` and uncrowded.
		const widths = new WeakMap<Element, number>();
		let observed: Element[] = [];
		const resize = new ResizeObserver((entries) => {
			let changed = false;
			for (const entry of entries) {
				const width = Math.round(entry.contentRect.width);
				if (widths.get(entry.target) !== width) {
					widths.set(entry.target, width);
					changed = true;
				}
			}
			if (changed) again();
		});
		// Tabs that appear once the server's health or relay answers; direct childList observation only
		// (never `subtree: true`, which would trigger on search input edits or dropdown portals).
		const mutation = new MutationObserver(() => {
			if (syncObserved()) again();
		});
		const syncObserved = (): boolean => {
			const end = nav.querySelector<HTMLElement>(":scope > [data-band-end]");
			const next: Element[] = [nav, ...nav.children, ...(end ? [...end.children] : [])];
			const same = next.length === observed.length && next.every((element, index) => element === observed[index]);
			if (same) return false;
			observed = next;
			resize.disconnect();
			for (const element of next) resize.observe(element);
			mutation.disconnect();
			mutation.observe(nav, { childList: true });
			if (end) mutation.observe(end, { childList: true });
			return true;
		};
		syncObserved();
		return () => {
			resize.disconnect();
			mutation.disconnect();
		};
	}, []);

	return (
		<BandFitContext.Provider value={fit}>
			<nav ref={ref} className={BAND_NAV} aria-label={label} data-band-fit={fit}>
				{children}
			</nav>
		</BandFitContext.Provider>
	);
}

export function Layout({ children }: { children?: ReactNode }) {
	const desktop = useDesktop();
	const { theme, toggle } = useTheme();
	const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
	const [signingOut, setSigningOut] = useState(false);
	const signingOutValue = useMemo(() => ({ signingOut, setSigningOut }), [signingOut]);
	const { pathname } = useLocation();
	const searchRef = useRef<HTMLInputElement>(null);
	// Keeps the band's badge and the session page's Online badge fresh; Active sessions and Chatrooms poll faster themselves.
	const onRelayPage = pathname === "/active" || pathname === "/chatrooms" || pathname.startsWith("/chatrooms/");
	useOnlineSessions(signingOut || onRelayPage ? false : RELAY_BADGE_POLL_MS);
	useBandSearchShortcut("/search", searchRef);
	const home = desktop.bridge ? "/sessions" : "/";

	return (
		<SigningOutContext.Provider value={signingOutValue}>
			<div className="flex h-full flex-col bg-page text-ink">
				<SignBand
					home={home}
					controls={
						<>
							<ThemeToggle theme={theme} onToggle={toggle} />
							{!desktop.bridge && <GuestViewLink />}
							<SignOutButton />
						</>
					}
				>
					<BandNav label="Main">
						<NavItem to={home} icon="sessions" end within={["/s/", "/sessions"]}>
							Sessions
						</NavItem>
						<NavItem to="/runs" icon="herder" end within={["/runs/"]}>
							Herder runs
						</NavItem>
						<ActiveSessionsItem />
						<WorkspaceItem />
						<NavItem to="/statistics" icon="statistics">
							Statistics
						</NavItem>
						<MoreMenu />
						<div className={BAND_NAV_END} data-band-end="">
							<BandSearch path="/search" label="Search every session" inputRef={searchRef} />
						</div>
					</BandNav>
				</SignBand>
				<DesktopUpdateBanner />
				<main ref={setScrollRoot} className="relative min-h-0 min-w-0 flex-1 overflow-y-auto" data-scroll-root="">
					<ScrollRootContext.Provider value={scrollRoot}>{children ?? <Outlet />}</ScrollRootContext.Provider>
				</main>
				{/* The colophon: a quiet cool-slate footer line with documentation and the server's build version. */}
				<footer className="flex h-6 shrink-0 items-center justify-end border-t border-line bg-sidebar/50 px-4 text-subtle">
					<Link to="/docs" className="mr-auto text-meta text-muted hover:text-ink hover:underline">Documentation</Link>
					<ServerVersion />
				</footer>
			</div>
		</SigningOutContext.Provider>
	);
}
