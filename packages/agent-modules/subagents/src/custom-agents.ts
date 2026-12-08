/**
 * custom-agents.ts — Load custom agent `.md` definitions from project, workspace, global, and package roots.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseAgentDefinition, parseAgentFrontmatter } from "./agent-definitions.js";
import { errorMessage } from "./internal-helpers.js";
import { isPackageResourceExcluded, MAX_PACKAGE_RESOURCE_BYTES, packageAgentDirs, packageAgentFiles } from "./package-resources.js";
import type { AgentConfig } from "./types.js";

export { parseAgentFrontmatter } from "./agent-definitions.js";

type AgentSource = "project" | "global" | "package";
type Excluder = (path: string) => boolean;

export interface LoadCustomAgentsOptions {
	packageDirs?: string[];
	packageFiles?: string[];
	packageExcluded?: Excluder;
}

/** Load custom agents in precedence order: package < global < `.agents/agents` < `.pi/agents`. */
export function loadCustomAgents(cwd: string, strict = false, opts: LoadCustomAgentsOptions = {}): Map<string, AgentConfig> {
	const pkgDirs = opts.packageDirs ?? packageAgentDirs(cwd);
	const pkgFiles = opts.packageFiles ?? packageAgentFiles(cwd);
	const excluded: Excluder = opts.packageExcluded ?? ((path) => isPackageResourceExcluded(path, cwd, "agents"));

	const agents = new Map<string, AgentConfig>();
	for (const dir of pkgDirs) loadFromDir(dir, agents, "package", strict, excluded);
	for (const file of pkgFiles) loadOneFile(file, agents, "package", strict);
	loadFromDir(join(getAgentDir(), "agents"), agents, "global", strict);
	loadFromDir(join(cwd, ".agents", "agents"), agents, "project", strict);
	loadFromDir(join(cwd, ".pi", "agents"), agents, "project", strict);

	warnedLastLoad = warnedThisLoad;
	warnedThisLoad = new Set();
	return agents;
}

function loadFromDir(dir: string, agents: Map<string, AgentConfig>, source: AgentSource, strict: boolean, excluded?: Excluder): void {
	if (!existsSync(dir)) return;
	let files: string[];
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".md"));
	} catch {
		return;
	}
	for (const file of files) {
		const path = join(dir, file);
		if (!excluded?.(path)) loadOneFile(path, agents, source, strict);
	}
}

function loadOneFile(path: string, agents: Map<string, AgentConfig>, source: AgentSource, strict: boolean): void {
	const filenameType = basename(path, ".md");
	if (source === "package" && !withinSizeLimit(path)) {
		warnIfNew(`Skipping package agent ${path}: not a regular file, or larger than ${MAX_PACKAGE_RESOURCE_BYTES} bytes.`);
		return;
	}
	const parsed = readAgentFile(path, strict && source !== "package");
	if (!parsed) {
		warnSkippedOverride(filenameType, agents);
		return;
	}
	const config = parseAgentDefinition(parsed.frontmatter, parsed.body, { filename: filenameType, sourcePath: path, source }, warnIfNew);
	if (config) agents.set(config.name, config);
}

function withinSizeLimit(path: string): boolean {
	try {
		const stat = statSync(path);
		return stat.isFile() && stat.size <= MAX_PACKAGE_RESOURCE_BYTES;
	} catch {
		return false;
	}
}

function readAgentFile(path: string, strict: boolean): { frontmatter: Record<string, unknown>; body: string } | undefined {
	try {
		return parseAgentFrontmatter<Record<string, unknown>>(readFileSync(path, "utf-8"));
	} catch (err) {
		const reason = errorMessage(err);
		if (strict) throw new Error(`${path}: ${reason}`);
		warnIfNew(`Skipping agent file ${path}: ${reason}`);
		return undefined;
	}
}

function warnSkippedOverride(name: string, agents: Map<string, AgentConfig>): void {
	const surviving = agents.get(name);
	if (!surviving?.sourcePath || surviving.enabled === false) return;
	warnIfNew(`Agent "${name}" now loads from ${surviving.sourcePath} instead`);
}

let warnedLastLoad = new Set<string>();
let warnedThisLoad = new Set<string>();

function warnIfNew(message: string): void {
	warnedThisLoad.add(message);
	if (warnedLastLoad.has(message)) return;
	console.warn(`[pi-subagents] ${message}`);
}
