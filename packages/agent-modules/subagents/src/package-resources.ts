/**
 * package-resources.ts — Discover agent and workflow files declared in configured pi packages.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DefaultPackageManager, getAgentDir, ProjectTrustStore, SettingsManager } from "@earendil-works/pi-coding-agent";

export type PackageResourceKind = "agents" | "workflows";

const KIND_EXTENSION: Record<PackageResourceKind, string> = {
	agents: ".md",
	workflows: ".js",
};

export const MAX_PACKAGE_RESOURCE_BYTES = 1_048_576;

export interface PiPackage {
	source: string;
	name?: string;
	shortName?: string;
	scope: "user" | "project";
	root: string;
	declared: DeclaredEntries;
}

export type PackageGate = boolean | string[] | undefined;

export interface PackageDiscoveryOptions {
	projectTrusted?: boolean;
	gate?: PackageGate;
}

let agentsGate: PackageGate = false;
let workflowsGate: PackageGate = false;
let projectTrustedState = false;

export function setPackageAgentsGate(gate: PackageGate): void {
	agentsGate = gate ?? false;
	invalidatePackageCache();
}

export function setPackageWorkflowsGate(gate: PackageGate): void {
	workflowsGate = gate ?? false;
	invalidatePackageCache();
}

export function getPackageAgentsGate(): PackageGate {
	return agentsGate;
}

export function getPackageWorkflowsGate(): PackageGate {
	return workflowsGate;
}

/** Seed project-trust state from pi's persisted trust store before session_start runs. */
export function seedProjectTrust(cwd: string): void {
	try {
		if (typeof ProjectTrustStore !== "function") return;
		const agentDir = getAgentDir();
		const saved = new ProjectTrustStore(agentDir).get(cwd);
		if (typeof saved === "boolean") {
			setProjectTrusted(saved);
			return;
		}
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		setProjectTrusted(settings.getGlobalSettings().defaultProjectTrust === "always");
	} catch {
		/* leave untrusted; session_start corrects it */
	}
}

export function setProjectTrusted(trusted: boolean): void {
	if (projectTrustedState === trusted) return;
	projectTrustedState = trusted;
	invalidatePackageCache();
}

export function resetPackageState(): void {
	agentsGate = false;
	workflowsGate = false;
	projectTrustedState = false;
	invalidatePackageCache();
}

export interface DeclaredEntries {
	agents?: string[];
	workflows?: string[];
}

export interface ResolvedResourcePaths {
	dirs: string[];
	files: string[];
	excluded: ReadonlySet<string>;
}

function stringArray(val: unknown): string[] | undefined {
	return Array.isArray(val) && val.every((e) => typeof e === "string") ? (val as string[]) : undefined;
}

function normalizeDeclaration(val: unknown): DeclaredEntries | undefined {
	const asArray = stringArray(val);
	if (asArray) return { agents: asArray };
	if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
	const obj = val as Record<string, unknown>;
	const agents = stringArray(obj.agents);
	const workflows = stringArray(obj.workflows);
	return !agents && !workflows ? undefined : { agents, workflows };
}

/** Read `pi.subagents` (preferred) or top-level `pi-subagents` from a parsed `package.json`. */
export function readSubagentManifest(pkg: unknown): DeclaredEntries | undefined {
	if (!pkg || typeof pkg !== "object") return undefined;
	const obj = pkg as Record<string, unknown>;
	const piKey = obj.pi;
	if (piKey && typeof piKey === "object" && !Array.isArray(piKey)) {
		const nested = normalizeDeclaration((piKey as Record<string, unknown>).subagents);
		if (nested) return nested;
	}
	return normalizeDeclaration(obj["pi-subagents"]);
}

function readPackageJson(root: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** Unscoped lowercased package short name (`@scope/foo` → `foo`). */
export function unscopedShortName(name: string): string {
	const short = name.startsWith("@") ? name.slice(name.indexOf("/") + 1) : name;
	return short.toLowerCase();
}

function realOrSelf(path: string): string {
	const abs = resolve(path);
	try {
		return realpathSync(abs);
	} catch {
		const parent = dirname(abs);
		return parent === abs ? abs : join(realOrSelf(parent), basename(abs));
	}
}

function isInside(root: string, candidate: string): boolean {
	const rel = relative(realOrSelf(root), realOrSelf(candidate));
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function expandEntry(root: string, entry: string): string | undefined {
	const target = resolve(root, entry);
	return isInside(root, target) && existsSync(target) ? target : undefined;
}

/** Resolve a package's declared entries (and `!` exclusions) into contained directories and files. */
export function resolveDeclaredPaths(root: string, entries: string[] | undefined, kind: PackageResourceKind): ResolvedResourcePaths {
	const dirs: string[] = [];
	const files: string[] = [];
	const excluded = new Set<string>();
	if (!entries) return { dirs, files, excluded };

	for (const entry of entries) {
		if (!entry.startsWith("!")) continue;
		const target = resolve(root, entry.slice(1));
		if (isInside(root, target)) excluded.add(realOrSelf(target));
	}

	const ext = KIND_EXTENSION[kind];
	for (const entry of entries) {
		if (entry.startsWith("!")) continue;
		const path = expandEntry(root, entry);
		if (!path || excluded.has(realOrSelf(path))) continue;
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(path);
		} catch {
			continue;
		}
		if (stat.isDirectory()) {
			if (!dirs.includes(path)) dirs.push(path);
		} else if (stat.isFile() && path.endsWith(ext) && !files.includes(path)) {
			files.push(path);
		}
	}
	return { dirs, files, excluded };
}

interface ConfiguredPackageRow {
	source: string;
	scope: "user" | "project";
	installedPath?: string;
}

function configuredPackages(cwd: string, projectTrusted: boolean): ConfiguredPackageRow[] {
	try {
		if (typeof DefaultPackageManager !== "function") return [];
		const agentDir = getAgentDir();
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
		const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		return typeof manager.listConfiguredPackages === "function" ? manager.listConfiguredPackages() : [];
	} catch {
		return [];
	}
}

/** List configured pi packages that declare subagent resources, deduplicated by install root. */
export function listPiPackages(cwd: string, projectTrusted = false): PiPackage[] {
	const seen = new Set<string>();
	const out: PiPackage[] = [];
	for (const entry of configuredPackages(cwd, projectTrusted)) {
		const root = entry.installedPath;
		if (!root || seen.has(root)) continue;
		const manifest = readPackageJson(root);
		const declared = manifest ? readSubagentManifest(manifest) : undefined;
		if (!manifest || !declared) continue;
		seen.add(root);
		const name = typeof manifest.name === "string" ? manifest.name : undefined;
		out.push({
			source: entry.source,
			name,
			shortName: name ? unscopedShortName(name) : undefined,
			scope: entry.scope,
			root,
			declared,
		});
	}
	return out;
}

/** Check whether `pkg` is admitted by a boolean or allowlist `PackageGate`. */
export function packageAllowed(pkg: PiPackage, gate: PackageGate): boolean {
	if (gate === undefined || gate === false) return false;
	if (gate === true) return true;
	const candidates = new Set(
		[pkg.shortName, pkg.name?.toLowerCase(), pkg.source.toLowerCase()].filter((v): v is string => typeof v === "string"),
	);
	return gate.some((allowed) => candidates.has(allowed.trim().toLowerCase()));
}

interface PackageOwner {
	root: string;
	name: string;
}

interface CacheEntry {
	agents: ResolvedResourcePaths;
	workflows: ResolvedResourcePaths;
	owners: PackageOwner[];
}

const emptyPaths = (): ResolvedResourcePaths => ({ dirs: [], files: [], excluded: new Set() });
const emptyEntry = (): CacheEntry => ({ agents: emptyPaths(), workflows: emptyPaths(), owners: [] });
const cache = new Map<string, CacheEntry>();

export function invalidatePackageCache(): void {
	cache.clear();
}

function scan(cwd: string, projectTrusted: boolean, gate: PackageGate): CacheEntry {
	const entry = emptyEntry();
	for (const pkg of listPiPackages(cwd, projectTrusted)) {
		if (!packageAllowed(pkg, gate)) continue;
		entry.owners.push({ root: resolve(pkg.root), name: pkg.name ?? pkg.shortName ?? pkg.source });
		for (const kind of ["agents", "workflows"] as const) {
			const resolvedPaths = resolveDeclaredPaths(pkg.root, pkg.declared[kind], kind);
			entry[kind].dirs.push(...resolvedPaths.dirs);
			entry[kind].files.push(...resolvedPaths.files);
			for (const path of resolvedPaths.excluded) (entry[kind].excluded as Set<string>).add(path);
		}
	}
	entry.owners.sort((a, b) => b.root.length - a.root.length);
	return entry;
}

function cacheEntryFor(cwd: string, kind: PackageResourceKind, opts: PackageDiscoveryOptions): CacheEntry {
	const gate = opts.gate ?? (kind === "agents" ? agentsGate : workflowsGate);
	if (gate === undefined || gate === false || (Array.isArray(gate) && gate.length === 0)) return emptyEntry();
	const projectTrusted = opts.projectTrusted ?? projectTrustedState;
	const key = `${cwd}\u0000${projectTrusted ? 1 : 0}\u0000${JSON.stringify(gate)}`;
	let hit = cache.get(key);
	if (!hit) {
		hit = scan(cwd, projectTrusted, gate);
		cache.set(key, hit);
	}
	return hit;
}

function resolved(cwd: string, kind: PackageResourceKind, opts: PackageDiscoveryOptions): ResolvedResourcePaths {
	return cacheEntryFor(cwd, kind, opts)[kind];
}

export function packageNameForPath(
	path: string,
	cwd: string,
	kind: PackageResourceKind = "agents",
	opts: PackageDiscoveryOptions = {},
): string | undefined {
	const abs = resolve(path);
	return cacheEntryFor(cwd, kind, opts).owners.find((o) => abs === o.root || abs.startsWith(o.root + sep))?.name;
}

export function packageAgentDirs(cwd: string, opts: PackageDiscoveryOptions = {}): string[] {
	return [...resolved(cwd, "agents", opts).dirs];
}

export function packageAgentFiles(cwd: string, opts: PackageDiscoveryOptions = {}): string[] {
	return [...resolved(cwd, "agents", opts).files];
}

export function isPackageResourceExcluded(
	path: string,
	cwd: string,
	kind: PackageResourceKind,
	opts: PackageDiscoveryOptions = {},
): boolean {
	const excluded = resolved(cwd, kind, opts).excluded;
	return excluded.size > 0 && excluded.has(realOrSelf(path));
}

export function packageWorkflowDirs(cwd: string, opts: PackageDiscoveryOptions = {}): string[] {
	return [...resolved(cwd, "workflows", opts).dirs];
}

export function packageWorkflowFiles(cwd: string, opts: PackageDiscoveryOptions = {}): Map<string, string> {
	const out = new Map<string, string>();
	for (const path of resolved(cwd, "workflows", opts).files) {
		const name = basename(path, KIND_EXTENSION.workflows);
		if (!out.has(name)) out.set(name, path);
	}
	return out;
}
