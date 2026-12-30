import { useInfiniteQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import { Link, useParams } from "react-router";
import { Icon, PikaLogo } from "../components/icons";
import { Markdown } from "../components/Markdown";
import {
	Badge,
	Button,
	cn,
	Disclosure,
	EmptyState,
	ErrorState,
	Page,
	PageTitle,
	Properties,
	type Property,
	Skeleton,
	SkeletonLines,
} from "../components/ui";
import { buildRunView, type CheckRun, type LaunchGroup, label, runStatusTone, type StepView, shortSha, verdictTone } from "../herder/run";
import { ApiError, useApi } from "../lib/api";
import { deviceLabel } from "../lib/devices";
import { formatDateTime, formatDuration, formatRelative, plural } from "../lib/format";
import type { RunDetail, RunSummary } from "../lib/types";
import { NotFoundPage } from "./NotFound";

const PAGE_SIZE = 50;

function runDuration(run: RunSummary): number | undefined {
	const ms = Date.parse(run.lastAt) - Date.parse(run.startedAt);
	return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** The runs list's columns: the name plate, the status, the steps, and the start. */
const RUN_COLUMNS = "grid grid-cols-[minmax(0,1fr)_96px] gap-x-4 md:grid-cols-[minmax(0,1fr)_minmax(140px,auto)_64px_104px]";
const WIDE = "max-md:hidden";
const LINK = "text-accent underline decoration-accent/35 underline-offset-[3px] hover:decoration-accent";

function RunRow({ run }: { run: RunSummary }) {
	return (
		<Link
			to={`/runs/${encodeURIComponent(run.runId)}`}
			className={cn(RUN_COLUMNS, "items-start border-b border-line px-1.5 py-2 text-ui transition-colors duration-100 hover:bg-hover")}
			data-run-row={run.runId}
		>
			<span className="flex min-w-0 flex-col">
				<span className="flex min-w-0 items-center gap-2">
					<span className="min-w-0 truncate text-ui font-medium">{run.title || run.runId}</span>
					<span className="mono shrink-0 text-meta text-muted">{run.runId}</span>
				</span>
				<span className="flex min-w-0 items-center gap-x-3 text-meta text-muted">
					<span className="min-w-0 truncate text-ink/80">{run.repo || "—"}</span>
					<span className="min-w-0 truncate">{deviceLabel(run)}</span>
				</span>
			</span>
			<span className={cn("flex min-w-0 flex-wrap items-center gap-1 pt-px", WIDE)}>
				<Badge variant={runStatusTone(run.status)}>{label(run.status)}</Badge>
				{run.verdict && <Badge variant={verdictTone(run.verdict)}>{label(run.verdict)}</Badge>}
			</span>
			<span className={cn("tnum text-right text-muted", WIDE)}>{plural(run.stepCount, "step")}</span>
			<span className="tnum truncate text-right text-muted" title={run.startedAt}>
				{formatRelative(run.startedAt)}
			</span>
		</Link>
	);
}

export function HerderRunsPage() {
	const api = useApi();
	const runs = useInfiniteQuery({
		queryKey: ["herder-runs"],
		queryFn: ({ pageParam }) => api.herderRuns(pageParam, PAGE_SIZE),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (last) => last.nextCursor ?? undefined,
	});
	const items = useMemo(() => runs.data?.pages.flatMap((page) => page.items) ?? [], [runs.data]);
	return (
		<Page className="pb-24">
			<PageTitle>Herder runs</PageTitle>
			<div
				className={cn(RUN_COLUMNS, "mt-5 h-7 items-end border-b border-line-strong px-1.5 pb-1.5 text-meta font-medium text-subtle")}
				aria-hidden="true"
			>
				<span>Run</span>
				<span className={WIDE}>Status</span>
				<span className={cn("text-right", WIDE)}>Steps</span>
				<span className="text-right">Started</span>
			</div>
			{runs.isPending ? (
				<div aria-busy="true" aria-label="Loading runs">
					{[0, 1, 2].map((i) => (
						<div key={i} className="border-b border-line px-1.5 py-2">
							<Skeleton className="h-4 w-1/2" />
							<Skeleton className="mt-1.5 h-3 w-1/4" />
						</div>
					))}
				</div>
			) : runs.isError && items.length === 0 ? (
				<ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
			) : items.length === 0 ? (
				<EmptyState title="No Herder runs" visual={<PikaLogo size={40} />}>
					Runs appear here once a device uploads a Herder journal.
				</EmptyState>
			) : (
				<div data-run-list="">
					{items.map((run) => (
						<RunRow key={run.runId} run={run} />
					))}
					{runs.hasNextPage && (
						<Button
							type="button"
							variant="secondary"
							disabled={runs.isFetchingNextPage}
							onClick={() => void runs.fetchNextPage()}
							className="mt-3"
						>
							{runs.isFetchingNextPage ? "Loading…" : "Load more"}
						</Button>
					)}
				</div>
			)}
		</Page>
	);
}

function H2({ children }: { children: ReactNode }) {
	return <h2 className="mt-9 mb-2 text-heading font-semibold">{children}</h2>;
}

function CheckPill({ check }: { check: CheckRun }) {
	return (
		<Badge variant={check.passed ? "green" : "red"} title={check.timedOut ? "timed out" : `exit ${check.exitCode ?? "?"}`}>
			<Icon name={check.passed ? "check" : "close"} size={14} className="shrink-0" />
			<span>{check.id}</span>
		</Badge>
	);
}

function CheckList({ checks }: { checks: CheckRun[] }) {
	return (
		<div>
			{checks.map((check, index) => (
				<div
					key={`${check.id}:${index}`}
					className="border-b border-line py-1 last:border-b-0"
					data-check={check.id}
					data-passed={check.passed}
				>
					<div className="flex min-h-6 flex-wrap items-center gap-2 text-ui">
						<CheckPill check={check} />
						<span className={check.passed ? "text-muted" : "text-red"}>
							{check.passed ? "pass" : check.timedOut ? "timed out" : `fail · exit ${check.exitCode ?? "?"}`}
						</span>
						{check.purpose && <span className="text-muted">{check.purpose}</span>}
						{check.key && <span className="mono text-meta text-muted">{check.key}</span>}
						{check.commit && <span className="mono text-meta text-muted">{shortSha(check.commit)}</span>}
						{check.durationMs !== undefined && <span className="tnum ml-auto text-muted">{formatDuration(check.durationMs)}</span>}
					</div>
					{check.tail && (
						<Disclosure className="mt-0.5 text-ui" label={<span className="text-muted">Tail</span>}>
							<pre className="code-block wrap" style={{ maxHeight: "20rem" }}>
								{check.tail}
							</pre>
						</Disclosure>
					)}
				</div>
			))}
		</div>
	);
}

function StepRow({ step }: { step: StepView }) {
	return (
		<div className="border-b border-line py-1.5 last:border-b-0" data-step={step.key}>
			<div className="flex min-w-0 flex-wrap items-center gap-2 text-ui">
				<Badge>{step.role}</Badge>
				<span className="min-w-0 flex-1 truncate font-medium">{step.label || step.task || step.id}</span>
				<Badge variant={runStatusTone(step.status)}>{label(step.status)}</Badge>
			</div>
			<div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-meta text-muted">
				{step.task && <span>{step.task}</span>}
				{step.phase && <span>{step.phase}</span>}
				<span className="mono">{step.id}</span>
				<span>{plural(step.attempts, "attempt")}</span>
				{step.durationMs !== undefined && <span className="tnum">{formatDuration(step.durationMs)}</span>}
				{step.commit && (
					<span className="mono" title={step.commit}>
						{shortSha(step.commit)}
					</span>
				)}
				{step.sessionId && (
					<Link to={`/s/${encodeURIComponent(step.sessionId)}`} className={cn("ml-auto", LINK)}>
						Session →
					</Link>
				)}
			</div>
			{step.error && <div className="mt-0.5 text-meta text-red">{step.error}</div>}
			{step.checks.length > 0 && (
				<div className="mt-1.5">
					<CheckList checks={step.checks} />
				</div>
			)}
		</div>
	);
}

function LaunchBlock({ group }: { group: LaunchGroup }) {
	const counts = [
		group.new !== undefined && `${group.new} new`,
		group.reused !== undefined && `${group.reused} reused`,
		group.changed !== undefined && `${group.changed} changed`,
	].filter(Boolean);
	return (
		<div className="mt-5 first:mt-0" data-launch={group.launch ?? "none"}>
			<div className="flex min-h-7 flex-wrap items-center gap-2 border-b border-line-strong pb-1.5 text-ui">
				<span className="font-medium">{group.launch === null ? "Other steps" : `Launch ${group.launch}`}</span>
				{group.status && <Badge variant={runStatusTone(group.status)}>{label(group.status)}</Badge>}
				{counts.length > 0 && <span className="tnum text-muted">{counts.join(" · ")}</span>}
				{group.at && <span className="tnum ml-auto text-muted">{formatDateTime(group.at)}</span>}
			</div>
			{group.error && <div className="mt-1 text-ui text-red">{group.error}</div>}
			<div>
				{group.steps.length ? (
					group.steps.map((step) => <StepRow key={step.key} step={step} />)
				) : (
					<div className="py-2 text-ui text-muted">No steps</div>
				)}
			</div>
		</div>
	);
}

function runProperties(detail: RunDetail, sessionId?: string): Property[] {
	const { run } = detail;
	const items: Property[] = [
		{ icon: "info", label: "Status", value: <Badge variant={runStatusTone(run.status)}>{label(run.status)}</Badge> },
		{
			icon: "sparkle",
			label: "Verdict",
			value: run.verdict ? <Badge variant={verdictTone(run.verdict)}>{label(run.verdict)}</Badge> : <span className="text-muted">—</span>,
		},
		{ icon: "folder", label: "Repo", value: run.repo || "—" },
		{ icon: "device", label: "Device", value: <Badge title={run.device}>{deviceLabel(run)}</Badge> },
		{
			icon: "calendar",
			label: "Started",
			value: (
				<span title={run.startedAt}>
					{formatDateTime(run.startedAt)} <span className="text-muted">· {formatRelative(run.startedAt)}</span>
				</span>
			),
		},
		{ icon: "clock", label: "Duration", value: formatDuration(runDuration(run)) },
		{ icon: "tag", label: "Run", value: <span className="mono">{run.runId}</span> },
	];
	if (sessionId) {
		items.push({
			icon: "parent",
			label: "Orchestrator",
			value: (
				<Link to={`/s/${encodeURIComponent(sessionId)}`} className={LINK}>
					Orchestrating session
				</Link>
			),
		});
	}
	return items;
}

export function HerderRunPage() {
	const { id = "" } = useParams();
	const api = useApi();
	const run = useInfiniteQuery({
		queryKey: ["herder-run", id],
		queryFn: ({ pageParam }) => api.herderRun(id, pageParam !== undefined ? { from: pageParam } : undefined),
		initialPageParam: undefined as number | undefined,
		getNextPageParam: (last) => (last.truncated && last.nextFrom !== undefined ? last.nextFrom : undefined),
	});
	const mergedDetail = useMemo<RunDetail | undefined>(() => {
		const pages = run.data?.pages;
		if (!pages || pages.length === 0) return undefined;
		const first = pages[0]!;
		const last = pages[pages.length - 1]!;
		if (pages.length === 1) return first;
		const seen = new Set<number>();
		const events: RunDetail["events"] = [];
		for (const page of pages) {
			for (const ev of page.events) {
				if (seen.has(ev.seq)) continue;
				seen.add(ev.seq);
				events.push(ev);
			}
		}
		events.sort((a, b) => a.seq - b.seq);
		return {
			...first,
			events,
			totalEvents: last.totalEvents ?? first.totalEvents,
			nextFrom: last.nextFrom,
			truncated: last.truncated,
		};
	}, [run.data]);
	const view = useMemo(() => (mergedDetail ? buildRunView(mergedDetail) : undefined), [mergedDetail]);

	if (run.error instanceof ApiError && run.error.status === 404) return <NotFoundPage what="run" />;
	return (
		<Page className="pb-32">
			<nav className="mb-6 flex items-center gap-1.5 text-ui text-muted" aria-label="Breadcrumb">
				<Link to="/runs" className={cn("px-1", LINK)}>
					Herder runs
				</Link>
				{mergedDetail?.run.repo && (
					<>
						<span>/</span>
						<span className="px-1">{mergedDetail.run.repo}</span>
					</>
				)}
			</nav>
			{run.isPending ? (
				<SkeletonLines lines={6} />
			) : run.isError && !mergedDetail ? (
				<ErrorState error={run.error} onRetry={() => void run.refetch()} />
			) : (
				mergedDetail &&
				view && (
					<>
						<PageTitle>{mergedDetail.run.title || mergedDetail.run.runId}</PageTitle>
						<Properties items={runProperties(mergedDetail, view.sessionId)} />
						<div className="space-y-1 border-y border-line py-2">
							<Disclosure label={<span className="font-medium">Goal</span>}>
								{mergedDetail.goal ? (
									<Markdown text={mergedDetail.goal} className="pb-3" />
								) : (
									<div className="pb-2 text-ui text-muted">No goal uploaded</div>
								)}
							</Disclosure>
							<Disclosure label={<span className="font-medium">Plan</span>}>
								{mergedDetail.plan ? (
									<Markdown text={mergedDetail.plan} className="pb-3" />
								) : (
									<div className="pb-2 text-ui text-muted">No plan uploaded</div>
								)}
							</Disclosure>
						</div>
						{mergedDetail.truncated && (
							<div
								role="status"
								data-herder-truncated=""
								className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line bg-soft px-3 py-2 text-ui text-muted"
							>
								<span>
									Showing {mergedDetail.events.length}
									{mergedDetail.totalEvents !== undefined ? ` of ${mergedDetail.totalEvents}` : ""} journal events; later events are
									truncated to fit the response budget.
								</span>
								{run.hasNextPage && (
									<Button
										type="button"
										variant="secondary"
										disabled={run.isFetchingNextPage}
										onClick={() => void run.fetchNextPage()}
										data-herder-load-more=""
									>
										{run.isFetchingNextPage ? "Loading…" : "Load more events"}
									</Button>
								)}
							</div>
						)}

						<H2>Timeline</H2>
						{view.launches.length ? (
							view.launches.map((group) => <LaunchBlock key={group.launch ?? "none"} group={group} />)
						) : (
							<div className="text-ui text-muted">No launches yet</div>
						)}

						{view.checkRuns.length > 0 && (
							<section data-section="checks">
								<H2>Checks</H2>
								<CheckList checks={view.checkRuns} />
							</section>
						)}

						{view.integrations.length > 0 && (
							<section data-section="integrations">
								<H2>Integrations</H2>
								{view.integrations.map((item, index) => (
									<div key={index} className="border-b border-line py-1.5 last:border-b-0" data-integration={item.key}>
										<div className="flex flex-wrap items-center gap-2 text-ui">
											<Badge variant={item.ok ? "green" : "red"}>{item.ok ? "integrated" : label(item.reason ?? "failed")}</Badge>
											<span className="min-w-0 flex-1 truncate font-medium">{item.message ?? item.key}</span>
											{item.head && <span className="mono text-meta text-muted">{shortSha(item.head)}</span>}
										</div>
										<div className="mt-0.5 flex flex-wrap gap-x-3 text-meta text-muted">
											<span className="mono">{item.key}</span>
											{item.task && <span>{item.task}</span>}
											<span className="tnum">{formatDateTime(item.at)}</span>
										</div>
										{item.conflicts.length > 0 && <div className="mt-1 text-ui text-red">Conflicts: {item.conflicts.join(", ")}</div>}
										{item.error && <div className="mt-1 text-ui text-red">{item.error}</div>}
										{item.checks.length > 0 && (
											<div className="mt-1.5 flex flex-wrap gap-1.5">
												{item.checks.map((check, i) => (
													<CheckPill key={i} check={check} />
												))}
											</div>
										)}
									</div>
								))}
							</section>
						)}

						{view.verification && (
							<section data-section="verification">
								<H2>Verification</H2>
								<div className="flex flex-wrap items-center gap-2">
									<Badge variant={verdictTone(view.verification.verdict)}>{label(view.verification.verdict)}</Badge>
									{view.verification.head && <span className="mono text-meta text-muted">{shortSha(view.verification.head)}</span>}
									<span className="tnum text-ui text-muted">{formatDateTime(view.verification.at)}</span>
								</div>
								{view.verification.criteria.length > 0 && (
									<div className="mt-3 border-t border-line-strong">
										{view.verification.criteria.map((criterion) => (
											<div
												key={criterion.id}
												className="flex gap-3 border-b border-line py-1.5 text-ui last:border-b-0"
												data-criterion={criterion.id}
											>
												<span className="mono w-16 shrink-0 pt-px text-meta">{criterion.id}</span>
												<div className="min-w-0 flex-1">
													<Badge variant={verdictTone(criterion.status)}>{label(criterion.status)}</Badge>
													{criterion.evidence && <div className="mt-0.5 text-muted">{criterion.evidence}</div>}
												</div>
											</div>
										))}
									</div>
								)}
								{view.verification.gaps.length > 0 && (
									<div className="mt-3 text-ui">
										{view.verification.gaps.map((gap, index) => (
											<div key={index} className="border-b border-line py-1.5 last:border-b-0">
												<Badge variant="yellow">{gap.kind}</Badge> {gap.criteria.join(", ")} <span className="text-muted">{gap.text}</span>
											</div>
										))}
									</div>
								)}
								{view.verification.checks.length > 0 && (
									<div className="mt-3">
										<CheckList checks={view.verification.checks} />
									</div>
								)}
							</section>
						)}

						{view.decisions.length > 0 && (
							<section data-section="decisions">
								<H2>Decisions</H2>
								{view.decisions.map((decision, index) => (
									<div key={index} className="border-b border-line py-1.5 text-ui last:border-b-0">
										<div className="font-medium">{decision.question}</div>
										<div className="text-muted">{decision.answer}</div>
									</div>
								))}
							</section>
						)}

						{view.delivery && (
							<section data-section="delivery">
								<H2>Delivery</H2>
								<div className="flex flex-wrap items-center gap-2 text-ui">
									<Badge variant={view.delivery.done ? "green" : "neutral"}>{view.delivery.done ? "delivered" : "delivering"}</Badge>
									{view.delivery.mode && <span>{view.delivery.mode}</span>}
									{view.delivery.target && <span className="mono text-ui">{view.delivery.target}</span>}
									{view.delivery.tip && <span className="mono text-meta text-muted">{shortSha(view.delivery.tip)}</span>}
									<span className="text-muted">{plural(view.delivery.commits.length, "commit")}</span>
								</div>
								{view.delivery.checks.length > 0 && (
									<div className="mt-2 flex flex-wrap gap-1.5">
										{view.delivery.checks.map((check, i) => (
											<CheckPill key={i} check={check} />
										))}
									</div>
								)}
							</section>
						)}

						{view.finished && (
							<div className="mt-9 border-t border-line pt-2 text-ui text-muted">
								Finished {formatDateTime(view.finished.at)} · {label(view.finished.status)}
								{view.finished.reason ? ` · ${view.finished.reason}` : ""}
							</div>
						)}
					</>
				)
			)}
		</Page>
	);
}
