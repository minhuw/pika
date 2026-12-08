/** Pure agent-file parsing shared by Subagents and Workflow. No registry or discovery state. */
import { createCodingTools, createReadOnlyTools, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { parseServiceTier } from "./service-tier.js";
import type { AgentConfig, IsolationMode, MemoryScope, ServiceTierInput, ThinkingLevel } from "./types.js";

const BUILTIN_TOOL_NAMES = [...new Set([...createCodingTools("."), ...createReadOnlyTools(".")].map((tool) => tool.name))];
const RESERVED_IN_TYPE = ":";
const CLAUDE_CODE_TOOL_ALIASES: Record<string, string> = { glob: "find", multiedit: "edit" };

/** Parse frontmatter, stripping a leading UTF-8 BOM so fences always match. */
export function parseAgentFrontmatter<T extends Record<string, unknown>>(content: string): { frontmatter: T; body: string } {
	return parseFrontmatter<T>(content.startsWith("\uFEFF") ? content.slice(1) : content);
}

const str = (val: unknown): string | undefined => (typeof val === "string" ? val : undefined);
const optBoolTrue = (val: unknown): boolean | undefined => (val != null ? val === true : undefined);
const optBoolNotFalse = (val: unknown): boolean | undefined => (val != null ? val !== false : undefined);
const nonNegativeInt = (val: unknown): number | undefined => (typeof val === "number" && val >= 0 ? val : undefined);

function parseServiceTierField(val: unknown): ServiceTierInput | undefined {
	try {
		return parseServiceTier(val);
	} catch {
		return undefined;
	}
}

function parseCsvField(val: unknown): string[] | undefined {
	if (val === undefined || val === null) return undefined;
	const s = String(val).trim();
	if (!s || s === "none") return undefined;
	const items = s
		.split(",")
		.map((t) => t.trim())
		.filter(Boolean);
	return items.length > 0 ? items : undefined;
}

function parseAllowedSubagents(val: unknown): "all" | string[] | undefined {
	if (typeof val === "boolean") return val ? "all" : undefined;
	const items = parseCsvField(val);
	if (!items) return undefined;
	return items.some((i) => i === "*" || i.toLowerCase() === "all") ? "all" : items;
}

function normalizeToolName(name: string): string {
	const lower = name.toLowerCase();
	return BUILTIN_TOOL_NAMES.find((b) => b === lower) ?? CLAUDE_CODE_TOOL_ALIASES[lower] ?? name;
}

function parseToolsField(val: unknown): {
	builtinToolNames: string[];
	extSelectors: string[] | undefined;
	mcpToolPatterns: string[] | undefined;
} {
	const entries = val === undefined || val === null ? BUILTIN_TOOL_NAMES : (parseCsvField(val) ?? []);
	const isWildcard = (e: string) => e === "*" || e.toLowerCase() === "all";
	const isMcp = (e: string) => e.startsWith("mcp__");
	const hasWildcard = entries.some(isWildcard);
	const plain = [...new Set(entries.filter((e) => !isWildcard(e) && !e.startsWith("ext:") && !isMcp(e)).map(normalizeToolName))];
	const extEntries = entries.filter((e) => e.startsWith("ext:"));
	const mcpEntries = entries.filter(isMcp).map((e) => {
		const server = e.slice("mcp__".length);
		return server && !server.includes("__") ? `${e}__*` : e;
	});
	return {
		builtinToolNames: hasWildcard ? [...new Set([...BUILTIN_TOOL_NAMES, ...plain])] : plain,
		extSelectors: extEntries.length > 0 ? extEntries : undefined,
		mcpToolPatterns: mcpEntries.length > 0 ? mcpEntries : undefined,
	};
}

function parseMemory(val: unknown): MemoryScope | undefined {
	return val === "user" || val === "project" || val === "local" ? val : undefined;
}

function parseIsolation(val: unknown): IsolationMode | undefined {
	if (val === "worktree") return "worktree";
	if (val === "off" || val === "none" || val === "no" || val === false) return "off";
	return undefined;
}

function inheritField(val: unknown): true | string[] | false {
	if (val === undefined || val === null || val === true) return true;
	if (val === false || val === "none") return false;
	const items = parseCsvField(val);
	return items && items.length > 0 ? items : false;
}

/** Convert already-parsed frontmatter to the common definition, preserving legacy field semantics. */
export function parseAgentDefinition(
	fm: Record<string, unknown>,
	body: string,
	options: { filename: string; sourcePath: string; source: AgentConfig["source"] },
	warn: (message: string) => void = (message) => {
		throw new Error(message);
	},
): AgentConfig | undefined {
	const { filename: filenameType, sourcePath: path, source } = options;
	const declared = str(fm.name)?.trim();
	if (declared?.includes(RESERVED_IN_TYPE)) {
		warn(
			`Agent file ${path} declares name "${declared}", which contains "${RESERVED_IN_TYPE}" — reserved for ` +
				"plugin-scoped identifiers. Rename it, or move the label to `display_name:`. Skipping.",
		);
		return;
	}
	const name = declared || filenameType;
	const { builtinToolNames, extSelectors, mcpToolPatterns } = parseToolsField(fm.tools);

	return {
		name,
		displayName: str(fm.display_name),
		color: str(fm.color),
		description: str(fm.description) ?? name,
		builtinToolNames,
		extSelectors,
		mcpToolPatterns,
		disallowedTools: parseCsvField(fm.disallowed_tools ?? fm.disallowedTools)?.flatMap((n) => [...new Set([n, normalizeToolName(n)])]),
		extensions: inheritField(fm.extensions ?? fm.inherit_extensions),
		excludeExtensions: parseCsvField(fm.exclude_extensions),
		skills: inheritField(fm.skills ?? fm.inherit_skills),
		model: str(fm.model),
		thinking: str(fm.thinking) as ThinkingLevel | undefined,
		serviceTier: parseServiceTierField(fm.service_tier),
		maxTurns: nonNegativeInt(fm.max_turns),
		persistSession: optBoolTrue(fm.persist_session),
		outputTranscript: optBoolNotFalse(fm.output_transcript),
		sessionDir: str(fm.session_dir),
		allowedSubagents: parseAllowedSubagents(fm.allowed_subagents),
		systemPrompt: body.trim(),
		promptMode: fm.prompt_mode === "append" ? "append" : "replace",
		inheritContext: optBoolTrue(fm.inherit_context),
		runInBackground: optBoolTrue(fm.run_in_background),
		isolated: optBoolTrue(fm.isolated),
		memory: parseMemory(fm.memory),
		isolation: parseIsolation(fm.isolation),
		requireToolUse: optBoolTrue(fm.require_tool_use),
		modelVisible: optBoolNotFalse(fm.model_visible),
		contextFiles: optBoolTrue(fm.context_files),
		enabled: fm.enabled !== false,
		source,
		sourcePath: path,
	};
}
