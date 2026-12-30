/**
 * Unified workspace projects hook (`RFC-016` §6.2):
 * - Preserves 100% backward-compatible `keys`, `keysVersion`, `presentation`, and `projects` (`WorkspaceProjectsSnapshot`).
 * - Loads M:N logical Projects from `GET /api/v1/projects`, gracefully falling back to `GET /api/v1/workspace/projects`
 *   on older servers that do not expose `/api/v1/projects` yet.
 * - Exposes reactive M:N CRUD helpers (`refreshLogicalProjects`, `createLogicalProject`, `updateLogicalProject`,
 *   `deleteLogicalProject`, `linkRepo`, `unlinkRepo`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ApiError, type PikaApi, type WorkspaceProjectRow } from "../../lib/api";
import type { LogicalProject, ProjectRepoLink } from "../../lib/types";
import type { NodesSnapshot } from "../client";
import { sanitize } from "../contract";
import {
	keyItemOf,
	ProjectKeys,
	WorkspaceProjects,
	type WorkspaceProjectsSnapshot,
} from "../workspace-projects";
import {
	formatRepoKeyLabel,
	isCanonicalRepoKey,
	resolveCheckoutRepoKey,
	sortLogicalProjects,
} from "./projectContext";
import type { KnownRepoOption } from "./ProjectManagerDialog";

export interface UseWorkspaceProjectsResult {
	keys: ProjectKeys;
	keysVersion: number;
	presentation: WorkspaceProjects;
	projects: WorkspaceProjectsSnapshot;
	logicalProjects: LogicalProject[];
	logicalProjectsLoaded: boolean;
	logicalProjectsError: string | undefined;
	refreshLogicalProjects: () => Promise<LogicalProject[]>;
	createLogicalProject: (body: { name?: string; collapsed?: boolean; repos?: string[]; key?: string }) => Promise<LogicalProject>;
	updateLogicalProject: (
		id: string,
		body: { name?: string | null; collapsed?: boolean; published?: boolean },
	) => Promise<LogicalProject>;
	deleteLogicalProject: (id: string) => Promise<{ deleted: boolean }>;
	linkRepo: (projectId: string, repoKey: string, options?: { isLegacyDefault?: boolean }) => Promise<ProjectRepoLink[]>;
	unlinkRepo: (projectId: string, repoKey: string) => Promise<{ projectId: string; repoKey: string; unlinked: boolean }>;
}

const EMPTY_SNAPSHOT: NodesSnapshot = { status: "loading", nodes: [] };

function isOlderServerProjectsFallback(cause: unknown): boolean {
	return cause instanceof ApiError && (cause.status === 404 || cause.status === 405 || cause.status === 501);
}

function legacyRowToLogicalProject(row: WorkspaceProjectRow): LogicalProject {
	const canonical = isCanonicalRepoKey(row.key) ? row.key : null;
	return {
		id: row.key,
		key: row.key,
		name: row.name,
		collapsed: row.collapsed,
		published: false,
		repos: canonical
			? [
					{
						projectId: row.key,
						repoKey: canonical,
						isLegacyDefault: true,
						reboundTo: null,
						createdAt: row.updatedAt,
						updatedAt: row.updatedAt,
					},
				]
			: [],
		createdAt: row.updatedAt,
		updatedAt: row.updatedAt,
	};
}

function upsertProject(list: readonly LogicalProject[], next: LogicalProject): LogicalProject[] {
	const index = list.findIndex((item) => item.id === next.id);
	const merged = index >= 0 ? list.map((item, i) => (i === index ? next : item)) : [...list, next];
	return sortLogicalProjects(merged);
}

function primaryKeyOf(projectId: string, repos: readonly ProjectRepoLink[]): string {
	const active = repos.filter((link) => link.reboundTo == null);
	return active.find((link) => link.isLegacyDefault)?.repoKey ?? active[0]?.repoKey ?? projectId;
}

/** Collects deduplicated canonical `repo:` / `local:` keys from connected nodes' checkouts (never legacy Deck keys). */
export function collectKnownReposFromSnapshot(
	snapshot: NodesSnapshot | undefined,
	keys: ProjectKeys,
): KnownRepoOption[] {
	if (!snapshot) return [];
	const seen = new Set<string>();
	const rawOptions: Array<{ repoKey: string; baseLabel: string; isLocal: boolean }> = [];
	for (const view of snapshot.nodes) {
		const nodeId = view.info.id;
		const agentKeyByCheckoutId = new Map<string, string>();
		for (const agent of view.agents ?? []) {
			const rawKey = agent.projectKey?.trim();
			if (agent.checkoutId && rawKey && isCanonicalRepoKey(rawKey) && !agentKeyByCheckoutId.has(agent.checkoutId)) {
				agentKeyByCheckoutId.set(agent.checkoutId, rawKey);
			}
		}
		for (const checkout of view.checkouts ?? []) {
			const serverKey = keys.keyOf(keyItemOf(nodeId, checkout));
			const remoteOrServerKey = resolveCheckoutRepoKey(checkout, serverKey);
			const canonical =
				remoteOrServerKey ??
				agentKeyByCheckoutId.get(checkout.id) ??
				resolveCheckoutRepoKey(checkout, null, nodeId);
			if (!canonical || seen.has(canonical)) continue;
			seen.add(canonical);
			const isLocal = canonical.startsWith("local:");
			const checkoutLabel = sanitize(checkout.name || checkout.project || "").trim();
			const baseLabel = isLocal && checkoutLabel
				? `${checkoutLabel} · ${view.info.name}`
				: formatRepoKeyLabel(canonical);
			rawOptions.push({ repoKey: canonical, baseLabel, isLocal });
		}
	}
	const localLabelCounts = new Map<string, number>();
	for (const opt of rawOptions) {
		if (!opt.isLocal) continue;
		const key = opt.baseLabel.toLowerCase();
		localLabelCounts.set(key, (localLabelCounts.get(key) ?? 0) + 1);
	}
	const options: KnownRepoOption[] = rawOptions.map((opt) => {
		if (opt.isLocal && (localLabelCounts.get(opt.baseLabel.toLowerCase()) ?? 0) > 1) {
			const hashSuffix = opt.repoKey.slice(opt.repoKey.lastIndexOf(":") + 1, opt.repoKey.lastIndexOf(":") + 9);
			return { repoKey: opt.repoKey, label: `${opt.baseLabel} (${hashSuffix})` };
		}
		return { repoKey: opt.repoKey, label: opt.baseLabel };
	});
	return options.sort((a, b) => (a.label ?? a.repoKey).localeCompare(b.label ?? b.repoKey, "en", { sensitivity: "base" }));
}

export function useWorkspaceProjects(
	api: PikaApi,
	snapshot: NodesSnapshot = EMPTY_SNAPSHOT,
): UseWorkspaceProjectsResult {
	const keys = useMemo(() => new ProjectKeys(async (items) => (await api.workspaceProjectKeys(items)).keys), [api]);
	const presentation = useMemo(
		() =>
			new WorkspaceProjects({
				list: () => api.workspaceProjects(),
				patch: (key, body) => api.patchWorkspaceProject(key, body),
				remove: (key) => api.deleteWorkspaceProject(key),
			}),
		[api],
	);

	useEffect(() => () => keys.dispose(), [keys]);
	useEffect(() => void presentation.load(), [presentation]);

	const keysVersion = useSyncExternalStore(keys.subscribe, keys.getVersion);
	const projects = useSyncExternalStore(presentation.subscribe, presentation.getSnapshot);

	useEffect(() => {
		keys.want(
			snapshot.nodes.flatMap((view) => (view.checkouts ?? []).map((checkout) => keyItemOf(view.info.id, checkout))),
		);
	}, [keys, snapshot]);

	const [logicalProjects, setLogicalProjects] = useState<LogicalProject[]>([]);
	const [logicalProjectsLoaded, setLogicalProjectsLoaded] = useState(false);
	const [logicalProjectsError, setLogicalProjectsError] = useState<string | undefined>(undefined);
	const mountedRef = useRef(true);
	const reqSeqRef = useRef(0);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const refreshLogicalProjects = useCallback(async (): Promise<LogicalProject[]> => {
		const seq = ++reqSeqRef.current;
		try {
			const res = await api.projects();
			const sorted = sortLogicalProjects(Array.isArray(res?.projects) ? res.projects : []);
			if (mountedRef.current && reqSeqRef.current === seq) {
				setLogicalProjects(sorted);
				setLogicalProjectsError(undefined);
				setLogicalProjectsLoaded(true);
			}
			return sorted;
		} catch (cause) {
			if (isOlderServerProjectsFallback(cause)) {
				try {
					const fallback = await api.workspaceProjects();
					const mapped = sortLogicalProjects((fallback?.projects ?? []).map(legacyRowToLogicalProject));
					if (mountedRef.current && reqSeqRef.current === seq) {
						setLogicalProjects(mapped);
						setLogicalProjectsError(undefined);
						setLogicalProjectsLoaded(true);
					}
					return mapped;
				} catch (fallbackCause) {
					if (mountedRef.current && reqSeqRef.current === seq) {
						setLogicalProjects([]);
						setLogicalProjectsError(fallbackCause instanceof Error ? fallbackCause.message : String(fallbackCause));
						setLogicalProjectsLoaded(true);
					}
					return [];
				}
			}
			if (mountedRef.current && reqSeqRef.current === seq) {
				setLogicalProjectsError(cause instanceof Error ? cause.message : String(cause));
				setLogicalProjectsLoaded(true);
			}
			return [];
		}
	}, [api]);

	useEffect(() => {
		void refreshLogicalProjects();
	}, [refreshLogicalProjects]);

	const createLogicalProject = useCallback(
		async (body: { name?: string; collapsed?: boolean; repos?: string[]; key?: string }): Promise<LogicalProject> => {
			const created = await api.createProject(body);
			if (mountedRef.current) {
				setLogicalProjects((current) => upsertProject(current, created));
				setLogicalProjectsError(undefined);
			}
			void presentation.load();
			return created;
		},
		[api, presentation],
	);

	const updateLogicalProject = useCallback(
		async (
			id: string,
			body: { name?: string | null; collapsed?: boolean; published?: boolean },
		): Promise<LogicalProject> => {
			const updated = await api.patchProject(id, body);
			if (mountedRef.current) {
				setLogicalProjects((current) => upsertProject(current, updated));
				setLogicalProjectsError(undefined);
			}
			void presentation.load();
			return updated;
		},
		[api, presentation],
	);

	const deleteLogicalProject = useCallback(
		async (id: string): Promise<{ deleted: boolean }> => {
			const res = await api.deleteProject(id);
			if (mountedRef.current) {
				setLogicalProjects((current) => current.filter((project) => project.id !== id));
				setLogicalProjectsError(undefined);
			}
			void presentation.load();
			return res;
		},
		[api, presentation],
	);

	const linkRepo = useCallback(
		async (
			projectId: string,
			repoKey: string,
			options?: { isLegacyDefault?: boolean },
		): Promise<ProjectRepoLink[]> => {
			const trimmed = repoKey.trim();
			if (!isCanonicalRepoKey(trimmed)) {
				throw new Error(
					"Repository key must be a canonical repo:https://... or local:<nodeId>:<16-hex> key.",
				);
			}
			const res = await api.linkProjectRepo(projectId, {
				repoKey: trimmed,
				...(options?.isLegacyDefault !== undefined ? { isLegacyDefault: options.isLegacyDefault } : {}),
			});
			if (mountedRef.current) {
				setLogicalProjects((current) =>
					sortLogicalProjects(
						current.map((project) =>
							project.id === projectId
								? {
										...project,
										key: primaryKeyOf(project.id, res.repos),
										repos: res.repos,
									}
								: project,
						),
					),
				);
				setLogicalProjectsError(undefined);
			}
			return res.repos;
		},
		[api],
	);

	const unlinkRepo = useCallback(
		async (
			projectId: string,
			repoKey: string,
		): Promise<{ projectId: string; repoKey: string; unlinked: boolean }> => {
			const trimmed = repoKey.trim();
			const res = await api.unlinkProjectRepo(projectId, trimmed);
			if (mountedRef.current) {
				setLogicalProjects((current) =>
					sortLogicalProjects(
						current.map((project) => {
							if (project.id !== projectId) return project;
							const remaining = project.repos.filter((link) => link.repoKey !== trimmed);
							return {
								...project,
								key: primaryKeyOf(project.id, remaining),
								repos: remaining,
							};
						}),
					),
				);
				setLogicalProjectsError(undefined);
			}
			return res;
		},
		[api],
	);

	return {
		keys,
		keysVersion,
		presentation,
		projects,
		logicalProjects,
		logicalProjectsLoaded,
		logicalProjectsError,
		refreshLogicalProjects,
		createLogicalProject,
		updateLogicalProject,
		deleteLogicalProject,
		linkRepo,
		unlinkRepo,
	};
}
