import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { useApi } from "../../lib/api";
import { extractCloudSessionActiveError } from "../../lib/cloud";
import { formatCount, plural } from "../../lib/format";
import { applyThemePreference, readThemePreference, subscribeThemePreference, type ThemePreference } from "../../lib/theme";
import type { AdoptLocalCandidate } from "../../lib/types";
import type { NodesClient, NodeView } from "../../nodes/client";
import { AvatarPackSettingsSection } from "../../nodes/settings/AvatarPackSettingsSection";
import type { HarnessModelProvider } from "../../nodes/workspace/modelPreferences";
import { errorMessage } from "../../nodes/workspace/threadCanvasHooks";
import { Icon } from "../icons";
import { Callout, cn, EmptyState, ErrorState, SkeletonLines, Switch } from "../ui";
import { Button, IconButton } from "../ui/button";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group";

/**
 * Settings sections shared by the routed Settings page (`pages/Settings.tsx`), the in-app settings view
 * (`nodes/chrome/ClientSettingsView.tsx`), and the Nodes section. A leaf: it must never import either of those, so the
 * page and the view cannot form a runtime import cycle through it.
 */

const PUBLISHING_KEY = ["settings", "publishing"] as const;
const ADOPT_CANDIDATES_KEY = ["projects", "adopt-candidates"] as const;
const THEME_OPTIONS: readonly { id: ThemePreference; label: string; icon: "sun" | "moon" | "device" }[] = [
	{ id: "light", label: "Light (Warm Paper)", icon: "sun" },
	{ id: "dark", label: "Dark", icon: "moon" },
	{ id: "system", label: "System", icon: "device" },
];

/** Fixed miniature surface previews per theme (token values from `styles.css`, so a card reads the same in either app theme). */
const THEME_PREVIEWS: Readonly<Record<ThemePreference, { sidebar: string; canvas: string; card: string; line: string; ink: string }>> = {
	light: { sidebar: "#f5f3ee", canvas: "#fcfbf8", card: "#ffffff", line: "#d4d0c6", ink: "#181816" },
	dark: { sidebar: "#121211", canvas: "#181816", card: "#252523", line: "#41413d", ink: "#eeeeea" },
	// System previews the light ladder; the OS picks the real one.
	system: { sidebar: "#f5f3ee", canvas: "#fcfbf8", card: "#ffffff", line: "#d4d0c6", ink: "#181816" },
};

function ThemePreview({ pref }: { pref: ThemePreference }) {
	const t = THEME_PREVIEWS[pref];
	return (
		<span aria-hidden="true" className="flex h-16 overflow-hidden rounded-xs border border-line-strong">
			<span className="flex w-1/3 flex-col gap-1 p-1.5" style={{ backgroundColor: t.sidebar }}>
				<span className="h-1.5 w-3/4 rounded-full" style={{ backgroundColor: t.ink, opacity: 0.55 }} />
				<span className="h-1.5 w-1/2 rounded-full" style={{ backgroundColor: t.ink, opacity: 0.3 }} />
				<span className="h-1.5 w-2/3 rounded-full" style={{ backgroundColor: t.ink, opacity: 0.3 }} />
			</span>
			<span className="flex flex-1 flex-col gap-1.5 p-1.5" style={{ backgroundColor: t.canvas }}>
				<span className="h-1.5 w-1/2 rounded-full" style={{ backgroundColor: t.ink, opacity: 0.45 }} />
				<span className="flex-1 rounded-xs border p-1" style={{ backgroundColor: t.card, borderColor: t.line }}>
					<span className="block h-1.5 w-2/3 rounded-full" style={{ backgroundColor: t.ink, opacity: 0.3 }} />
					<span className="mt-1 block h-1.5 w-1/3 rounded-full" style={{ backgroundColor: t.ink, opacity: 0.2 }} />
				</span>
			</span>
		</span>
	);
}

export interface SettingsWorkspaceContext {
	client?: NodesClient | null;
	nodes?: readonly NodeView[];
	providers?: readonly HarnessModelProvider[];
	onRefreshAllModels?: () => void;
	onAddNode?: () => void;
}

interface DeletingTarget {
	project: string;
	projectKey: string;
}

function DeleteProjectDialog({
	target,
	onDone,
	onCancel,
}: {
	target: DeletingTarget;
	onDone: (text: string) => void;
	onCancel: () => void;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const count = useQuery({
		queryKey: ["deletion", "project", target.projectKey],
		queryFn: () => api.projectDeletionByKey(target.projectKey),
		gcTime: 0,
		retry: false,
	});
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [cloudConflict, setCloudConflict] = useState<{ conversationId?: string; message: string } | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const inputId = useId();
	useEffect(() => inputRef.current?.focus(), []);
	const matches = typed === target.project;
	const crossChildren = count.data?.crossProjectChildren ?? [];

	const confirm = async () => {
		if (!matches || busy) return;
		setBusy(true);
		setError(null);
		setCloudConflict(null);
		try {
			const deleted = await api.deleteProjectByKey(target.projectKey);
			void queryClient.invalidateQueries();
			onDone(
				`Deleted ${target.project}: ${plural(deleted.deletedSessions, "session")} and ${plural(deleted.deletedHerderRuns, "Herder run")}.`,
			);
		} catch (cause) {
			const activeCloud = extractCloudSessionActiveError(cause);
			if (activeCloud) {
				setCloudConflict(activeCloud);
			} else {
				setError(errorMessage(cause));
			}
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			modal
			disablePointerDismissal={busy}
			onOpenChange={(open) => {
				if (!open && !busy) onCancel();
			}}
		>
			<DialogContent data-dialog="delete-project" initialFocus={inputRef}>
				<DialogTitle>Delete {target.project}?</DialogTitle>
				<form
					onSubmit={(e) => {
						e.preventDefault();
						void confirm();
					}}
				>
					<p className="mt-1 font-mono text-meta text-subtle" data-deletion-project-key={target.projectKey}>
						{target.projectKey}
					</p>

					<p className="mt-2 text-talk text-muted" data-deletion-count="">
						{count.isPending ? (
							"Counting what it holds…"
						) : count.data ? (
							<>
								This deletes {plural(count.data.deletedSessions, "session")}, with the sessions they started even when those are filed under
								another project, and {plural(count.data.deletedHerderRuns, "Herder run")}, and makes the project private.
							</>
						) : (
							"This deletes every session of the project, the sessions they started, and its Herder runs, and makes it private."
						)}{" "}
						<strong className="font-medium text-ink">It cannot be undone.</strong>
					</p>

					{crossChildren.length > 0 && (
						<div className="mt-3" data-cross-project-children="">
							<Callout tone="yellow" title={`${plural(crossChildren.length, "child session")} in other projects will also be deleted`}>
								<ul className="mt-1 max-h-36 space-y-1 overflow-y-auto">
									{crossChildren.map((child) => (
										<li
											key={child.sessionId}
											data-cross-project-child={child.sessionId}
											className="flex items-center justify-between gap-2 text-meta text-muted"
										>
											<span className="min-w-0 truncate">
												<span className="font-mono text-ink">{child.sessionId.slice(0, 12)}</span>
												{child.agentType ? ` · ${child.agentType}` : ""}
											</span>
											<span className="shrink-0 font-mono text-meta text-subtle">
												{child.projectName || child.projectKey || "other project"}
											</span>
										</li>
									))}
								</ul>
							</Callout>
						</div>
					)}

					<label htmlFor={inputId} className="mt-3 block text-meta text-muted">
						Type <code className="font-mono text-ink">{target.project}</code> to confirm
					</label>
					<Input
						ref={inputRef}
						id={inputId}
						value={typed}
						onChange={(e) => setTyped(e.target.value)}
						spellCheck={false}
						autoComplete="off"
						className="mt-1 font-sans text-ui"
					/>
					{cloudConflict && (
						<div
							role="alert"
							className="mt-2 rounded-sm border border-red/25 bg-red-soft px-3 py-2 text-meta text-red"
							data-delete-project-error=""
							data-cloud-session-active-error=""
						>
							<p>{cloudConflict.message}</p>
							<Link
								to={
									cloudConflict.conversationId ? `/workspace/cloud/${encodeURIComponent(cloudConflict.conversationId)}` : "/workspace/cloud"
								}
								onClick={onCancel}
								data-cloud-session-active-link=""
								className="mt-1 inline-block font-medium text-ink underline decoration-ink/40 underline-offset-[3px] hover:decoration-ink"
							>
								Open Cloud Conversation
							</Link>
						</div>
					)}
					{error && (
						<div role="alert" className="mt-2 text-meta text-red" data-delete-project-error="">
							Could not delete it: {error}
						</div>
					)}
					<div className="mt-4 flex justify-end gap-2">
						<Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
							Cancel
						</Button>
						<Button type="submit" variant="destructive" disabled={!matches || busy || count.isPending}>
							Delete project
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}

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
			onAdopted(
				`Adopted ${candidate.projectName || candidate.fromKey} into ${candidate.toKey}: rebound ${plural(res.reboundSessions, "session")}, ${plural(res.reboundMemoryScopes, "memory scope")}, and ${plural(res.reboundHerderRuns, "Herder run")}.`,
			);
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setBusyKey(null);
		}
	};

	return (
		<section className="mt-8" aria-labelledby="adopt-local-title" data-adopt-local-section="">
			<h2 id="adopt-local-title" className="text-ui font-semibold text-ink">
				Adopt local projects
			</h2>
			<p className="mt-0.5 text-meta text-muted">
				Local directories that later gained a git remote can be adopted into their canonical repository key so older sessions, memories, and
				Herder runs stay together.
			</p>
			{error && (
				<div role="alert" className="mt-3 text-meta text-red">
					{error}
				</div>
			)}
			<ul className="mt-3 border-t border-line">
				{candidates.map((candidate) => (
					<li
						key={`${candidate.fromKey}->${candidate.toKey}`}
						data-adopt-candidate={candidate.fromKey}
						className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-2.5 text-ui"
					>
						<div className="min-w-0 flex-1 space-y-0.5">
							<div className="flex flex-wrap items-center gap-2">
								<span className="font-medium text-ink">{candidate.projectName || candidate.projectRoot}</span>
								<span className="text-meta text-subtle tnum">
									{plural(candidate.sessionCount, "local session")}
									{candidate.herderRunCount > 0 ? ` · ${plural(candidate.herderRunCount, "Herder run")}` : ""}
									{candidate.hasMemory ? " · memory" : ""}
								</span>
							</div>
							<div className="truncate font-mono text-meta text-subtle">
								{candidate.fromKey} → {candidate.toKey}
							</div>
						</div>
						<Button
							type="button"
							variant="outline"
							disabled={busyKey !== null}
							onClick={() => void adopt(candidate)}
							data-adopt-local-btn={candidate.fromKey}
						>
							<Icon name="link" size={14} />
							<span>{busyKey === candidate.fromKey ? "Adopting…" : "Adopt into repository"}</span>
						</Button>
					</li>
				))}
			</ul>
		</section>
	);
}

export function AppearanceSection({
	hideHeading = false,
	workspace,
}: {
	onFeedback?: (message: string) => void;
	hideHeading?: boolean;
	workspace?: SettingsWorkspaceContext;
} = {}) {
	const [pref, setPref] = useState<ThemePreference>(() => readThemePreference());

	useEffect(() => subscribeThemePreference(() => setPref(readThemePreference())), []);

	// The theme change is its own feedback — no toast.
	const choose = (next: ThemePreference) => {
		setPref(next);
		applyThemePreference(next);
	};

	return (
		<section
			aria-labelledby={hideHeading ? undefined : "appearance-title"}
			aria-label={hideHeading ? "Appearance" : undefined}
			data-appearance-section=""
		>
			{!hideHeading && (
				<h2 id="appearance-title" className="text-ui font-semibold text-ink">
					Appearance
				</h2>
			)}
			<p className={hideHeading ? "text-meta text-muted" : "mt-0.5 text-meta text-muted"}>
				Applies immediately. System follows your operating system setting.
			</p>
			<RadioGroup
				value={pref}
				onValueChange={(next) => choose(next as ThemePreference)}
				aria-label="Color theme"
				className="mt-3 grid grid-cols-3 gap-2.5 max-sm:grid-cols-1"
			>
				{THEME_OPTIONS.map((opt) => {
					const selected = pref === opt.id;
					return (
						<RadioGroupItem
							key={opt.id}
							value={opt.id}
							data-settings-theme-option={opt.id}
							data-theme-selected={selected ? "true" : undefined}
							className={cn(
								"flex h-auto w-full flex-col items-stretch gap-2 rounded-md border bg-page p-2 text-left font-normal whitespace-normal",
								selected ? "border-line-strong ring-1 ring-ink" : "border-line hover:border-line-strong",
							)}
						>
							<ThemePreview pref={opt.id} />
							<span className="flex items-center gap-1.5 px-0.5">
								<Icon name={opt.icon} size={14} className="shrink-0 text-muted" />
								<span className="truncate text-ui font-medium text-ink">{opt.label}</span>
							</span>
						</RadioGroupItem>
					);
				})}
			</RadioGroup>
			<AvatarPackSettingsSection workspace={workspace} className="mt-8" />
		</section>
	);
}

export function PublishingDataSection({
	className,
	onFeedback,
	onOpenStatisticsVisitors,
}: {
	className?: string;
	onFeedback?: (message: string) => void;
	onOpenStatisticsVisitors?: () => void;
} = {}) {
	const api = useApi();
	const queryClient = useQueryClient();

	const settings = useQuery({ queryKey: PUBLISHING_KEY, queryFn: () => api.publishing() });
	const adoptCandidates = useQuery({
		queryKey: ADOPT_CANDIDATES_KEY,
		queryFn: () => api.projectAdoptCandidates(),
		retry: false,
	});
	const update = useMutation({
		mutationFn: ({ projectKey, published }: { project: string; projectKey: string; published: boolean }) =>
			api.setPublished(projectKey, published),
		onSuccess: (value, vars) => {
			queryClient.setQueryData(PUBLISHING_KEY, value);
			onFeedback?.(vars.published ? `Published ${vars.project}` : `Made ${vars.project} private`);
		},
	});
	const [deleting, setDeleting] = useState<DeletingTarget | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [filter, setFilter] = useState("");

	const nameCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of settings.data?.projects ?? []) counts.set(item.project, (counts.get(item.project) ?? 0) + 1);
		return counts;
	}, [settings.data?.projects]);

	const filteredProjects = useMemo(() => {
		const list = settings.data?.projects ?? [];
		const q = filter.trim().toLowerCase();
		return q ? list.filter((e) => `${e.project} ${e.projectKey}`.toLowerCase().includes(q)) : list;
	}, [filter, settings.data?.projects]);

	const statsLinkCls = "inline-flex items-center gap-1 font-medium text-ink hover:underline underline-offset-2";
	const statsLinkBody = (
		<>
			<span>Statistics › Visitors</span>
			<Icon name="arrowRight" size={14} />
		</>
	);

	return (
		<div className={className} data-publishing-data-section="">
			<section aria-labelledby="publishing-title">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h2 id="publishing-title" className="text-ui font-semibold text-ink">
						Published projects
					</h2>
					<div className="flex items-center gap-2">
						{(settings.data?.projects.length ?? 0) > 3 && (
							<Input
								type="search"
								value={filter}
								onChange={(e) => setFilter(e.target.value)}
								placeholder="Filter…"
								aria-label="Filter projects"
								className="w-[160px] font-sans"
							/>
						)}
						<Link
							to="/public"
							target="_blank"
							rel="noreferrer"
							className="inline-flex h-7 items-center gap-1 rounded-xs border border-line-strong bg-raised px-2.5 text-meta font-medium text-ink transition-colors duration-[120ms] hover:bg-hover"
						>
							<span>Public gallery</span>
							<Icon name="external" size={14} />
						</Link>
					</div>
				</div>

				{notice && (
					<div className="mt-3" role="status">
						<Callout title={notice} />
					</div>
				)}
				{update.isError && (
					<div className="mt-3">
						<ErrorState error={update.error} onRetry={() => update.variables && update.mutate(update.variables)} />
					</div>
				)}

				{settings.isPending ? (
					<div className="mt-4">
						<SkeletonLines />
					</div>
				) : settings.isError ? (
					<div className="mt-4">
						<ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
					</div>
				) : settings.data.projects.length === 0 ? (
					<EmptyState title="No projects yet">Projects appear here after their first session is uploaded.</EmptyState>
				) : (
					<ul className="mt-3 border-t border-line">
						{filteredProjects.map((entry) => {
							const { project, projectKey, sessionCount, hiddenCount = 0, published } = entry;
							const duplicateName = (nameCounts.get(project) ?? 0) > 1;
							const qualifiedLabel = duplicateName ? `${project} (${projectKey})` : project;
							const publicHref = `/public?projectKey=${encodeURIComponent(projectKey)}`;
							return (
								<li
									key={projectKey}
									className="flex items-center justify-between gap-3 border-b border-line py-2.5 text-ui"
									data-publishing-project={project}
									data-publishing-project-key={projectKey}
								>
									<div className="flex min-w-0 flex-1 items-center gap-2.5">
										<span
											className={cn("shrink-0", published ? "text-green" : "text-subtle")}
											title={published ? "Public in gallery" : "Private"}
										>
											<Icon name={published ? "globe" : "lock"} size={14} />
										</span>
										<div className="min-w-0 flex-1">
											<div className="flex items-center gap-2">
												<span className="truncate font-medium text-ink">{project}</span>
												<span className="shrink-0 text-meta text-subtle tnum">
													{formatCount(sessionCount)} {sessionCount === 1 ? "trajectory" : "trajectories"}
													{hiddenCount > 0 && (
														<>
															{" · "}
															<span data-hidden-count="" title="Hidden from public, themselves or with the session that started them">
																{formatCount(hiddenCount)} hidden
															</span>
														</>
													)}
												</span>
											</div>
											{(duplicateName || projectKey.startsWith("repo:") || projectKey.startsWith("local:")) && (
												<div className="truncate font-mono text-meta text-subtle">{projectKey}</div>
											)}
										</div>
									</div>

									<div className="flex shrink-0 items-center gap-2">
										{published ? (
											<Link
												to={publicHref}
												target="_blank"
												rel="noreferrer"
												title={`View public ${project}`}
												aria-label={`View public project ${project}`}
												className="inline-flex size-6 items-center justify-center rounded-xs text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
											>
												<Icon name="external" size={14} />
											</Link>
										) : (
											<span className="w-6 shrink-0" aria-hidden="true" />
										)}
										<Switch
											checked={published}
											disabled={update.isPending}
											aria-label={`Publish ${qualifiedLabel}`}
											onCheckedChange={(next) => update.mutate({ project, projectKey, published: next })}
										/>
										<IconButton
											type="button"
											size="icon-xs"
											label={`Delete project ${qualifiedLabel}`}
											tooltip={`Delete project ${project}…`}
											onClick={() => {
												setNotice(null);
												setDeleting({ project, projectKey });
											}}
											className="text-muted hover:bg-red-soft hover:text-red"
										>
											<Icon name="trash" size={14} />
										</IconButton>
									</div>
								</li>
							);
						})}
					</ul>
				)}

				<p className="mt-2.5 text-meta text-muted">
					Publishing includes existing and future trajectories; captured raw provider requests stay private. Unpublishing removes public
					access but cannot recall copies visitors already saved.
				</p>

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

			<AdoptLocalProjectsSection candidates={adoptCandidates.data?.candidates ?? []} onAdopted={setNotice} />

			<div className="mt-8 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4 text-meta text-muted">
				<span>Public traffic &amp; visitor origins live in Statistics.</span>
				{onOpenStatisticsVisitors ? (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={onOpenStatisticsVisitors}
						data-open-statistics-visitors=""
						className={statsLinkCls}
					>
						{statsLinkBody}
					</Button>
				) : (
					<Link to="/statistics?view=visitors" data-open-statistics-visitors="" className={statsLinkCls}>
						{statsLinkBody}
					</Link>
				)}
			</div>
		</div>
	);
}
