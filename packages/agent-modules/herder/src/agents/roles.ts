import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "../config.ts";
import type { RoleDefinition } from "../types.ts";
import { errorMessage } from "../utils.ts";

interface RoleSources { builtinDir?: string; overrideDir?: string }

const BUILTIN_ROLE_DIR = fileURLToPath(new URL("../../agents/", import.meta.url));
const defaultOverrideDir = () => join(getAgentDir(), "herder", "agents");
const FIELDS = ["name", "description", "write", "tools", "model", "thinking"];
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls", "bash"];

export const allowedTools = (write: boolean, tools: readonly string[]) =>
	tools.filter((tool) => TOOL_NAME.test(tool) && (write || READ_ONLY_TOOLS.includes(tool)));

export function roleSha256({ name, description, write, tools, model, thinking, prompt }: Omit<RoleDefinition, "sha256">): string {
	return createHash("sha256").update(JSON.stringify({ name, description, write, tools, model, thinking, prompt })).digest("hex");
}

export function parseRole(text: string, source = "role"): RoleDefinition {
	const fail = (message: string): never => { throw new Error(`Invalid Herder role ${source}: ${message}`); };
	if (!text.replace(/^\uFEFF/, "").startsWith("---")) fail("missing frontmatter");
	let parsed: { frontmatter: Record<string, unknown>; body: string };
	try { parsed = parseFrontmatter(text); } catch (error) { return fail(`malformed frontmatter: ${errorMessage(error)}`); }
	const { frontmatter: fm, body } = parsed;
	const unknown = Object.keys(fm).filter((key) => !FIELDS.includes(key));
	if (unknown.length) fail(`unknown field${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}`);
	const str = (key: string) => typeof fm[key] === "string" && fm[key].trim() ? fm[key].trim() : fail(`${key} must be a non-empty string`);
	const name = str("name");
	if (!/^[a-z][a-z0-9_-]*$/.test(name)) fail(`name ${JSON.stringify(name)} must be lowercase letters, digits, "-" or "_"`);
	const description = str("description");
	if (typeof fm.write !== "boolean") fail("write must be true or false");
	const write = fm.write as boolean;
	if (!Array.isArray(fm.tools) || fm.tools.some((t) => typeof t !== "string" || !t.trim())) fail("tools must be a list of tool names");
	const toolNames = (fm.tools as string[]).map((t) => t.trim());
	const unnamed = toolNames.find((t) => !TOOL_NAME.test(t));
	if (unnamed !== undefined) fail(`tool ${JSON.stringify(unnamed)} must be a plain tool name (lowercase letters, digits, "_"; no patterns or +/- modifiers)`);
	const denied = write ? [] : toolNames.filter((t) => !READ_ONLY_TOOLS.includes(t));
	if (denied.length) fail(`a read-only role (write: false) may only list ${READ_ONLY_TOOLS.join(", ")}; got ${denied.join(", ")}`);
	const model = str("model");
	if (model !== "inherit" && !/^[^/\s]+\/\S+$/.test(model)) fail(`model must be "inherit" or provider/model-id, got ${JSON.stringify(model)}`);
	const thinking = str("thinking");
	if (thinking !== "inherit" && !(THINKING_LEVELS as readonly string[]).includes(thinking)) fail(`thinking must be "inherit" or one of ${THINKING_LEVELS.join("|")}, got ${JSON.stringify(thinking)}`);
	const prompt = body.trim();
	if (!prompt) fail("the role prompt (body) is empty");
	const role = { name, description, write, tools: toolNames, model, thinking, prompt };
	return { ...role, sha256: roleSha256(role) };
}

function readDir(dir: string, into: Map<string, RoleDefinition>): void {
	if (!existsSync(dir)) return;
	for (const file of readdirSync(dir).filter((e) => e.endsWith(".md")).sort()) {
		const path = join(dir, file), role = parseRole(readFileSync(path, "utf8"), path);
		if (role.name !== basename(file, ".md")) throw new Error(`Invalid Herder role ${path}: name ${JSON.stringify(role.name)} does not match the file name`);
		into.set(role.name, role);
	}
}

export function loadRoles(sources: RoleSources = {}): Map<string, RoleDefinition> {
	const roles = new Map<string, RoleDefinition>();
	readDir(sources.builtinDir ?? BUILTIN_ROLE_DIR, roles);
	readDir(sources.overrideDir ?? defaultOverrideDir(), roles);
	return roles;
}
