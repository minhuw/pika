/** The mark of a person or an agent, and the time beside it: the same in documents and in a docked conversation. */
import { UserRound } from "lucide-react";
import { formatDateTime } from "../lib/format";
import { UI_ICON_STROKE, uiIcon } from "./icons";
import { cn } from "./ui";

// The agent spark, drawn at half ink weight: the same four-point path as Lucide's `Sparkle` in its 24-unit canvas, set
// into a wider 27.4-unit canvas so that at the standard 14px viewport it paints about 9-10px (with a ~0.77px stroke)
// inside the 20px circle - delicate rather than a second glyph competing with the silhouette.
const AGENT_SPARK_VIEWBOX = "-1.7 -1.7 27.4 27.4";
const AGENT_SPARK_PATH =
	"M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z";

function AgentSpark() {
	return (
		<svg
			width={14}
			height={14}
			strokeWidth={UI_ICON_STROKE}
			aria-hidden="true"
			viewBox={AGENT_SPARK_VIEWBOX}
			data-agent-spark=""
		>
			<path d={AGENT_SPARK_PATH} />
		</svg>
	);
}

/**
 * A circle with a person for the owner, and one with a spark for an agent. Every agent has the same spark, so its name has
 * to stand beside it or be in the label of the control around it. `working` is for a place that knows it: a blue dot.
 */
export function Avatar({ kind, working = false, size = 20 }: { kind: "owner" | "agent"; working?: boolean; size?: 20 | 24 | 28 }) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"relative inline-flex shrink-0 items-center justify-center rounded-full select-none",
				size === 28 ? "size-7" : size === 24 ? "size-6" : "size-5",
				kind === "owner" ? "bg-person text-on-person" : "bg-agent text-on-agent",
			)}
			data-avatar={kind}
		>
			{kind === "owner" ? <UserRound {...uiIcon(size === 28 ? 16 : 14)} /> : <AgentSpark />}
			{working && (
				<span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-blue-glyph outline-2 outline-page" data-avatar-working="" />
			)}
		</span>
	);
}

const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

/** The time of today, or the day before that. Unlike "2 minutes ago" it stays true while it is shown. */
export function Time({ at }: { at: number }) {
	const date = new Date(at);
	return (
		<time dateTime={date.toISOString()} title={formatDateTime(at)} className="shrink-0 text-meta text-subtle tnum">
			{(date.toDateString() === new Date().toDateString() ? CLOCK : DAY).format(date)}
		</time>
	);
}
