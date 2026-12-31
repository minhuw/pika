/**
 * K2 glanceable agent hover card: one passive `PreviewCard` controller for the whole sidebar list (rows and
 * project-header faces via `data-agent-card`). Zero RPCs on hover; live telemetry comes from the local client store
 * (`getAgentTelemetry` + `subscribeAgentTelemetry`) throttled to at most one update per second while open.
 */
import { Bot, FileText, GitBranch, Globe, MessageSquare, Monitor, Pencil, RotateCcw, Terminal, Wrench } from "lucide-react";
import { type ReactNode, type RefObject, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AgentFace, type AgentTelemetrySource } from "../../components/AgentFace";
import { uiIcon } from "../../components/icons";
import { ModelLogo } from "../../components/model-icons/registry";
import { PreviewCard, PreviewCardContent, cn } from "../../components/ui";
import { agentModelLabel, bareModel } from "../../lib/model";
import { isModelLogoMaker, modelMaker, type ModelLogoMaker } from "../../lib/modelMaker";
import type { NodeView } from "../client";
import { type AgentInfo, type AgentRecentStep, type AgentTelemetrySnapshot, sanitize } from "../contract";
import type { RailAgent } from "./AgentRail";
import { type AgentRing, ringOf } from "./agentRing";
import { deriveAgentActor } from "./cloudCollaboration";
import { CompactCompressIcon } from "./hud/modelIcons";
import { cutOffByRestart, needKind, nodeLinkState, type Placement, shortAgo } from "./inbox";
import type { RailNode } from "./places";

export const HOVER_OPEN_MS = 320;
export const HOVER_SWITCH_MS = 70;
export const HOVER_CLOSE_MS = 120;
export const HOVER_WARM_MS = 300;
export const HOVER_KEYBOARD_OPEN_MS = 500;
const HOVER_MIN_SPACE_RIGHT = 304;
const HOVER_EDGE_GAP = 8;
const HOVER_TELEMETRY_THROTTLE_MS = 1_000;
const HOVER_TOP_OFFSET = 29;

export interface AgentHoverCardProps {
	listRef: RefObject<HTMLElement | null>;
	agents: ReadonlyMap<string, RailAgent>;
	placements: ReadonlyMap<string, Placement>;
	now: number;
	nodes: readonly NodeView[];
	railNodeOf: (node: string) => RailNode | undefined;
	botNameOf: (botId: string) => string | undefined;
	telemetrySource?: AgentTelemetrySource | undefined;
}

export type HoverTone = "amber" | "red" | "blue" | "green" | "muted";
const TONE_CLASS: Record<HoverTone, string> = {
	amber: "text-yellow",
	red: "text-red",
	blue: "text-blue",
	green: "text-green",
	muted: "text-muted",
};

/** State label and semantic tone for the K2 identity line. */
export function hoverState(agent: AgentInfo, placement: Placement, now: number): { label: string; tone: HoverTone; ring: AgentRing | undefined } {
	const ring = ringOf(agent, placement, placement.section);
	switch (ring) {
		case "approve":
			return { label: "Needs approval", tone: "amber", ring };
		case "ask":
			return { label: "Has a question", tone: "amber", ring };
		case "cutoff":
			return { label: "Interrupted", tone: "amber", ring };
		case "failed":
			return { label: "Failed", tone: "red", ring };
		case "quota":
			return { label: "Out of quota", tone: "red", ring };
		case "network":
			return { label: "Provider not answering", tone: "red", ring };
		case "done":
			return { label: "Done", tone: "green", ring };
		case "retry":
			return { label: "Trying again", tone: "blue", ring };
		case "delegate": {
			const n = Math.max(1, agent.subagents ?? 1);
			return { label: `${n} subagent${n === 1 ? "" : "s"}`, tone: "blue", ring };
		}
		case "stalled":
			return { label: `No news for ${shortAgo(placement.changedAt, now)}`, tone: "amber", ring };
		case "edit":
			return { label: "Editing", tone: "blue", ring };
		case "run":
			return { label: "Running", tone: "blue", ring };
		case "think":
			return { label: "Working", tone: "blue", ring };
		case "queued":
			return { label: "Queued", tone: "muted", ring };
		default:
			return { label: "Idle", tone: "muted", ring };
	}
}

const baseName = (path: string): string => path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path;

/** Optional callout box text: pending approval/question, restart interruption, or categorized failure. */
export function hoverCallout(agent: AgentInfo, placement: Placement): string | undefined {
	if (placement.section === "needs") {
		const cutOff = cutOffByRestart(agent);
		if (cutOff) return ["Interrupted by a restart", sanitize(cutOff.doing)].filter(Boolean).join(" · ");
		const req = agent.pendingRequests[0];
		if (!req) return needKind(agent) === "permission" ? "Waiting for approval" : undefined;
		if (req.method === "diff_review") {
			const path = req.payload.path ? sanitize(req.payload.path) : "";
			return path ? `Approve edit: ${baseName(path)}` : sanitize(req.title) || "Waiting for approval";
		}
		const title = sanitize(req.title);
		if (title) return title;
		if (req.method === "confirm") return sanitize(req.message) || "Waiting for approval";
		if (req.method === "ask_user") return sanitize(req.payload.title) || sanitize(req.payload.description) || "Waiting for an answer";
		return "Waiting for an answer";
	}
	if (placement.section === "failed") {
		const kind = !agent.exited && agent.runState !== "interrupted" ? agent.failedTurn?.kind : undefined;
		if (kind === "quota") return "The model provider refused the request: its limit is used up for now.";
		if (kind === "network") return "The model provider could not be reached.";
		const reason = sanitize(agent.failedTurn?.reason);
		if (reason) return reason;
		if (agent.runState === "interrupted") return "Interrupted";
		if (agent.exited?.code !== null && agent.exited?.code !== undefined) return `Exited with code ${agent.exited.code}`;
		return "A turn failed.";
	}
	return undefined;
}

/** Format one recent step strictly by kind + what + n + live + bad. */
export function formatRecentStep(step: AgentRecentStep): string {
	const what = sanitize(step.what);
	const n = step.n ?? 1;
	switch (step.kind) {
		case "edit":
			return `${step.live ? "Editing" : "Edited"}${what ? ` ${what}` : ""}${n > 1 ? ` ×${n}` : ""}`;
		case "read":
			if (!what) return "Searched the files";
			if (step.live) return `Reading ${what}`;
			return n > 1 ? `Read ${what} and ${n - 1} more` : `Read ${what}`;
		case "run": {
			const base = step.live ? `Running ${what || "a command"}` : `Ran ${what || "a command"}`;
			return step.bad ? `${base} · failed` : base;
		}
		case "web":
			return step.live ? "Looking on the web" : "Looked on the web";
		case "agent":
			if (step.live) return "Starting subagent";
			return n === 1 ? "Started 1 subagent" : `Started ${n} subagents`;
		case "retry":
			if (step.live) return `Trying again (${n})`;
			return n === 1 ? "Tried again 1 time" : `Tried again ${n} times`;
		case "compact":
			return step.live ? "Shortening the context" : "Shortened the context";
		case "reply":
			return "Replied";
		case "tool":
			return `${step.live ? "Using" : "Used"}${what ? ` ${what}` : " a tool"}`;
		default:
			return step.live ? "Working" : "Worked";
	}
}

function recentIcon(kind: string): ReactNode {
	const props = uiIcon(14);
	switch (kind) {
		case "edit":
			return <Pencil {...props} />;
		case "read":
			return <FileText {...props} />;
		case "run":
			return <Terminal {...props} />;
		case "web":
			return <Globe {...props} />;
		case "agent":
			return <GitBranch {...props} />;
		case "retry":
			return <RotateCcw {...props} />;
		case "compact":
			return <CompactCompressIcon size={14} />;
		case "reply":
			return <MessageSquare {...props} />;
		default:
			return <Wrench {...props} />;
	}
}

/** Compact token counts: 46k, 172k, 2.8M. */
export function formatCompactTokens(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return "0";
	if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
	if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}k`;
	return `${Math.round(value)}`;
}

const formatWindowTokens = (value: number): string => formatCompactTokens(value);

function priorModelLogos(modelIds: readonly string[], activeModel: string | undefined): ModelLogoMaker[] {
	const activeMaker = activeModel ? modelMaker(activeModel) : undefined;
	const seen = new Set<string>();
	if (activeMaker) seen.add(activeMaker);
	const out: ModelLogoMaker[] = [];
	for (const id of modelIds) {
		if (id === activeModel) continue;
		const maker = modelMaker(id);
		if (!maker || seen.has(maker) || !isModelLogoMaker(maker)) continue;
		seen.add(maker);
		out.push(maker);
		if (out.length >= 3) break;
	}
	return out;
}

export interface AgentHoverCardBodyProps {
	agent: AgentInfo;
	placement: Placement;
	nodeId: string;
	nodeName: string;
	host?: string | undefined;
	branch?: string | undefined;
	now: number;
	offline?: boolean;
	botNameOf?: (botId: string) => string | undefined;
	telemetrySource?: AgentTelemetrySource | undefined;
	summaryId?: string | undefined;
	/** Explicit state line for synthetic rows (e.g. subagents in the Inspector) whose status is not an agent section. */
	stateOverride?: { label: string; tone: HoverTone } | undefined;
	/** Force the official model-logo disc regardless of the active avatar pack. */
	facePackOverride?: "model" | undefined;
}

/** The K2 card body: identity, optional callout, recently doing, and the locked two-row footer. */
export function AgentHoverCardBody({
	agent,
	placement,
	nodeId,
	nodeName,
	host,
	branch,
	now,
	offline = false,
	botNameOf,
	telemetrySource,
	summaryId,
	stateOverride,
	facePackOverride,
}: AgentHoverCardBodyProps) {
	const telemetry = useThrottledTelemetry(agent, nodeId, telemetrySource);
	const effectiveAgent = telemetry === agent.telemetry ? agent : { ...agent, telemetry };
	const state = stateOverride ?? hoverState(effectiveAgent, placement, now);
	const callout = hoverCallout(effectiveAgent, placement);
	const actor = deriveAgentActor(effectiveAgent, botNameOf);
	const ageAt =
		placement.section === "working" && !placement.stale
			? placement.since
			: placement.section === "working" || placement.section === "quiet"
				? placement.changedAt
				: placement.since;
	const age = shortAgo(ageAt, now);
	const recent = useMemo(() => {
		const list = [...(telemetry?.recent ?? [])];
		list.sort((a, b) => Number(Boolean(b.live)) - Number(Boolean(a.live)) || b.at - a.at);
		return list.slice(0, 4);
	}, [telemetry?.recent]);

	const modelIds = useMemo(() => {
		const raw = [agent.model, ...(telemetry?.models ?? [])].filter((m): m is string => Boolean(m && m.trim()));
		const seen = new Set<string>();
		const out: string[] = [];
		for (const id of raw) {
			if (seen.has(id)) continue;
			seen.add(id);
			out.push(id);
		}
		return out;
	}, [agent.model, telemetry?.models]);
	const activeModel = modelIds[0];
	const activeMaker = activeModel ? modelMaker(activeModel) : undefined;
	const activeLogo = activeMaker && isModelLogoMaker(activeMaker) ? activeMaker : undefined;
	const modelLabel = agentModelLabel(activeModel) ?? activeModel ?? "No model";
	const prior = useMemo(() => priorModelLogos(modelIds.slice(1), activeModel), [modelIds, activeModel]);

	const context = useMemo(() => {
		const usage = effectiveAgent.contextUsage;
		if (usage && usage.contextWindow > 0) return { tokens: usage.tokens, window: usage.contextWindow, percent: usage.percent };
		const breakdown = telemetry?.contextBreakdown;
		if (breakdown && breakdown.window > 0) {
			const tokens =
				breakdown.systemPrompt +
				breakdown.toolDefinitions +
				breakdown.userMessages +
				breakdown.assistantText +
				breakdown.toolCalls +
				breakdown.toolResults +
				breakdown.thinking;
			return { tokens, window: breakdown.window, percent: Math.round((tokens / breakdown.window) * 100) };
		}
		return undefined;
	}, [effectiveAgent.contextUsage, telemetry?.contextBreakdown]);
	const usage = telemetry?.usage;
	const compactions = telemetry?.compactions ?? 0;
	const hasFlow = Boolean(context || usage);
	const inputTotal = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
	const cacheDenominator = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
	const cacheHit = cacheDenominator > 0 ? Math.round(((usage?.cacheRead ?? 0) / cacheDenominator) * 100) : undefined;

	const summary = [state.label, callout, modelLabel, host ?? nodeName].filter(Boolean).join(" · ");

	return (
		<>
			<div className="flex items-start gap-2.5">
				<AgentFace
					key={agent.agentId}
					agent={effectiveAgent}
					placement={placement}
					node={nodeId}
					dim={32}
					offline={offline}
					telemetrySnapshot={telemetry}
					disableTelemetrySubscription
					packOverride={facePackOverride}
				/>
				<div className="min-w-0 flex-1">
					<div className="line-clamp-3 text-ui leading-[18px] font-medium text-ink [overflow-wrap:anywhere]" data-hover-title="">
						{agent.name?.trim() ? sanitize(agent.name) : agent.agentId}
					</div>
					<div className="mt-0.5 flex flex-wrap items-center gap-1 text-meta" data-hover-state-line="">
						<span className={cn("font-medium", TONE_CLASS[state.tone])} data-hover-state="">
							{state.label}
						</span>
						<span className="text-subtle" aria-hidden="true">
							·
						</span>
						<span className="text-subtle tabular-nums" data-hover-age="">
							{age}
						</span>
						{actor.kind === "bot" && (
							<>
								<span className="text-subtle" aria-hidden="true">
									·
								</span>
								<span className="inline-flex min-w-0 items-center gap-1 text-subtle" data-hover-bot="">
									<Bot {...uiIcon(14)} className="shrink-0" />
									<span className="max-w-[110px] truncate">@{sanitize(actor.label)}</span>
								</span>
							</>
						)}
						{branch && branch !== "main" && branch !== "master" && (
							<span
								className="inline-flex min-w-0 items-center gap-1 rounded-xs bg-soft px-1 font-mono text-meta text-subtle"
								data-hover-branch=""
							>
								<GitBranch {...uiIcon(14)} className="shrink-0" />
								<span className="max-w-[110px] truncate">{sanitize(branch)}</span>
							</span>
						)}
					</div>
				</div>
			</div>

			{callout && (
				<div
					className="line-clamp-3 rounded-sm bg-soft px-2 py-1.5 text-meta leading-[18px] text-muted [overflow-wrap:anywhere]"
					data-hover-callout=""
				>
					{callout}
				</div>
			)}

			{recent.length > 0 && (
				<div className="flex flex-col gap-1 text-meta" data-hover-recent="">
					{recent.map((step, index) => {
						const live = Boolean(step.live);
						const bad = Boolean(step.bad);
						return (
							<div
								key={`${step.kind}-${step.at}-${index}`}
								className={cn("flex items-center gap-1.5", live ? "text-ink" : bad ? "text-red" : "text-muted")}
								data-hover-step={step.kind}
								{...(live ? { "data-live": "" } : {})}
								{...(bad ? { "data-bad": "" } : {})}
							>
								<span className={cn("shrink-0", live ? "text-blue-glyph" : bad ? "text-red" : "text-subtle")}>
									{recentIcon(step.kind)}
								</span>
								<span className={cn("min-w-0 flex-1 truncate", live && "font-medium")}>{formatRecentStep(step)}</span>
								<span className="shrink-0 tabular-nums text-subtle">{shortAgo(step.at, now)}</span>
							</div>
						);
					})}
				</div>
			)}

			<div className="mt-0.5 flex flex-col gap-1.5 border-t border-line pt-2" data-hover-footer="">
				<div className="flex min-w-0 items-center gap-[7px]" data-hover-footer-row="model">
					<span className="inline-flex min-w-0 flex-1 items-center gap-[7px] overflow-hidden" data-hover-model-group="">
						<span className="inline-flex size-[18px] shrink-0 items-center justify-center" data-hover-model-logo="">
							{activeLogo ? (
								<ModelLogo maker={activeLogo} dim={18} />
							) : (
								<span className="text-meta font-medium text-ink">
									{activeModel ? ([...bareModel(activeModel)][0]?.toUpperCase() ?? "–") : "–"}
								</span>
							)}
						</span>
						<span className="min-w-0 flex-1 truncate text-meta font-medium text-ink" data-hover-model-name="">
							{modelLabel}
						</span>
						{prior.length > 0 && (
							<span
								className="inline-flex shrink-0 items-center gap-0.5 rounded-xs bg-soft px-1 text-meta text-subtle"
								data-hover-prior-models=""
							>
								<span aria-hidden="true">+</span>
								{prior.map((maker) => (
									<ModelLogo key={maker} maker={maker} dim={13} />
								))}
							</span>
						)}
					</span>
					<span className="ml-auto inline-flex min-w-0 max-w-[104px] shrink-0 items-center gap-1 text-meta text-subtle" data-hover-host="">
						<Monitor {...uiIcon(14)} className="shrink-0" />
						<span className="min-w-0 max-w-[104px] truncate">{sanitize(host || nodeName)}</span>
					</span>
				</div>
				{hasFlow && (
					<div className="flex items-center gap-[7px]" data-hover-footer-row="flow">
						{context && (
							<span className="inline-flex shrink-0 items-center gap-[7px]">
								<ContextRing percent={context.percent} compactions={compactions} />
								<span className="font-mono text-meta text-subtle tabular-nums" data-hover-context-ratio="">
									{formatWindowTokens(context.tokens)}/{formatWindowTokens(context.window)}
								</span>
							</span>
						)}
						{usage && (
							<span className="ml-auto inline-flex shrink-0 items-center gap-[7px]">
								<span className="inline-flex items-center gap-[3px] font-mono text-meta text-muted tabular-nums" data-hover-input-tokens="">
									↓{formatCompactTokens(inputTotal)}
									{cacheHit !== undefined && (
										<span
											className={cn(
												"rounded-xs px-1 text-meta font-medium",
												cacheHit >= 75
													? "bg-green-soft text-green"
													: cacheHit < 40
														? "bg-yellow-soft text-yellow"
														: "bg-soft text-subtle",
											)}
											data-hover-cache-hit=""
										>
											{cacheHit}%
										</span>
									)}
								</span>
								<span className="font-mono text-meta text-subtle tabular-nums" data-hover-output-tokens="">
									↑{formatCompactTokens(usage.output)}
								</span>
							</span>
						)}
					</div>
				)}
			</div>
			{summaryId && (
				<span id={summaryId} className="sr-only" data-hover-summary="">
					{summary}
				</span>
			)}
		</>
	);
}

function ContextRing({ percent, compactions }: { percent: number; compactions: number }) {
	const pct = Math.max(0, Math.min(100, Math.round(percent)));
	const tone = pct >= 90 ? "text-red-glyph" : pct >= 75 ? "text-yellow-glyph" : "text-subtle";
	const label = compactions > 9 ? "9+" : String(compactions);
	return (
		<svg
			width={18}
			height={18}
			viewBox="0 0 24 24"
			className={cn("shrink-0", tone)}
			aria-hidden="true"
			data-hover-context-ring=""
			data-context-percent={pct}
		>
			<circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="2.4" />
			<circle
				cx="12"
				cy="12"
				r="7.5"
				fill="none"
				stroke="currentColor"
				strokeWidth="2.4"
				strokeLinecap="round"
				pathLength={100}
				strokeDasharray={`${pct} ${100 - pct}`}
				transform="rotate(-90 12 12)"
			/>
			<text
				x="12"
				y="12.8"
				textAnchor="middle"
				fontSize="8"
				fontWeight={600}
				fill={compactions === 0 ? "var(--color-subtle)" : "currentColor"}
				className="tnum"
			>
				{label}
			</text>
		</svg>
	);
}

/** Reads live telemetry from the local client store and throttles updates to at most 1/sec while open. */
function useThrottledTelemetry(
	agent: AgentInfo,
	nodeId: string,
	telemetrySource: AgentTelemetrySource | undefined,
): AgentTelemetrySnapshot | undefined {
	const agentId = agent.agentId;
	const fallbackRef = useRef(agent.telemetry);
	fallbackRef.current = agent.telemetry;
	const previousFallbackRef = useRef(agent.telemetry);
	const read = useCallback(
		() => (telemetrySource ? telemetrySource.get(nodeId, agentId) : undefined) ?? fallbackRef.current,
		[telemetrySource, nodeId, agentId],
	);
	const [telemetry, setTelemetry] = useState<AgentTelemetrySnapshot | undefined>(() => read());
	const lastRef = useRef(Date.now());
	const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const pendingRef = useRef<{ value: AgentTelemetrySnapshot | undefined; has: boolean }>({ value: undefined, has: false });
	const flush = useCallback(() => {
		timerRef.current = undefined;
		lastRef.current = Date.now();
		if (!pendingRef.current.has) return;
		const next = pendingRef.current.value;
		pendingRef.current = { value: undefined, has: false };
		setTelemetry(next);
	}, []);
	const schedule = useCallback(
		(value: AgentTelemetrySnapshot | undefined) => {
			pendingRef.current = { value, has: true };
			if (timerRef.current !== undefined) return;
			const wait = Math.max(0, HOVER_TELEMETRY_THROTTLE_MS - (Date.now() - lastRef.current));
			if (wait === 0) flush();
			else timerRef.current = setTimeout(flush, wait);
		},
		[flush],
	);
	useEffect(() => {
		if (timerRef.current !== undefined) {
			clearTimeout(timerRef.current);
			timerRef.current = undefined;
		}
		pendingRef.current = { value: undefined, has: false };
		lastRef.current = Date.now();
		setTelemetry(read());
		if (!telemetrySource) return;
		const unsubscribe = telemetrySource.subscribe(nodeId, agentId, () => schedule(read()));
		return () => {
			unsubscribe();
			if (timerRef.current !== undefined) {
				clearTimeout(timerRef.current);
				timerRef.current = undefined;
			}
		};
	}, [telemetrySource, nodeId, agentId, read, schedule]);
	useEffect(() => {
		if (previousFallbackRef.current === agent.telemetry) return;
		previousFallbackRef.current = agent.telemetry;
		// Root prop telemetry changes also go through the same 1-second cadence.
		schedule(read());
	}, [agent.telemetry, read, schedule]);
	return telemetry;
}

/** One passive hover-card controller for the whole sidebar list. */
export function AgentHoverCard({
	listRef,
	agents,
	placements,
	now,
	nodes,
	railNodeOf,
	botNameOf,
	telemetrySource,
}: AgentHoverCardProps) {
	const [openKey, setOpenKey] = useState<string | undefined>(undefined);
	const [anchor, setAnchor] = useState<{ x: number; y: number } | undefined>(undefined);
	const [instant, setInstant] = useState(false);
	const summaryId = useId();
	const latest = useRef({ agents, placements, nodes, railNodeOf });
	latest.current = { agents, placements, nodes, railNodeOf };
	const openKeyRef = useRef<string | undefined>(undefined);
	const keyRef = useRef<string | undefined>(undefined);
	const muteRef = useRef<string | undefined>(undefined);
	const warmUntilRef = useRef(0);
	const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const triggerRef = useRef<HTMLElement | undefined>(undefined);
	const pointerDownAtRef = useRef(0);

	const clearTimer = useCallback(() => {
		if (timerRef.current !== undefined) {
			clearTimeout(timerRef.current);
			timerRef.current = undefined;
		}
	}, []);

	const hide = useCallback(() => {
		clearTimer();
		if (openKeyRef.current !== undefined) warmUntilRef.current = Date.now() + HOVER_WARM_MS;
		openKeyRef.current = undefined;
		keyRef.current = undefined;
		setOpenKey(undefined);
	}, [clearTimer]);

	const show = useCallback(
		(key: string, trigger: HTMLElement) => {
			const { agents: currentAgents, placements: currentPlacements } = latest.current;
			const agent = currentAgents.get(key);
			const placement = currentPlacements.get(key);
			if (!agent || !placement) return;
			const face = trigger.querySelector<HTMLElement>(".agent-face") ?? trigger;
			const faceRect = face.getBoundingClientRect();
			const sidebar = trigger.closest<HTMLElement>("[data-activity-rail]") ?? listRef.current;
			const sidebarRect = sidebar?.getBoundingClientRect();
			const right = sidebarRect?.right ?? faceRect.right;
			const spaceRight = window.innerWidth - (right + HOVER_EDGE_GAP);
			if (spaceRight < HOVER_MIN_SPACE_RIGHT) return;
			const y = Math.max(0, faceRect.top + faceRect.height / 2 - HOVER_TOP_OFFSET);
			const wasWarm = Date.now() < warmUntilRef.current;
			const wasShown = openKeyRef.current !== undefined;
			triggerRef.current = trigger;
			setInstant(wasShown || wasWarm);
			setAnchor({ x: right + HOVER_EDGE_GAP, y });
			openKeyRef.current = key;
			setOpenKey(key);
		},
		[listRef],
	);

	const stop = useCallback(() => {
		const key = keyRef.current;
		hide();
		muteRef.current = key;
		keyRef.current = key;
	}, [hide]);

	useEffect(() => {
		const list = listRef.current;
		if (!list) return;
		const onPointerOver = (event: PointerEvent) => {
			if (event.pointerType === "touch" || event.buttons !== 0) return;
			const target = event.target instanceof Element ? event.target : null;
			if (!target) return;
			const cardEl = target.closest<HTMLElement>("[data-agent-card]");
			const key = cardEl?.dataset.agentCard;
			const action = target.closest<HTMLElement>("[data-row-actions], [data-project-hover-actions]");
			if (action) {
				const rowKey = cardEl?.dataset.agentCard ?? keyRef.current;
				if (rowKey) {
					hide();
					muteRef.current = rowKey;
					keyRef.current = rowKey;
				}
				return;
			}
			if (key !== muteRef.current) muteRef.current = undefined;
			if (key === keyRef.current) return;
			clearTimer();
			keyRef.current = key;
			if (!key || key === muteRef.current) {
				if (openKeyRef.current !== undefined) timerRef.current = setTimeout(hide, HOVER_CLOSE_MS);
				return;
			}
			if (key === openKeyRef.current) return;
			const delay = openKeyRef.current !== undefined || Date.now() < warmUntilRef.current ? HOVER_SWITCH_MS : HOVER_OPEN_MS;
			const trigger = cardEl!;
			timerRef.current = setTimeout(() => {
				timerRef.current = undefined;
				show(key, trigger);
			}, delay);
		};
		const onPointerLeave = () => {
			clearTimer();
			keyRef.current = undefined;
			muteRef.current = undefined;
			if (openKeyRef.current !== undefined) timerRef.current = setTimeout(hide, HOVER_CLOSE_MS);
		};
		const onPointerDown = () => {
			pointerDownAtRef.current = Date.now();
			stop();
		};
		const onWheel = () => stop();
		const onKeyDown = () => stop();
		const onContextMenu = () => stop();
		const onBlur = () => hide();
		const onFocusIn = (event: FocusEvent) => {
			if (Date.now() - pointerDownAtRef.current < 150) return;
			const target = event.target instanceof Element ? event.target : null;
			const cardEl = target?.closest<HTMLElement>("[data-agent-card]");
			const key = cardEl?.dataset.agentCard;
			if (!key || !cardEl) return;
			if (key === muteRef.current) return;
			clearTimer();
			keyRef.current = key;
			timerRef.current = setTimeout(() => {
				timerRef.current = undefined;
				if (keyRef.current === key) show(key, cardEl);
			}, HOVER_KEYBOARD_OPEN_MS);
		};
		const onFocusOut = (event: FocusEvent) => {
			const next = event.relatedTarget;
			if (next instanceof Node && list.contains(next)) return;
			keyRef.current = undefined;
			muteRef.current = undefined;
			clearTimer();
			if (openKeyRef.current !== undefined) timerRef.current = setTimeout(hide, HOVER_CLOSE_MS);
		};
		list.addEventListener("pointerover", onPointerOver);
		list.addEventListener("pointerleave", onPointerLeave);
		list.addEventListener("focusin", onFocusIn);
		list.addEventListener("focusout", onFocusOut);
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("wheel", onWheel, { capture: true, passive: true });
		window.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("contextmenu", onContextMenu, true);
		window.addEventListener("blur", onBlur);
		return () => {
			clearTimer();
			list.removeEventListener("pointerover", onPointerOver);
			list.removeEventListener("pointerleave", onPointerLeave);
			list.removeEventListener("focusin", onFocusIn);
			list.removeEventListener("focusout", onFocusOut);
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("wheel", onWheel, true);
			window.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("contextmenu", onContextMenu, true);
			window.removeEventListener("blur", onBlur);
		};
	}, [clearTimer, hide, listRef, show, stop]);

	const trigger = triggerRef.current;
	useEffect(() => {
		if (!trigger || !openKey) return;
		const previous = trigger.getAttribute("aria-describedby");
		trigger.setAttribute("aria-describedby", summaryId);
		return () => {
			if (previous === null) trigger.removeAttribute("aria-describedby");
			else trigger.setAttribute("aria-describedby", previous);
		};
	}, [openKey, summaryId, trigger]);

	const virtualAnchor = useMemo(
		() =>
			anchor
				? {
						getBoundingClientRect: () => DOMRect.fromRect({ x: anchor.x, y: anchor.y, width: 0, height: 0 }),
					}
				: undefined,
		[anchor],
	);

	const agent = openKey ? agents.get(openKey) : undefined;
	const placement = openKey ? placements.get(openKey) : undefined;
	if (!openKey || !agent || !placement || !virtualAnchor) return null;
	const nodeId = agent.node.info.id;
	const view = nodes.find((item) => item.info.id === nodeId);
	const host = view?.info.host?.trim() || view?.info.name || nodeId;
	const branch = railNodeOf(nodeId)?.places.get(agent.place)?.worktree.branch;
	const offline = nodeLinkState(agent.node) !== "online";

	return (
		<PreviewCard open onOpenChange={() => {}}>
			<PreviewCardContent
				anchor={virtualAnchor}
				side="right"
				align="start"
				sideOffset={0}
				collisionPadding={8}
				collisionAvoidance={{ side: "none", align: "shift", fallbackAxisSide: "none" }}
				passive
				className="flex w-[308px] max-w-[calc(100vw-24px)] flex-col gap-2 p-3"
				data-agent-hover-card={openKey}
				{...({ "data-instant": instant ? "" : undefined } as Record<string, string | undefined>)}
			>
				<AgentHoverCardBody
					key={openKey}
					agent={agent.agent}
					placement={placement}
					nodeId={nodeId}
					nodeName={view?.info.name ?? nodeId}
					host={host}
					branch={branch}
					now={now || Date.now()}
					offline={offline}
					botNameOf={botNameOf}
					telemetrySource={telemetrySource}
					summaryId={summaryId}
				/>
			</PreviewCardContent>
		</PreviewCard>
	);
}
