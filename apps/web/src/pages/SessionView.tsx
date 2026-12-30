import { useQuery } from "@tanstack/react-query";
import { Suspense, useCallback, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { Icon } from "../components/icons";
import { MessageDialog } from "../components/MessageDialog";
import { PikaLink as Link } from "../components/PikaLink";
import { Badge, Button, Callout, Checkbox, cn, ErrorState, Pressable, Skeleton, SkeletonLines } from "../components/ui";
import { ContextButton, ContextDrawerProvider } from "../context/ContextDrawer";
import { ApiError, useApi } from "../lib/api";
import { isCloudDevice } from "../lib/devices";
import { latePart } from "../lib/onDemand";
import { useOnlineSessions } from "../lib/relay";
import { readLocal, writeLocal } from "../lib/storage";
import type { OnlineSession, SessionTrace } from "../lib/types";
import { ViewStateProvider } from "../lib/viewState";
import { type SessionSlots, SessionSlotsContext, SessionViewContext } from "../session/context";
import { isLive, useLiveUpdates } from "../session/live";
import { CloudRuntimeBadge, HiddenBadge, SessionManageActions } from "../session/manage";
import { InlineAgentChild, sessionContextFor } from "../session/subagents";
import { TurnList } from "../session/TurnList";
import type { OverviewItem } from "../trace/axis";
import { useTrace } from "../trace/data";
import { Breadcrumb, KpiStrip, SessionChips, type SessionViewMode, ViewSwitch } from "../trace/Header";
import { AgentTreeSkeleton } from "../tree/Skeleton";
import { NotFoundPage } from "./NotFound";

export const VIEW_STORAGE_KEY = "pika-session-view";
const HIDDEN_STORAGE_KEY = "pika-show-hidden";

/** The session page's two layouts: the full-width trajectory and agent tree, and the transcript's reading column. */
export const TRAJECTORY_COLUMN = "w-full px-6";
export const TRANSCRIPT_COLUMN = "mx-auto w-full max-w-[1100px] px-8";

function parseView(value: string | null): SessionViewMode | undefined {
	return value === "trajectory" || value === "transcript" || value === "agents" ? value : undefined;
}

function HeaderSkeleton() {
	return (
		<div aria-busy="true" aria-label="Loading session">
			<Skeleton className="h-6 w-2/3" />
			<Skeleton className="mt-2.5 h-4 w-1/2" />
			<Skeleton className="mt-3 h-11 w-full" />
			<div className="mt-6">
				<SkeletonLines lines={4} />
			</div>
		</div>
	);
}

const slots: SessionSlots = { ModelCallExtra: ContextButton, AgentChild: InlineAgentChild };
const publicSlots: SessionSlots = { AgentChild: InlineAgentChild };

// The trajectory view and its canvas overview load on demand, in their own chunk.
const Trajectory = latePart(() => import("../trace/Trajectory").then((module) => module.Trajectory), { name: "The trajectory view" });
const Overview = latePart(() => import("../trace/Overview").then((module) => module.Overview), { name: "The timeline" });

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
		<div className={cn(framed ? TRANSCRIPT_COLUMN : TRAJECTORY_COLUMN, "mt-3")} data-transcript-overview="">
			<div
				className={cn(
					"min-h-[84px] pt-2 pb-1.5",
					framed ? "rounded-md border border-line bg-raised px-4" : "-mx-6 border-y border-line px-6",
				)}
			>
				<ErrorBoundary
					label="the transcript's timeline"
					resetKey={trace}
					fallback={() => (
						<div className="flex h-[64px] items-center justify-center text-meta text-muted" data-overview-error="">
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
const AgentTree = latePart(() => import("../tree/AgentTree").then((module) => module.AgentTree), { name: "The agent tree" });

/** What a crashed trajectory shows: the transcript reads the same session without it. */
function TrajectoryError({ id, reset }: { id: string; reset: () => void }) {
	return (
		<div className="px-6 pt-6" data-trajectory-error="">
			<Callout title="The trajectory view could not be shown">
				<div className="text-ui">
					Something in this session’s records could not be drawn. The transcript shows the same session.
					<div className="mt-2 flex items-center gap-3">
						<Link to={`/s/${encodeURIComponent(id)}?view=transcript`} className="text-accent hover:underline" data-open-transcript="">
							Open the transcript
						</Link>
						<Pressable type="button" onClick={reset} className="text-muted hover:text-ink">
							Try again
						</Pressable>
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
				<div className="text-ui">
					Something in this family’s records could not be drawn. The Subagents tile still lists the direct children.
					<div className="mt-2">
						<Pressable type="button" onClick={reset} className="text-muted hover:text-ink">
							Try again
						</Pressable>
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

function SessionPage({ id }: { id: string }) {
	const api = useApi();
	const [params, setParams] = useSearchParams();
	const [showHidden, setShowHiddenState] = useState(() => readLocal(HIDDEN_STORAGE_KEY) === "1");
	const setShowHidden = (value: boolean) => {
		setShowHiddenState(value);
		writeLocal(HIDDEN_STORAGE_KEY, value ? "1" : "0");
	};
	const session = useQuery({ queryKey: ["session", id], queryFn: () => api.session(id) });
	useLiveUpdates(id, session.data);
	// The layout keeps the online sessions fresh.
	const relay = useOnlineSessions(false);
	const online = relay.availability === "on" ? relay.sessions.data?.items.find((item) => item.id === id) : undefined;
	// A snapshot, so the composer stays open if the session goes offline meanwhile.
	const [messaging, setMessaging] = useState<OnlineSession | null>(null);

	const view: SessionViewMode = parseView(params.get("view")) ?? parseView(readLocal(VIEW_STORAGE_KEY)) ?? "trajectory";
	const setView = (next: SessionViewMode) => {
		writeLocal(VIEW_STORAGE_KEY, next);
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
	// Only a session with a parent or children has a family to show; the others fall back to the trajectory.
	const family = Boolean(session.data && (session.data.parentSessionId || session.data.childCount > 0 || session.data.children.length > 0));
	const shown: SessionViewMode = view === "agents" && !family ? "trajectory" : view;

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
			const seq =
				item.record?.seq ??
				(item.turnIndex !== undefined ? trace.data?.turns.find((turn) => turn.index === item.turnIndex)?.startSeq : undefined);
			if (seq !== undefined) focusOn(seq);
		},
		[trace.data, focusOn],
	);

	const context = useMemo(() => sessionContextFor(id, session.data, { showHidden }), [id, session.data, showHidden]);

	if (session.error instanceof ApiError && session.error.status === 404) return <NotFoundPage what="session" />;

	const live = session.data ? isLive(session.data.lastAt) : false;
	const header = session.data && (
		<header className={cn(TRAJECTORY_COLUMN, "pt-3")} data-session-header="">
			<div className="flex items-start gap-4 max-md:flex-col">
				<div className="min-w-0 flex-1">
					<div className="flex min-w-0 items-start gap-2.5">
						<h1
							className="line-clamp-2 text-title font-semibold text-balance break-words max-xl:text-heading"
							title={session.data.title || "Untitled session"}
						>
							{session.data.title || "Untitled session"}
						</h1>
						{(live || online || session.data.hidden || isCloudDevice(session.data.device)) && (
							<span className="mt-[3px] inline-flex shrink-0 gap-1.5 text-meta" data-title-badges="">
								<CloudRuntimeBadge session={session.data} />
								{live && (
									<span data-live="">
										<Badge variant="green">
											<span aria-hidden="true" className="running-dot size-1.5 rounded-full bg-green-glyph" />
											live
										</Badge>
									</span>
								)}
								{online && (
									<span data-online="" title="Connected to pika relay right now">
										<Badge variant="green">Online</Badge>
									</span>
								)}
								<HiddenBadge session={session.data} />
							</span>
						)}
					</div>
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-1.5">
					{shown === "transcript" && (
						<span className="inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-ui text-muted hover:bg-hover hover:text-ink">
							<Checkbox checked={showHidden} onCheckedChange={setShowHidden} aria-label="Show hidden entries" />
							<Icon name="eye" size={14} />
							<Pressable type="button" onClick={() => setShowHidden(!showHidden)} className="cursor-pointer">
								Show hidden entries
							</Pressable>
						</span>
					)}
					{online && (
						<Button type="button" variant="default" onClick={() => setMessaging(online)} aria-label="Message this session">
							<Icon name="message" size={14} />
							Message
						</Button>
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
				<div className={cn(TRAJECTORY_COLUMN, "pt-5")}>
					<Breadcrumb />
					<div className="mt-2.5">
						<HeaderSkeleton />
					</div>
				</div>
			) : session.isError ? (
				<div className={cn(TRANSCRIPT_COLUMN, "pt-5")}>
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
							<ErrorBoundary
								label="the trajectory view"
								resetKey={trace.data}
								fallback={({ reset }) => <TrajectoryError id={id} reset={reset} />}
							>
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
					<div className={cn(TRANSCRIPT_COLUMN, "mt-4")} data-transcript-body="">
						<TurnList key={id} sessionId={id} showHidden={showHidden} focusSeq={focusSeq} onFocusHandled={clearFocus} />
					</div>
				</div>
			)}
			{messaging && <MessageDialog session={messaging} onClose={() => setMessaging(null)} />}
		</SessionViewContext.Provider>
	);
}
