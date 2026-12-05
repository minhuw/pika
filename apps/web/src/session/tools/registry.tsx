import type { ComponentType, ReactNode } from "react";
import type { IconName } from "../../components/icons";
import { unifiedDiff } from "../../lib/diff";
import { formatCount } from "../../lib/format";
import type { ToolCall, ToolResultMessage } from "../../lib/types";
import { AgentTool, GenericTool } from "./agent";
import { BashTool, parseBashOutput } from "./bash";
import {
	AutomationTool,
	automationMetric,
	automationSummary,
	CouncilTool,
	councilMetric,
	councilSummary,
	FffSearchTool,
	fffMetric,
	fffSummary,
	GoalTool,
	goalMetric,
	goalSummary,
	HerderTool,
	herderMetric,
	herderSummary,
	MemoryTool,
	memoryMetric,
	memorySummary,
	ProcessTool,
	processMetric,
	processSummary,
	RecallTool,
	recallMetric,
	recallSummary,
	RelayTool,
	relayMetric,
	relaySummary,
	ScratchTool,
	scratchSummary,
	SelfdriveTool,
	selfdriveSummary,
	SwarmBoardTool,
	swarmBoardSummary,
} from "./extensions";
import { CodemodeTool, EditTool, editPairs, ReadTool, readRange, toolPath, WriteTool } from "./files";
import { argNumber, argString, okResult, resultText, type ToolRenderProps } from "./shared";
import { TicketCreateTool } from "./ticket";
import { WebTool } from "./web";

export interface ToolName {
	/** The name as called, e.g. `mcp__exa__web_search_exa`. */
	full: string;
	/** The tool's own name without an MCP prefix, e.g. `web_search_exa`. */
	base: string;
	/** The MCP server for `mcp__<server>__<tool>` names. */
	server?: string;
}

export function parseToolName(name: string): ToolName {
	const match = /^mcp__(.+?)__(.+)$/.exec(name);
	if (match) return { full: name, base: match[2], server: match[1] };
	return { full: name, base: name };
}

export interface ToolRenderer {
	id: string;
	icon: IconName;
	match: (name: ToolName) => boolean;
	/** Concise display label for compact worklog step rows (e.g. `Edit`, `Bash`, `ffgrep`, `Relay`). */
	label?: (name: ToolName) => string;
	/** Short text beside the tool name in the header. */
	summary?: (call: ToolCall) => string | undefined;
	/** Optional tone override for the compact worklog summary (e.g. semantic blue for `#channel`). */
	summaryTone?: (call: ToolCall) => "blue" | "muted";
	/** Compact right-aligned inline metric for worklog step rows (e.g. `3 hits`, `+28 -9`, `exit 0`, `delivered`). */
	metric?: (call: ToolCall, result?: ToolResultMessage) => ReactNode;
	/** Set when the component shows error results itself instead of the generic error callout. */
	handlesErrors?: boolean;
	Component: ComponentType<ToolRenderProps>;
}

const WEB_TOOLS = new Set(["web_search", "web_fetch", "fetch_content", "websearch", "webfetch"]);
const MCP_WEB_SERVER = /web|search|fetch|crawl|scrape|browse|exa|tavily|brave|firecrawl|perplexity|jina|serp/i;
const MCP_WEB_TOOL = /(^|_)web(_|$)|search|fetch|crawl|scrape|browse|url/i;
const FFF_TOOLS = new Set(["ffgrep", "fffind", "multi_grep", "fff-multi-grep", "fff_grep", "fff_find", "find_files"]);

function is(...names: string[]) {
	const set = new Set(names);
	return (name: ToolName) => set.has(name.base.toLowerCase());
}

function isLocalPrefix(prefix: string) {
	return (name: ToolName) => name.server === undefined && name.base.toLowerCase().startsWith(prefix);
}

/** Computes added and deleted line totals for an edit tool call. */
export function editDiffCounts(call: ToolCall): { added: number; removed: number } | undefined {
	const pairs = editPairs(call);
	if (pairs.length === 0) return undefined;
	let added = 0;
	let removed = 0;
	for (const pair of pairs) {
		for (const line of unifiedDiff(pair.oldText, pair.newText)) {
			if (line.kind === "add") added += 1;
			else if (line.kind === "del") removed += 1;
		}
	}
	return added > 0 || removed > 0 ? { added, removed } : undefined;
}

function bashMetric(_call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (!result) return null;
	const parsed = parseBashOutput(resultText(result), result.isError);
	if (parsed.exitCode !== null) {
		return <span className={parsed.exitCode === 0 ? "text-subtle tnum" : "text-red tnum"}>exit {parsed.exitCode}</span>;
	}
	if (result.isError) return <span className="text-red">failed</span>;
	return null;
}

function readMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (result?.isError) return <span className="text-red">error</span>;
	const range = readRange(argNumber(call, "offset", "startLine"), argNumber(call, "limit"));
	if (range) return <span className="text-subtle tnum">{range}</span>;
	const ok = okResult(result);
	const text = resultText(ok);
	if (!text) return null;
	const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
	return (
		<span className="text-subtle tnum">
			{formatCount(lines)} {lines === 1 ? "line" : "lines"}
		</span>
	);
}

function editMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (result?.isError) return <span className="text-red">error</span>;
	const counts = editDiffCounts(call);
	if (!counts) return null;
	return (
		<span className="inline-flex items-center gap-1.5 tnum">
			{counts.added > 0 && <span className="text-green">+{formatCount(counts.added)}</span>}
			{counts.removed > 0 && <span className="text-red">-{formatCount(counts.removed)}</span>}
		</span>
	);
}

function writeMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (result?.isError) return <span className="text-red">error</span>;
	const content = argString(call, "content");
	if (content === undefined) return null;
	const lines = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
	return (
		<span className="text-green tnum">
			+{formatCount(lines)} {lines === 1 ? "line" : "lines"}
		</span>
	);
}

const builtins: ToolRenderer[] = [
	{
		id: "bash",
		icon: "terminal",
		match: is("bash", "shell", "powershell", "run_command"),
		label: () => "Bash",
		summary: (call) => argString(call, "command", "cmd")?.split("\n")[0],
		metric: bashMetric,
		handlesErrors: true,
		Component: BashTool,
	},
	{
		id: "read",
		icon: "file",
		match: is("read", "read_file"),
		label: () => "Read",
		summary: toolPath,
		metric: readMetric,
		Component: ReadTool,
	},
	{
		id: "edit",
		icon: "pencil",
		match: is("edit", "edit_file", "multi_edit", "multiedit"),
		label: () => "Edit",
		summary: toolPath,
		metric: editMetric,
		Component: EditTool,
	},
	{
		id: "write",
		icon: "pencil",
		match: is("write", "write_file"),
		label: () => "Write",
		summary: toolPath,
		metric: writeMetric,
		Component: WriteTool,
	},
	{
		id: "codemode",
		icon: "code",
		match: is("codemode"),
		label: () => "Code",
		Component: CodemodeTool,
	},
	{
		id: "fff",
		icon: "search",
		match: (name) => name.server === undefined && FFF_TOOLS.has(name.base.toLowerCase()),
		label: (name) => name.base,
		summary: fffSummary,
		metric: fffMetric,
		Component: FffSearchTool,
	},
	{
		id: "relay",
		icon: "message",
		match: isLocalPrefix("relay_"),
		label: () => "Relay",
		summary: relaySummary,
		summaryTone: (call) => (relaySummary(call)?.includes("#") ? "blue" : "muted"),
		metric: relayMetric,
		Component: RelayTool,
	},
	{
		id: "memory",
		icon: "memory",
		match: isLocalPrefix("memory_"),
		label: (name) => {
			const op = name.base.toLowerCase().replace(/^memory_/, "");
			return op ? `Memory ${op}` : "Memory";
		},
		summary: memorySummary,
		metric: memoryMetric,
		Component: MemoryTool,
	},
	{
		id: "recall",
		icon: "search",
		match: isLocalPrefix("recall_"),
		label: (name) => {
			const op = name.base.toLowerCase().replace(/^recall_/, "");
			return op ? `Recall ${op}` : "Recall";
		},
		summary: recallSummary,
		metric: recallMetric,
		Component: RecallTool,
	},
	{
		id: "herder",
		icon: "herder",
		match: isLocalPrefix("herder_"),
		label: (name) => {
			const op = name.base.toLowerCase().replace(/^herder_/, "").replace(/_/g, " ");
			return op ? `Herder ${op}` : "Herder";
		},
		summary: herderSummary,
		metric: herderMetric,
		Component: HerderTool,
	},
	{
		id: "council",
		icon: "users",
		match: (name) => name.server === undefined && name.base.toLowerCase() === "council",
		label: () => "Council",
		summary: councilSummary,
		metric: councilMetric,
		Component: CouncilTool,
	},
	{
		id: "process",
		icon: "terminal",
		match: isLocalPrefix("process_"),
		label: (name) => {
			const op = name.base.toLowerCase().replace(/^process_/, "");
			return op ? `Process ${op}` : "Process";
		},
		summary: processSummary,
		metric: processMetric,
		Component: ProcessTool,
	},
	{
		id: "browser",
		icon: "globe",
		match: (name) => name.server === undefined && name.base.toLowerCase() === "agent_browser",
		label: () => "Browser",
		summary: automationSummary,
		metric: automationMetric,
		Component: AutomationTool,
	},
	{
		id: "desktop",
		icon: "device",
		match: (name) => name.server === undefined && name.base.toLowerCase() === "agent_desktop",
		label: () => "Desktop",
		summary: automationSummary,
		metric: automationMetric,
		Component: AutomationTool,
	},
	{
		id: "goal",
		icon: "check",
		match: isLocalPrefix("goal_"),
		label: () => "Goal",
		summary: goalSummary,
		metric: goalMetric,
		Component: GoalTool,
	},
	{
		id: "scratch",
		icon: "folder",
		match: (name) => name.server === undefined && (name.base.toLowerCase() === "scratch" || name.base.toLowerCase().startsWith("scratch_")),
		label: () => "Scratch",
		summary: scratchSummary,
		Component: ScratchTool,
	},
	{
		id: "selfdrive",
		icon: "pulse",
		match: isLocalPrefix("selfdrive_"),
		label: (name) => (name.base.toLowerCase() === "selfdrive_next" ? "Selfdrive next" : "Selfdrive task"),
		summary: selfdriveSummary,
		Component: SelfdriveTool,
	},
	{
		id: "swarm-board",
		icon: "sessions",
		match: (name) => name.server === undefined && name.base.toLowerCase() === "swarm_board",
		label: () => "Board",
		summary: swarmBoardSummary,
		Component: SwarmBoardTool,
	},
	{
		id: "web",
		icon: "globe",
		match: (name) =>
			WEB_TOOLS.has(name.base.toLowerCase()) ||
			(name.server !== undefined && (MCP_WEB_SERVER.test(name.server) || MCP_WEB_TOOL.test(name.base))),
		label: (name) => (name.base.toLowerCase().includes("fetch") ? "Fetch" : "Web"),
		summary: (call) => argString(call, "query", "q", "url"),
		Component: WebTool,
	},
	{
		id: "agent",
		icon: "agent",
		match: (name) => name.server === undefined && name.base === "Agent",
		label: () => "Agent",
		summary: (call) => argString(call, "description"),
		Component: AgentTool,
	},
	{
		id: "ticket",
		icon: "agent",
		match: (name) => name.server === undefined && name.base === "ticket_create",
		label: () => "Ticket",
		summary: (call) => argString(call, "title"),
		Component: TicketCreateTool,
	},
];

const fallback: ToolRenderer = { id: "generic", icon: "tool", match: () => true, Component: GenericTool };

const registered: ToolRenderer[] = [];

/** Adds a renderer that takes precedence over the built-in ones. */
export function registerToolRenderer(renderer: ToolRenderer): () => void {
	registered.unshift(renderer);
	return () => {
		const index = registered.indexOf(renderer);
		if (index >= 0) registered.splice(index, 1);
	};
}

export function findToolRenderer(name: string): ToolRenderer {
	const parsed = parseToolName(name);
	return registered.find((r) => r.match(parsed)) ?? builtins.find((r) => r.match(parsed)) ?? fallback;
}
