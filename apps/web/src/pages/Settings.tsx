import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { MagpieSettingsSection } from "../components/MagpieSettingsSection";
import { BUTTON, Callout, cx, Dialog, EmptyState, ErrorState, Page, PageTitle, Pill, SkeletonLines, Switch } from "../components/ui";
import { VisitorOriginsSection } from "../components/VisitorOrigins";
import { ambiguousProjectCandidates, ApiError, useApi, type PublishingProjectEntry } from "../lib/api";
import { getDesktopBridge, useDesktop } from "../lib/desktop";
import { formatCount, plural } from "../lib/format";
import { applyThemePreference, readThemePreference, type ThemePreference } from "../lib/theme";
import type { AdoptLocalCandidate, NodeSummary, PublishingConflict } from "../lib/types";
import type { NodesClient, NodeView } from "../nodes/client";
import { ModelsPanel } from "../nodes/ModelsPanel";

const PUBLISHING_KEY = ["settings", "publishing"] as const;
const CONFLICTS_KEY = ["settings", "publishing", "conflicts"] as const;
const ADOPT_CANDIDATES_KEY = ["projects", "adopt-candidates"] as const;
const NODES_LIST_KEY = ["settings", "nodes"] as const;

/** The published projects table's columns: the project, its trajectories, its status, and its switch. */
const ROW = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-1.5 sm:grid-cols-[minmax(0,1fr)_132px_minmax(0,220px)_auto]";
const INPUT = "mt-1 h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[13px] outline-none focus:border-accent";

export type SettingsTab = "all" | "models" | "nodes" | "appearance" | "publishing";

export interface SettingsWorkspaceContext {
	client?: NodesClient | null;
	nodes?: readonly NodeView[];
	onRefreshAllModels?: () => void;
	onAddNode?: () => void;
}

export interface SettingsPageProps {
	/** Initial tab (`"all"` on standalone `/settings`; `"models"` when opened inside Workspace). */
	initialTab?: SettingsTab;
	/** Optional live Workspace node-client context for per-node direct provider auth & fleet actions. */
	workspace?: SettingsWorkspaceContext;
}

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
					<div className="mt-3 space-y-2 rounded-[4px] border border-yellow-glyph/40 bg-sidebar/60 p-3" data-ambiguous-project-candidates="">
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
					<div className="mt-3 rounded-[4px] border border-yellow-glyph/40 bg-sidebar/60 p-3 text-[12.5px]" data-cross-project-children="">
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
			className="border-l-2 border-yellow-glyph bg-sidebar/55 px-3.5 py-3 text-[13px]"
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
		<section className="mt-8 border-t border-line pt-6" aria-labelledby="adopt-local-title" data-adopt-local-section="">
			<h2 id="adopt-local-title" className="text-[14px] font-semibold text-ink">
				Adopt local projects
			</h2>
			<p className="mt-1 max-w-[72ch] text-[13px] text-muted">
				Local directories that later gained a git remote can be adopted into their canonical repository key so older sessions, memories, and Herder runs stay together.
			</p>
			{error && (
				<div role="alert" className="mt-3 text-[13px] text-red">
					{error}
				</div>
			)}
			<ul className="mt-3 max-w-[860px] border-t border-line">
				{candidates.map((candidate) => (
					<li
						key={`${candidate.fromKey}->${candidate.toKey}`}
						data-adopt-candidate={candidate.fromKey}
						className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-1 py-2.5 text-[13px] hover:bg-hover/60"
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

export function DirectProvidersSection({ workspace }: { workspace?: SettingsWorkspaceContext }) {
	const readyNodes = useMemo(
		() => (workspace?.nodes ?? []).filter((n) => n.link.kind === "ready"),
		[workspace?.nodes],
	);
	const [selectedNodeId, setSelectedNodeId] = useState<string>(() => readyNodes[0]?.info.id ?? "");

	useEffect(() => {
		if (readyNodes.length > 0 && !readyNodes.some((n) => n.info.id === selectedNodeId)) {
			setSelectedNodeId(readyNodes[0]!.info.id);
		}
	}, [readyNodes, selectedNodeId]);

	if (!workspace?.client) return null;

	const activeNode = readyNodes.find((n) => n.info.id === selectedNodeId) ?? readyNodes[0];

	return (
		<section className="mt-7 border-t border-line pt-6" aria-labelledby="direct-providers-title" data-direct-providers-section="">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 id="direct-providers-title" className="text-[14px] font-semibold text-ink">
						Direct Providers (Per-Node)
					</h2>
					<p className="mt-0.5 text-[12.5px] text-muted">
						Optional direct OAuth or API-key logins stored only on an individual node over E2E encrypted RPC.
					</p>
				</div>
				{readyNodes.length > 1 && (
					<select
						value={activeNode?.info.id ?? ""}
						onChange={(event) => setSelectedNodeId(event.target.value)}
						aria-label="Select node for direct providers"
						className="h-7 rounded-[4px] border border-line-strong bg-page px-2 text-[12px] text-ink outline-none focus:border-accent"
					>
						{readyNodes.map((node) => (
							<option key={node.info.id} value={node.info.id}>
								{node.info.name}
							</option>
						))}
					</select>
				)}
			</div>

			{!activeNode ? (
				<p className="mt-3 text-[12.5px] text-subtle">
					Connect at least one online node in Workspace to configure direct per-node provider logins. Global Magpie settings above work even while nodes are offline.
				</p>
			) : (
				<div className="mt-3 max-w-[820px]">
					<ModelsPanel
						key={activeNode.info.id}
						nodeId={activeNode.info.id}
						nodeName={activeNode.info.name}
						client={workspace.client}
						embedded
						onChanged={workspace.onRefreshAllModels}
					/>
				</div>
			)}
		</section>
	);
}

function webHubNodesUrl(origin: string | undefined, basePath: string | undefined): string | undefined {
	const cleanOrigin = origin?.trim().replace(/\/+$/, "");
	if (!cleanOrigin || !/^https?:\/\//i.test(cleanOrigin)) return undefined;
	const cleanBase = basePath && basePath !== "/" ? `/${basePath.replace(/^\/+|\/+$/g, "")}` : "";
	return `${cleanOrigin}${cleanBase}/nodes`;
}

function nodeViewToSummary(view: NodeView): NodeSummary {
	return {
		id: view.info.id,
		name: view.info.name,
		online: view.info.online,
		readAccess: false,
		legacyDeviceIds: [],
		...(view.info.publicKey ? { publicKey: view.info.publicKey } : {}),
		...(view.info.host ? { host: view.info.host, lastHost: view.info.host } : {}),
		...(view.info.connectedAt !== undefined ? { connectedAt: view.info.connectedAt } : {}),
		...(view.info.lastSeenAt !== undefined ? { lastSeenAt: view.info.lastSeenAt } : {}),
	};
}

export function NodesFleetSection({ workspace }: { workspace?: SettingsWorkspaceContext }) {
	const api = useApi();
	const desktop = useDesktop();
	const desktopBridge = desktop.bridge ?? getDesktopBridge();
	const nodesQuery = useQuery({
		queryKey: NODES_LIST_KEY,
		queryFn: async (): Promise<{ items: NodeSummary[]; restricted: boolean }> => {
			try {
				const res = await api.listNodes();
				return { items: res.items, restricted: false };
			} catch (cause) {
				if (cause instanceof ApiError && cause.status === 404) return { items: [], restricted: false };
				if (cause instanceof ApiError && cause.status === 403) return { items: [], restricted: true };
				throw cause;
			}
		},
		retry: false,
	});

	const liveById = useMemo(() => {
		const map = new Map<string, NodeView>();
		for (const view of workspace?.nodes ?? []) map.set(view.info.id, view);
		return map;
	}, [workspace?.nodes]);

	const restricted = nodesQuery.data?.restricted === true;
	const fallbackItems = useMemo(() => (workspace?.nodes ?? []).map(nodeViewToSummary), [workspace?.nodes]);
	const items = restricted ? fallbackItems : (nodesQuery.data?.items ?? []);
	const manageInBrowserUrl = webHubNodesUrl(desktop.config?.origin || api.origin, desktop.config?.basePath ?? api.base);

	return (
		<section aria-labelledby="nodes-fleet-title" data-nodes-fleet-section="">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 id="nodes-fleet-title" className="text-[14px] font-semibold text-ink">
						Nodes &amp; Fleet
					</h2>
					<p className="mt-0.5 text-[12.5px] text-muted">
						Machines paired to your Pika account. Paired nodes automatically pull synced Magpie settings on connect.
					</p>
				</div>
				{restricted && desktopBridge && manageInBrowserUrl ? (
					<button
						type="button"
						onClick={() => void desktopBridge.openExternal(manageInBrowserUrl)}
						className={cx(BUTTON.secondary, "h-8 px-3 text-[12.5px]")}
						data-settings-manage-nodes-web=""
					>
						Manage in Browser ↗
					</button>
				) : workspace?.onAddNode ? (
					<button type="button" onClick={workspace.onAddNode} className={cx(BUTTON.primary, "h-8 px-3 text-[12.5px]")} data-settings-add-node="">
						+ Add Machine / Node
					</button>
				) : (
					<Link to="/workspace" className={cx(BUTTON.secondary, "h-8 px-3 text-[12.5px]")}>
						Open Workspace ↗
					</Link>
				)}
			</div>

			{restricted && (
				<div
					className="mt-3 max-w-[820px] rounded-[4px] border border-line bg-soft px-3 py-2 text-[12px] text-muted"
					data-nodes-fleet-token-notice=""
				>
					Signed in with a desktop token (<code className="code-chip">pko_</code>). Live fleet presence is shown below; enrolling, renaming, or revoking machines requires interactive browser sign-in
					{desktopBridge && manageInBrowserUrl ? (
						<>
							{" "}
							on the{" "}
							<button
								type="button"
								onClick={() => void desktopBridge.openExternal(manageInBrowserUrl)}
								className="font-medium text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink"
							>
								web hub ↗
							</button>
							.
						</>
					) : (
						"."
					)}
				</div>
			)}

			{nodesQuery.isPending ? (
				<div className="mt-4">
					<SkeletonLines lines={3} />
				</div>
			) : nodesQuery.isError ? (
				<div className="mt-4">
					<ErrorState error={nodesQuery.error} onRetry={() => void nodesQuery.refetch()} />
				</div>
			) : items.length === 0 ? (
				<EmptyState title="No nodes paired yet">
					Add a Mac or Linux machine to run terminals, coding agents, and synced Magpie models.
				</EmptyState>
			) : (
				<div className="mt-4 max-w-[820px]">
					<div
						className="hidden grid-cols-[minmax(0,1fr)_110px_130px_140px] items-end gap-3 border-b border-line-strong pb-1.5 text-[11px] font-medium text-subtle sm:grid"
						aria-hidden="true"
					>
						<span>Node</span>
						<span>Hub</span>
						<span>Channel</span>
						<span className="text-right">Host / Version</span>
					</div>
					<ul>
						{items.map((node) => {
							const live = liveById.get(node.id);
							const linkKind = live?.link.kind;
							return (
								<li
									key={node.id}
									data-settings-node-row={node.id}
									className="grid grid-cols-1 items-center gap-2 border-b border-line py-2 text-[12.5px] hover:bg-hover/60 sm:grid-cols-[minmax(0,1fr)_110px_130px_140px] sm:gap-3"
								>
									<div className="min-w-0">
										<div className="flex items-center gap-2">
											<span className={cx("size-1.5 shrink-0 rounded-full", node.online ? "bg-green" : "bg-subtle/45")} />
											<span className="truncate font-medium text-ink">{node.name}</span>
										</div>
										<div className="truncate font-mono text-[11px] text-subtle">
											{node.host ? `${node.host} · ` : ""}
											{node.id}
										</div>
									</div>
									<div>
										<Pill tone={node.online ? "green" : "neutral"}>{node.online ? "Online" : "Offline"}</Pill>
									</div>
									<div className="text-[12px] text-muted">
										{linkKind === "ready"
											? "E2E ready"
											: linkKind
												? linkKind.replace(/_/g, " ")
												: node.online
													? "Connected"
													: "—"}
									</div>
									<div className="font-mono text-[11.5px] text-subtle sm:text-right">
										{live?.info.version || node.host || node.lastHost || "—"}
									</div>
								</li>
							);
						})}
					</ul>
				</div>
			)}
		</section>
	);
}

export function AppearanceSection() {
	const [pref, setPref] = useState<ThemePreference>(() => readThemePreference());

	const choose = (next: ThemePreference) => {
		setPref(next);
		applyThemePreference(next);
	};

	const options: readonly { id: ThemePreference; label: string }[] = [
		{ id: "light", label: "Light" },
		{ id: "dark", label: "Dark" },
		{ id: "system", label: "System" },
	];

	return (
		<section aria-labelledby="appearance-title" data-appearance-section="">
			<h2 id="appearance-title" className="text-[14px] font-semibold text-ink">
				Appearance
			</h2>
			<p className="mt-1 max-w-[72ch] text-[13px] text-muted">
				Choose how Pika renders across Workspace panes, terminals, code editors, and archive views.
			</p>

			<div className="mt-4 max-w-[820px] border-t border-line">
				<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
					<div>
						<div className="text-[13px] font-medium text-ink">Color Theme</div>
						<div className="text-[12px] text-muted">Follows your OS setting when set to System.</div>
					</div>
					<div className="inline-flex rounded-[4px] border border-line-strong bg-sidebar p-0.5" role="radiogroup" aria-label="Color theme">
						{options.map((opt) => {
							const active = pref === opt.id;
							return (
								<button
									key={opt.id}
									type="button"
									role="radio"
									aria-checked={active}
									data-settings-theme-option={opt.id}
									onClick={() => choose(opt.id)}
									className={cx(
										"h-7 rounded-[3px] px-3 text-[12px] font-medium transition-colors",
										active ? "bg-page text-ink shadow-xs" : "text-muted hover:text-ink",
									)}
								>
									{opt.label}
								</button>
							);
						})}
					</div>
				</div>

				<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
					<div>
						<div className="text-[13px] font-medium text-ink">Design System &amp; Typography</div>
						<div className="text-[12px] text-muted">Graphite Flat Compact · full-bleed tiled panes with 1px hairlines.</div>
					</div>
					<div className="font-mono text-[11.5px] text-subtle">Google Sans / Google Sans Code</div>
				</div>
			</div>
		</section>
	);
}

/**
 * Reusable Archive Publishing & Data management section (Published projects, conflict resolution,
 * project deletion, Adopt local projects, and Visitor origins).
 *
 * Rendered both inside Pika Archive's dedicated `Publishing` view and the standalone `/settings` page.
 */
export function PublishingDataSection({ className }: { className?: string } = {}) {
	const api = useApi();
	const queryClient = useQueryClient();

	const settings = useQuery({
		queryKey: PUBLISHING_KEY,
		queryFn: () => api.publishing(),
	});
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
		<>
			<section className={className} aria-labelledby="publishing-title">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<h2 id="publishing-title" className="text-[14px] font-semibold text-ink">Published projects</h2>
					<Link to="/public" target="_blank" rel="noreferrer" className="text-[12.5px] text-accent underline decoration-accent/35 underline-offset-[3px] hover:decoration-accent">Open public gallery ↗</Link>
				</div>
				<p className="mt-1 max-w-[72ch] text-[13px] text-muted">Choose which projects anyone can browse without signing in. Projects are private until you publish them.</p>
				<div className="mt-3 max-w-[860px]">
					<Callout title="Publishing includes existing and future trajectories">
						<p className="text-[12.5px]">Visitors can read prompts, responses, thinking, tool inputs and outputs, images, raw session entries, and session metadata. Captured provider requests stay private. Unpublishing removes public access; it cannot recall copies visitors already saved.</p>
					</Callout>
				</div>
				<p className="mt-2.5 max-w-[72ch] text-[12.5px] text-muted">A project is the repository or working directory name shown in pika. Matching names across machines and directories share this setting when they resolve to the same canonical project key.</p>
				{notice && <div className="mt-3" role="status"><Callout title={notice} /></div>}
				{conflicts.length > 0 && (
					<div className="mt-3 max-w-[860px] space-y-2.5" data-publishing-conflicts="">
						{conflicts.map((conflict) => (
							<PublishingConflictCard
								key={conflict.legacyName}
								conflict={conflict}
								onResolved={(message) => setNotice(message)}
							/>
						))}
					</div>
				)}
				{update.isError && <div className="mt-3"><ErrorState error={update.error} onRetry={() => update.variables && update.mutate(update.variables)} /></div>}
				{settings.isPending ? <div className="mt-5"><SkeletonLines /></div> : settings.isError ? (
					<ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
				) : settings.data.projects.length === 0 ? (
					<EmptyState title="No projects yet">Projects appear here after their first session is uploaded.</EmptyState>
				) : (
					<div className="mt-5">
						<div className={cx(ROW, "hidden h-7 items-end border-b border-line-strong pb-1 text-[11.5px] font-medium text-subtle sm:grid")} aria-hidden="true">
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
												<Link to={publicHref} target="_blank" rel="noreferrer" className="truncate text-[12.5px] text-accent underline decoration-accent/35 underline-offset-[3px] hover:decoration-accent">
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
		</>
	);
}

/** Dedicated Pika Archive view for Publishing & Data (public gallery visibility, conflicts, adopt local, visitor origins). */
export function ArchivePublishingPage() {
	return (
		<Page className="pb-24">
			<PageTitle>Publishing</PageTitle>
			<PublishingDataSection className="mt-5" />
		</Page>
	);
}

const TABS: readonly { id: Exclude<SettingsTab, "all">; label: string }[] = [
	{ id: "models", label: "Models & Magpie" },
	{ id: "nodes", label: "Nodes & Fleet" },
	{ id: "appearance", label: "Appearance" },
	{ id: "publishing", label: "Publishing & Data" },
];

export function SettingsPage({ initialTab = "all", workspace }: SettingsPageProps = {}) {
	const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);

	useEffect(() => {
		setActiveTab(initialTab);
	}, [initialTab]);

	const showModels = activeTab === "all" || activeTab === "models";
	const showNodes = activeTab === "nodes";
	const showAppearance = activeTab === "all" || activeTab === "appearance";
	const showPublishing = activeTab === "all" || activeTab === "publishing";

	return (
		<Page className="pb-24">
			<PageTitle>Settings</PageTitle>

			{/* Flat underline section navigation */}
			<nav className="mt-5 flex flex-wrap items-center gap-1 border-b border-line" aria-label="Settings sections" data-settings-tabs="">
				{initialTab === "all" && (
					<button
						type="button"
						onClick={() => setActiveTab("all")}
						aria-current={activeTab === "all" ? "page" : undefined}
						data-settings-tab="all"
						className={cx(
							"-mb-px border-b-2 px-2.5 py-2 text-[12.5px] font-medium transition-colors",
							activeTab === "all"
								? "border-ink text-ink"
								: "border-transparent text-muted hover:text-ink",
						)}
					>
						All
					</button>
				)}
				{TABS.map((tab) => {
					const active = activeTab === tab.id;
					return (
						<button
							key={tab.id}
							type="button"
							onClick={() => setActiveTab(tab.id)}
							aria-current={active ? "page" : undefined}
							data-settings-tab={tab.id}
							className={cx(
								"-mb-px border-b-2 px-2.5 py-2 text-[12.5px] font-medium transition-colors",
								active ? "border-ink text-ink" : "border-transparent text-muted hover:text-ink",
							)}
						>
							{tab.label}
						</button>
					);
				})}
			</nav>

			{showModels && (
				<div className="mt-6">
					<MagpieSettingsSection onSynced={workspace?.onRefreshAllModels} />
					<DirectProvidersSection workspace={workspace} />
				</div>
			)}

			{showNodes && (
				<div className="mt-6">
					<NodesFleetSection workspace={workspace} />
				</div>
			)}

			{showAppearance && (
				<div className={cx(activeTab === "all" ? "mt-8 border-t border-line pt-6" : "mt-6")}>
					<AppearanceSection />
				</div>
			)}

			{showPublishing && (
				<PublishingDataSection className={cx(activeTab === "all" ? "mt-8 border-t border-line pt-6" : "mt-6")} />
			)}
		</Page>
	);
}
