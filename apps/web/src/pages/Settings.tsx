import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { BUTTON, Callout, cx, Dialog, EmptyState, ErrorState, Page, PageTitle, Pill, SkeletonLines, Switch } from "../components/ui";
import { VisitorOriginsSection } from "../components/VisitorOrigins";
import { ambiguousProjectCandidates, ApiError, useApi, type PublishingProjectEntry } from "../lib/api";
import { formatCount, plural } from "../lib/format";
import type { AdoptLocalCandidate, PublishingConflict } from "../lib/types";

const PUBLISHING_KEY = ["settings", "publishing"] as const;
const CONFLICTS_KEY = ["settings", "publishing", "conflicts"] as const;
const ADOPT_CANDIDATES_KEY = ["projects", "adopt-candidates"] as const;

/** The published projects table's columns: the project, its trajectories, its status, and its switch. */
const ROW = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-1.5 sm:grid-cols-[minmax(0,1fr)_132px_minmax(0,220px)_auto]";
const INPUT = "mt-1 h-8 w-full rounded-[5px] border border-line-strong bg-page px-2.5 text-[13.5px] outline-none focus:border-accent";

interface DeletingTarget {
	project: string;
	projectKey?: string;
}

/** Deleting a project: previews sessions, cross-project children, and Herder runs, and deletes strictly by canonical `projectKey` when present. */
function DeleteProjectDialog({ target, onDone, onCancel }: { target: DeletingTarget; onDone: (text: string) => void; onCancel: () => void }) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [resolvedKey, setResolvedKey] = useState<string | undefined>(target.projectKey);
	const [ambiguousChoices, setAmbiguousChoices] = useState<string[] | null>(null);
	const count = useQuery({
		queryKey: ["deletion", "project", resolvedKey ?? target.project],
		queryFn: () => (resolvedKey ? api.projectDeletionByKey(resolvedKey) : api.projectDeletion(target.project)),
		gcTime: 0,
		retry: false,
	});
	const previewAmbiguous = useMemo(() => ambiguousProjectCandidates(count.error), [count.error]);
	const candidates = ambiguousChoices ?? previewAmbiguous;
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const inputId = useId();
	useEffect(() => inputRef.current?.focus(), []);
	const matches = typed === target.project;
	const crossChildren = count.data?.crossProjectChildren ?? [];

	const confirm = async () => {
		if (!matches || busy || candidates) return;
		setBusy(true);
		setError(null);
		try {
			const deleted = resolvedKey ? await api.deleteProjectByKey(resolvedKey) : await api.deleteProject(target.project);
			// Sessions, facets, runs, search, and this list all change.
			void queryClient.invalidateQueries();
			onDone(`Deleted ${target.project}: ${plural(deleted.deletedSessions, "session")} and ${plural(deleted.deletedHerderRuns, "Herder run")}.`);
		} catch (cause) {
			const conflictCandidates = ambiguousProjectCandidates(cause);
			if (conflictCandidates) {
				setAmbiguousChoices(conflictCandidates);
				setError("Multiple projects share this name. Choose the exact project key to delete.");
			} else {
				setError(cause instanceof Error ? cause.message : String(cause));
			}
			setBusy(false);
		}
	};

	return (
		<Dialog title={`Delete ${target.project}?`} onCancel={onCancel} label="delete-project" locked={busy} initialFocus={inputRef}>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					void confirm();
				}}
			>
				{resolvedKey && (
					<p className="mt-1 font-mono text-[12px] text-subtle" data-deletion-project-key={resolvedKey}>
						{resolvedKey}
					</p>
				)}

				{candidates && candidates.length > 0 ? (
					<div className="mt-3 space-y-2 rounded-[6px] border border-yellow-glyph/40 bg-sidebar/60 p-3" data-ambiguous-project-candidates="">
						<p className="text-[13px] font-medium text-ink">Multiple projects match “{target.project}”.</p>
						<p className="text-[12.5px] text-muted">Choose which canonical project to preview and delete:</p>
						<ul className="space-y-1.5">
							{candidates.map((candidate) => (
								<li key={candidate}>
									<button
										type="button"
										onClick={() => {
											setResolvedKey(candidate);
											setAmbiguousChoices(null);
											setError(null);
										}}
										data-ambiguous-candidate={candidate}
										className={cx(BUTTON.secondary, "w-full justify-start font-mono text-[12px]")}
									>
										{candidate}
									</button>
								</li>
							))}
						</ul>
					</div>
				) : (
					<p className="mt-2 text-[14px] text-muted" data-deletion-count="">
						{count.isPending
							? "Counting what it holds…"
							: count.data
								? <>This deletes {plural(count.data.deletedSessions, "session")}, with the sessions they started even when those are filed under another project, and {plural(count.data.deletedHerderRuns, "Herder run")}, and makes the project private.</>
								: "This deletes every session of the project, the sessions they started, and its Herder runs, and makes it private."}{" "}
						<strong className="font-medium text-ink">It cannot be undone.</strong>
					</p>
				)}

				{crossChildren.length > 0 && (
					<div className="mt-3 rounded-[6px] border border-yellow-glyph/40 bg-sidebar/60 p-3 text-[12.5px]" data-cross-project-children="">
						<p className="font-medium text-ink">
							{plural(crossChildren.length, "child session")} in other projects will also be deleted:
						</p>
						<ul className="mt-1.5 max-h-36 space-y-1 overflow-y-auto">
							{crossChildren.map((child) => (
								<li
									key={child.sessionId}
									data-cross-project-child={child.sessionId}
									className="flex items-center justify-between gap-2 text-[12px] text-muted"
								>
									<span className="min-w-0 truncate">
										<span className="font-mono text-ink">{child.sessionId.slice(0, 12)}</span>
										{child.agentType ? ` · ${child.agentType}` : ""}
									</span>
									<span className="shrink-0 font-mono text-[11px] text-subtle">
										{child.projectName || child.projectKey || "other project"}
									</span>
								</li>
							))}
						</ul>
					</div>
				)}

				<label htmlFor={inputId} className="mt-3 block text-[13px] text-muted">
					Type <code className="font-mono text-ink">{target.project}</code> to confirm
				</label>
				<input
					ref={inputRef}
					id={inputId}
					value={typed}
					onChange={(event) => setTyped(event.target.value)}
					spellCheck={false}
					autoComplete="off"
					className={INPUT}
				/>
				{error && (
					<div role="alert" className="mt-2 text-[13px] text-red" data-delete-project-error="">
						Could not delete it: {error}
					</div>
				)}
				<div className="mt-5 flex justify-end gap-2">
					<button type="button" onClick={onCancel} disabled={busy} className={BUTTON.secondary}>
						Cancel
					</button>
					<button type="submit" disabled={!matches || busy || count.isPending || Boolean(candidates?.length)} className={BUTTON.danger}>
						Delete project
					</button>
				</div>
			</form>
		</Dialog>
	);
}

/** RFC-008 unresolved legacy publishing conflicts banner & per-projectKey resolution checklist. */
function PublishingConflictCard({
	conflict,
	onResolved,
}: {
	conflict: PublishingConflict;
	onResolved: (message: string) => void;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [selected, setSelected] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const toggle = (key: string) => {
		setSelected((current) => (current.includes(key) ? current.filter((item) => item !== key) : [...current, key]));
	};

	const resolve = async () => {
		setBusy(true);
		setError(null);
		try {
			const updated = await api.resolvePublishingConflict(conflict.legacyName, selected);
			queryClient.setQueryData(PUBLISHING_KEY, updated);
			void queryClient.invalidateQueries({ queryKey: CONFLICTS_KEY });
			onResolved(
				selected.length > 0
					? `Resolved publishing conflict for “${conflict.legacyName}” (${plural(selected.length, "project")} published).`
					: `Resolved publishing conflict for “${conflict.legacyName}” (all kept private).`,
			);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const dismiss = async () => {
		setBusy(true);
		setError(null);
		try {
			const updated = await api.dismissPublishingConflict(conflict.legacyName);
			queryClient.setQueryData(PUBLISHING_KEY, updated);
			void queryClient.invalidateQueries({ queryKey: CONFLICTS_KEY });
			onResolved(`Kept all “${conflict.legacyName}” projects private.`);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div
			className="rounded-md border border-yellow-glyph/45 bg-sidebar p-3.5 text-[13px]"
			data-publishing-conflict={conflict.legacyName}
		>
			<div className="font-semibold text-ink">
				Publishing conflict for “{conflict.legacyName}”
			</div>
			<p className="mt-1 text-muted">
				Multiple canonical projects matched the legacy published name <code className="code-chip">{conflict.legacyName}</code>. All matching projects were held private to prevent accidental disclosure. Select which canonical project(s) should be public:
			</p>
			<ul className="mt-2.5 space-y-1.5">
				{conflict.candidates.map((candidate) => (
					<li key={candidate}>
						<label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-ink">
							<input
								type="checkbox"
								checked={selected.includes(candidate)}
								disabled={busy}
								onChange={() => toggle(candidate)}
								data-conflict-candidate={candidate}
								className="accent-accent"
							/>
							<span className="font-mono text-[12px] break-all">{candidate}</span>
						</label>
					</li>
				))}
			</ul>
			{error && (
				<p role="alert" className="mt-2 text-[12.5px] text-red">
					{error}
				</p>
			)}
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<button
					type="button"
					disabled={busy}
					onClick={() => void resolve()}
					data-conflict-resolve={conflict.legacyName}
					className={cx(BUTTON.primary, "h-7 px-3 text-[12.5px]")}
				>
					{busy ? "Saving…" : "Save selection"}
				</button>
				<button
					type="button"
					disabled={busy}
					onClick={() => void dismiss()}
					data-conflict-dismiss={conflict.legacyName}
					className={cx(BUTTON.secondary, "h-7 px-3 text-[12.5px]")}
				>
					Keep all private
				</button>
			</div>
		</div>
	);
}

/** RFC-008 Adopt Local Project prompts (`GET /api/v1/projects/adopt-candidates`, `POST /api/v1/projects/adopt-local`). */
function AdoptLocalProjectsSection({
	candidates,
	onAdopted,
}: {
	candidates: readonly AdoptLocalCandidate[];
	onAdopted: (message: string) => void;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	if (candidates.length === 0) return null;

	const adopt = async (candidate: AdoptLocalCandidate) => {
		setBusyKey(candidate.fromKey);
		setError(null);
		try {
			const res = await api.adoptLocalProject({ fromKey: candidate.fromKey, toKey: candidate.toKey });
			void queryClient.invalidateQueries();
			const label = candidate.projectName || candidate.fromKey;
			onAdopted(
				`Adopted ${label} into ${candidate.toKey}: rebound ${plural(res.reboundSessions, "session")}, ${plural(res.reboundMemoryScopes, "memory scope")}, and ${plural(res.reboundHerderRuns, "Herder run")}.`,
			);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusyKey(null);
		}
	};

	return (
		<section className="mt-10" aria-labelledby="adopt-local-title" data-adopt-local-section="">
			<h2 id="adopt-local-title" className="text-[16px] font-semibold">
				Adopt local projects
			</h2>
			<p className="mt-1 max-w-[72ch] text-[13.5px] text-muted">
				Local directories that later gained a git remote can be adopted into their canonical repository key so older sessions, memories, and Herder runs stay together.
			</p>
			{error && (
				<div role="alert" className="mt-3 text-[13px] text-red">
					{error}
				</div>
			)}
			<ul className="mt-4 max-w-[860px] space-y-2.5">
				{candidates.map((candidate) => (
					<li
						key={`${candidate.fromKey}->${candidate.toKey}`}
						data-adopt-candidate={candidate.fromKey}
						className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-sidebar/50 px-3.5 py-2.5 text-[13px]"
					>
						<div className="min-w-0 space-y-0.5">
							<div className="font-medium text-ink">
								{candidate.projectName || candidate.projectRoot}
								<span className="ml-2 text-[12px] font-normal text-subtle tnum">
									{plural(candidate.sessionCount, "local session")}
									{candidate.herderRunCount > 0 ? ` · ${plural(candidate.herderRunCount, "Herder run")}` : ""}
									{candidate.hasMemory ? " · memory" : ""}
								</span>
							</div>
							<div className="truncate font-mono text-[11.5px] text-subtle">
								{candidate.fromKey} → {candidate.toKey}
							</div>
						</div>
						<button
							type="button"
							disabled={busyKey !== null}
							onClick={() => void adopt(candidate)}
							data-adopt-local-btn={candidate.fromKey}
							className={cx(BUTTON.secondary, "h-7 shrink-0 px-3 text-[12.5px]")}
						>
							{busyKey === candidate.fromKey ? "Adopting…" : "Adopt into repository"}
						</button>
					</li>
				))}
			</ul>
		</section>
	);
}

export function SettingsPage() {
	const api = useApi();
	const queryClient = useQueryClient();
	const settings = useQuery({ queryKey: PUBLISHING_KEY, queryFn: () => api.publishing() });
	const extraConflicts = useQuery({
		queryKey: CONFLICTS_KEY,
		queryFn: async () => {
			try {
				return await api.publishingConflicts();
			} catch (cause) {
				if (cause instanceof ApiError && cause.status === 404) return { conflicts: [] };
				throw cause;
			}
		},
		enabled: settings.isSuccess && settings.data.conflicts === undefined,
		retry: false,
	});
	const adoptCandidates = useQuery({
		queryKey: ADOPT_CANDIDATES_KEY,
		queryFn: async () => {
			try {
				return await api.projectAdoptCandidates();
			} catch (cause) {
				if (cause instanceof ApiError && cause.status === 404) return { candidates: [] };
				throw cause;
			}
		},
		retry: false,
	});
	const update = useMutation({
		mutationFn: ({ project, projectKey, published }: { project: string; projectKey?: string; published: boolean }) =>
			api.setPublished(project, published, projectKey),
		onSuccess: (value) => queryClient.setQueryData(PUBLISHING_KEY, value),
	});
	const [deleting, setDeleting] = useState<DeletingTarget | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const conflicts: readonly PublishingConflict[] = settings.data?.conflicts ?? extraConflicts.data?.conflicts ?? [];
	const nameCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of settings.data?.projects ?? []) {
			counts.set(item.project, (counts.get(item.project) ?? 0) + 1);
		}
		return counts;
	}, [settings.data?.projects]);

	const rowKey = (entry: PublishingProjectEntry) => entry.projectKey ?? entry.project;

	return (
		<Page className="pb-24">
			<PageTitle>Settings</PageTitle>
			<section className="mt-9" aria-labelledby="publishing-title">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<h2 id="publishing-title" className="text-[16px] font-semibold">Published projects</h2>
					<Link to="/public" target="_blank" rel="noreferrer" className="text-[13px] text-accent underline decoration-accent/35 underline-offset-[3px] hover:decoration-accent">Open public gallery ↗</Link>
				</div>
				<p className="mt-1 max-w-[72ch] text-[14px] text-muted">Choose which projects anyone can browse without signing in. Projects are private until you publish them.</p>
				<div className="mt-4 max-w-[860px]">
					<Callout title="Publishing includes existing and future trajectories">
						<p className="text-[13px]">Visitors can read prompts, responses, thinking, tool inputs and outputs, images, raw session entries, and session metadata. Captured provider requests stay private. Unpublishing removes public access; it cannot recall copies visitors already saved.</p>
					</Callout>
				</div>
				<p className="mt-3 max-w-[72ch] text-[13px] text-muted">A project is the repository or working directory name shown in pika. Matching names across machines and directories share this setting when they resolve to the same canonical project key.</p>
				{notice && <div className="mt-4" role="status"><Callout title={notice} /></div>}
				{conflicts.length > 0 && (
					<div className="mt-4 max-w-[860px] space-y-3" data-publishing-conflicts="">
						{conflicts.map((conflict) => (
							<PublishingConflictCard
								key={conflict.legacyName}
								conflict={conflict}
								onResolved={(message) => setNotice(message)}
							/>
						))}
					</div>
				)}
				{update.isError && <div className="mt-4"><ErrorState error={update.error} onRetry={() => update.variables && update.mutate(update.variables)} /></div>}
				{settings.isPending ? <div className="mt-6"><SkeletonLines /></div> : settings.isError ? (
					<ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
				) : settings.data.projects.length === 0 ? (
					<EmptyState title="No projects yet">Projects appear here after their first session is uploaded.</EmptyState>
				) : (
					<div className="mt-6">
						<div className={cx(ROW, "hidden h-7 items-end border-b border-line-strong pb-1 text-[12px] font-medium text-subtle sm:grid")} aria-hidden="true">
							<span>Project</span>
							<span className="text-right">Trajectories</span>
							<span>Status</span>
							<span />
						</div>
						<ul>
							{settings.data.projects.map((entry) => {
								const { project, projectKey, sessionCount, hiddenCount = 0, published } = entry;
								const key = rowKey(entry);
								const duplicateName = (nameCounts.get(project) ?? 0) > 1;
								const isSavingThis =
									update.isPending &&
									(projectKey ? update.variables?.projectKey === projectKey : update.variables?.project === project);
								const publicHref = projectKey
									? `/public?projectKey=${encodeURIComponent(projectKey)}`
									: `/public?project=${encodeURIComponent(project)}`;
								return (
									<li
										key={key}
										className={cx(ROW, "min-h-9 gap-y-2 border-b border-line py-2 text-[13px] hover:bg-hover sm:py-1.5")}
										data-publishing-project={project}
										{...(projectKey ? { "data-publishing-project-key": projectKey } : {})}
									>
										<span className="min-w-0">
											<span className="block font-medium break-all">{project}</span>
											{projectKey && (duplicateName || projectKey.startsWith("repo:") || projectKey.startsWith("local:")) && (
												<span className="block truncate font-mono text-[11px] text-subtle">{projectKey}</span>
											)}
										</span>
										<span className="tnum text-right text-muted">
											{formatCount(sessionCount)} {sessionCount === 1 ? "trajectory" : "trajectories"}
											{hiddenCount > 0 && (
												<span className="block text-[12px]" data-hidden-count="" title="Hidden from public, themselves or with the session that started them">
													{formatCount(hiddenCount)} hidden
												</span>
											)}
										</span>
										<span className="flex min-w-0 items-center gap-3">
											<Pill tone={published ? "green" : "neutral"}>{published ? "Public" : "Private"}</Pill>
											{published && (
												<Link to={publicHref} target="_blank" rel="noreferrer" className="truncate text-[13px] text-accent underline decoration-accent/35 underline-offset-[3px] hover:decoration-accent">
													View public project ↗
												</Link>
											)}
										</span>
										<span className="flex items-center justify-end gap-2.5">
											<label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] text-muted select-none">
												<Switch
													checked={published}
													disabled={update.isPending}
													aria-label={duplicateName && projectKey ? `Publish ${project} (${projectKey})` : `Publish ${project}`}
													onCheckedChange={(next) =>
														update.mutate({ project, ...(projectKey ? { projectKey } : {}), published: next })
													}
												/>
												<span className={cx("min-w-[44px]", published && "text-ink")}>
													{isSavingThis ? "Saving…" : "Public"}
												</span>
											</label>
											<button
												type="button"
												onClick={() => {
													setNotice(null);
													setDeleting({ project, ...(projectKey ? { projectKey } : {}) });
												}}
												aria-label={duplicateName && projectKey ? `Delete project ${project} (${projectKey})` : `Delete project ${project}`}
												className={cx(BUTTON.quiet, "h-7 !px-2")}
											>
												Delete project…
											</button>
										</span>
									</li>
								);
							})}
						</ul>
					</div>
				)}
				{deleting && (
					<DeleteProjectDialog
						target={deleting}
						onCancel={() => setDeleting(null)}
						onDone={(text) => {
							setDeleting(null);
							setNotice(text);
						}}
					/>
				)}
			</section>
			<AdoptLocalProjectsSection
				candidates={adoptCandidates.data?.candidates ?? []}
				onAdopted={(message) => setNotice(message)}
			/>
			<VisitorOriginsSection />
		</Page>
	);
}
