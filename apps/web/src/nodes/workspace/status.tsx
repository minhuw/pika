import { Moon } from "lucide-react";
import type { AnimationEvent } from "react";
import { uiIcon } from "../../components/icons";
import { cn } from "../../components/ui";
import { tip } from "../chrome/Tooltips";
import type { AgentInfo, AgentRunState, TerminalInfo } from "../contract";
import { agentRawSection, cutOffByRestart, rawSection, type Section, type UnreadTurn } from "./inbox";

/** A pane's state as the agent rail and the tabs mark it. `stale` is a working agent with no news for 30 minutes. */
export type PaneMark = "waiting" | "working" | "stale" | "done" | "error" | "idle" | "exited";

const SECTION_MARKS: Record<Section, PaneMark> = { needs: "waiting", failed: "error", done: "done", working: "working", quiet: "idle" };

/**
 * A pane's mark, from the same rule as the rail's sections (`inbox.ts`): a nonzero exit code or pi's error is an
 * error; a signal is not (closing a pane hangs its shell up, and Kill sends SIGTERM).
 */
export function paneMark(terminal: TerminalInfo | undefined): PaneMark {
	if (!terminal) return "idle";
	const section = rawSection(terminal);
	if (section === "quiet" && terminal.exited) return "exited";
	return SECTION_MARKS[section];
}

/** A managed `AgentSession`'s mark. */
export function agentMark(agent: AgentInfo | undefined, unread?: UnreadTurn): PaneMark {
	if (!agent) return "idle";
	if (cutOffByRestart(agent)) return "error";
	const section = agentRawSection(agent, unread);
	if (section === "quiet" && agent.runState === "hibernated") return "exited";
	return SECTION_MARKS[section];
}

/** The mark of a row in `section`, which the exit grace or a hold may have kept from its own status. */
export function sectionMark(section: Section, target: TerminalInfo | AgentInfo, stale: boolean): PaneMark {
	if (section === "working") return stale ? "stale" : "working";
	// It waits for the owner, but its sign says that it broke off.
	if ("agentId" in target && cutOffByRestart(target)) return "error";
	const exited = "agentId" in target ? target.runState === "hibernated" || Boolean(target.exited) : Boolean(target.exited);
	if (section === "quiet" && exited) return "exited";
	return SECTION_MARKS[section];
}

/** The mark that says the most of several panes (a tab's): waiting, then error, working, done. */
export function strongestMark(marks: readonly PaneMark[]): PaneMark {
	for (const mark of ["waiting", "error", "working", "stale", "done", "idle"] as const) if (marks.includes(mark)) return mark;
	return marks[0] ?? "idle";
}

const MARK_LABELS: Record<PaneMark, string> = {
	waiting: "Needs input",
	working: "Working",
	stale: "Working, no update for a while",
	done: "Done",
	error: "Failed",
	idle: "Idle",
	exited: "Exited",
};

export const markLabel = (mark: PaneMark): string => MARK_LABELS[mark];

/** Keyframe name shared with `.ws-working-ring` in `workspace.css` for phase-locked rotation. */
export const WORKING_RING_ANIMATION = "ws-working-turn";

/** Every endless animation shares one phase origin: the working ring and the endless agent-face state rings. */
export const ENDLESS_ANIMATIONS: ReadonlySet<string> = new Set([
	WORKING_RING_ANIMATION,
	"ring-doze",
	"ring-windup",
	"ring-turn",
	"ring-type",
	"ring-tick",
	"ring-swing",
]);

/** Starts every endless ring at the same phase, so every rail row, tab, thread and agent face turns as one. */
export function syncPhase(event: AnimationEvent<Element>): void {
	if (!ENDLESS_ANIMATIONS.has(event.animationName)) return;
	const target = event.target;
	if (!(target instanceof Element) || typeof target.getAnimations !== "function") return;
	for (const animation of target.getAnimations()) {
		if ("animationName" in animation && animation.animationName === event.animationName) animation.startTime = 0;
	}
}

export interface WorkingRingProps {
	size?: number;
	className?: string;
}

/**
 * Smooth GPU-composited SVG working ring (`ws-working-turn`, 900ms linear infinite), phase-locked across all
 * mounted instances via `syncPhase`. Under reduced motion, renders a calm static 260° arc instead of spinning.
 */
export function WorkingRing({ size = 12, className }: WorkingRingProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 12 12"
			fill="none"
			aria-hidden="true"
			data-working-ring=""
			className={cn("ws-working-ring block shrink-0 text-blue-glyph motion-reduce:animate-none", className)}
			onAnimationStart={syncPhase}
		>
			<circle cx="6" cy="6" r="4.4" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.5" />
			<circle
				cx="6"
				cy="6"
				r="4.4"
				stroke="currentColor"
				strokeWidth="1.5"
				strokeLinecap="round"
				strokeDasharray="19 28"
			/>
		</svg>
	);
}

/**
 * A status glyph, one shape per state so colour is never the only cue (after Orca's `AgentStateDot`): a smooth
 * phase-locked SVG ring while working (a dashed still ring when stale), a question bubble when it needs the user,
 * a check when done, a struck disc on failure, a hollow dot when idle, a dash when exited.
 */
export function StatusGlyph({ mark, className, size = 12 }: { mark: PaneMark; className?: string; size?: number }) {
	const label = MARK_LABELS[mark];
	return (
		<span
			className={cn("inline-flex shrink-0 items-center justify-center", className)}
			style={{ width: size, height: size }}
			role="img"
			aria-label={label}
			title={label}
			data-pane-mark={mark}
		>
			{mark === "working" ? (
				<WorkingRing size={size} />
			) : mark === "stale" ? (
				<svg width="10" height="10" viewBox="0 0 10 10" className="text-subtle" aria-hidden="true">
					<circle cx="5" cy="5" r="4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2 1.8" />
				</svg>
			) : mark === "waiting" ? (
				<svg width="12" height="12" viewBox="0 0 12 12" className="text-yellow-glyph" aria-hidden="true">
					<path d="M6 .8a5.2 5.2 0 0 0-4.6 7.6L.9 11.1l2.8-.6A5.2 5.2 0 1 0 6 .8z" fill="currentColor" />
					<path
						d="M4.6 4.6a1.45 1.45 0 1 1 2.1 1.3c-.45.24-.7.5-.7.95v.25"
						fill="none"
						stroke="var(--color-page)"
						strokeWidth="1.15"
						strokeLinecap="round"
					/>
					<circle cx="6" cy="8.75" r=".7" fill="var(--color-page)" />
				</svg>
			) : mark === "done" ? (
				<svg width="12" height="12" viewBox="0 0 12 12" className="text-green-glyph" aria-hidden="true">
					<circle cx="6" cy="6" r="5.4" fill="currentColor" />
					<path
						d="M3.6 6.2 5.3 7.8 8.5 4.4"
						fill="none"
						stroke="var(--color-page)"
						strokeWidth="1.4"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</svg>
			) : mark === "error" ? (
				<svg width="12" height="12" viewBox="0 0 12 12" className="text-red-glyph" aria-hidden="true">
					<circle cx="6" cy="6" r="5.4" fill="currentColor" />
					<path d="M4.2 4.2l3.6 3.6M7.8 4.2 4.2 7.8" stroke="var(--color-page)" strokeWidth="1.4" strokeLinecap="round" />
				</svg>
			) : mark === "exited" ? (
				<span className="block size-[6px] rounded-full bg-subtle/45" />
			) : (
				<span className="block size-[6.5px] rounded-full border-[1.4px] border-subtle/80" />
			)}
		</span>
	);
}

export const AGENT_HEADER_STATUS_LABELS: Readonly<Record<AgentRunState, string>> = {
	idle: "Idle",
	running: "Working",
	waiting_input: "Ready",
	waiting_approval: "Needs approval",
	interrupted: "Interrupted",
	hibernated: "Hibernated",
	queued: "Queued",
};

/**
 * Quiet runtime status indicator for the top chrome's right-hand status slot (`docs/specs/DESIGN_SYSTEM.md`).
 * - Quiet resting states (`idle`, `waiting_input` with no pending requests) return `null` so calm threads stay clutter-free.
 * - `hibernated` renders a subtle monochrome sleep icon with an explanatory hover tooltip (`0 MB RAM`, wakes on type).
 * - Live / actionable states (`running`, `queued`, `waiting_approval`, `interrupted`) render semantic glyph + short label.
 */
export function AgentStatusBadge({ agent, runState }: { agent: AgentInfo; runState: AgentRunState }) {
	const mark = agentMark({ ...agent, runState });
	if (mark === "idle") return null;

	if (runState === "hibernated" && mark === "exited") {
		return (
			<span
				role="status"
				aria-label="Hibernated · 0 MB RAM · wakes automatically when you type"
				data-pane-badge={mark}
				data-agent-header-status={runState}
				{...tip("Hibernated · 0 MB RAM · wakes automatically when you type")}
				className="inline-flex h-6 shrink-0 cursor-default items-center justify-center gap-1 rounded-sm px-1.5 text-meta text-subtle transition-colors duration-[120ms] hover:bg-hover hover:text-muted"
			>
				<Moon {...uiIcon(14)} className="shrink-0" />
				<span>Hibernated</span>
			</span>
		);
	}

	const ink: Partial<Record<PaneMark, string>> = {
		waiting: "text-yellow",
		error: "text-red",
		done: "text-green",
		working: "rounded-xs bg-blue-soft px-2 text-blue",
	};
	const label =
		mark === "waiting"
			? "Needs approval"
			: mark === "error"
				? "Interrupted"
				: mark === "working" && runState === "waiting_approval"
					? "Working"
					: AGENT_HEADER_STATUS_LABELS[runState];

	return (
		<span
			role="status"
			className={cn("inline-flex h-6 shrink-0 items-center gap-1.5 px-1.5 text-meta font-medium", ink[mark] ?? "text-muted")}
			data-pane-badge={mark}
			data-agent-header-status={runState}
		>
			<StatusGlyph mark={mark} size={14} />
			<span>{label}</span>
		</span>
	);
}
