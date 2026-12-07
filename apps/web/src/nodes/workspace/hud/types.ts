import type { AgentThinkingLevel } from "../../contract";

export type ServiceTier = "standard" | "fast" | "flex";
export const SERVICE_TIERS: readonly ServiceTier[] = ["standard", "fast", "flex"] as const;
export const isServiceTier = (value: unknown): value is ServiceTier => value === "standard" || value === "fast" || value === "flex";

export type ChartEffort = "low" | "medium" | "high" | "xhigh" | "max";
export const CHART_EFFORTS: readonly ChartEffort[] = ["low", "medium", "high", "xhigh", "max"] as const;
export const EFFORT_LABELS: Readonly<Record<ChartEffort, string>> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max" };
export const EFFORT_BARS: Readonly<Record<ChartEffort, number>> = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
export const TIER_META: Readonly<Record<ServiceTier, { name: string; mult: number; tag: string }>> = {
	flex: { name: "Flex", mult: 0.5, tag: "0.5×" },
	standard: { name: "Standard", mult: 1.0, tag: "" },
	fast: { name: "Fast", mult: 2.0, tag: "2×" },
};

export interface AgentTurnTelemetry {
	id: string;
	turnIndex: number;
	ttftMs: number;
	thinkingMs: number;
	outputMs: number;
	toolMs: number;
	tokensPerSec?: number;
	thinkingTokens?: number;
	outputTokens?: number;
	toolCount: number;
	costUsd?: number;
	detail?: string;
}

export interface AgentToolStatEntry {
	name: string;
	calls: number;
	errors: number;
	totalMs: number;
}

export interface AgentToolHotspot {
	callId: string;
	name: string;
	summary: string;
	durationMs: number;
	isError?: boolean;
}

export interface AgentChatroomSummary {
	room: string;
	unread: number;
	peerCount: number;
	lastSender?: string;
	lastPreview?: string;
	lastAt?: number;
	isRep?: boolean;
}

export interface AgentUsageTelemetry {
	input: number;
	output: number;
	thinking: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	costUsd?: number;
	cacheSavedUsd?: number;
}

export interface AgentContextBreakdown {
	system: number;
	cacheRead: number;
	input: number;
	thinking: number;
	output: number;
	window: number;
	/** Magpie-style semantic context-window composition (additive optional fields). */
	systemPrompt?: number;
	toolDefinitions?: number;
	userMessages?: number;
	assistantText?: number;
	toolCalls?: number;
	toolResults?: number;
}

export interface AgentToolStatsTelemetry {
	totalCalls: number;
	errorCount: number;
	totalDurationMs: number;
	byTool: AgentToolStatEntry[];
	hotspots: AgentToolHotspot[];
}

export interface AgentTelemetrySnapshot {
	tokensPerSec?: number;
	sparkline?: number[];
	ttftMs?: number;
	usage?: AgentUsageTelemetry;
	contextBreakdown?: AgentContextBreakdown;
	turns?: AgentTurnTelemetry[];
	toolStats?: AgentToolStatsTelemetry;
	chatrooms?: AgentChatroomSummary[];
}

const THINKING_TO_EFFORT: Readonly<Record<AgentThinkingLevel, ChartEffort>> = { off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
const THINKING_BARS: Readonly<Record<AgentThinkingLevel, number>> = { off: 0, minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
const THINKING_LABELS: Readonly<Record<AgentThinkingLevel, string>> = { off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max" };

export const thinkingToChartEffort = (level: AgentThinkingLevel | undefined): ChartEffort => (level ? THINKING_TO_EFFORT[level] ?? "high" : "high");
export const thinkingBarCount = (level: AgentThinkingLevel | undefined): number => (level ? THINKING_BARS[level] ?? 2 : 2);
export const thinkingDisplayLabel = (level: AgentThinkingLevel | undefined): string => (level ? THINKING_LABELS[level] ?? "Medium" : "Medium");

export function fmtPrice(v: number): string {
	if (!Number.isFinite(v) || v < 0) return "$0";
	if (v > 0 && v < 0.01) return `$${v.toFixed(3)}`;
	if (v < 1) return `$${v.toFixed(2)}`;
	return Number.isInteger(v) ? `$${v}` : `$${v.toFixed(2).replace(/0$/, "")}`;
}

export function fmtCost(v: number): string {
	if (!Number.isFinite(v) || v <= 0) return "$0.00";
	if (v >= 10) return `$${v.toFixed(1).replace(/\.0$/, "")}`;
	return v < 0.1 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`;
}

export function fmtTok(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return `${Math.round(n)}`;
}

export const fmtSec = (s: number): string => (!Number.isFinite(s) || s < 0 ? "0s" : s >= 90 ? `${(s / 60).toFixed(1)}m` : `${Math.round(s)}s`);

export function fmtDurationMs(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0ms";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const sec = ms / 1000;
	if (sec < 10) return `${sec.toFixed(2).replace(/\.?0+$/, "")}s`;
	return sec < 60 ? `${sec.toFixed(1)}s` : `${(sec / 60).toFixed(1)}m`;
}

export function fmtRelativeTime(timestampMs: number | undefined, nowMs: number = Date.now()): string {
	if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) return "";
	const deltaSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
	if (deltaSec < 5) return "just now";
	if (deltaSec < 60) return `${deltaSec}s ago`;
	const deltaMin = Math.floor(deltaSec / 60);
	if (deltaMin < 60) return `${deltaMin}m ago`;
	const deltaHr = Math.floor(deltaMin / 60);
	return deltaHr < 24 ? `${deltaHr}h ago` : `${Math.floor(deltaHr / 24)}d ago`;
}
