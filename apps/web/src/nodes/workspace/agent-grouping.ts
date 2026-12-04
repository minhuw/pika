import type { WorkspaceSummary } from "../../lib/types";
import { homePath, type NodeView } from "../client";
import { sanitize } from "../contract";
import type { RailAgent } from "./AgentRail";
import type { RailNode, RailProject } from "./places";
import { OTHER } from "./store";

export const AGENT_GROUP_BY_VALUES = ["workspace", "project", "machine", "directory", "recents"] as const;
export type AgentGroupBy = (typeof AGENT_GROUP_BY_VALUES)[number];

export interface AgentGroupByOption {
	id: AgentGroupBy;
	label: string;
}

export const AGENT_GROUP_BY_OPTIONS: readonly AgentGroupByOption[] = [
	{ id: "workspace", label: "Workspace" },
	{ id: "project", label: "Project" },
	{ id: "machine", label: "Machine" },
	{ id: "directory", label: "Directory" },
	{ id: "recents", label: "Recents" },
] as const;

export function isAgentGroupBy(value: unknown): value is AgentGroupBy {
	return typeof value === "string" && (AGENT_GROUP_BY_VALUES as readonly string[]).includes(value);
}

export function groupByLabel(mode: AgentGroupBy): string {
	return AGENT_GROUP_BY_OPTIONS.find((opt) => opt.id === mode)?.label ?? "Project";
}

/**
 * Normalizes a git remote URL to the canonical `repo:<scheme>://<host><path>` key
 * matching `crates/pika-core/src/util.rs::repo_project_key` and `@pika/node` verbatim.
 *
 * Preserves `https://` / `http://` (lowercasing scheme + host while keeping path casing),
 * normalizes SSH/SCP remotes and legacy scheme-less `repo:<host>/<path>` keys into
 * `repo:https://<host><path>`, and strips trailing `/`, `.git`, query, and fragment.
 */
export function normalizeRepoProjectKey(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) return "";
	const input = trimmed.startsWith("repo:") ? trimmed.slice("repo:".length).trim() : trimmed;
	if (!input) return "";

	let scheme = "https";
	let rest = input;

	const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(input);
	if (schemeMatch) {
		const rawScheme = schemeMatch[1]!.toLowerCase();
		rest = schemeMatch[2]!;
		if (rawScheme === "http" || rawScheme === "https") {
			scheme = rawScheme;
		} else if (rawScheme === "ssh" || rawScheme === "git" || rawScheme === "git+ssh") {
			scheme = "https";
		} else {
			return "";
		}
	}

	const sepIdx = rest.search(/[/?#]/);
	let authority = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
	let path = sepIdx >= 0 ? rest.slice(sepIdx) : "";

	if (authority.includes("@")) {
		authority = authority.slice(authority.lastIndexOf("@") + 1);
	}
	if (!schemeMatch && authority.includes(":")) {
		const colonIdx = authority.indexOf(":");
		const afterColon = authority.slice(colonIdx + 1);
		if (!path || (afterColon && !/^\d+$/.test(afterColon))) {
			path = `/${afterColon}${path}`;
			authority = authority.slice(0, colonIdx);
		}
	}

	const qhIdx = path.search(/[?#]/);
	if (qhIdx >= 0) path = path.slice(0, qhIdx);

	path = path.replace(/\/+$/, "");
	if (path.endsWith(".git")) {
		path = path.slice(0, -4).replace(/\/+$/, "");
	}

	authority = authority.toLowerCase();
	if (!authority) return "";
	return `repo:${scheme}://${authority}${path}`;
}

function stripRepoPrefix(key: string): string {
	return key
		.replace(/^repo:/, "")
		.replace(/^https?:\/\//i, "")
		.replace(/\/+$/, "");
}

function pathSegments(path: string | undefined): string[] {
	if (!path) return [];
	return sanitize(path)
		.replace(/\\/g, "/")
		.split("/")
		.filter(Boolean);
}

function basenameOfPath(path: string | undefined): string {
	const parts = pathSegments(path);
	return parts[parts.length - 1] ?? "";
}

/** Extracts display basename from a canonical `repo:` key (e.g. `repo:https://github.com/acme/api` -> `api`). */
export function basenameOfProjectKey(key: string): string {
	if (key.startsWith("repo:")) {
		const rest = stripRepoPrefix(key);
		const parts = rest.split("/").filter(Boolean);
		return parts[parts.length - 1] ?? rest;
	}
	if (key.startsWith("local:")) {
		const rest = key.slice("local:".length);
		const at = rest.indexOf("@");
		if (at > 0) return rest.slice(0, at);
		return rest;
	}
	return key;
}

/** Extracts `org/repo` or `host/org/repo` qualifier from a `repo:<url>` key. */
function repoQualifiedLabel(key: string, includeHost: boolean): string {
	const rest = stripRepoPrefix(key);
	const parts = rest.split("/").filter(Boolean);
	if (parts.length <= 1) return rest;
	if (!includeHost && parts.length >= 2) {
		return parts.slice(-2).join("/");
	}
	return parts.join("/");
}

/** Extracts `parent/name` qualifier from a filesystem root path. */
function pathQualifiedLabel(rootPath: string | undefined, baseName: string): string {
	const parts = pathSegments(rootPath);
	if (parts.length >= 2) {
		return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
	}
	return baseName;
}

/**
 * Resolves an Agent's canonical `projectKey`, display basename, and root path.
 * Prefers server/daemon-derived `AgentInfo.projectKey` (`repo:<url>` or `local:<nodeId>:<hash>`),
 * falling back to its checkout's repository or local path for older daemons.
 */
export function resolveAgentProjectMeta(
	item: RailAgent,
	railNode?: RailNode,
): {
	projectKey: string;
	projectName: string;
	projectRoot: string;
	repository?: string;
} {
	const nodeId = item.node.info.id;
	const agent = item.agent;
	const cwd = agent ? sanitize(agent.cwd) : sanitize(item.terminal?.cwd ?? "");
	const placeInfo = item.place !== OTHER ? railNode?.places.get(item.place) : undefined;
	const checkout = placeInfo?.checkout.checkout;
	const railProject = placeInfo?.project;

	const rawProjectKey = agent?.projectKey?.trim();
	const rawProjectRoot = agent?.projectRoot?.trim() || checkout?.path || cwd;
	const rawProjectName =
		agent?.projectName?.trim() ||
		railProject?.name ||
		(checkout ? sanitize(checkout.name) : "") ||
		basenameOfPath(rawProjectRoot) ||
		"Other";

	if (rawProjectKey) {
		const canonicalKey = rawProjectKey.startsWith("repo:")
			? normalizeRepoProjectKey(rawProjectKey) || rawProjectKey
			: rawProjectKey;
		const repo = canonicalKey.startsWith("repo:") ? canonicalKey.slice("repo:".length) : railProject?.repository;
		return {
			projectKey: canonicalKey,
			projectName: rawProjectName || basenameOfProjectKey(canonicalKey),
			projectRoot: rawProjectRoot,
			...(repo ? { repository: repo } : {}),
		};
	}

	if (railProject?.repository) {
		const normalized = normalizeRepoProjectKey(railProject.repository);
		if (normalized) {
			return {
				projectKey: normalized,
				projectName: rawProjectName,
				projectRoot: rawProjectRoot,
				repository: railProject.repository,
			};
		}
	}

	if (railProject?.serverKey) {
		const normalized = railProject.serverKey.startsWith("repo:")
			? normalizeRepoProjectKey(railProject.serverKey)
			: railProject.serverKey;
		return {
			projectKey: normalized,
			projectName: rawProjectName,
			projectRoot: rawProjectRoot,
			...(railProject.repository ? { repository: railProject.repository } : {}),
		};
	}

	const normalizedRoot = rawProjectRoot.replace(/\/+$/, "") || "/";
	return {
		projectKey: `local:${nodeId}:${normalizedRoot}`,
		projectName: rawProjectName || basenameOfPath(normalizedRoot) || "Other",
		projectRoot: normalizedRoot,
	};
}

export interface ProjectGroupItem {
	projectKey: string;
	/** Base display name (e.g. `api`). */
	baseName: string;
	/** Disambiguated display label (e.g. `client-a/api` or `org-a/api` when basenames collide). */
	displayName: string;
	/** Optional secondary qualifier shown muted beside the name when disambiguated across nodes. */
	qualifier?: string;
	repository?: string;
	projectRoot?: string;
	/** Distinct node IDs represented in this project group. */
	nodeIds: string[];
	/** Distinct node display names for tooltip/meta. */
	nodeNames: string[];
	/** Matching single-node `RailProject` if this group corresponds cleanly to one node's checkout list. */
	singleNodeProject?: { nodeId: string; project: RailProject };
	/** All contributing node `RailProject` entries (used for worktree filtering & navigation on merged repos). */
	railProjects?: Array<{ nodeId: string; project: RailProject }>;
	agents: RailAgent[];
}

/**
 * Disambiguates duplicate basenames across distinct canonical `projectKey` groups (`RFC-008` §4.1.2, §4.5):
 * - Remote repos (`repo:<url>`) disambiguate via `org/repo` (or `host/org/repo` if `org/repo` also collides).
 * - Local directories (`local:<nodeId>:<hash>`) disambiguate via trailing parent segment (`parent/name`),
 *   adding node name as qualifier if two nodes share identical parent/name paths.
 */
export function disambiguateProjectGroups<
	T extends { projectKey: string; baseName: string; projectRoot?: string; nodeNames: string[] },
>(groups: readonly T[]): Array<T & { displayName: string; qualifier?: string }> {
	const byBase = new Map<string, T[]>();
	for (const group of groups) {
		const key = group.baseName.toLowerCase();
		const bucket = byBase.get(key);
		if (bucket) bucket.push(group);
		else byBase.set(key, [group]);
	}

	return groups.map((group) => {
		const siblings = byBase.get(group.baseName.toLowerCase()) ?? [];
		if (siblings.length <= 1) {
			return { ...group, displayName: group.baseName };
		}

		// Step 1: First-level disambiguation (org/repo or parent/dir)
		const firstPass = new Map<string, string>();
		const counts = new Map<string, number>();
		for (const sib of siblings) {
			const candidate = sib.projectKey.startsWith("repo:")
				? repoQualifiedLabel(sib.projectKey, false)
				: pathQualifiedLabel(sib.projectRoot, sib.baseName);
			firstPass.set(sib.projectKey, candidate);
			counts.set(candidate.toLowerCase(), (counts.get(candidate.toLowerCase()) ?? 0) + 1);
		}

		const initial = firstPass.get(group.projectKey) ?? group.baseName;
		if ((counts.get(initial.toLowerCase()) ?? 0) <= 1 && initial !== group.baseName) {
			return { ...group, displayName: initial };
		}

		// Step 2: Stronger disambiguation (full host/org/repo for remotes, or node name qualifier for locals)
		if (group.projectKey.startsWith("repo:")) {
			const withHost = repoQualifiedLabel(group.projectKey, true);
			return { ...group, displayName: withHost };
		}

		const nodeTag = group.nodeNames[0];
		return {
			...group,
			displayName: initial,
			...(nodeTag ? { qualifier: nodeTag } : {}),
		};
	});
}

/**
 * Groups coding Agents (and configured single-node checkouts) strictly by canonical `projectKey`.
 * Checkouts/Agents sharing `repo:<url>` across machines merge into ONE group.
 */
export function groupAgentsByProject(
	nodes: readonly NodeView[],
	agents: readonly RailAgent[],
	railNodeOf: (nodeId: string) => RailNode | undefined,
	order: ReadonlyMap<string, number>,
	activePlace?: { nodeId?: string; place?: string },
): ProjectGroupItem[] {
	const sortedAgents = [...agents].sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
	const byKey = new Map<
		string,
		{
			projectKey: string;
			baseName: string;
			repository?: string;
			projectRoot?: string;
			nodeIds: Set<string>;
			nodeNames: Map<string, string>;
			railProjects: Array<{ nodeId: string; project: RailProject }>;
			agents: RailAgent[];
		}
	>();

	const ensure = (
		projectKey: string,
		baseName: string,
		nodeId: string,
		nodeName: string,
		opts: { repository?: string; projectRoot?: string } = {},
	) => {
		let bucket = byKey.get(projectKey);
		if (!bucket) {
			bucket = {
				projectKey,
				baseName,
				...(opts.repository ? { repository: opts.repository } : {}),
				...(opts.projectRoot ? { projectRoot: opts.projectRoot } : {}),
				nodeIds: new Set(),
				nodeNames: new Map(),
				railProjects: [],
				agents: [],
			};
			byKey.set(projectKey, bucket);
		}
		bucket.nodeIds.add(nodeId);
		bucket.nodeNames.set(nodeId, nodeName);
		if (!bucket.repository && opts.repository) bucket.repository = opts.repository;
		if (!bucket.projectRoot && opts.projectRoot) bucket.projectRoot = opts.projectRoot;
		return bucket;
	};

	// First seed from coding Agents so canonical `AgentInfo.projectKey` is authoritative.
	// Legacy agents in `OTHER` without an explicit `projectKey` stay in `OtherCard` instead of synthesizing a fake project.
	for (const agent of sortedAgents) {
		if (agent.place === OTHER && !agent.agent?.projectKey) continue;
		const nodeId = agent.node.info.id;
		const meta = resolveAgentProjectMeta(agent, railNodeOf(nodeId));
		const bucket = ensure(meta.projectKey, meta.projectName, nodeId, agent.node.info.name, {
			...(meta.repository ? { repository: meta.repository } : {}),
			...(meta.projectRoot ? { projectRoot: meta.projectRoot } : {}),
		});
		bucket.agents.push(agent);
	}

	// Merge checkouts from each node so configured repos and single-node worktrees remain accessible.
	for (const view of nodes) {
		const nodeId = view.info.id;
		const rail = railNodeOf(nodeId);
		if (!rail) continue;
		for (const project of rail.projects) {
			const hasConfigured = project.checkouts.some(({ checkout }) => checkout.source === "configured");
			const holdsActive =
				activePlace?.nodeId === nodeId &&
				activePlace.place !== undefined &&
				project.checkouts.some(({ worktrees }) => worktrees.some((wt) => wt.place === activePlace.place));
			const firstCheckoutPath = project.checkouts[0]?.checkout.path;
			const projectKey = project.repository
				? normalizeRepoProjectKey(project.repository)
				: project.serverKey
					? project.serverKey.startsWith("repo:")
						? normalizeRepoProjectKey(project.serverKey)
						: project.serverKey
					: `local:${nodeId}:${(firstCheckoutPath ?? project.id).replace(/\/+$/, "")}`;

			const existing = byKey.get(projectKey);
			if (!existing && !hasConfigured && !holdsActive) continue;
			const bucket = ensure(projectKey, project.name, nodeId, view.info.name, {
				...(project.repository ? { repository: project.repository } : {}),
				...(firstCheckoutPath ? { projectRoot: firstCheckoutPath } : {}),
			});
			if (!bucket.railProjects.some((rp) => rp.nodeId === nodeId && rp.project.id === project.id)) {
				bucket.railProjects.push({ nodeId, project });
			}
		}
	}

	const rawGroups = [...byKey.values()].map((bucket) => ({
		projectKey: bucket.projectKey,
		baseName: bucket.baseName,
		...(bucket.repository ? { repository: bucket.repository } : {}),
		...(bucket.projectRoot ? { projectRoot: bucket.projectRoot } : {}),
		nodeIds: [...bucket.nodeIds],
		nodeNames: [...bucket.nodeNames.values()],
		...(bucket.nodeIds.size === 1 && bucket.railProjects.length === 1
			? { singleNodeProject: bucket.railProjects[0] }
			: {}),
		...(bucket.railProjects.length > 0 ? { railProjects: bucket.railProjects } : {}),
		agents: bucket.agents,
	}));

	const disambiguated = disambiguateProjectGroups(rawGroups);
	return disambiguated.sort((a, b) => {
		const aOther = a.baseName === "Other" ? 1 : 0;
		const bOther = b.baseName === "Other" ? 1 : 0;
		if (aOther !== bOther) return aOther - bOther;
		return a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase()) || a.projectKey.localeCompare(b.projectKey);
	});
}

export interface WorkspaceGroupItem {
	workspace: WorkspaceSummary;
	agents: RailAgent[];
	activeMemberCount: number;
}

/** Resolves the effective Workspace ID for a coding Agent (server override takes precedence over cached `AgentInfo`). */
export function effectiveWorkspaceId(
	item: RailAgent,
	overrides?: ReadonlyMap<string, string | null>,
): string | null {
	const nodeId = item.node.info.id;
	const agentId = item.agent?.agentId;
	if (agentId && overrides) {
		const lookupKey = `${nodeId}\n${agentId}`;
		if (overrides.has(lookupKey)) return overrides.get(lookupKey) ?? null;
	}
	return item.agent?.workspaceId ?? null;
}

/** Collects normalized live `workspaceId` values (`string | null`) for every coding Agent across `nodes`. */
export function collectLiveWorkspaceIds(nodes: readonly NodeView[]): Map<string, string | null> {
	const out = new Map<string, string | null>();
	for (const view of nodes) {
		const nodeId = view.info.id;
		for (const agent of view.agents ?? []) {
			if (agent.kind === "conversation") continue;
			out.set(`${nodeId}\n${agent.agentId}`, agent.workspaceId ?? null);
		}
	}
	return out;
}

/**
 * Reconciles mount-time / optimistic `agentWorkspaceOverrides` against live `agent.workspaceId` transitions
 * broadcast via `workspace.sync` -> `agent.status`:
 * - Whenever a live agent's `workspaceId` changes relative to `prevLive`, any now-stale entry in `overrides`
 *   is cleared immediately so live updates are never shadowed.
 * - Reports `externalChangedKeys` (transitions that did not match a local pending override) and
 *   `firstSeenConflicts` (first-seen agents carrying a non-null live `workspaceId` that differs from `overrides`)
 *   so callers refresh server-authoritative Workspaces (new Workspaces / updated member counts).
 */
export function reconcileWorkspaceOverrides(
	prevLive: ReadonlyMap<string, string | null>,
	currentLive: ReadonlyMap<string, string | null>,
	overrides: ReadonlyMap<string, string | null>,
): {
	changedKeys: string[];
	externalChangedKeys: string[];
	firstSeenConflicts: string[];
	overrideRemoved: boolean;
	nextOverrides: Map<string, string | null>;
} {
	const changedKeys: string[] = [];
	const externalChangedKeys: string[] = [];
	const firstSeenConflicts: string[] = [];
	let nextOverrides: Map<string, string | null> | null = null;
	let overrideRemoved = false;

	for (const [key, liveVal] of currentLive) {
		if (!prevLive.has(key)) {
			if (liveVal !== null && overrides.has(key) && overrides.get(key) !== liveVal) {
				firstSeenConflicts.push(key);
			}
			continue;
		}
		if (prevLive.get(key) === liveVal) continue;
		changedKeys.push(key);
		const hadMatchingOverride = overrides.has(key) && overrides.get(key) === liveVal;
		if (!hadMatchingOverride) {
			externalChangedKeys.push(key);
		}
		if (overrides.has(key)) {
			nextOverrides ??= new Map(overrides);
			nextOverrides.delete(key);
			overrideRemoved = true;
		}
	}

	return {
		changedKeys,
		externalChangedKeys,
		firstSeenConflicts,
		overrideRemoved,
		nextOverrides: nextOverrides ?? new Map(overrides),
	};
}

/** Groups coding Agents into server-authoritative Workspaces plus an `ungrouped` list. */
export function groupAgentsByWorkspace(
	agents: readonly RailAgent[],
	workspaces: readonly WorkspaceSummary[],
	order: ReadonlyMap<string, number>,
	overrides?: ReadonlyMap<string, string | null>,
): { groups: WorkspaceGroupItem[]; ungrouped: RailAgent[] } {
	const sortedAgents = [...agents].sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
	const byWorkspace = new Map<string, RailAgent[]>();
	const workspaceIds = new Set(workspaces.map((ws) => ws.id));
	const ungrouped: RailAgent[] = [];

	for (const agent of sortedAgents) {
		const wid = effectiveWorkspaceId(agent, overrides);
		if (wid && workspaceIds.has(wid)) {
			const bucket = byWorkspace.get(wid);
			if (bucket) bucket.push(agent);
			else byWorkspace.set(wid, [agent]);
		} else {
			ungrouped.push(agent);
		}
	}

	const groups: WorkspaceGroupItem[] = workspaces.map((workspace) => {
		const members = byWorkspace.get(workspace.id) ?? [];
		return {
			workspace,
			agents: members,
			activeMemberCount: Math.max(members.length, workspace.memberCount),
		};
	});

	return { groups, ungrouped };
}

export interface MachineGroupItem {
	node: NodeView;
	agents: RailAgent[];
}

/** Groups coding Agents strictly by `nodeId`. */
export function groupAgentsByMachine(
	nodes: readonly NodeView[],
	agents: readonly RailAgent[],
	order: ReadonlyMap<string, number>,
): MachineGroupItem[] {
	const sortedAgents = [...agents].sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
	const byNode = new Map<string, RailAgent[]>();
	for (const agent of sortedAgents) {
		const nodeId = agent.node.info.id;
		const bucket = byNode.get(nodeId);
		if (bucket) bucket.push(agent);
		else byNode.set(nodeId, [agent]);
	}
	return nodes.map((node) => ({
		node,
		agents: byNode.get(node.info.id) ?? [],
	}));
}

export interface DirectoryGroupItem {
	key: string;
	nodeId: string;
	nodeName: string;
	cwd: string;
	label: string;
	agents: RailAgent[];
}

/** Groups coding Agents strictly by `(nodeId, cwd)`. */
export function groupAgentsByDirectory(
	agents: readonly RailAgent[],
	homeOf: (nodeId: string) => string,
	order: ReadonlyMap<string, number>,
): DirectoryGroupItem[] {
	const sortedAgents = [...agents].sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
	const byDir = new Map<string, DirectoryGroupItem>();
	for (const agent of sortedAgents) {
		const nodeId = agent.node.info.id;
		const rawCwd = agent.agent ? sanitize(agent.agent.cwd) : sanitize(agent.terminal?.cwd ?? "");
		const cwd = rawCwd.replace(/\/+$/, "") || "/";
		const key = `${nodeId}\n${cwd}`;
		let bucket = byDir.get(key);
		if (!bucket) {
			bucket = {
				key,
				nodeId,
				nodeName: agent.node.info.name,
				cwd,
				label: homePath(cwd, homeOf(nodeId)),
				agents: [],
			};
			byDir.set(key, bucket);
		}
		bucket.agents.push(agent);
	}
	return [...byDir.values()].sort(
		(a, b) =>
			a.label.toLowerCase().localeCompare(b.label.toLowerCase()) ||
			a.nodeName.toLowerCase().localeCompare(b.nodeName.toLowerCase()) ||
			a.key.localeCompare(b.key),
	);
}
