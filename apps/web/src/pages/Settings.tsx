import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { Icon } from "../components/icons";
import { useSignOut } from "../components/Layout";
import { NodesSettingsSection } from "../components/settings/NodesSettingsSection";
import { BUTTON, Callout, cx, Dialog, EmptyState, ErrorState, Page, PageTitle, SkeletonLines, Switch } from "../components/ui";
import { Button } from "../components/ui-shadcn/button";
import { Input } from "../components/ui-shadcn/input";
import { ToggleGroup, ToggleGroupItem } from "../components/ui-shadcn/toggle-group";
import { ambiguousProjectCandidates, ApiError, useApi } from "../lib/api";
import { useDesktop } from "../lib/desktop";
import { formatCount, plural } from "../lib/format";
import { useHealth } from "../lib/relay";
import { applyThemePreference, readThemePreference, subscribeThemePreference, type ThemePreference } from "../lib/theme";
import type { AdoptLocalCandidate, PublishingConflict } from "../lib/types";
import { useWorkspaceMode } from "../lib/workspaceMode";
import { ClientSettingsView, type ClientSettingsSection, isClientSettingsSection } from "../nodes/chrome/ClientSettingsView";
import type { NodesClient, NodeView } from "../nodes/client";
import { ModelsPanel } from "../nodes/ModelsPanel";
import type { HarnessModelProvider } from "../nodes/workspace/modelPreferences";
import { errorMessage, SettingRow, SettingsDisclosure } from "../nodes/workspace/settingsPrimitives";

const PUBLISHING_KEY = ["settings", "publishing"] as const;
const CONFLICTS_KEY = ["settings", "publishing", "conflicts"] as const;
const ADOPT_CANDIDATES_KEY = ["projects", "adopt-candidates"] as const;
const THEME_OPTIONS: readonly { id: ThemePreference; label: string; icon: "sun" | "moon" | "device" }[] = [
	{ id: "light", label: "Light", icon: "sun" },
	{ id: "dark", label: "Dark", icon: "moon" },
	{ id: "system", label: "System", icon: "device" },
];

async function tolerate404<T>(load: () => Promise<T>, fallback: T): Promise<T> {
	try {
		return await load();
	} catch (cause) {
		if (cause instanceof ApiError && cause.status === 404) return fallback;
		throw cause;
	}
}

export type SettingsTab = "all" | "models" | "nodes" | "appearance" | "publishing";

export interface SettingsWorkspaceContext {
	client?: NodesClient | null;
	nodes?: readonly NodeView[];
	providers?: readonly HarnessModelProvider[];
	onRefreshAllModels?: () => void;
	onAddNode?: () => void;
}

export interface SettingsPageProps {
	initialTab?: SettingsTab | ClientSettingsSection;
	workspace?: SettingsWorkspaceContext;
}

interface DeletingTarget {
	project: string;
	projectKey?: string;
}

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
			void queryClient.invalidateQueries();
			onDone(`Deleted ${target.project}: ${plural(deleted.deletedSessions, "session")} and ${plural(deleted.deletedHerderRuns, "Herder run")}.`);
		} catch (cause) {
			const conflictCandidates = ambiguousProjectCandidates(cause);
			if (conflictCandidates) {
				setAmbiguousChoices(conflictCandidates);
				setError("Multiple projects share this name. Choose the exact project key to delete.");
			} else {
				setError(errorMessage(cause));
			}
			setBusy(false);
		}
	};

	return (
		<Dialog title={`Delete ${target.project}?`} onCancel={onCancel} label="delete-project" locked={busy} initialFocus={inputRef}>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					void confirm();
				}}
			>
				{resolvedKey && (
					<p className="mt-1 font-mono text-[12px] text-subtle" data-deletion-project-key={resolvedKey}>
						{resolvedKey}
					</p>
				)}

				{candidates && candidates.length > 0 ? (
					<div className="mt-3" data-ambiguous-project-candidates="">
						<Callout tone="yellow" title={`Multiple projects match “${target.project}”`}>
							<p className="text-[12px] text-muted">Choose which canonical project to preview and delete:</p>
							<ul className="mt-2 space-y-1.5">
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
						</Callout>
					</div>
				) : (
					<p className="mt-2 text-[13px] text-muted" data-deletion-count="">
						{count.isPending
							? "Counting what it holds…"
							: count.data
								? <>This deletes {plural(count.data.deletedSessions, "session")}, with the sessions they started even when those are filed under another project, and {plural(count.data.deletedHerderRuns, "Herder run")}, and makes the project private.</>
								: "This deletes every session of the project, the sessions they started, and its Herder runs, and makes it private."}{" "}
						<strong className="font-medium text-ink">It cannot be undone.</strong>
					</p>
				)}

				{crossChildren.length > 0 && (
					<div className="mt-3" data-cross-project-children="">
						<Callout tone="yellow" title={`${plural(crossChildren.length, "child session")} in other projects will also be deleted`}>
							<ul className="mt-1 max-h-36 space-y-1 overflow-y-auto">
								{crossChildren.map((child) => (
									<li key={child.sessionId} data-cross-project-child={child.sessionId} className="flex items-center justify-between gap-2 text-[12px] text-muted">
										<span className="min-w-0 truncate">
											<span className="font-mono text-ink">{child.sessionId.slice(0, 12)}</span>
											{child.agentType ? ` · ${child.agentType}` : ""}
										</span>
										<span className="shrink-0 font-mono text-[11px] text-subtle">{child.projectName || child.projectKey || "other project"}</span>
									</li>
								))}
							</ul>
						</Callout>
					</div>
				)}

				<label htmlFor={inputId} className="mt-3 block text-[12px] text-muted">
					Type <code className="font-mono text-ink">{target.project}</code> to confirm
				</label>
				<Input ref={inputRef} id={inputId} value={typed} onChange={(e) => setTyped(e.target.value)} spellCheck={false} autoComplete="off" className="mt-1 font-sans text-[13px]" />
				{error && (
					<div role="alert" className="mt-2 text-[12px] text-red" data-delete-project-error="">
						Could not delete it: {error}
					</div>
				)}
				<div className="mt-4 flex justify-end gap-2">
					<Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
						Cancel
					</Button>
					<Button type="submit" variant="destructive" disabled={!matches || busy || count.isPending || Boolean(candidates?.length)}>
						Delete project
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

function PublishingConflictCard({ conflict, onResolved }: { conflict: PublishingConflict; onResolved: (message: string) => void }) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [selected, setSelected] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const submitResolution = async (run: () => Promise<unknown>, message: string) => {
		setBusy(true);
		setError(null);
		try {
			queryClient.setQueryData(PUBLISHING_KEY, await run());
			void queryClient.invalidateQueries({ queryKey: CONFLICTS_KEY });
			onResolved(message);
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div data-publishing-conflict={conflict.legacyName}>
			<Callout tone="yellow" title={`Publishing conflict for “${conflict.legacyName}”`}>
				<p className="text-[12px] text-muted">
					Multiple canonical projects matched the legacy published name <code className="code-chip">{conflict.legacyName}</code>. All matching projects were held private to prevent accidental disclosure. Select which should be public:
				</p>
				<ul className="mt-2 space-y-1.5">
					{conflict.candidates.map((candidate) => (
						<li key={candidate}>
							<label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink">
								<input
									type="checkbox"
									checked={selected.includes(candidate)}
									disabled={busy}
									onChange={() => setSelected((cur) => (cur.includes(candidate) ? cur.filter((k) => k !== candidate) : [...cur, candidate]))}
									data-conflict-candidate={candidate}
									className="accent-accent"
								/>
								<span className="break-all font-mono">{candidate}</span>
							</label>
						</li>
					))}
				</ul>
				{error && (
					<p role="alert" className="mt-2 text-[12px] text-red">
						{error}
					</p>
				)}
				<div className="mt-3 flex flex-wrap items-center gap-1.5">
					<Button
						type="button"
						disabled={busy}
						onClick={() =>
							void submitResolution(
								() => api.resolvePublishingConflict(conflict.legacyName, selected),
								selected.length > 0
									? `Resolved publishing conflict for “${conflict.legacyName}” (${plural(selected.length, "project")} published).`
									: `Resolved publishing conflict for “${conflict.legacyName}” (all kept private).`,
							)
						}
						data-conflict-resolve={conflict.legacyName}
					>
						{busy ? "Saving…" : "Save selection"}
					</Button>
					<Button
						type="button"
						variant="outline"
						disabled={busy}
						onClick={() =>
							void submitResolution(
								() => api.dismissPublishingConflict(conflict.legacyName),
								`Kept all “${conflict.legacyName}” projects private.`,
							)
						}
						data-conflict-dismiss={conflict.legacyName}
					>
						Keep all private
					</Button>
				</div>
			</Callout>
		</div>
	);
}

function AdoptLocalProjectsSection({ candidates, onAdopted }: { candidates: readonly AdoptLocalCandidate[]; onAdopted: (message: string) => void }) {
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
			<h2 id="adopt-local-title" className="text-[14px] font-semibold text-ink">
				Adopt local projects
			</h2>
			<p className="mt-0.5 text-[12px] text-muted">
				Local directories that later gained a git remote can be adopted into their canonical repository key so older sessions, memories, and Herder runs stay together.
			</p>
			{error && (
				<div role="alert" className="mt-3 text-[12px] text-red">
					{error}
				</div>
			)}
			<ul className="mt-3 border-t border-line">
				{candidates.map((candidate) => (
					<li
						key={`${candidate.fromKey}->${candidate.toKey}`}
						data-adopt-candidate={candidate.fromKey}
						className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-2.5 text-[13px]"
					>
						<div className="min-w-0 flex-1 space-y-0.5">
							<div className="flex flex-wrap items-center gap-2">
								<span className="font-medium text-ink">{candidate.projectName || candidate.projectRoot}</span>
								<span className="text-[12px] text-subtle tnum">
									{plural(candidate.sessionCount, "local session")}
									{candidate.herderRunCount > 0 ? ` · ${plural(candidate.herderRunCount, "Herder run")}` : ""}
									{candidate.hasMemory ? " · memory" : ""}
								</span>
							</div>
							<div className="truncate font-mono text-[11px] text-subtle">
								{candidate.fromKey} → {candidate.toKey}
							</div>
						</div>
						<Button type="button" variant="outline" disabled={busyKey !== null} onClick={() => void adopt(candidate)} data-adopt-local-btn={candidate.fromKey}>
							<Icon name="link" size={12} />
							<span>{busyKey === candidate.fromKey ? "Adopting…" : "Adopt into repository"}</span>
						</Button>
					</li>
				))}
			</ul>
		</section>
	);
}

export function DirectProvidersSection({
	workspace,
	defaultOpen = false,
	initialNodeId,
	onFeedback,
}: {
	workspace?: SettingsWorkspaceContext;
	defaultOpen?: boolean;
	initialNodeId?: string;
	onFeedback?: (message: string) => void;
}) {
	const readyNodes = useMemo(() => (workspace?.nodes ?? []).filter((n) => n.link.kind === "ready"), [workspace?.nodes]);
	const [open, setOpen] = useState(defaultOpen || Boolean(initialNodeId));
	const [selectedNodeId, setSelectedNodeId] = useState(() => initialNodeId || readyNodes[0]?.info.id || "");

	useEffect(() => {
		if (defaultOpen || initialNodeId) setOpen(true);
		if (initialNodeId) setSelectedNodeId(initialNodeId);
	}, [defaultOpen, initialNodeId]);

	useEffect(() => {
		if (readyNodes.length > 0 && !readyNodes.some((n) => n.info.id === selectedNodeId)) setSelectedNodeId(readyNodes[0]!.info.id);
	}, [readyNodes, selectedNodeId]);

	if (!workspace?.client) return null;
	const activeNode = readyNodes.find((n) => n.info.id === selectedNodeId) ?? readyNodes[0];

	return (
		<section className="mt-8 border-t border-line pt-5" aria-labelledby="direct-providers-title" data-direct-providers-section="">
			<SettingsDisclosure
				open={open}
				onToggle={() => setOpen((v) => !v)}
				iconSize={14}
				title={
					<h2 id="direct-providers-title" className="text-[14px] font-semibold text-ink">
						Direct providers (per-node)
					</h2>
				}
				titleClassName=""
				subtitle="Optional local OAuth or API-key logins stored only on an individual node over E2E RPC."
				badge={<span className="text-[11px] text-subtle">Advanced</span>}
				buttonClassName="gap-3"
				buttonAttrs={{ "data-direct-providers-toggle": "" }}
				panelClassName="mt-3 pl-5"
			>
				{!activeNode ? (
					<p className="text-[12px] text-muted">
						Connect at least one online node in Workspace to configure direct per-node provider logins. Global Magpie settings above work even while nodes are offline.
					</p>
				) : (
					<>
						{readyNodes.length > 1 && (
							<div className="mb-2.5 flex items-center justify-between gap-2">
								<span className="text-[12px] text-muted">Target node</span>
								<select
									value={activeNode.info.id}
									onChange={(e) => setSelectedNodeId(e.target.value)}
									aria-label="Select node for direct providers"
									className="h-7 rounded-[4px] border border-line-strong bg-raised px-2 text-[12px] text-ink outline-none focus:border-accent"
								>
									{readyNodes.map((node) => (
										<option key={node.info.id} value={node.info.id}>
											{node.info.name}
										</option>
									))}
								</select>
							</div>
						)}
						<ModelsPanel
							key={activeNode.info.id}
							nodeId={activeNode.info.id}
							nodeName={activeNode.info.name}
							client={workspace.client}
							embedded
							onChanged={workspace.onRefreshAllModels}
							onFeedback={onFeedback}
						/>
					</>
				)}
			</SettingsDisclosure>
		</section>
	);
}

/** Alias preserving existing imports while serving the upgraded fleet + drill-down Nodes UI. */
export const NodesFleetSection = NodesSettingsSection;

export function AppearanceSection({ onFeedback, hideHeading = false }: { onFeedback?: (message: string) => void; hideHeading?: boolean } = {}) {
	const [pref, setPref] = useState<ThemePreference>(() => readThemePreference());

	useEffect(() => subscribeThemePreference(() => setPref(readThemePreference())), []);

	const choose = (next: ThemePreference) => {
		setPref(next);
		applyThemePreference(next);
		onFeedback?.(`Theme set to ${THEME_OPTIONS.find((opt) => opt.id === next)?.label ?? "System"}`);
	};

	return (
		<section aria-labelledby={hideHeading ? undefined : "appearance-title"} aria-label={hideHeading ? "Appearance" : undefined} data-appearance-section="">
			{!hideHeading && (
				<h2 id="appearance-title" className="text-[14px] font-semibold text-ink">
					Appearance
				</h2>
			)}
			<div className={hideHeading ? undefined : "mt-3 border-t border-line"}>
				<SettingRow
					stackOnMobile
					title="Color theme"
					description="Follows your OS setting when set to System."
					right={
						<ToggleGroup size="sm" aria-label="Color theme" value={[pref]} onValueChange={(values) => values[0] && choose(values[0] as ThemePreference)}>
							{THEME_OPTIONS.map((opt) => (
								<ToggleGroupItem key={opt.id} size="sm" value={opt.id} role="radio" aria-checked={pref === opt.id} data-settings-theme-option={opt.id} className="gap-1.5">
									<Icon name={opt.icon} size={13} />
									<span>{opt.label}</span>
								</ToggleGroupItem>
							))}
						</ToggleGroup>
					}
				/>
			</div>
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
	const extraConflicts = useQuery({
		queryKey: CONFLICTS_KEY,
		queryFn: () => tolerate404(() => api.publishingConflicts(), { conflicts: [] }),
		enabled: settings.isSuccess && settings.data.conflicts === undefined,
		retry: false,
	});
	const adoptCandidates = useQuery({
		queryKey: ADOPT_CANDIDATES_KEY,
		queryFn: () => tolerate404(() => api.projectAdoptCandidates(), { candidates: [] }),
		retry: false,
	});
	const update = useMutation({
		mutationFn: ({ project, projectKey, published }: { project: string; projectKey?: string; published: boolean }) =>
			api.setPublished(project, published, projectKey),
		onSuccess: (value, vars) => {
			queryClient.setQueryData(PUBLISHING_KEY, value);
			onFeedback?.(vars.published ? `Published ${vars.project}` : `Made ${vars.project} private`);
		},
	});
	const [deleting, setDeleting] = useState<DeletingTarget | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [filter, setFilter] = useState("");

	const conflicts: readonly PublishingConflict[] = settings.data?.conflicts ?? extraConflicts.data?.conflicts ?? [];
	const nameCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of settings.data?.projects ?? []) counts.set(item.project, (counts.get(item.project) ?? 0) + 1);
		return counts;
	}, [settings.data?.projects]);

	const filteredProjects = useMemo(() => {
		const list = settings.data?.projects ?? [];
		const q = filter.trim().toLowerCase();
		return q ? list.filter((e) => `${e.project} ${e.projectKey ?? ""}`.toLowerCase().includes(q)) : list;
	}, [filter, settings.data?.projects]);

	const statsLinkCls = "inline-flex items-center gap-1 font-medium text-ink hover:underline underline-offset-2";
	const statsLinkBody = (
		<>
			<span>Statistics › Visitors</span>
			<Icon name="arrowRight" size={12} />
		</>
	);

	return (
		<div className={className} data-publishing-data-section="">
			{conflicts.length > 0 && (
				<div className="mb-6 space-y-2.5" data-publishing-conflicts="">
					{conflicts.map((conflict) => (
						<PublishingConflictCard key={conflict.legacyName} conflict={conflict} onResolved={setNotice} />
					))}
				</div>
			)}

			<section aria-labelledby="publishing-title">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h2 id="publishing-title" className="text-[14px] font-semibold text-ink">
						Published projects
					</h2>
					<div className="flex items-center gap-2">
						{(settings.data?.projects.length ?? 0) > 3 && (
							<Input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter…" aria-label="Filter projects" className="w-[160px] font-sans" />
						)}
						<Link
							to="/public"
							target="_blank"
							rel="noreferrer"
							className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-line-strong bg-raised px-2.5 text-[12px] font-medium text-ink transition-colors duration-[120ms] hover:bg-hover"
						>
							<span>Public gallery</span>
							<Icon name="external" size={12} />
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
							const qualifiedLabel = duplicateName && projectKey ? `${project} (${projectKey})` : project;
							const publicHref = projectKey ? `/public?projectKey=${encodeURIComponent(projectKey)}` : `/public?project=${encodeURIComponent(project)}`;
							return (
								<li
									key={projectKey ?? project}
									className="flex items-center justify-between gap-3 border-b border-line py-2.5 text-[13px]"
									data-publishing-project={project}
									{...(projectKey ? { "data-publishing-project-key": projectKey } : {})}
								>
									<div className="flex min-w-0 flex-1 items-center gap-2.5">
										<span className={cx("shrink-0", published ? "text-green" : "text-subtle")} title={published ? "Public in gallery" : "Private"}>
											<Icon name={published ? "globe" : "lock"} size={14} />
										</span>
										<div className="min-w-0 flex-1">
											<div className="flex items-center gap-2">
												<span className="truncate font-medium text-ink">{project}</span>
												<span className="shrink-0 text-[11px] text-subtle tnum">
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
											{projectKey && (duplicateName || projectKey.startsWith("repo:") || projectKey.startsWith("local:")) && (
												<div className="truncate font-mono text-[11px] text-subtle">{projectKey}</div>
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
												className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
											>
												<Icon name="external" size={13} />
											</Link>
										) : (
											<span className="w-6 shrink-0" aria-hidden="true" />
										)}
										<Switch
											checked={published}
											disabled={update.isPending}
											aria-label={`Publish ${qualifiedLabel}`}
											onCheckedChange={(next) => update.mutate({ project, ...(projectKey ? { projectKey } : {}), published: next })}
										/>
										<button
											type="button"
											onClick={() => {
												setNotice(null);
												setDeleting({ project, ...(projectKey ? { projectKey } : {}) });
											}}
											title={`Delete project ${project}…`}
											aria-label={`Delete project ${qualifiedLabel}`}
											className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-red-soft hover:text-red"
										>
											<Icon name="trash" size={13} />
										</button>
									</div>
								</li>
							);
						})}
					</ul>
				)}

				<p className="mt-2.5 text-[12px] text-muted">
					Publishing includes existing and future trajectories; captured raw provider requests stay private. Unpublishing removes public access but cannot recall copies visitors already saved.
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

			<div className="mt-8 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4 text-[12px] text-muted">
				<span>Public traffic &amp; visitor origins live in Statistics.</span>
				{onOpenStatisticsVisitors ? (
					<button type="button" onClick={onOpenStatisticsVisitors} data-open-statistics-visitors="" className={statsLinkCls}>
						{statsLinkBody}
					</button>
				) : (
					<Link to="/statistics?view=visitors" data-open-statistics-visitors="" className={statsLinkCls}>
						{statsLinkBody}
					</Link>
				)}
			</div>
		</div>
	);
}

/** Kept exported for legacy imports; Publishing now lives inside Settings › Publishing & Data. */
export function ArchivePublishingPage() {
	return (
		<Page className="pb-24">
			<PageTitle>Publishing</PageTitle>
			<PublishingDataSection className="mt-5" />
		</Page>
	);
}

function resolveInitialSection(routeSection: string | undefined, initialTab: SettingsTab | ClientSettingsSection | undefined): ClientSettingsSection {
	if (routeSection && isClientSettingsSection(routeSection)) return routeSection;
	if (initialTab && isClientSettingsSection(initialTab)) return initialTab;
	return "general";
}

export function SettingsPage({ initialTab, workspace }: SettingsPageProps = {}) {
	const params = useParams<{ section?: string; nodeId?: string }>();
	const navigate = useNavigate();
	const desktop = useDesktop();
	const workspaceMode = useWorkspaceMode();
	const health = useHealth();
	const signOut = useSignOut();

	const hasRouteParams = params.section !== undefined || params.nodeId !== undefined;
	const derivedSection = resolveInitialSection(params.section, initialTab);
	const [localSection, setLocalSection] = useState<ClientSettingsSection>(derivedSection);
	const [localNodeId, setLocalNodeId] = useState<string | null>(params.nodeId ?? null);

	useEffect(() => setLocalSection(resolveInitialSection(params.section, initialTab)), [params.section, initialTab]);
	useEffect(() => {
		if (params.nodeId !== undefined) setLocalNodeId(params.nodeId);
		else if (params.section !== "nodes") setLocalNodeId(null);
	}, [params.nodeId, params.section]);

	const activeSection: ClientSettingsSection = hasRouteParams ? derivedSection : localSection;
	const activeNodeId: string | null = params.nodeId ?? localNodeId;

	return (
		<div className="relative h-full w-full">
			<ClientSettingsView
				section={activeSection}
				onSelectSection={(next) => {
					setLocalSection(next);
					setLocalNodeId(null);
					if (hasRouteParams || !initialTab) navigate(`/settings/${next}`, { replace: true });
				}}
				selectedNodeId={activeNodeId}
				onSelectNodeId={(nodeId) => {
					setLocalNodeId(nodeId);
					if (hasRouteParams || !initialTab) navigate(nodeId ? `/settings/nodes/${encodeURIComponent(nodeId)}` : "/settings/nodes", { replace: true });
				}}
				onClose={() =>
					navigate(
						workspaceMode.lastDashboardRoute && !workspaceMode.lastDashboardRoute.startsWith("/settings")
							? workspaceMode.lastDashboardRoute
							: desktop.bridge
								? "/workspace"
								: "/",
					)
				}
				backLabel={desktop.bridge ? "Back to workspace" : "Back to Pika"}
				darwinDesktop={desktop.bridge?.platform === "darwin"}
				workspace={workspace}
				{...(health.data?.version ? { version: health.data.version } : {})}
				{...(health.data?.revision ? { revision: health.data.revision } : {})}
				onDocs={() => navigate("/docs")}
				onOpenStatisticsVisitors={() => navigate("/statistics?view=visitors")}
				{...(signOut ? { onSignOut: () => void signOut() } : {})}
			/>
		</div>
	);
}
