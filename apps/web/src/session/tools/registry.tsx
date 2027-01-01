import type { ComponentType, ReactNode } from "react";
import type { IconName } from "../../components/icons";
import { formatCount } from "../../lib/format";
import type { ToolCall, ToolResultMessage } from "../../lib/types";
import { AgentTool, GenericTool, WorkerTool } from "./agent";
import { AskUserTool, askUserMetric, askUserSummary } from "./ask-user";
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
	RelayTool,
	recallMetric,
	recallSummary,
	relayMetric,
	relaySummary,
	ScratchTool,
	SwarmBoardTool,
	scratchSummary,
	swarmBoardSummary,
} from "./extensions";
import { CodemodeTool, countEditDiff, EditTool, editPairs, ReadTool, readRange, toolPath, WriteTool } from "./files";
import { McpTool } from "./mcp";
import { argNumber, argString, lineCount, okResult, parseToolName, resultText, type ToolName, type ToolRenderProps } from "./shared";
import { WebTool } from "./web";

export { parseToolName, type ToolName };

function WebOrMcpTool(props: ToolRenderProps) {
	return parseToolName(props.call.name).server !== undefined ? <McpTool {...props} enableWebLinks /> : <WebTool {...props} />;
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

function prefixLabel(prefix: string, title: string, replaceUnderscores = false) {
	return (name: ToolName) => {
		const raw = name.base.toLowerCase().slice(prefix.length);
		const op = replaceUnderscores ? raw.replace(/_/g, " ") : raw;
		return op ? `${title} ${op}` : title;
	};
}

/** Computes added and deleted line totals for an edit tool call. */
export function editDiffCounts(call: ToolCall): { added: number; removed: number } | undefined {
	const pairs = editPairs(call);
	if (pairs.length === 0) return undefined;
	const { added, removed } = countEditDiff(pairs);
	return added > 0 || removed > 0 ? { added, removed } : undefined;
}

function bashMetric(_call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (!result) return null;
	const parsed = parseBashOutput(resultText(result), result.isError);
	if (parsed.exitCode !== null) {
		return (
			<span
				title={`exit ${parsed.exitCode}`}
				aria-label={`exit ${parsed.exitCode}`}
				className={parsed.exitCode === 0 ? "text-subtle tnum" : "font-medium text-red tnum"}
			>
				→ {parsed.exitCode}
			</span>
		);
	}
	if (result.isError) return <span className="font-medium text-red">failed</span>;
	return null;
}

function workerSummary(call: ToolCall): string | undefined {
	const action = argString(call, "action");
	const detail = argString(call, "description", "role", "workerId", "worker_id", "cardId");
	if (action && detail) return `${action} ${detail}`;
	return action ?? detail;
}

function workerMetric(_call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (result?.isError) return <span className="text-red">error</span>;
	return null;
}

function boardSummary(call: ToolCall): string | undefined {
	return swarmBoardSummary(call) ?? argString(call, "title", "cardId", "id", "action", "status");
}

const DOCUMENT_TOOL_LABELS: Readonly<Record<string, string>> = {
	document_list: "Listed documents",
	document_create: "Created document",
	document_read: "Read document",
	document_links: "Read document links",
	document_picture: "Viewed document",
	document_script: "Updated document",
	document_edit: "Edited document",
	document_output: "Checked document output",
	document_comments: "Read comments",
	document_reply: "Replied to comment",
	document_upload: "Added file to document",
};

function documentLabel(name: ToolName): string {
	return DOCUMENT_TOOL_LABELS[name.base.toLowerCase()] ?? prefixLabel("document_", "Document", true)(name);
}

function documentSummary(call: ToolCall): string {
	const base = parseToolName(call.name).base.toLowerCase();
	switch (base) {
		case "document_list":
			return argString(call, "query") ?? "";
		case "document_create":
			return argString(call, "title") ?? argString(call, "type") ?? "";
		case "document_read": {
			const address = argString(call, "address");
			if (address) return address;
			const proposal = argString(call, "proposal");
			return proposal ? `proposal ${proposal}` : "";
		}
		case "document_picture":
			return argString(call, "address") ?? "";
		case "document_script":
			return argString(call, "summary") ?? "";
		case "document_edit": {
			const proposal = argString(call, "proposal");
			return proposal ? `proposal ${proposal}` : "";
		}
		case "document_links":
		case "document_output":
			return "";
		case "document_comments":
			return argString(call, "status") ?? "";
		case "document_reply":
			return "";
		case "document_upload":
			return argString(call, "path") ?? "";
		default:
			return argString(call, "title", "path", "query", "summary") ?? "";
	}
}

function agentsMdLintMetric(_call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (!result) return null;
	if (result.isError) return <span className="text-red">error</span>;
	const text = resultText(result);
	const findings = text.match(/(\d+)\s+findings?/i);
	if (findings)
		return (
			<span className="text-yellow tnum">
				{findings[1]} {findings[1] === "1" ? "finding" : "findings"}
			</span>
		);
	if (/no findings/i.test(text)) return <span className="text-subtle">clean</span>;
	return null;
}

function readMetric(call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (result?.isError) return <span className="text-red">error</span>;
	const range = readRange(argNumber(call, "offset", "startLine"), argNumber(call, "limit"));
	if (range) return <span className="text-subtle tnum">{range}</span>;
	const text = resultText(okResult(result));
	if (!text) return null;
	const lines = lineCount(text);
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
	const lines = lineCount(content);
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
		label: prefixLabel("memory_", "Memory"),
		summary: memorySummary,
		metric: memoryMetric,
		Component: MemoryTool,
	},
	{
		id: "recall",
		icon: "search",
		match: isLocalPrefix("recall_"),
		label: prefixLabel("recall_", "Recall"),
		summary: recallSummary,
		metric: recallMetric,
		Component: RecallTool,
	},
	{
		id: "herder",
		icon: "herder",
		match: isLocalPrefix("herder_"),
		label: prefixLabel("herder_", "Herder", true),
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
		label: prefixLabel("process_", "Process"),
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
		id: "swarm-board",
		icon: "sessions",
		match: (name) => name.server === undefined && (name.base.toLowerCase() === "swarm_board" || name.base.toLowerCase() === "board"),
		label: () => "Board",
		summary: boardSummary,
		Component: SwarmBoardTool,
	},
	{
		id: "ask-user",
		icon: "message",
		match: (name) => name.server === undefined && name.base.toLowerCase() === "ask_user",
		label: () => "Asked",
		summary: askUserSummary,
		metric: askUserMetric,
		handlesErrors: true,
		Component: AskUserTool,
	},
	{
		id: "worker",
		icon: "agent",
		match: (name) => name.server === undefined && name.base.toLowerCase() === "worker",
		label: () => "Worker",
		summary: workerSummary,
		metric: workerMetric,
		Component: WorkerTool,
	},
	{
		id: "document",
		icon: "file",
		match: isLocalPrefix("document_"),
		label: documentLabel,
		summary: documentSummary,
		Component: GenericTool,
	},
	{
		id: "agents-md-lint",
		icon: "check",
		match: (name) => name.server === undefined && name.base.toLowerCase() === "agents_md_lint",
		label: () => "Lint",
		summary: (call) => argString(call, "path") ?? "AGENTS.md",
		metric: agentsMdLintMetric,
		Component: GenericTool,
	},
	{
		id: "web",
		icon: "globe",
		match: (name) =>
			WEB_TOOLS.has(name.base.toLowerCase()) ||
			(name.server !== undefined && (MCP_WEB_SERVER.test(name.server) || MCP_WEB_TOOL.test(name.base))),
		label: (name) => (name.base.toLowerCase().includes("fetch") ? "Fetch" : "Web"),
		summary: (call) => argString(call, "query", "q", "url"),
		handlesErrors: true,
		Component: WebOrMcpTool,
	},
	{
		id: "mcp",
		icon: "plug",
		match: (name) => name.server !== undefined,
		label: () => "MCP",
		handlesErrors: true,
		Component: McpTool,
	},
	{
		id: "agent",
		icon: "agent",
		match: (name) => name.server === undefined && name.base === "Agent",
		label: () => "Agent",
		summary: (call) => argString(call, "description"),
		Component: AgentTool,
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
