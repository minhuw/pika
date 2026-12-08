/**
 * agent-widget.ts — Persistent widget showing running/completed agents above the editor.
 */

import { renderAgentName, renderAgentNameLabel } from "../agent-color.js";
import { type AgentManager, isTopLevelAgent } from "../agent-manager.js";
import { getConfig } from "../agent-types.js";
import { type ExternalAgentView, externalStatus } from "../external-agents.js";
import { isActiveStatus } from "../internal-helpers.js";
import type { AgentInvocation, AgentRecord, SubagentType, WidgetMode } from "../types.js";
import { getLifetimeCost, getLifetimeTotal, getSessionContextPercent, type SessionLike } from "../usage.js";

/** Pure ANSI-aware truncation helper replacing `@earendil-works/pi-tui`'s `truncateToWidth`. */
function truncateToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
	if (maxWidth <= 0) return "";
	const ansiRe = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
	const plain = text.replace(ansiRe, "");
	if ([...plain].length <= maxWidth) return text;
	const target = Math.max(0, maxWidth - [...ellipsis].length);
	let visible = 0;
	let out = "";
	let i = 0;
	let hasAnsi = false;
	while (i < text.length && visible < target) {
		if (text[i] === "\x1b") {
			ansiRe.lastIndex = i;
			const match = ansiRe.exec(text);
			if (match && match.index === i) {
				out += match[0];
				i += match[0].length;
				hasAnsi = true;
				continue;
			}
		}
		const ch = String.fromCodePoint(text.codePointAt(i)!);
		out += ch;
		i += ch.length;
		visible++;
	}
	return out + ellipsis + (hasAnsi ? "\x1b[0m" : "");
}

const MAX_WIDGET_LINES = 12;

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const ERROR_STATUSES = new Set(["error", "aborted", "steered", "stopped"]);

const TOOL_DISPLAY: Record<string, string> = {
	read: "reading",
	bash: "running command",
	edit: "editing",
	write: "writing",
	grep: "searching",
	find: "finding files",
	ls: "listing",
};

export type Theme = {
	fg(color: string, text: string): string;
	bold(text: string): string;
};

export type UICtx = {
	setStatus(key: string, text: string | undefined): void;
	setWidget(
		key: string,
		content: undefined | ((tui: any, theme: Theme) => { render(): string[]; invalidate(): void }),
		options?: { placement?: "aboveEditor" | "belowEditor" },
	): void;
};

export interface AgentActivity {
	activeTools: Map<string, string>;
	toolUses: number;
	responseText: string;
	session?: SessionLike;
	turnCount: number;
	maxTurns?: number;
}

export interface AgentDetails {
	displayName: string;
	description: string;
	subagentType: string;
	toolUses: number;
	tokens: string;
	durationMs: number;
	status: "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "error" | "background";
	activity?: string;
	spinnerFrame?: number;
	backgroundHint?: boolean;
	modelName?: string;
	thinking?: AgentInvocation["thinking"];
	serviceTier?: AgentInvocation["serviceTier"];
	identity?: string;
	tags?: string[];
	turnCount?: number;
	maxTurns?: number;
	cost?: number;
	agentId?: string;
	error?: string;
}

/** Apply foreground styling while restoring it after nested foreground/full ANSI resets. */
export function fgPreservingNestedStyles(theme: Theme, color: string, text: string): string {
	const styleStart = theme.fg(color, "").replace(/\u001b\[(?:0|39)m/g, "");
	return theme.fg(
		color,
		text.replace(/\u001b\[(?:0|39)m/g, (reset) => `${reset}${styleStart}`),
	);
}

/** Format the exact effective model, including provider whenever available. */
export function formatModelName(model: { provider?: string; id: string; name?: string } | undefined): string | undefined {
	if (!model) return undefined;
	return model.provider ? `${model.provider}/${model.id}` : model.id || model.name;
}

/** Build authoritative UI metadata when continuing an existing child session. */
export function buildResumedInvocation(source: {
	invocation?: AgentInvocation;
	session?: { model?: { provider?: string; id: string; name?: string }; thinkingLevel?: AgentInvocation["thinking"] };
	model?: string;
	thinking?: AgentInvocation["thinking"];
	serviceTier?: AgentInvocation["serviceTier"];
	maxTurns?: number;
	isBackground?: boolean;
	worktree?: unknown;
}): AgentInvocation {
	return {
		...source.invocation,
		modelName: formatModelName(source.session?.model) ?? source.model ?? source.invocation?.modelName,
		thinking: source.session?.thinkingLevel ?? source.thinking ?? source.invocation?.thinking,
		serviceTier: source.serviceTier ?? source.invocation?.serviceTier,
		maxTurns: source.maxTurns ?? source.invocation?.maxTurns,
		runInBackground: source.isBackground ?? source.invocation?.runInBackground,
		isolation: source.invocation?.isolation ?? (source.worktree ? "worktree" : undefined),
	};
}

export function buildRecordInvocation(
	record: Pick<AgentRecord, "invocation" | "session" | "model" | "thinking" | "serviceTier" | "maxTurns" | "isBackground" | "worktree">,
): AgentInvocation {
	return buildResumedInvocation(record);
}

const TOOL_USES_ICON = "\uF0AD";
const TOKEN_USAGE_ICON = "\uF1C0";

function formatTokenCount(count: number): string {
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
	return `${count}`;
}

export function formatTokens(count: number): string {
	return `${formatTokenCount(count)} token`;
}

export function formatToolUses(count: number): string {
	return `${TOOL_USES_ICON} ${count}`;
}

export function formatTokenUsage(count: number): string {
	return `${TOKEN_USAGE_ICON} ${formatTokenCount(count)}`;
}

function formatTokenUsageText(text: string): string {
	return text.startsWith(TOKEN_USAGE_ICON) ? text : `${TOKEN_USAGE_ICON} ${text.replace(/\s+tokens?$/, "")}`;
}

/** Format an estimated USD cost as `~$0.0042`, `<$0.0001`, or `""` for zero/NaN. */
export function formatCost(cost: number): string {
	if (!(cost > 0)) return "";
	if (cost < 0.0001) return "<$0.0001";
	if (cost >= 1) return `~$${cost.toFixed(2)}`;
	const rounded = Number(cost.toFixed(4));
	const decimals = (String(rounded).split(".")[1] ?? "").length;
	return `~$${rounded.toFixed(Math.max(2, decimals))}`;
}

/** Token count with optional context-fill % and compaction-count annotations. */
export function formatSessionTokens(tokens: number, percent: number | null, theme: Theme, compactions = 0): string {
	const tokenStr = formatTokenUsage(tokens);
	const annot: string[] = [];
	if (percent !== null) {
		const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
		annot.push(theme.fg(color, `${Math.round(percent)}%`));
	}
	if (compactions > 0) annot.push(theme.fg("dim", `⇊${compactions}`));
	return annot.length === 0 ? tokenStr : `${tokenStr} (${annot.join(" · ")})`;
}

export function formatTurns(turnCount: number, maxTurns?: number | null): string {
	return maxTurns != null ? `↻${turnCount}≤${maxTurns}` : `↻${turnCount}`;
}

export function formatMs(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

export function formatAge(timestamp: number, now = Date.now()): string {
	const minutes = Math.floor((now - timestamp) / 60_000);
	if (minutes < 1) return "<1m";
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function formatDuration(startedAt: number, completedAt?: number): string {
	return completedAt ? formatMs(completedAt - startedAt) : `${formatMs(Date.now() - startedAt)} (running)`;
}

export function getDisplayName(type: SubagentType): string {
	return getConfig(type).displayName;
}

export function getPromptModeLabel(type: SubagentType): string | undefined {
	return getConfig(type).promptMode === "append" ? "twin" : undefined;
}

/** Compact model · thinking · service tier identity string. */
export function formatAgentIdentity(
	source?: {
		modelName?: string | null;
		thinking?: string | null;
		serviceTier?: string | null;
	} | null,
): string | undefined {
	if (!source) return undefined;
	const parts = [source.modelName, source.thinking, source.serviceTier]
		.map((value) => (typeof value === "string" ? value.trim() : ""))
		.filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function buildInvocationTags(invocation: AgentInvocation | undefined): {
	modelName?: string;
	modelId?: string;
	thinking?: string;
	identity?: string;
	tags: string[];
} {
	const tags: string[] = [];
	if (!invocation) return { tags };
	const asked = (value: string | undefined, requested: string | undefined) =>
		value && requested && requested !== value ? `${value} (asked ${requested})` : value;
	const modelName = asked(invocation.modelName, invocation.requestedModel);
	const thinking = asked(invocation.thinking, invocation.requestedThinking);
	if (invocation.isolated) tags.push("isolated");
	if (invocation.isolation === "worktree") tags.push("worktree");
	if (invocation.inheritContext) tags.push("inherit context");
	if (invocation.runInBackground === true) tags.push("background");
	else if (invocation.runInBackground === false) tags.push("foreground");
	return {
		modelName,
		modelId: asked(invocation.modelId, invocation.requestedModel),
		thinking,
		identity: formatAgentIdentity({ ...invocation, modelName, thinking }),
		tags,
	};
}

export function formatAgentNameIdentity(theme: Pick<Theme, "fg">, invocation: AgentInvocation | undefined): string {
	const { identity } = buildInvocationTags(invocation);
	return identity ? ` ${theme.fg("dim", `· ${identity}`)}` : "";
}

/** Ordered stats shown by the inline foreground Agent renderer. */
export function getAgentStatsParts(details: AgentDetails): string[] {
	const parts: string[] = [];
	const identity =
		details.identity ?? formatAgentIdentity({ modelName: details.modelName, thinking: details.thinking, serviceTier: details.serviceTier });
	if (identity) parts.push(identity);
	if (details.tags) parts.push(...details.tags);
	if (details.turnCount != null && details.turnCount > 0) parts.push(formatTurns(details.turnCount, details.maxTurns));
	if (details.toolUses > 0) parts.push(formatToolUses(details.toolUses));
	if (details.tokens) parts.push(formatTokenUsageText(details.tokens));
	return parts;
}

function truncateLine(text: string, len = 60): string {
	const line =
		text
			.split("\n")
			.find((l) => l.trim())
			?.trim() ?? "";
	return line.length <= len ? line : `${line.slice(0, len)}…`;
}

/** Build a human-readable activity string from active tools or streaming response text. */
export function describeActivity(activeTools: Map<string, string>, responseText?: string): string {
	if (activeTools.size > 0) {
		const groups = new Map<string, number>();
		for (const toolName of activeTools.values()) {
			const action = TOOL_DISPLAY[toolName] ?? toolName;
			groups.set(action, (groups.get(action) ?? 0) + 1);
		}
		const parts: string[] = [];
		for (const [action, count] of groups) {
			parts.push(count > 1 ? `${action} ${count} ${action === "searching" ? "patterns" : "files"}` : action);
		}
		return `${parts.join(", ")}…`;
	}
	if (responseText && responseText.trim().length > 0) return truncateLine(responseText);
	return "thinking…";
}

export class AgentWidget {
	private uiCtx: UICtx | undefined;
	private widgetFrame = 0;
	private widgetInterval: ReturnType<typeof setInterval> | undefined;
	private finishedTurnAge = new Map<string, number>();
	private static readonly ERROR_LINGER_TURNS = 2;
	private widgetRegistered = false;
	private tui: any | undefined;
	private lastStatusText: string | undefined;

	constructor(
		private manager: AgentManager,
		private agentActivity: Map<string, AgentActivity>,
		private mode: () => WidgetMode = () => "all",
		private showCost: () => boolean = () => false,
		private showModel: () => boolean = () => false,
		private external: () => readonly ExternalAgentView[] = () => [],
	) {}

	private widgetAgents() {
		const all = this.manager.listAgents().filter((record) => !record.owner && isTopLevelAgent(record));
		switch (this.mode()) {
			case "off":
				return [];
			case "background":
				return all.filter((a) => a.isBackground !== false);
			default:
				return all;
		}
	}

	setUICtx(ctx: UICtx) {
		if (ctx !== this.uiCtx) {
			this.uiCtx = ctx;
			this.widgetRegistered = false;
			this.tui = undefined;
			this.lastStatusText = undefined;
		}
	}

	onTurnStart() {
		for (const [id, age] of this.finishedTurnAge) this.finishedTurnAge.set(id, age + 1);
		this.update();
	}

	private hasActiveWork(): boolean {
		if (this.widgetAgents().some((a) => isActiveStatus(a.status))) return true;
		return this.mode() !== "off" && this.external().some((view) => view.agent.status === "running");
	}

	private startTimer() {
		if (!this.widgetInterval) {
			this.widgetInterval = setInterval(() => this.update(), 80);
			this.widgetInterval.unref?.();
		}
	}

	private stopTimer() {
		if (this.widgetInterval) {
			clearInterval(this.widgetInterval);
			this.widgetInterval = undefined;
		}
	}

	ensureTimer() {
		if (this.uiCtx && this.hasActiveWork()) this.startTimer();
	}

	private shouldShowFinished(agentId: string, status: string): boolean {
		const age = this.finishedTurnAge.get(agentId) ?? 0;
		return age < (ERROR_STATUSES.has(status) ? AgentWidget.ERROR_LINGER_TURNS : 1);
	}

	markFinished(agentId: string) {
		if (!this.finishedTurnAge.has(agentId)) this.finishedTurnAge.set(agentId, 0);
	}

	markRunning(agentId: string) {
		this.finishedTurnAge.delete(agentId);
	}

	private buildOwnStats(a: AgentRecord, invocation: AgentInvocation, theme: Theme, running: boolean): string[] {
		const activity = this.agentActivity.get(a.id);
		const parts = [...buildInvocationTags(invocation).tags];
		const turnCount = activity?.turnCount ?? a.turnCount;
		const maxTurns = activity?.maxTurns ?? a.maxTurns;
		if (turnCount > 0) parts.push(formatTurns(turnCount, maxTurns));
		const toolUses = running ? (activity?.toolUses ?? a.toolUses) : a.toolUses;
		if (toolUses > 0) parts.push(formatToolUses(toolUses));
		if (running) {
			const tokens = getLifetimeTotal(a.lifetimeUsage);
			if (tokens > 0) parts.push(formatSessionTokens(tokens, getSessionContextPercent(activity?.session), theme, a.compactionCount));
		}
		const costText = this.showCost() ? formatCost(getLifetimeCost(a.lifetimeUsage)) : "";
		if (costText) parts.push(costText);
		parts.push(formatMs((running ? Date.now() : (a.completedAt ?? Date.now())) - a.startedAt));
		return parts;
	}

	private renderFinishedLine(a: AgentRecord, theme: Theme): string {
		const modeLabel = getPromptModeLabel(a.type);
		const [icon, statusText]: [string, string] =
			a.status === "completed"
				? [theme.fg("success", "✓"), ""]
				: a.status === "steered"
					? [theme.fg("warning", "✓"), theme.fg("warning", " (turn limit)")]
					: a.status === "stopped"
						? [theme.fg("dim", "■"), theme.fg("dim", " stopped")]
						: a.status === "error"
							? [theme.fg("error", "✗"), theme.fg("error", ` error${a.error ? `: ${a.error.slice(0, 60)}` : ""}`)]
							: [theme.fg("error", "✗"), theme.fg("warning", " aborted")];

		const invocation = buildRecordInvocation(a);
		const parts = this.buildOwnStats(a, invocation, theme, false);
		const modeTag = modeLabel ? ` ${theme.fg("dim", `(${modeLabel})`)}` : "";
		const identityTag = formatAgentNameIdentity(theme, invocation);
		return `${icon} ${renderAgentName(a.type, theme, { fallbackColor: "dim" })}${modeTag}${identityTag}  ${theme.fg("dim", a.description)} ${theme.fg("dim", "·")} ${theme.fg("dim", parts.join(" · "))}${statusText}`;
	}

	private renderWidget(tui: any, theme: Theme): string[] {
		const own = this.renderOwn(tui, theme);
		const external = this.visibleExternal();
		if (external.length === 0) return own;
		const truncate = (line: string) => truncateToWidth(line, tui.terminal.columns);
		return [...own, ...this.renderExternal(external, theme, truncate, SPINNER[this.widgetFrame % SPINNER.length])];
	}

	private visibleExternal(): ExternalAgentView[] {
		if (this.mode() === "off") return [];
		return this.external().filter((view) => {
			const { id, status } = view.agent;
			if (status === "running") return true;
			this.markFinished(id);
			return this.shouldShowFinished(id, externalStatus(status));
		});
	}

	private renderExternal(views: readonly ExternalAgentView[], theme: Theme, truncate: (line: string) => string, frame: string): string[] {
		const groups = new Map<string, ExternalAgentView[]>();
		for (const view of views) {
			const group = view.agent.group ?? view.agent.source;
			groups.set(group, [...(groups.get(group) ?? []), view]);
		}
		const size = (rows: string[][]) => rows.reduce((sum, row) => sum + row.length, 0);
		const sections = [...groups].map(([group, members]) => {
			const running = members.filter((view) => view.agent.status === "running");
			const color = running.length > 0 ? "accent" : "dim";
			return {
				heading: truncate(`${theme.fg(color, running.length > 0 ? "●" : "○")} ${theme.fg(color, group)}`),
				running: running.map((view) => this.renderExternalRunning(view, theme, truncate, frame)),
				finished: members
					.filter((view) => view.agent.status !== "running")
					.map((view) => [truncate(`${theme.fg("dim", "├─")} ${this.renderExternalFinished(view, theme)}`)]),
			};
		});
		const fits = sections.reduce((sum, s) => sum + 1 + size(s.running) + size(s.finished), 0) <= MAX_WIDGET_LINES;
		let budget = fits ? MAX_WIDGET_LINES : MAX_WIDGET_LINES - 1;
		let hidden = 0;
		const lines: string[] = [];
		for (const section of sections) {
			const rows: string[][] = [];
			if (budget >= 2) {
				budget--;
				for (const row of fits ? [...section.finished, ...section.running] : [...section.running, ...section.finished]) {
					if (row.length <= budget) {
						rows.push(row);
						budget -= row.length;
					} else hidden++;
				}
			} else hidden += section.running.length + section.finished.length;
			if (rows.length === 0) continue;
			const last = rows.at(-1)!;
			last[0] = last[0].replace("├─", "└─");
			if (last[1]) last[1] = last[1].replace("│  ", "   ");
			lines.push(section.heading);
			for (const row of rows) lines.push(...row);
		}
		if (hidden > 0) lines.push(truncate(`${theme.fg("dim", "└─")} ${theme.fg("dim", `+${hidden} more`)}`));
		return lines;
	}

	private externalName(view: ExternalAgentView, theme: Theme, running: boolean): string {
		const { agent } = view;
		const identity = this.showModel() ? formatAgentIdentity({ modelName: agent.model, thinking: agent.thinking }) : undefined;
		const name = renderAgentNameLabel(agent.name, undefined, theme, running ? { bold: true } : { fallbackColor: "dim" });
		return `${name} ${theme.fg("dim", `· ${[agent.role, identity].filter(Boolean).join(" · ")}`)}`;
	}

	private externalStats(view: ExternalAgentView, theme: Theme, running: boolean): string[] {
		const { agent, activity, usage, compactions } = view;
		const parts: string[] = [];
		if (activity.turnCount > 0) parts.push(formatTurns(activity.turnCount));
		if (activity.toolUses > 0) parts.push(formatToolUses(activity.toolUses));
		const tokens = getLifetimeTotal(usage);
		if (running && tokens > 0) parts.push(formatSessionTokens(tokens, getSessionContextPercent(activity.session), theme, compactions));
		const costText = this.showCost() ? formatCost(getLifetimeCost(usage)) : "";
		if (costText) parts.push(costText);
		parts.push(formatMs((agent.completedAt ?? Date.now()) - agent.startedAt));
		return parts;
	}

	private renderExternalRunning(view: ExternalAgentView, theme: Theme, truncate: (line: string) => string, frame: string): string[] {
		const { agent, activity } = view;
		const description = agent.description ? `  ${theme.fg("muted", agent.description)} ${theme.fg("dim", "·")}` : "  ";
		return [
			truncate(
				`${theme.fg("dim", "├─")} ${theme.fg("accent", frame)} ${this.externalName(view, theme, true)}${description} ${fgPreservingNestedStyles(theme, "dim", this.externalStats(view, theme, true).join(" · "))}`,
			),
			truncate(theme.fg("dim", "│  ") + theme.fg("dim", `  ⎿  ${describeActivity(activity.activeTools, activity.responseText)}`)),
		];
	}

	private renderExternalFinished(view: ExternalAgentView, theme: Theme): string {
		const { agent } = view;
		const [icon, statusText] =
			agent.status === "completed"
				? [theme.fg("success", "✓"), ""]
				: agent.status === "stopped"
					? [theme.fg("dim", "■"), theme.fg("dim", " stopped")]
					: [theme.fg("error", "✗"), theme.fg("error", " failed")];
		const description = agent.description ? `  ${theme.fg("dim", agent.description)} ${theme.fg("dim", "·")}` : "  ";
		return `${icon} ${this.externalName(view, theme, false)}${description} ${theme.fg("dim", this.externalStats(view, theme, false).join(" · "))}${statusText}`;
	}

	private renderOwn(tui: any, theme: Theme): string[] {
		const allAgents = this.widgetAgents();
		const running = allAgents.filter((a) => a.status === "running");
		const queued = allAgents.filter((a) => a.status === "queued");
		const finished = allAgents.filter((a) => !isActiveStatus(a.status) && a.completedAt && this.shouldShowFinished(a.id, a.status));

		const hasActive = running.length > 0 || queued.length > 0;
		if (!hasActive && finished.length === 0) return [];

		const truncate = (line: string) => truncateToWidth(line, tui.terminal.columns);
		const headingColor = hasActive ? "accent" : "dim";
		const frame = SPINNER[this.widgetFrame % SPINNER.length];

		const finishedLines = finished.map((a) => truncate(`${theme.fg("dim", "├─")} ${this.renderFinishedLine(a, theme)}`));
		const runningLines: string[][] = running.map((a) => {
			const modeLabel = getPromptModeLabel(a.type);
			const modeTag = modeLabel ? ` ${theme.fg("dim", `(${modeLabel})`)}` : "";
			const bg = this.agentActivity.get(a.id);
			const invocation = buildRecordInvocation(a);
			const statsText = this.buildOwnStats(a, invocation, theme, true).join(" · ");
			const activity = bg ? describeActivity(bg.activeTools, bg.responseText) : "thinking…";
			const identityTag = this.showModel() ? formatAgentNameIdentity(theme, invocation) : "";
			return [
				truncate(
					`${theme.fg("dim", "├─")} ${theme.fg("accent", frame)} ${renderAgentName(a.type, theme, { bold: true })}${modeTag}${identityTag}  ${theme.fg("muted", a.description)} ${theme.fg("dim", "·")} ${fgPreservingNestedStyles(theme, "dim", statsText)}`,
				),
				truncate(theme.fg("dim", "│  ") + theme.fg("dim", `  ⎿  ${activity}`)),
			];
		});

		const queuedLine =
			queued.length > 0
				? truncate(`${theme.fg("dim", "├─")} ${theme.fg("muted", "◦")} ${theme.fg("dim", `${queued.length} queued`)}`)
				: undefined;

		const maxBody = MAX_WIDGET_LINES - 1;
		const totalBody = finishedLines.length + runningLines.length * 2 + (queuedLine ? 1 : 0);
		const lines: string[] = [truncate(`${theme.fg(headingColor, hasActive ? "●" : "○")} ${theme.fg(headingColor, "Agents")}`)];

		if (totalBody <= maxBody) {
			lines.push(...finishedLines);
			for (const pair of runningLines) lines.push(...pair);
			if (queuedLine) lines.push(queuedLine);
			if (lines.length > 1) {
				const last = lines.length - 1;
				lines[last] = lines[last].replace("├─", "└─");
				if (runningLines.length > 0 && !queuedLine && last >= 2) {
					lines[last - 1] = lines[last - 1].replace("├─", "└─");
					lines[last] = lines[last].replace("│  ", "   ");
				}
			}
		} else {
			let budget = maxBody - 1;
			let hiddenRunning = 0;
			let hiddenFinished = 0;
			const queuedReserve = queuedLine ? 1 : 0;
			budget -= queuedReserve;

			for (const pair of runningLines) {
				if (budget >= 2) {
					lines.push(...pair);
					budget -= 2;
				} else hiddenRunning++;
			}
			if (queuedLine) {
				budget += queuedReserve;
				lines.push(queuedLine);
				budget--;
			}
			for (const fl of finishedLines) {
				if (budget >= 1) {
					lines.push(fl);
					budget--;
				} else hiddenFinished++;
			}
			const overflowParts: string[] = [];
			if (hiddenRunning > 0) overflowParts.push(`${hiddenRunning} running`);
			if (hiddenFinished > 0) overflowParts.push(`${hiddenFinished} finished`);
			lines.push(
				truncate(`${theme.fg("dim", "└─")} ${theme.fg("dim", `+${hiddenRunning + hiddenFinished} more (${overflowParts.join(", ")})`)}`),
			);
		}
		return lines;
	}

	update() {
		if (!this.uiCtx) {
			this.stopTimer();
			return;
		}
		const allAgents = this.widgetAgents();
		let runningCount = 0;
		let queuedCount = 0;
		let hasFinished = false;
		for (const a of allAgents) {
			if (a.status === "running") runningCount++;
			else if (a.status === "queued") queuedCount++;
			else if (a.completedAt && this.shouldShowFinished(a.id, a.status)) hasFinished = true;
		}
		const hasActive = runningCount > 0 || queuedCount > 0;
		const visibleExternal = this.visibleExternal();
		const hasExternal = visibleExternal.length > 0;
		const hasActiveWork = hasActive || visibleExternal.some((view) => view.agent.status === "running");

		if (!hasActive && !hasFinished && !hasExternal) {
			if (this.widgetRegistered) {
				this.uiCtx.setWidget("agents", undefined);
				this.widgetRegistered = false;
				this.tui = undefined;
			}
			if (this.lastStatusText !== undefined) {
				this.uiCtx.setStatus("subagents", undefined);
				this.lastStatusText = undefined;
			}
			this.stopTimer();
			const externalIds = new Set(this.external().map((view) => view.agent.id));
			for (const [id] of this.finishedTurnAge) {
				if (!allAgents.some((a) => a.id === id) && !externalIds.has(id)) this.finishedTurnAge.delete(id);
			}
			return;
		}

		let newStatusText: string | undefined;
		if (hasActive) {
			const statusParts: string[] = [];
			if (runningCount > 0) statusParts.push(`${runningCount} running`);
			if (queuedCount > 0) statusParts.push(`${queuedCount} queued`);
			const total = runningCount + queuedCount;
			newStatusText = `${statusParts.join(", ")} agent${total === 1 ? "" : "s"}`;
		}
		if (newStatusText !== this.lastStatusText) {
			this.uiCtx.setStatus("subagents", newStatusText);
			this.lastStatusText = newStatusText;
		}

		if (hasActiveWork) this.widgetFrame++;

		if (!this.widgetRegistered) {
			this.uiCtx.setWidget(
				"agents",
				(tui, theme) => {
					this.tui = tui;
					return {
						render: () => this.renderWidget(tui, theme),
						invalidate: () => {
							this.widgetRegistered = false;
							this.tui = undefined;
						},
					};
				},
				{ placement: "aboveEditor" },
			);
			this.widgetRegistered = true;
		} else {
			this.tui?.requestRender();
		}

		if (hasActiveWork) this.startTimer();
		else this.stopTimer();
	}

	dispose() {
		this.finishedTurnAge.clear();
		this.stopTimer();
		if (this.uiCtx) {
			this.uiCtx.setWidget("agents", undefined);
			this.uiCtx.setStatus("subagents", undefined);
		}
		this.widgetRegistered = false;
		this.tui = undefined;
		this.lastStatusText = undefined;
	}
}
