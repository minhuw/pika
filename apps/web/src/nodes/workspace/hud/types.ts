import { withAlpha } from "../../../lib/color";
import type { AgentTelemetrySnapshot as ProtocolAgentTelemetrySnapshot, AgentThinkingLevel, ServiceTier } from "../../contract";

export {
	type AgentChatroomSummary,
	type AgentContextBreakdown,
	type AgentContextCategory,
	type AgentContextDetailsResult,
	type AgentTelemetrySnapshot,
	type AgentToolHotspot,
	type AgentToolStatEntry,
	type AgentToolStats as AgentToolStatsTelemetry,
	type AgentTurnTelemetry,
	type AgentUsageTelemetry,
	isServiceTier,
	SERVICE_TIERS,
	type ServiceTier,
} from "../../contract";

/** Reported cost split (from a UsageDoc bucket); absent fields were not reported. */
export interface HudUsageCostBreakdown {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	total?: number;
}

export type HudUsageTelemetry = NonNullable<ProtocolAgentTelemetrySnapshot["usage"]> & {
	costBreakdown?: HudUsageCostBreakdown;
	scope?: "session" | "conversation";
};

export type HudTelemetrySnapshot = Omit<ProtocolAgentTelemetrySnapshot, "usage"> & { usage?: HudUsageTelemetry };

export interface HudContextRow {
	key: string;
	label: string;
	val: number;
	color: string;
}

export interface HudContextSegment {
	key: string;
	share: number;
	color: string;
}

export interface HudContextMap {
	hasData: boolean;
	mode: "semantic" | "summary";
	hasShare: boolean;
	rawPct?: number;
	pct: number;
	used: number;
	window: number;
	remaining?: number;
	rows: HudContextRow[];
	segments: HudContextSegment[];
}

export interface HudTokenRow {
	label: string;
	val: number;
	color: string;
}

export interface HudCostRow {
	label: string;
	cost: number;
	color: string;
}

export interface HudUsageStats {
	scope: "session" | "conversation";
	totalTok: number;
	cacheHitPct?: number;
	tokenRows: HudTokenRow[];
	totalCost?: number;
	costRows: HudCostRow[];
	cacheSaved?: number;
}

export type ChartEffort = "low" | "medium" | "high" | "xhigh" | "max";
export const CHART_EFFORTS: readonly ChartEffort[] = ["low", "medium", "high", "xhigh", "max"] as const;
export const EFFORT_LABELS: Readonly<Record<ChartEffort, string>> = {
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra High",
	max: "Max",
};
export const EFFORT_BARS: Readonly<Record<ChartEffort, number>> = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
export const TIER_META: Readonly<Record<ServiceTier, { name: string; mult: number; tag: string }>> = {
	flex: { name: "Flex", mult: 0.5, tag: "0.5×" },
	standard: { name: "Standard", mult: 1.0, tag: "" },
	fast: { name: "Fast", mult: 2.0, tag: "2×" },
};

/** Canonical left-to-right phase order shared across Waterfall and Tool Stats HUD popovers. */
export const TURN_WALL_PHASES = [
	{ key: "ttftMs", label: "TTFT", color: withAlpha("var(--color-yellow)", 85) },
	{ key: "thinkingMs", label: "Thinking", color: withAlpha("var(--color-hud-think)", 85) },
	{ key: "outputMs", label: "Output", color: withAlpha("var(--color-ink)", 78) },
	{ key: "toolMs", label: "Tools", color: withAlpha("var(--color-signal)", 90) },
] as const;

const THINKING_TO_EFFORT: Readonly<Record<AgentThinkingLevel, ChartEffort>> = {
	off: "low",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};
const THINKING_BARS: Readonly<Record<AgentThinkingLevel, number>> = { off: 0, minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
const THINKING_LABELS: Readonly<Record<AgentThinkingLevel, string>> = {
	off: "Off",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra High",
	max: "Max",
};

export const thinkingToChartEffort = (level: AgentThinkingLevel | undefined): ChartEffort =>
	level ? (THINKING_TO_EFFORT[level] ?? "high") : "high";
export const thinkingBarCount = (level: AgentThinkingLevel | undefined): number => (level ? (THINKING_BARS[level] ?? 2) : 2);
export const thinkingDisplayLabel = (level: AgentThinkingLevel | undefined): string =>
	level ? (THINKING_LABELS[level] ?? "Medium") : "Medium";

export function fmtPrice(v: number): string {
	if (!Number.isFinite(v) || v < 0) return "$0";
	if (v > 0 && v < 0.01) return `$${v.toFixed(3)}`;
	if (v < 1) return `$${v.toFixed(2)}`;
	return Number.isInteger(v) ? `$${v}` : `$${v.toFixed(2).replace(/0$/, "")}`;
}

export function fmtCost(v: number): string {
	if (!Number.isFinite(v) || v <= 0) return "$0.00";
	if (v < 0.001) return "<$0.001";
	if (v >= 10) return `$${v.toFixed(1).replace(/\.0$/, "")}`;
	return v < 0.1 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`;
}

export function fmtTok(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return `${Math.round(n)}`;
}

export const fmtSec = (s: number): string =>
	!Number.isFinite(s) || s < 0 ? "0s" : s >= 90 ? `${(s / 60).toFixed(1)}m` : `${Math.round(s)}s`;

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
