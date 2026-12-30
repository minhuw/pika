import type { WorkspaceSummary } from "../../lib/types";
import { homePath, type NodeView } from "../client";
import { type AgentInfo, type Checkout, sanitize, type TerminalInfo } from "../contract";
import type { RailAgent } from "./AgentRail";
import { type RailNode, type RailProject, splitPlace } from "./places";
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

export const isAgentGroupBy = (value: unknown): value is AgentGroupBy =>
	typeof value === "string" && (AGENT_GROUP_BY_VALUES as readonly string[]).includes(value);
export const groupByLabel = (mode: AgentGroupBy): string => AGENT_GROUP_BY_OPTIONS.find((opt) => opt.id === mode)?.label ?? "Project";

const sortByOrder = (agents: readonly RailAgent[], order: ReadonlyMap<string, number>): RailAgent[] =>
	[...agents].sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));

const pushMap = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
	const bucket = map.get(key);
	if (bucket) bucket.push(value);
	else map.set(key, [value]);
};

const agentCwd = (item: RailAgent): string => sanitize(item.agent.cwd);

/** Normalizes a git remote URL to canonical `repo:<scheme>://<host><path>` matching `pika-core::repo_project_key`. */
export function normalizeRepoProjectKey(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	const input = trimmed.startsWith("repo:") ? trimmed.slice(5).trim() : trimmed;
	if (!input) return "";
	let scheme = "https";
	let rest = input;
	const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(input);
	if (schemeMatch) {
		const rawScheme = schemeMatch[1]!.toLowerCase();
		rest = schemeMatch[2]!;
		if (rawScheme === "http" || rawScheme === "https") scheme = rawScheme;
		else if (rawScheme !== "ssh" && rawScheme !== "git" && rawScheme !== "git+ssh") return "";
	}
	const sepIdx = rest.search(/[/?#]/);
	let authority = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
	let path = sepIdx >= 0 ? rest.slice(sepIdx) : "";
	if (authority.includes("@")) authority = authority.slice(authority.lastIndexOf("@") + 1);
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
	if (path.endsWith(".git")) path = path.slice(0, -4).replace(/\/+$/, "");
	authority = authority.toLowerCase();
	return authority ? `repo:${scheme}://${authority}${path}` : "";
}

const stripRepoPrefix = (key: string): string =>
	key
		.replace(/^repo:/, "")
		.replace(/^https?:\/\//i, "")
		.replace(/\/+$/, "");
const pathSegments = (path: string | undefined): string[] => (path ? sanitize(path).replace(/\\/g, "/").split("/").filter(Boolean) : []);
const basenameOfPath = (path: string | undefined): string => pathSegments(path).at(-1) ?? "";

export function basenameOfProjectKey(key: string): string {
	if (key.startsWith("repo:")) {
		const rest = stripRepoPrefix(key);
		return rest.split("/").filter(Boolean).at(-1) ?? rest;
	}
	if (key.startsWith("local:")) {
		const rest = key.slice(6);
		const at = rest.indexOf("@");
		return at > 0 ? rest.slice(0, at) : rest;
	}
	return key;
}

const repoQualifiedLabel = (key: string, includeHost: boolean): string => {
	const rest = stripRepoPrefix(key);
	const parts = rest.split("/").filter(Boolean);
	return parts.length <= 1 ? rest : !includeHost && parts.length >= 2 ? parts.slice(-2).join("/") : parts.join("/");
};

const pathQualifiedLabel = (rootPath: string | undefined, baseName: string): string => {
	const parts = pathSegments(rootPath);
	return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : baseName;
};

export function resolveAgentProjectMeta(
	item: RailAgent,
	railNode?: RailNode,
): { projectKey: string; projectName: string; projectRoot: string; repository?: string } {
	const nodeId = item.node.info.id;
	const { agent } = item;
	const placeInfo = item.place !== OTHER ? railNode?.places.get(item.place) : undefined;
	const checkout = placeInfo?.checkout.checkout;
	const railProject = placeInfo?.project;
	const rawProjectKey = agent?.projectKey?.trim();
	const rawProjectRoot = agent?.projectRoot?.trim() || checkout?.path || agentCwd(item);
	const rawProjectName =
		agent?.projectName?.trim() ||
		railProject?.name ||
		(checkout ? sanitize(checkout.name) : "") ||
		basenameOfPath(rawProjectRoot) ||
		"Other";

	if (rawProjectKey) {
		const canonicalKey = rawProjectKey.startsWith("repo:") ? normalizeRepoProjectKey(rawProjectKey) || rawProjectKey : rawProjectKey;
		const repo = canonicalKey.startsWith("repo:") ? canonicalKey.slice(5) : railProject?.repository;
		return {
			projectKey: canonicalKey,
			projectName: rawProjectName || basenameOfProjectKey(canonicalKey),
			projectRoot: rawProjectRoot,
			...(repo ? { repository: repo } : {}),
		};
	}
	if (railProject?.repository) {
		const normalized = normalizeRepoProjectKey(railProject.repository);
		if (normalized)
			return { projectKey: normalized, projectName: rawProjectName, projectRoot: rawProjectRoot, repository: railProject.repository };
	}
	if (railProject?.serverKey) {
		const normalized = railProject.serverKey.startsWith("repo:") ? normalizeRepoProjectKey(railProject.serverKey) : railProject.serverKey;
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
	baseName: string;
	displayName: string;
	qualifier?: string;
	repository?: string;
	projectRoot?: string;
	nodeIds: string[];
	nodeNames: string[];
	singleNodeProject?: { nodeId: string; project: RailProject };
	railProjects?: Array<{ nodeId: string; project: RailProject }>;
	agents: RailAgent[];
}

export function disambiguateProjectGroups<T extends { projectKey: string; baseName: string; projectRoot?: string; nodeNames: string[] }>(
	groups: readonly T[],
): Array<T & { displayName: string; qualifier?: string }> {
	const byBase = new Map<string, T[]>();
	for (const group of groups) pushMap(byBase, group.baseName.toLowerCase(), group);
	return groups.map((group) => {
		const siblings = byBase.get(group.baseName.toLowerCase()) ?? [];
		if (siblings.length <= 1) return { ...group, displayName: group.baseName };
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
		if ((counts.get(initial.toLowerCase()) ?? 0) <= 1 && initial !== group.baseName) return { ...group, displayName: initial };
		if (group.projectKey.startsWith("repo:")) return { ...group, displayName: repoQualifiedLabel(group.projectKey, true) };
		const nodeTag = group.nodeNames[0];
		return { ...group, displayName: initial, ...(nodeTag ? { qualifier: nodeTag } : {}) };
	});
}

export function groupAgentsByProject(
	nodes: readonly NodeView[],
	agents: readonly RailAgent[],
	railNodeOf: (nodeId: string) => RailNode | undefined,
	order: ReadonlyMap<string, number>,
	activePlace?: { nodeId?: string; place?: string },
): ProjectGroupItem[] {
	type Bucket = {
		projectKey: string;
		baseName: string;
		repository?: string;
		projectRoot?: string;
		nodeIds: Set<string>;
		nodeNames: Map<string, string>;
		railProjects: Array<{ nodeId: string; project: RailProject }>;
		agents: RailAgent[];
	};
	const byKey = new Map<string, Bucket>();
	const ensure = (projectKey: string, baseName: string, nodeId: string, nodeName: string, repository?: string, projectRoot?: string) => {
		let bucket = byKey.get(projectKey);
		if (!bucket) {
			bucket = {
				projectKey,
				baseName,
				...(repository ? { repository } : {}),
				...(projectRoot ? { projectRoot } : {}),
				nodeIds: new Set(),
				nodeNames: new Map(),
				railProjects: [],
				agents: [],
			};
			byKey.set(projectKey, bucket);
		}
		bucket.nodeIds.add(nodeId);
		bucket.nodeNames.set(nodeId, nodeName);
		if (!bucket.repository && repository) bucket.repository = repository;
		if (!bucket.projectRoot && projectRoot) bucket.projectRoot = projectRoot;
		return bucket;
	};

	for (const agent of sortByOrder(agents, order)) {
		if (agent.place === OTHER && !agent.agent.projectKey) continue;
		const nodeId = agent.node.info.id;
		const meta = resolveAgentProjectMeta(agent, railNodeOf(nodeId));
		ensure(meta.projectKey, meta.projectName, nodeId, agent.node.info.name, meta.repository, meta.projectRoot).agents.push(agent);
	}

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
			const firstPath = project.checkouts[0]?.checkout.path;
			let projectKey = project.repository
				? normalizeRepoProjectKey(project.repository)
				: project.serverKey
					? project.serverKey.startsWith("repo:")
						? normalizeRepoProjectKey(project.serverKey)
						: project.serverKey
					: `local:${nodeId}:${(firstPath ?? project.id).replace(/\/+$/, "")}`;
			const isLocalOnly = !project.repository && !project.serverKey?.startsWith("repo:");
			if (isLocalOnly) {
				// Agents in a local-only checkout carry `local:<nodeId>:<sha256>` from pika-node while the server's
				// workspace project key is `local:<name>@node:<nodeId>` (and drafts/unkeyed checkouts fall back to
				// `serverKey` or `local:<nodeId>:<path>`). Match strictly by place, checkoutId, or root (never by name)
				// so one checkout never appears twice while preserving `project.serverKey` for server names and folding.
				const projectPlaces = new Set(project.checkouts.flatMap(({ worktrees }) => worktrees.map((wt) => wt.place)));
				const projectCheckoutIds = new Set(project.checkouts.map(({ checkout }) => checkout.id));
				const projectRoots = new Set(
					project.checkouts
						.flatMap(({ checkout, worktrees }) => [checkout.path, ...worktrees.map((wt) => wt.path)])
						.map((p) => normalizeAbsPath(p))
						.filter(Boolean),
				);
				const matches = [...byKey.values()].filter(
					(b) =>
						!b.repository &&
						b.nodeIds.has(nodeId) &&
						(b.projectKey === projectKey ||
							b.agents.some(
								(a) =>
									a.node.info.id === nodeId &&
									(projectPlaces.has(a.place) || (a.agent.checkoutId !== undefined && projectCheckoutIds.has(a.agent.checkoutId))),
							) ||
							(Boolean(b.projectRoot) && projectRoots.has(normalizeAbsPath(b.projectRoot)))),
				);
				if (matches.length > 0) {
					const primary = matches.find((b) => b.projectKey === projectKey) ?? matches[0]!;
					if (project.serverKey && primary.projectKey !== projectKey) {
						byKey.delete(primary.projectKey);
						primary.projectKey = projectKey;
						byKey.set(projectKey, primary);
					} else {
						projectKey = primary.projectKey;
					}
					for (const extra of matches) {
						if (extra === primary) continue;
						for (const id of extra.nodeIds) primary.nodeIds.add(id);
						for (const [id, name] of extra.nodeNames) primary.nodeNames.set(id, name);
						for (const rp of extra.railProjects) {
							if (!primary.railProjects.some((cur) => cur.nodeId === rp.nodeId && cur.project.id === rp.project.id))
								primary.railProjects.push(rp);
						}
						for (const agent of extra.agents) {
							if (!primary.agents.some((cur) => cur.key === agent.key)) primary.agents.push(agent);
						}
						byKey.delete(extra.projectKey);
					}
					if (matches.length > 1) primary.agents = sortByOrder(primary.agents, order);
				}
			}
			if (!byKey.has(projectKey) && !hasConfigured && !holdsActive) continue;
			const bucket = ensure(projectKey, project.name, nodeId, view.info.name, project.repository || undefined, firstPath);
			if (project.named) bucket.baseName = project.name;
			if (!bucket.railProjects.some((rp) => rp.nodeId === nodeId && rp.project.id === project.id)) {
				bucket.railProjects.push({ nodeId, project });
			}
		}
	}

	const rawGroups = [...byKey.values()].map((b) => ({
		projectKey: b.projectKey,
		baseName: b.baseName,
		...(b.repository ? { repository: b.repository } : {}),
		...(b.projectRoot ? { projectRoot: b.projectRoot } : {}),
		nodeIds: [...b.nodeIds],
		nodeNames: [...b.nodeNames.values()],
		...(b.nodeIds.size === 1 && b.railProjects.length === 1 ? { singleNodeProject: b.railProjects[0] } : {}),
		...(b.railProjects.length > 0 ? { railProjects: b.railProjects } : {}),
		agents: b.agents,
	}));

	return disambiguateProjectGroups(rawGroups).sort(
		(a, b) =>
			(a.baseName === "Other" ? 1 : 0) - (b.baseName === "Other" ? 1 : 0) ||
			a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase()) ||
			a.projectKey.localeCompare(b.projectKey),
	);
}

const normalizeAbsPath = (value: string | undefined): string => {
	if (!value) return "";
	const normalized = sanitize(value).replace(/\\/g, "/").replace(/\/+$/, "");
	return normalized || (value.startsWith("/") ? "/" : "");
};

const isPathWithin = (candidate: string, root: string): boolean => {
	if (!candidate || !root) return false;
	if (root === "/") return candidate.startsWith("/");
	return candidate === root || candidate.startsWith(`${root}/`);
};

/**
 * Unarchived coding agents on `nodeView` that belong to `checkout` and should be archived when `checkout`
 * is removed from Workspace so the project card does not reappear as a checkout-less `CanonicalProjectBlock`.
 */
export function agentsForCheckoutRemoval(
	nodeView: NodeView | undefined,
	checkout: Checkout,
	railNode: RailNode | undefined,
	placeOf: (item: Pick<TerminalInfo, "checkoutId" | "worktreePath">) => string,
): AgentInfo[] {
	if (!nodeView?.agents?.length) return [];
	const checkoutRoots = new Set<string>();
	const mainRoot = normalizeAbsPath(checkout.path);
	if (mainRoot) checkoutRoots.add(mainRoot);
	for (const wt of checkout.worktrees) {
		const wtPath = normalizeAbsPath(wt.path);
		if (wtPath) checkoutRoots.add(wtPath);
	}
	const ownerProject = railNode?.projects.find((p) => p.checkouts.some((entry) => entry.checkout.id === checkout.id));
	const isSoleCheckoutOfProject = ownerProject ? ownerProject.checkouts.length === 1 : true;
	const repoKey = isSoleCheckoutOfProject && checkout.repository ? normalizeRepoProjectKey(checkout.repository) : "";

	return nodeView.agents.filter((agent) => {
		if (agent.archived || agent.kind === "conversation") return false;
		if (agent.checkoutId === checkout.id) return true;
		const placed = placeOf(agent);
		const placedCheckoutId = placed !== OTHER ? splitPlace(placed)?.checkoutId : undefined;
		if (placedCheckoutId === checkout.id) return true;
		if (placedCheckoutId !== undefined) return false;
		const agentRoot = normalizeAbsPath(agent.projectRoot);
		if (mainRoot && agentRoot && agentRoot === mainRoot) return true;
		if (!agentRoot || checkoutRoots.has(agentRoot)) {
			const cwd = normalizeAbsPath(agent.cwd);
			for (const root of checkoutRoots) {
				if (isPathWithin(cwd, root)) return true;
			}
		}
		if (repoKey && agent.projectKey) {
			const normalized = agent.projectKey.startsWith("repo:") ? normalizeRepoProjectKey(agent.projectKey) : "";
			if (normalized === repoKey) return true;
		}
		return false;
	});
}

export interface WorkspaceGroupItem {
	workspace: WorkspaceSummary;
	agents: RailAgent[];
	activeMemberCount: number;
}
export interface MachineGroupItem {
	node: NodeView;
	agents: RailAgent[];
}
export interface DirectoryGroupItem {
	key: string;
	nodeId: string;
	nodeName: string;
	cwd: string;
	label: string;
	agents: RailAgent[];
}

export function effectiveWorkspaceId(item: RailAgent, overrides?: ReadonlyMap<string, string | null>): string | null {
	const agentId = item.agent.agentId;
	if (agentId && overrides) {
		const lookupKey = `${item.node.info.id}\n${agentId}`;
		if (overrides.has(lookupKey)) return overrides.get(lookupKey) ?? null;
	}
	return item.agent.workspaceId ?? null;
}

export function collectLiveWorkspaceIds(nodes: readonly NodeView[]): Map<string, string | null> {
	const out = new Map<string, string | null>();
	for (const view of nodes) {
		for (const agent of view.agents ?? []) {
			if (agent.kind !== "conversation") out.set(`${view.info.id}\n${agent.agentId}`, agent.workspaceId ?? null);
		}
	}
	return out;
}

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
			if (liveVal !== null && overrides.has(key) && overrides.get(key) !== liveVal) firstSeenConflicts.push(key);
			continue;
		}
		if (prevLive.get(key) === liveVal) continue;
		changedKeys.push(key);
		if (!(overrides.has(key) && overrides.get(key) === liveVal)) externalChangedKeys.push(key);
		if (overrides.has(key)) {
			nextOverrides ??= new Map(overrides);
			nextOverrides.delete(key);
			overrideRemoved = true;
		}
	}
	return { changedKeys, externalChangedKeys, firstSeenConflicts, overrideRemoved, nextOverrides: nextOverrides ?? new Map(overrides) };
}

export function groupAgentsByWorkspace(
	agents: readonly RailAgent[],
	workspaces: readonly WorkspaceSummary[],
	order: ReadonlyMap<string, number>,
	overrides?: ReadonlyMap<string, string | null>,
): { groups: WorkspaceGroupItem[]; ungrouped: RailAgent[] } {
	const byWorkspace = new Map<string, RailAgent[]>();
	const workspaceIds = new Set(workspaces.map((ws) => ws.id));
	const ungrouped: RailAgent[] = [];
	for (const agent of sortByOrder(agents, order)) {
		const wid = effectiveWorkspaceId(agent, overrides);
		if (wid && workspaceIds.has(wid)) pushMap(byWorkspace, wid, agent);
		else ungrouped.push(agent);
	}
	return {
		groups: workspaces.map((workspace) => {
			const members = byWorkspace.get(workspace.id) ?? [];
			return { workspace, agents: members, activeMemberCount: Math.max(members.length, workspace.memberCount) };
		}),
		ungrouped,
	};
}

export function groupAgentsByMachine(
	nodes: readonly NodeView[],
	agents: readonly RailAgent[],
	order: ReadonlyMap<string, number>,
): MachineGroupItem[] {
	const byNode = new Map<string, RailAgent[]>();
	for (const agent of sortByOrder(agents, order)) pushMap(byNode, agent.node.info.id, agent);
	return nodes.map((node) => ({ node, agents: byNode.get(node.info.id) ?? [] }));
}

export function groupAgentsByDirectory(
	agents: readonly RailAgent[],
	homeOf: (nodeId: string) => string,
	order: ReadonlyMap<string, number>,
): DirectoryGroupItem[] {
	const byDir = new Map<string, DirectoryGroupItem>();
	for (const agent of sortByOrder(agents, order)) {
		const nodeId = agent.node.info.id;
		const cwd = agentCwd(agent).replace(/\/+$/, "") || "/";
		const key = `${nodeId}\n${cwd}`;
		let bucket = byDir.get(key);
		if (!bucket) {
			bucket = { key, nodeId, nodeName: agent.node.info.name, cwd, label: homePath(cwd, homeOf(nodeId)), agents: [] };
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
