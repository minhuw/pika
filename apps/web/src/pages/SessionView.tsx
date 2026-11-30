import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useMemo, useState, type ReactNode } from "react";
import { useParams, useSearchParams } from "react-router";
import { PikaLink as Link } from "../components/PikaLink";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { Icon } from "../components/icons";
import { MessageDialog } from "../components/MessageDialog";
import { BUTTON, Callout, cx, ErrorState, Pill, Skeleton, SkeletonLines } from "../components/ui";
import { ContextButton, ContextDrawerProvider } from "../context/ContextDrawer";
import { ApiError, useApi } from "../lib/api";
import { storageKey } from "../lib/storage";
import { useOnlineSessions } from "../lib/relay";
import type { OnlineSession, SessionTrace } from "../lib/types";
import { ViewStateProvider } from "../lib/viewState";
import { SessionSlotsContext, SessionViewContext, type SessionSlots } from "../session/context";
import { isLive, useLiveUpdates } from "../session/live";
import { HiddenBadge, SessionManageActions } from "../session/manage";
import { InlineAgentChild, sessionContextFor } from "../session/subagents";
import { TurnList } from "../session/TurnList";
import type { OverviewItem } from "../trace/axis";
import { useTrace } from "../trace/data";
import { Breadcrumb, KpiStrip, SessionChips, ViewSwitch, type SessionViewMode } from "../trace/Header";
import { AgentTreeSkeleton } from "../tree/Skeleton";
import { NotFoundPage } from "./NotFound";

export const VIEW_STORAGE_KEY = "pika-session-view";
const HIDDEN_STORAGE_KEY = "pika-show-hidden";

/** The session page's two layouts: the full-width trajectory and agent tree, and the transcript's reading column. */
export const TRAJECTORY_COLUMN = "w-full px-6";
export const TRANSCRIPT_COLUMN = "mx-auto w-full max-w-[1100px] px-8";

function readStored(key: string): string | null {
	try {
		return localStorage.getItem(storageKey(key));
	} catch {
		return null;
	}
}

function store(key: string, value: string) {
	try {
		localStorage.setItem(storageKey(key), value);
	} catch {
		// Not remembered without storage.
	}
}

function parseView(value: string | null): SessionViewMode | undefined {
	return value === "trajectory" || value === "transcript" || value === "agents" ? value : undefined;
}

function HeaderSkeleton() {
	return (
		<div aria-busy="true" aria-label="Loading session">
			<Skeleton className="h-6 w-2/3" />
			<Skeleton className="mt-2.5 h-4 w-1/2" />
			<Skeleton className="mt-3 h-[44px] w-full" />
			<div className="mt-6">
				<SkeletonLines lines={4} />
			</div>
		</div>
	);
}

const slots: SessionSlots = { ModelCallExtra: ContextButton, AgentChild: InlineAgentChild };
const publicSlots: SessionSlots = { AgentChild: InlineAgentChild };

// The trajectory view and its canvas overview load on demand, in their own chunk.
const Trajectory = lazy(() => import("../trace/Trajectory").then((module) => ({ default: module.Trajectory })));
const Overview = lazy(() => import("../trace/Overview").then((module) => ({ default: module.Overview })));

/** The session's timeline above the transcript (aligned to its reading frame) and the agent tree. */
function SessionTimeline({
	trace,
	onSelect,
	framed = false,
}: {
	trace: SessionTrace;
	onSelect: (item: OverviewItem) => void;
	framed?: boolean;
}) {
	return (
		<div className={cx(framed ? TRANSCRIPT_COLUMN : TRAJECTORY_COLUMN, "mt-3")} data-transcript-overview="">
			<div className={cx("min-h-[84px] pt-2 pb-1.5", framed ? "rounded-md border border-line bg-raised px-4" : "-mx-6 border-y border-line px-6")}>
				<ErrorBoundary
					label="the transcript's timeline"
					resetKey={trace}
					fallback={() => (
						<div className="flex h-[64px] items-center justify-center text-[12.5px] text-muted" data-overview-error="">
							The timeline could not be drawn.
						</div>
					)}
				>
					<Suspense fallback={null}>
						<Overview trace={trace} onSelect={onSelect} />
					</Suspense>
				</ErrorBoundary>
			</div>
		</div>
	);
}
const AgentTree = lazy(() => import("../tree/AgentTree").then((module) => ({ default: module.AgentTree })));

/** What a crashed trajectory shows: the transcript reads the same session without it. */
function TrajectoryError({ id, reset }: { id: string; reset: () => void }) {
	return (
		<div className="px-6 pt-6" data-trajectory-error="">
			<Callout title="The trajectory view could not be shown">
				<div className="text-[13px]">
					Something in this session’s records could not be drawn. The transcript shows the same session.
					<div className="mt-2 flex items-center gap-3">
						<Link to={`/s/${encodeURIComponent(id)}?view=transcript`} className="text-accent hover:underline" data-open-transcript="">
							Open the transcript
						</Link>
						<button type="button" onClick={reset} className="text-muted hover:text-ink">
							Try again
						</button>
					</div>
				</div>
			</Callout>
		</div>
	);
}

/** What a crashed agent tree shows. */
function AgentTreeError({ reset }: { reset: () => void }) {
	return (
		<div className="px-6 pt-6" data-agent-tree-error="">
			<Callout title="The agent tree could not be shown">
				<div className="text-[13px]">
					Something in this family’s records could not be drawn. The Subagents tile still lists the direct children.
					<div className="mt-2">
						<button type="button" onClick={reset} className="text-muted hover:text-ink">
							Try again
						</button>
					</div>
				</div>
			</Callout>
		</div>
	);
}

function TrajectorySkeleton() {
	return (
		<div className="space-y-3 px-6 pt-3" aria-busy="true" aria-label="Loading the trajectory">
			<Skeleton className="h-[96px] w-full" />
			<SkeletonLines lines={6} />
		</div>
	);
}

export function SessionViewPage() {
	const api = useApi();
	const { id = "" } = useParams();
	return (
		<ViewStateProvider key={id}>
			<ContextDrawerProvider>
				<SessionSlotsContext.Provider value={api.publicView ? publicSlots : slots}>
					<SessionPage id={id} />
				</SessionSlotsContext.Provider>
			</ContextDrawerProvider>
		</ViewStateProvider>
	);
}

function ActionButton({ children, ...props }: { children: ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
	return (
		<button type="button" {...props} className={BUTTON.primary}>
			{children}
		</button>
	);
}

function SessionPage({ id }: { id: string }) {
	const api = useApi();
	const [params, setParams] = useSearchParams();
	const [showHidden, setShowHiddenState] = useState(() => readStored(HIDDEN_STORAGE_KEY) === "1");
	const setShowHidden = (value: boolean) => {
		setShowHiddenState(value);
		store(HIDDEN_STORAGE_KEY, value ? "1" : "0");
	};
	const session = useQuery({ queryKey: ["session", id], queryFn: () => api.session(id) });
	useLiveUpdates(id, session.data);
	// The layout keeps the online sessions fresh.
	const relay = useOnlineSessions(false);
	const online = relay.availability === "on" ? relay.sessions.data?.items.find((item) => item.id === id) : undefined;
	// A snapshot, so the composer stays open if the session goes offline meanwhile.
	const [messaging, setMessaging] = useState<OnlineSession | null>(null);

	const view: SessionViewMode = parseView(params.get("view")) ?? parseView(readStored(VIEW_STORAGE_KEY)) ?? "trajectory";
	const setView = (next: SessionViewMode) => {
		store(VIEW_STORAGE_KEY, next);
		setParams(
			(current) => {
				const updated = new URLSearchParams(current);
				updated.set("view", next);
				return updated;
			},
			{ replace: true },
		);
	};

	const trace = useTrace(id, Boolean(session.data));
	const traceMissing = trace.error instanceof ApiError && trace.error.status === 404;
	// Only a session with a parent or children has a family to show; the others fall back to the trajectory.
	const family = Boolean(session.data && (session.data.parentSessionId || session.data.childCount > 0 || session.data.children.length > 0));
	const wanted: SessionViewMode = view === "agents" && !family ? "trajectory" : view;
	const shown: SessionViewMode = wanted === "trajectory" && traceMissing ? "transcript" : wanted;

	const seqParam = params.get("seq");
	const focusSeq = seqParam !== null && /^\d+$/.test(seqParam) ? Number(seqParam) : undefined;
	const clearFocus = useCallback(() => {
		setParams(
			(current) => {
				const next = new URLSearchParams(current);
				next.delete("seq");
				return next;
			},
			{ replace: true },
		);
	}, [setParams]);
	const focusOn = useCallback(
		(seq: number) =>
			setParams(
				(current) => {
					const next = new URLSearchParams(current);
					next.set("seq", String(seq));
					return next;
				},
				{ replace: true },
			),
		[setParams],
	);
	const selectOverview = useCallback(
		(item: OverviewItem) => {
			const seq = item.record?.seq ?? (item.turnIndex !== undefined ? trace.data?.turns.find((turn) => turn.index === item.turnIndex)?.startSeq : undefined);
			if (seq !== undefined) focusOn(seq);
		},
		[trace.data, focusOn],
	);

	const context = useMemo(() => sessionContextFor(id, session.data, { showHidden }), [id, session.data, showHidden]);

	if (session.error instanceof ApiError && session.error.status === 404) return <NotFoundPage what="session" />;

	const live = session.data ? isLive(session.data.lastAt) : false;
	const header = session.data && (
		<header className={cx(TRAJECTORY_COLUMN, "pt-3")} data-session-header="">
			<div className="flex items-start gap-4 max-md:flex-col">
				<div className="min-w-0 flex-1">
					<div className="flex min-w-0 items-start gap-2.5">
						<h1
							className="line-clamp-2 text-[22px] leading-[1.2] font-semibold tracking-[-0.02em] text-balance break-words max-sm:text-[19px]"
							title={session.data.title || "Untitled session"}
						>
							{session.data.title || "Untitled session"}
						</h1>
						{(live || online || session.data.hidden) && (
							<span className="mt-[3px] inline-flex shrink-0 gap-1.5 text-[12px] leading-5" data-title-badges="">
								{live && (
									<span data-live="">
										<Pill tone="green">
											<span aria-hidden="true" className="running-dot size-1.5 rounded-full bg-green-glyph" />
											live
										</Pill>
									</span>
								)}
								{online && (
									<span data-online="" title="Connected to pika relay right now">
										<Pill tone="green">Online</Pill>
									</span>
								)}
								<HiddenBadge session={session.data} />
							</span>
						)}
					</div>
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-1.5">
					{shown === "transcript" && (
						<label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-sm px-2 text-[13px] text-muted hover:bg-hover hover:text-ink">
							<input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} className="accent-accent" />
							<Icon name="eye" size={13} />
							Show hidden entries
						</label>
					)}
					{online && (
						<ActionButton onClick={() => setMessaging(online)} aria-label="Message this session">
							<Icon name="message" size={13} />
							Message
						</ActionButton>
					)}
					<SessionManageActions session={session.data} exportUrl={!api.publicView ? api.exportUrl(id) : undefined} />
					<div className="ml-0.5">
						<ViewSwitch view={shown} onChange={setView} agents={family} />
					</div>
				</div>
			</div>
			{/* Breadcrumb + metadata chips on one compact row beneath the title, followed by the ~44px telemetry bar. */}
			<SessionChips session={session.data} />
			<KpiStrip session={session.data} trace={trace.data} onOpenTree={family ? () => setView("agents") : undefined} />
		</header>
	);

	return (
		<SessionViewContext.Provider value={context}>
			{session.isPending ? (
				<div className={cx(TRAJECTORY_COLUMN, "pt-5")}>
					<Breadcrumb />
					<div className="mt-2.5">
						<HeaderSkeleton />
					</div>
				</div>
			) : session.isError ? (
				<div className={cx(TRANSCRIPT_COLUMN, "pt-5")}>
					<Breadcrumb />
					{session.error instanceof ApiError && session.error.status === 401 ? (
						<Callout tone="yellow" title="Sign in required">
							This server needs a password.
						</Callout>
					) : (
						<ErrorState error={session.error} onRetry={() => void session.refetch()} />
					)}
				</div>
			) : shown === "trajectory" ? (
				<div className="flex h-full min-h-[660px] flex-col" data-session-page="trajectory">
					{header}
					<div className="flex min-h-0 flex-1 flex-col">
						{trace.data ? (
							<ErrorBoundary label="the trajectory view" resetKey={trace.data} fallback={({ reset }) => <TrajectoryError id={id} reset={reset} />}>
								<Suspense fallback={<TrajectorySkeleton />}>
									<Trajectory key={id} sessionId={id} trace={trace.data} live={live} focusSeq={focusSeq} onFocusHandled={clearFocus} />
								</Suspense>
							</ErrorBoundary>
						) : trace.isError ? (
							<div className="px-6">
								<ErrorState error={trace.error} onRetry={() => void trace.refetch()} />
							</div>
						) : (
							<TrajectorySkeleton />
						)}
					</div>
				</div>
			) : shown === "agents" ? (
				<div className="pb-32" data-session-page="agents">
					{header}
					{trace.data && trace.data.records.length > 0 && <SessionTimeline trace={trace.data} onSelect={selectOverview} />}
					<div className="mt-2 border-t border-line">
						<ErrorBoundary label="the agent tree" resetKey={id} fallback={({ reset }) => <AgentTreeError reset={reset} />}>
							<Suspense fallback={<AgentTreeSkeleton />}>
								<AgentTree key={id} sessionId={id} />
							</Suspense>
						</ErrorBoundary>
					</div>
				</div>
			) : (
				<div className="pb-32" data-session-page="transcript">
					{header}
					{trace.data && trace.data.records.length > 0 && <SessionTimeline trace={trace.data} onSelect={selectOverview} framed />}
					<div className={cx(TRANSCRIPT_COLUMN, "mt-4")} data-transcript-body="">
						{traceMissing && wanted === "trajectory" && (
							<div className="mb-4">
								<Callout title="Transcript only">
									<div className="text-[13px]">This server does not serve session traces yet, so the trajectory view is unavailable.</div>
								</Callout>
							</div>
						)}
						<TurnList key={id} sessionId={id} showHidden={showHidden} focusSeq={focusSeq} onFocusHandled={clearFocus} />
					</div>
					{messaging && <MessageDialog session={messaging} onClose={() => setMessaging(null)} />}
				</div>
			)}
			{shown !== "transcript" && messaging && <MessageDialog session={messaging} onClose={() => setMessaging(null)} />}
		</SessionViewContext.Provider>
	);
}
