/**
 * agent-file-toggle.ts — Pure helpers for locating, toggling `enabled: false`, and serializing agent `.md` files.
 */

import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseAgentFrontmatter } from "./custom-agents.js";
import type { AgentConfig } from "./types.js";

export type AgentFileLocation = "project" | "workspace" | "personal";

export const projectAgentsDir = (cwd?: string) => join(resolve(cwd ?? "."), ".pi", "agents");
export const workspaceAgentsDir = (cwd?: string) => join(resolve(cwd ?? "."), ".agents", "agents");
export const personalAgentsDir = () => join(getAgentDir(), "agents");

/** Locate a custom agent `.md` file in discovery-precedence order (project > workspace > personal). */
export function findAgentFile(name: string, cwd?: string): { path: string; location: AgentFileLocation } | undefined {
	const dir = resolve(cwd ?? ".");
	const candidates: [string, AgentFileLocation][] = [
		[join(projectAgentsDir(dir), `${name}.md`), "project"],
		[join(workspaceAgentsDir(dir), `${name}.md`), "workspace"],
		[join(personalAgentsDir(), `${name}.md`), "personal"],
	];
	for (const [path, location] of candidates) {
		if (existsSync(path)) return { path, location };
	}
	return undefined;
}

/** Locate the editable file behind a loaded agent (ignores read-only package paths). */
export function locateAgentFile(
	name: string,
	sourcePath: string | undefined,
	cwd?: string,
	source?: AgentConfig["source"],
): { path: string; location: AgentFileLocation } | undefined {
	const dir = resolve(cwd ?? ".");
	if (source !== "package" && sourcePath && existsSync(sourcePath)) {
		const location: AgentFileLocation = sourcePath.startsWith(projectAgentsDir(dir) + sep)
			? "project"
			: sourcePath.startsWith(workspaceAgentsDir(dir) + sep)
				? "workspace"
				: "personal";
		return { path: sourcePath, location };
	}
	return findAgentFile(name, dir);
}

export type DisableOutcome = "disabled" | "already-disabled" | "no-frontmatter";

const ENABLED_FALSE = /^enabled:[ \t]*false[ \t]*$/;
const FENCE = /^---[ \t]*$/;

function splitFrontmatter(content: string): { lines: string[]; openIdx: number; closeIdx: number; eol: string } | undefined {
	const lines = content.split(/(?<=\n)/);
	if (lines.length === 0) return undefined;
	const first = (content.startsWith("\uFEFF") ? lines[0].slice(1) : lines[0]).replace(/\r?\n$/, "");
	if (!FENCE.test(first)) return undefined;
	const closeIdx = lines.findIndex((l, i) => i > 0 && FENCE.test(l.replace(/\r?\n$/, "")));
	if (closeIdx === -1) return undefined;
	return { lines, openIdx: 0, closeIdx, eol: lines[0].endsWith("\r\n") ? "\r\n" : "\n" };
}

export function isDisabledContent(content: string): boolean {
	try {
		return parseAgentFrontmatter<Record<string, unknown>>(content).frontmatter.enabled === false;
	} catch {
		return false;
	}
}

export function disableInContent(content: string): { content: string; outcome: DisableOutcome } {
	const block = splitFrontmatter(content);
	if (!block) return { content, outcome: "no-frontmatter" };
	if (isDisabledContent(content)) return { content, outcome: "already-disabled" };
	const lines = [...block.lines];
	lines.splice(1, 0, `enabled: false${block.eol}`);
	return { content: lines.join(""), outcome: "disabled" };
}

export function enableInContent(content: string): { content: string; changed: boolean } {
	const block = splitFrontmatter(content);
	if (!block) return { content, changed: false };
	const kept = block.lines.filter((l, i) => !(i > 0 && i < block.closeIdx && ENABLED_FALSE.test(l.replace(/\r?\n$/, ""))));
	return kept.length === block.lines.length ? { content, changed: false } : { content: kept.join(""), changed: true };
}

export function isEmptyStub(content: string): boolean {
	return content.replace(/\r\n/g, "\n").trim() === "---\n---";
}

export interface NewAgentInput {
	description: string;
	tools: string;
	model?: string;
	thinking?: string;
	systemPrompt: string;
}

export function buildNewAgentFile(input: NewAgentInput): string {
	const modelLine = input.model ? `\nmodel: ${JSON.stringify(input.model)}` : "";
	const thinkingLine = input.thinking ? `\nthinking: ${input.thinking}` : "";
	return `---
description: ${JSON.stringify(input.description)}
tools: ${input.tools}${modelLine}${thinkingLine}
prompt_mode: replace
---

${input.systemPrompt}
`;
}

function formatToolsField(tools: string[] | undefined, extSelectors?: string[], mcpToolPatterns?: string[]): string {
	const selectors = [...(extSelectors ?? []), ...(mcpToolPatterns ?? [])];
	if (tools === undefined) return selectors.length > 0 ? ["*", ...selectors].join(", ") : "all";
	if (tools.length === 0) return selectors.length > 0 ? selectors.join(", ") : "none";
	return [...tools, ...selectors].join(", ");
}

/** Serialize an AgentConfig to frontmatter + prompt `.md` content for eject. */
export function serializeAgentFile(cfg: AgentConfig): string {
	const fm: string[] = [`description: ${JSON.stringify(cfg.description)}`];
	if (cfg.displayName) fm.push(`display_name: ${cfg.displayName}`);
	if (cfg.color) fm.push(`color: ${JSON.stringify(cfg.color)}`);
	fm.push(`tools: ${formatToolsField(cfg.builtinToolNames, cfg.extSelectors, cfg.mcpToolPatterns)}`);
	if (cfg.model) fm.push(`model: ${cfg.model}`);
	if (cfg.thinking) fm.push(`thinking: ${cfg.thinking}`);
	if (cfg.serviceTier) fm.push(`service_tier: ${cfg.serviceTier}`);
	if (cfg.maxTurns) fm.push(`max_turns: ${cfg.maxTurns}`);
	if (cfg.allowedSubagents !== undefined) {
		fm.push(`allowed_subagents: ${cfg.allowedSubagents === "all" ? "all" : cfg.allowedSubagents.join(", ")}`);
	}
	fm.push(`prompt_mode: ${cfg.promptMode}`);
	if (cfg.extensions === false) fm.push("extensions: false");
	else if (Array.isArray(cfg.extensions)) fm.push(`extensions: ${cfg.extensions.join(", ")}`);
	if (cfg.excludeExtensions?.length) fm.push(`exclude_extensions: ${cfg.excludeExtensions.join(", ")}`);
	if (cfg.skills === false) fm.push("skills: false");
	else if (Array.isArray(cfg.skills)) fm.push(`skills: ${cfg.skills.join(", ")}`);
	if (cfg.disallowedTools?.length) fm.push(`disallowed_tools: ${cfg.disallowedTools.join(", ")}`);
	if (cfg.inheritContext) fm.push("inherit_context: true");
	if (cfg.runInBackground !== undefined) fm.push(`run_in_background: ${cfg.runInBackground}`);
	if (cfg.outputTranscript === false) fm.push("output_transcript: false");
	if (cfg.isolated) fm.push("isolated: true");
	if (cfg.memory) fm.push(`memory: ${cfg.memory}`);
	if (cfg.isolation) fm.push(`isolation: ${cfg.isolation}`);
	if (cfg.requireToolUse !== undefined) fm.push(`require_tool_use: ${cfg.requireToolUse}`);
	if (cfg.modelVisible !== undefined) fm.push(`model_visible: ${cfg.modelVisible}`);
	if (cfg.contextFiles !== undefined) fm.push(`context_files: ${cfg.contextFiles}`);
	if (cfg.persistSession !== undefined) fm.push(`persist_session: ${cfg.persistSession}`);
	if (cfg.sessionDir) fm.push(`session_dir: ${JSON.stringify(cfg.sessionDir)}`);
	return `---\n${fm.join("\n")}\n---\n\n${cfg.systemPrompt}\n`;
}
