/**
 * Pure M:N `Repo ↔ Project` context resolution and canonical key validation (`DOMAIN.md` §1–§3, `RFC-016` §6.2).
 *
 * Parity with `crates/pika-backend/src/ws_hub/projects.rs` & `crates/pika-core/src/util.rs`:
 * - Canonical Git repo key: `repo:https://<host><path>` or `repo:http://<host><path>`
 * - Canonical non-Git local folder key: `local:<nodeId>:<sha256_16(canonicalRootPath)>`
 * - Legacy Deck keys (`local:<name>@node:<id>`) and raw unhashed browser paths are strictly rejected.
 */

import { sha256TextHex } from "../../lib/sha256";
import type { LogicalProject, ProjectRepoLink } from "../../lib/types";
import type { Checkout } from "../contract";

export type ProjectContextMode = "none" | "single" | "multi";

export interface ResolvedProjectContext {
	mode: ProjectContextMode;
	projectId: string | null;
	candidates: LogicalProject[];
}

const CONTROL_OR_WS_RE = /[\u0000-\u001f\u007f-\u009f\s\\]/;
const HOST_RE = /^[A-Za-z0-9.-]+$/;
const PORT_RE = /^\d{1,5}$/;
const LOCAL_HASH_RE = /^[0-9a-f]{16}$/;
const LOCAL_NODE_INVALID_RE = /[\u0000-\u001f\u007f-\u009f\s:@]/;
const LEGACY_DECK_KEY_RE = /^local:[^@]*@node:/i;

/** Returns true if `key` looks like a retired `local:<name>@node:<id>` Deck key. */
export function isLegacyDeckKey(key: string): boolean {
	return LEGACY_DECK_KEY_RE.test(key.trim());
}

function validRepositoryUrl(url: string): boolean {
	if (url.length > 2048 || CONTROL_OR_WS_RE.test(url)) return false;
	const rest = url.startsWith("https://") ? url.slice(8) : url.startsWith("http://") ? url.slice(7) : null;
	if (rest === null) return false;
	const sepIdx = rest.search(/[/?#]/);
	const authority = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
	const colonIdx = authority.indexOf(":");
	const host = colonIdx >= 0 ? authority.slice(0, colonIdx) : authority;
	const port = colonIdx >= 0 ? authority.slice(colonIdx + 1) : "";
	if (!host || !HOST_RE.test(host)) return false;
	if (colonIdx >= 0 && !PORT_RE.test(port)) return false;
	return true;
}

/** Matches `crates/pika-core/src/util.rs::normalize_repository`. */
function normalizeRepositoryUrl(rawUrl: string): string | null {
	const trimmed = rawUrl.trim();
	const schemeSep = trimmed.indexOf("://");
	if (schemeSep <= 0) return null;
	const scheme = trimmed.slice(0, schemeSep).toLowerCase();
	if (scheme !== "https" && scheme !== "http") return null;
	const rest = trimmed.slice(schemeSep + 3);
	const sepIdx = rest.search(/[/?#]/);
	const authority = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
	if (authority.includes("@")) return null;
	let path = sepIdx >= 0 ? rest.slice(sepIdx) : "";
	path = path.replace(/\/+$/, "");
	if (path.endsWith(".git")) path = path.slice(0, -4).replace(/\/+$/, "");
	const normalized = `${scheme}://${authority.toLowerCase()}${path}`;
	return validRepositoryUrl(normalized) ? normalized : null;
}

/**
 * Validates a canonical physical repository or folder key (`repo:<normalized-http(s)-url>` or
 * `local:<nodeId>:<16-lowercase-hex>`), matching `crates/pika-backend/src/ws_hub/projects.rs::valid_canonical_repo_key`.
 * Explicitly rejects retired Deck keys (`local:<name>@node:<id>`) and raw unhashed local paths.
 */
export function isCanonicalRepoKey(key: string): boolean {
	if (!key || key !== key.trim()) return false;
	if (key.startsWith("repo:")) {
		const url = key.slice(5);
		return url.length > 0 && normalizeRepositoryUrl(url) === url;
	}
	if (key.startsWith("local:")) {
		if (isLegacyDeckKey(key)) return false;
		const rest = key.slice(6);
		const sep = rest.lastIndexOf(":");
		if (sep <= 0) return false;
		const nodeId = rest.slice(0, sep);
		const hash = rest.slice(sep + 1);
		return nodeId.length > 0 && nodeId.length <= 128 && !LOCAL_NODE_INVALID_RE.test(nodeId) && LOCAL_HASH_RE.test(hash);
	}
	return false;
}

/**
 * Normalizes user-entered or checkout repository references into a backend-accepted canonical repo key
 * (`repo:https://...` or `local:<nodeId>:<16hex>`). Never fabricates or rewrites legacy Deck keys.
 */
export function normalizeCanonicalRepoKey(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("local:")) {
		return isCanonicalRepoKey(trimmed) ? trimmed : null;
	}
	if (isCanonicalRepoKey(trimmed)) return trimmed;

	let body = trimmed.startsWith("repo:") ? trimmed.slice(5).trim() : trimmed;
	if (!body) return null;

	// Strip optional scp-style git SSH remote `git@github.com:org/repo.git` -> `https://github.com/org/repo`.
	if (!body.includes("://")) {
		const sshMatch = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+):([^\s?#]+)$/.exec(body);
		if (sshMatch) {
			const host = sshMatch[1]!.toLowerCase();
			const path = sshMatch[2]!.replace(/^\/+/, "");
			body = `https://${host}/${path}`;
		} else {
			const slashIdx = body.indexOf("/");
			const hostPart = (slashIdx >= 0 ? body.slice(0, slashIdx) : body).toLowerCase();
			const hostOnly = hostPart.split(":")[0] ?? "";
			if (!hostOnly || (!hostOnly.includes(".") && hostOnly !== "localhost")) return null;
			body = `https://${body}`;
		}
	} else {
		const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(body);
		if (!schemeMatch) return null;
		const scheme = schemeMatch[1]!.toLowerCase();
		const rest = schemeMatch[2]!;
		if (scheme === "ssh" || scheme === "git" || scheme === "git+ssh") {
			const sepIdx = rest.search(/[/?#]/);
			let authority = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
			const path = sepIdx >= 0 ? rest.slice(sepIdx) : "";
			if (authority.includes("@")) authority = authority.slice(authority.lastIndexOf("@") + 1);
			body = `https://${authority}${path}`;
		} else if (scheme !== "https" && scheme !== "http") {
			return null;
		}
	}

	const normalizedUrl = normalizeRepositoryUrl(body);
	if (!normalizedUrl) return null;
	const key = `repo:${normalizedUrl}`;
	return isCanonicalRepoKey(key) ? key : null;
}

/**
 * Formats a canonical repository or local folder key into a concise human-friendly label:
 * - `repo:https://github.com/org/repo` -> `org/repo`
 * - `repo:github.com/org/repo` -> `org/repo`
 * - `local:mac-mini:0123456789abcdef` -> `Local · mac-mini (01234567)`
 */
export function formatRepoKeyLabel(repoKey: string): string {
	const trimmed = repoKey.trim();
	if (!trimmed) return "";

	if (trimmed.startsWith("repo:")) {
		const withoutPrefix = trimmed
			.slice(5)
			.trim()
			.replace(/^https?:\/\//i, "")
			.replace(/[?#].*$/, "")
			.replace(/\/+$/, "")
			.replace(/\.git$/i, "");
		const parts = withoutPrefix.split("/").filter(Boolean);
		if (parts.length === 0) return trimmed;
		const first = parts[0]!;
		const looksLikeHost = first.includes(".") || first.includes(":") || first.toLowerCase() === "localhost";
		if (looksLikeHost && parts.length >= 2) {
			return parts.slice(1).join("/");
		}
		return parts.join("/");
	}

	if (trimmed.startsWith("local:") && !isLegacyDeckKey(trimmed)) {
		const rest = trimmed.slice(6);
		const sep = rest.lastIndexOf(":");
		if (sep > 0) {
			const nodeId = rest.slice(0, sep);
			const hash = rest.slice(sep + 1);
			if (LOCAL_HASH_RE.test(hash)) {
				return `Local · ${nodeId} (${hash.slice(0, 8)})`;
			}
		}
	}

	return trimmed;
}

/** Returns only active (non-rebound) repo links for a logical Project. */
export function activeProjectRepos(project: LogicalProject): ProjectRepoLink[] {
	return (project.repos ?? []).filter((link) => link.reboundTo == null);
}

/** Human-friendly display name for a logical Project (`name` if non-blank, else formatted primary repo/id fallback). */
export function projectDisplayName(project: LogicalProject): string {
	const trimmedName = project.name?.trim();
	if (trimmedName) return trimmedName;

	const activeRepos = activeProjectRepos(project);
	const primaryRepo = activeRepos.find((r) => r.isLegacyDefault) ?? activeRepos[0];
	if (primaryRepo) {
		const formatted = formatRepoKeyLabel(primaryRepo.repoKey);
		if (formatted) return formatted;
	}

	const key = project.key?.trim();
	if (key && key !== project.id) {
		const formatted = formatRepoKeyLabel(key);
		if (formatted) return formatted;
	}

	return project.id;
}

function repoMatchKey(rawKey: string): string | null {
	const trimmed = rawKey.trim();
	if (!trimmed || isLegacyDeckKey(trimmed)) return null;
	if (trimmed.startsWith("repo:")) {
		return normalizeCanonicalRepoKey(trimmed) ?? trimmed.toLowerCase();
	}
	return isCanonicalRepoKey(trimmed) ? trimmed : null;
}

function findMatchingActiveLink(project: LogicalProject, normalizedTarget: string): ProjectRepoLink | undefined {
	return activeProjectRepos(project).find((link) => {
		const candidateKey = repoMatchKey(link.repoKey);
		return candidateKey !== null && candidateKey === normalizedTarget;
	});
}

function compareDisplayNameThenId(a: LogicalProject, b: LogicalProject): number {
	const nameA = projectDisplayName(a);
	const nameB = projectDisplayName(b);
	const cmp = nameA.localeCompare(nameB, "en", { sensitivity: "base" });
	if (cmp !== 0) return cmp;
	const exactCmp = nameA.localeCompare(nameB);
	if (exactCmp !== 0) return exactCmp;
	return a.id.localeCompare(b.id);
}

/**
 * Returns all logical Projects whose active `repos` (ignoring entries with `reboundTo != null`) include `repoKey`,
 * deterministically sorted: `isLegacyDefault` first, then alphabetical by display name, then `id`.
 */
export function resolveProjectsForRepo(projects: readonly LogicalProject[], repoKey: string | null | undefined): LogicalProject[] {
	if (!repoKey) return [];
	const target = repoMatchKey(repoKey);
	if (!target) return [];

	const matched: Array<{ project: LogicalProject; isLegacyDefault: boolean }> = [];
	for (const project of projects) {
		const link = findMatchingActiveLink(project, target);
		if (!link) continue;
		matched.push({ project, isLegacyDefault: Boolean(link.isLegacyDefault) });
	}

	matched.sort((a, b) => {
		if (a.isLegacyDefault !== b.isLegacyDefault) return a.isLegacyDefault ? -1 : 1;
		return compareDisplayNameThenId(a.project, b.project);
	});

	return matched.map((entry) => entry.project);
}

/**
 * Deterministically resolves the logical `projectId` context for a resource/session attached to an optional `repoKey`:
 * - **1 Project (`mode: "single"`)**: seamless automatic default (`explicitProjectId === null ? null : candidates[0].id`).
 * - **2+ Projects (`mode: "multi"`)**: explicit choice (including `null` for Unscoped or a candidate ID), else
 *   `activeSidebarProjectId` when in `candidates`, else `candidates[0].id` (`isLegacyDefault` first).
 * - **0 Projects (`mode: "none"`)**: `explicitProjectId ?? null` (unscoped by default).
 */
export function resolveDefaultProjectContext(params: {
	projects: readonly LogicalProject[];
	repoKey?: string | null;
	activeSidebarProjectId?: string | null;
	explicitProjectId?: string | null | undefined;
}): ResolvedProjectContext {
	const { projects, repoKey, activeSidebarProjectId, explicitProjectId } = params;
	const candidates = resolveProjectsForRepo(projects, repoKey);

	if (candidates.length === 1) {
		return {
			mode: "single",
			projectId: explicitProjectId === null ? null : candidates[0]!.id,
			candidates,
		};
	}

	if (candidates.length >= 2) {
		if (explicitProjectId === null) {
			return { mode: "multi", projectId: null, candidates };
		}
		if (typeof explicitProjectId === "string" && candidates.some((project) => project.id === explicitProjectId)) {
			return { mode: "multi", projectId: explicitProjectId, candidates };
		}
		if (activeSidebarProjectId && candidates.some((project) => project.id === activeSidebarProjectId)) {
			return { mode: "multi", projectId: activeSidebarProjectId, candidates };
		}
		return { mode: "multi", projectId: candidates[0]!.id, candidates };
	}

	const normalizedExplicit = explicitProjectId === "" ? null : explicitProjectId;
	return {
		mode: "none",
		projectId: normalizedExplicit ?? null,
		candidates: [],
	};
}

/**
 * Canonicalizes a project root path for stable `local:<nodeId>:<sha256_16(root)>` hashing,
 * matching `packages/pika-node/src/repository.ts` and `crates/pika-core/src/util.rs`.
 */
export function canonicalizeProjectRoot(path: string): string {
	const trimmed = path.trim();
	if (trimmed === "/" || trimmed === "\\") return trimmed;
	if (/^[a-zA-Z]:[/\\]$/.test(trimmed)) return trimmed;
	const stripped = trimmed.replace(/[/\\]+$/, "");
	return stripped.length > 0 ? stripped : trimmed.slice(0, 1);
}

/**
 * Computes the canonical local-only physical project key `local:<nodeId>:<sha256_16(canonicalRootPath)>`
 * matching `pika-node` (`localProjectKey`) and `pika-core` (`local_project_key`).
 */
export function computeLocalProjectKey(nodeId: string, canonicalRootPath: string): string | null {
	const safeNode = nodeId
		.trim()
		.replace(/[\s:\u0000-\u001f\u007f-\u009f]+/gu, "_")
		.slice(0, 128);
	if (!safeNode || LOCAL_NODE_INVALID_RE.test(safeNode)) return null;
	const normalizedRoot = canonicalizeProjectRoot(canonicalRootPath);
	if (!normalizedRoot) return null;
	const hash = sha256TextHex(normalizedRoot).slice(0, 16);
	const key = `local:${safeNode}:${hash}`;
	return isCanonicalRepoKey(key) ? key : null;
}

/**
 * Resolves a canonical physical key for a checkout, preferring a canonical `serverKey`, falling back to
 * normalizing `checkout.repository`, and finally deriving `local:<nodeId>:<sha256_16(checkout.path)>`
 * for remote-less local Git repos and folders. Never produces legacy `local:<name>@node:<id>` keys.
 */
export function resolveCheckoutRepoKey(
	checkout: (Pick<Checkout, "repository"> & Partial<Pick<Checkout, "path">>) | null | undefined,
	serverKey?: string | null,
	nodeId?: string | null,
): string | null {
	if (serverKey && isCanonicalRepoKey(serverKey.trim())) {
		return serverKey.trim();
	}
	if (checkout?.repository) {
		const repoKey = normalizeCanonicalRepoKey(checkout.repository);
		if (repoKey) return repoKey;
	}
	if (nodeId && checkout?.path) {
		return computeLocalProjectKey(nodeId, checkout.path);
	}
	return null;
}

/** Sorts logical Projects alphabetically by display name, then `id`. */
export function sortLogicalProjects(projects: readonly LogicalProject[]): LogicalProject[] {
	return [...projects].sort(compareDisplayNameThenId);
}

const AGENT_PROJECT_BINDINGS_STORAGE_KEY = "pika.agent-project-bindings.v1";
const MAX_STORED_AGENT_PROJECT_BINDINGS = 200;

/**
 * Loads session-persisted M:N logical `projectId` (or explicit `null` = Unscoped) choices made by
 * the owner when launching Human coding Agents (`key = "${nodeId}:${agentId}"`).
 */
export function loadAgentProjectBindings(): Record<string, string | null> {
	try {
		if (typeof sessionStorage === "undefined") return {};
		const raw = sessionStorage.getItem(AGENT_PROJECT_BINDINGS_STORAGE_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string | null> = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof v === "string" || v === null) out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

/** Persists an owner's explicit logical `projectId` (or `null` = Unscoped) binding for an agent key. */
export function saveAgentProjectBinding(
	current: Readonly<Record<string, string | null>>,
	key: string,
	projectId: string | null,
): Record<string, string | null> {
	const next: Record<string, string | null> = { ...current, [key]: projectId };
	const keys = Object.keys(next);
	if (keys.length > MAX_STORED_AGENT_PROJECT_BINDINGS) {
		for (const oldest of keys.slice(0, keys.length - MAX_STORED_AGENT_PROJECT_BINDINGS)) {
			delete next[oldest];
		}
	}
	try {
		if (typeof sessionStorage !== "undefined") {
			sessionStorage.setItem(AGENT_PROJECT_BINDINGS_STORAGE_KEY, JSON.stringify(next));
		}
	} catch {
		/* ignore unavailable storage */
	}
	return next;
}

/**
 * Resolves the authoritative memory scope (`projectKey` + `projectName`) for an Agent's Inspector
 * & Memory navigation when the owner chose an explicit M:N logical `Project` or `Unscoped`:
 * - Explicit `projectId: string` -> `{ projectKey: "project:<id>", projectName: displayName }`
 *   (queries `project:<id>` memory directly instead of falling back to physical `repo:` / legacy default Project A).
 * - Explicit `projectId: null` (Unscoped) -> `{ projectKey: null, projectName: null }`
 *   (omits project scope completely so Inspector shows User/Room memory instead of Project A).
 * - No explicit binding (`undefined`) -> falls back to physical `agent.projectKey` / `agent.projectName`.
 */
export function resolveAgentMemoryScope(opts: {
	agent?: { agentId: string; projectId?: string | null; projectKey?: string; projectName?: string; cwd?: string } | undefined;
	nodeId?: string | undefined;
	explicitProjectId?: string | null | undefined;
	agentProjectByKey?: Readonly<Record<string, string | null>> | undefined;
	logicalProjects?: readonly LogicalProject[] | undefined;
	fallbackRoot?: string | undefined;
}): { projectKey: string | null | undefined; projectName: string | null | undefined } {
	const key = opts.nodeId && opts.agent ? `${opts.nodeId}:${opts.agent.agentId}` : undefined;
	const remembered =
		opts.explicitProjectId !== undefined
			? opts.explicitProjectId
			: opts.agent?.projectId !== undefined
				? opts.agent.projectId
				: key && opts.agentProjectByKey && key in opts.agentProjectByKey
					? opts.agentProjectByKey[key]
					: undefined;

	if (remembered === null) {
		return { projectKey: null, projectName: null };
	}
	if (typeof remembered === "string" && remembered.trim()) {
		const id = remembered.trim();
		const matched = opts.logicalProjects?.find((p) => p.id === id);
		return {
			projectKey: id.startsWith("project:") ? id : `project:${id}`,
			projectName: matched ? projectDisplayName(matched) : id,
		};
	}

	const fallbackName =
		opts.agent?.projectName ??
		((opts.agent?.cwd ?? opts.fallbackRoot)?.split(/[\\/]/).filter(Boolean).at(-1) || opts.agent?.cwd || opts.fallbackRoot);
	return {
		projectKey: opts.agent?.projectKey,
		projectName: fallbackName,
	};
}
