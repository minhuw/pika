import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type RoleDefinition, THINKING_LEVELS } from "./types.ts";

export const BUILTIN_AGENTS_DIR = fileURLToPath(new URL("../agents/", import.meta.url));
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls", "bash"] as const;
export const WRITE_TOOLS = ["read", "edit", "write", "bash", "grep", "find", "ls"] as const;
const VALID_TOOLS = new Set<string>(WRITE_TOOLS);
const COUNCIL_ROLE_NAMES = new Set<string>(["council-caspar", "council-melchior", "council-balthasar"]);

/** Built-in aliases when no custom role of that name overrides it. */
const ROLE_ALIASES: Readonly<Record<string, string>> = {
	recon: "explorer",
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function parseList(raw: string): string[] {
	const trimmed = raw.trim();
	const inner = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
	return inner
		.split(",")
		.map((item) => item.trim().replace(/^["']|["']$/g, ""))
		.filter(Boolean);
}

function parseBool(raw: string | undefined): boolean | undefined {
	if (raw === undefined) return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "true" || lower === "yes") return true;
	if (lower === "false" || lower === "no") return false;
	return undefined;
}

export function parseRoleMarkdown(content: string, filename: string, sourcePath?: string): RoleDefinition {
	const normalized = content.replace(/^\uFEFF/, "");
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(normalized);
	if (!match) {
		throw new Error(`Role file ${sourcePath ?? filename} is missing YAML frontmatter (--- ... ---).`);
	}
	const meta = new Map<string, string>();
	for (const line of match[1]!.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const colon = trimmed.indexOf(":");
		if (colon <= 0) continue;
		const key = trimmed.slice(0, colon).trim().toLowerCase();
		const value = trimmed
			.slice(colon + 1)
			.trim()
			.replace(/^["']|["']$/g, "");
		meta.set(key, value);
	}

	const fallbackName = basename(filename, ".md").trim().toLowerCase();
	const name = (meta.get("name") || fallbackName).trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
		throw new Error(`Invalid role name ${JSON.stringify(name)} in ${sourcePath ?? filename}.`);
	}

	const rawTools = meta.get("tools");
	const parsedTools = rawTools ? parseList(rawTools).filter((t) => VALID_TOOLS.has(t)) : undefined;
	const explicitWrite = parseBool(meta.get("write"));
	const write = explicitWrite ?? Boolean(parsedTools?.some((t) => t === "edit" || t === "write"));
	const tools = parsedTools && parsedTools.length > 0 ? parsedTools : write ? [...WRITE_TOOLS] : [...READ_ONLY_TOOLS];
	const model = (meta.get("model") || "inherit").trim() || "inherit";
	const thinking = (meta.get("thinking") || "inherit").trim() || "inherit";
	if (thinking !== "inherit" && !(THINKING_LEVELS as readonly string[]).includes(thinking)) {
		throw new Error(`Invalid thinking level ${JSON.stringify(thinking)} in role ${name}.`);
	}
	const modelVisible = parseBool(meta.get("model_visible")) ?? !COUNCIL_ROLE_NAMES.has(name);
	const rawSubroles = meta.get("allowed_subroles") ?? meta.get("allowed_roles");
	const allowedSubroles = rawSubroles ? parseList(rawSubroles) : name === "worker" ? ["explorer", "recon"] : undefined;
	const prompt = match[2]!.trim();

	return {
		name,
		displayName: meta.get("display_name") || undefined,
		description: meta.get("description") || `${name} worker role`,
		write,
		tools,
		model,
		thinking,
		prompt,
		sha256: sha256(normalized),
		modelVisible,
		...(allowedSubroles && allowedSubroles.length > 0 ? { allowedSubroles } : {}),
		...(sourcePath ? { sourcePath } : {}),
	};
}

function loadDirInto(dir: string, target: Map<string, RoleDefinition>): void {
	if (!existsSync(dir)) return;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
		const fullPath = join(dir, entry.name);
		const role = parseRoleMarkdown(readFileSync(fullPath, "utf8"), entry.name, fullPath);
		target.set(role.name, role);
	}
}

export interface LoadRolesOptions {
	cwd?: string;
	agentDir?: string;
	builtinDir?: string;
	overrideDir?: string;
}

/**
 * Loads built-in roles from `orchestration/agents/`, then layers user overrides
 * (`<agentDir>/agents/`, `<agentDir>/herder/agents/`) and project overrides
 * (`<cwd>/.agents/`, `<cwd>/.pi/agents/`).
 */
export function loadRoles(options: LoadRolesOptions = {}): Map<string, RoleDefinition> {
	const roles = new Map<string, RoleDefinition>();
	loadDirInto(options.builtinDir ?? BUILTIN_AGENTS_DIR, roles);

	const agentDir = options.agentDir ?? getAgentDir();
	if (agentDir) {
		loadDirInto(join(agentDir, "herder", "agents"), roles);
		loadDirInto(join(agentDir, "agents"), roles);
	}
	if (options.overrideDir) {
		loadDirInto(options.overrideDir, roles);
	}
	if (options.cwd) {
		loadDirInto(join(options.cwd, ".pi", "agents"), roles);
		loadDirInto(join(options.cwd, ".agents"), roles);
	}
	return roles;
}

export function resolveRole(roles: ReadonlyMap<string, RoleDefinition>, name: string): RoleDefinition | undefined {
	const key = name.trim().toLowerCase();
	const direct = roles.get(key);
	if (direct) return direct;
	const aliased = ROLE_ALIASES[key];
	return aliased ? roles.get(aliased) : undefined;
}

export function allowedToolsForRole(write: boolean, tools: readonly string[]): string[] {
	const allowed = write ? WRITE_TOOLS : READ_ONLY_TOOLS;
	const allowedSet = new Set<string>(allowed);
	const selected = tools.filter((t) => allowedSet.has(t));
	return selected.length > 0 ? [...new Set(selected)] : [...allowed];
}

export function isCouncilRoleName(name: string): boolean {
	return COUNCIL_ROLE_NAMES.has(name.trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Per-role model overrides (`<agentDir>/orchestration-models.json`)

const modelOverridesPath = (agentDir: string): string => join(agentDir, "orchestration-models.json");

export function readModelOverrides(agentDir: string = getAgentDir()): Record<string, string> {
	try {
		const raw = JSON.parse(readFileSync(modelOverridesPath(agentDir), "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(raw)) {
			if (typeof v === "string" && v.trim() && !isCouncilRoleName(k)) {
				out[k.trim().toLowerCase()] = v.trim();
			}
		}
		return out;
	} catch {
		return {};
	}
}

export function writeModelOverrides(overrides: Record<string, string>, agentDir: string = getAgentDir()): void {
	const path = modelOverridesPath(agentDir);
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	mkdirSync(agentDir, { recursive: true });
	try {
		writeFileSync(tmp, `${JSON.stringify(overrides, null, 2)}\n`, { mode: 0o600 });
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

export function setRoleModelOverride(role: string, model: string | undefined, agentDir: string = getAgentDir()): Record<string, string> {
	const key = role.trim().toLowerCase();
	if (isCouncilRoleName(key)) {
		throw new Error(`Model overrides are not permitted on pinned council role "${key}".`);
	}
	const current = readModelOverrides(agentDir);
	if (!model || model.trim() === "" || model.trim().toLowerCase() === "reset") {
		delete current[key];
	} else {
		current[key] = model.trim();
	}
	writeModelOverrides(current, agentDir);
	return current;
}
