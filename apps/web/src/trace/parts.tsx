import { useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { Glyph, type GlyphName } from "../components/glyphs";
import { ModelMark, modelMaker } from "../components/ModelName";
import { cx } from "../components/ui";
import { COST_DIAMETERS, costStep, formatCost, type CostScale } from "../lib/format";
import type { Entry, ToolCall, TraceRecord } from "../lib/types";
import { countEditDiff, editPairs } from "../session/tools/files";
import { argString, lineCount } from "../session/tools/shared";
import type { Interval } from "./axis";
import {
	FAMILY_CLASSES,
	FAMILY_GLYPHS,
	FAMILY_LABELS,
	familyColor,
	familyTint,
	recordBadge,
	recordFamily,
	recordGlyph,
	recordIsError,
	recordSpan,
	type Family,
} from "./kinds";

/**
 * A family's round bullet with its glyph, used on landmarks (turn headers, inspector header, subagent spawns, legends).
 * Red when the record failed. When an explicit `model` is passed, shows its maker's mark.
 */
export function KindBullet({
	family,
	glyph,
	model,
	error = false,
	size = 16,
	className,
}: {
	family: Family;
	glyph?: GlyphName;
	model?: string;
	error?: boolean;
	size?: number;
	className?: string;
}) {
	const mark = model !== undefined && modelMaker(model) !== undefined;
	if (mark && !error) {
		return (
			<span
				aria-hidden="true"
				className={cx("inline-flex shrink-0 items-center justify-center text-ink", className)}
				style={{ width: size, height: size }}
				data-bullet={family}
				title={FAMILY_LABELS[family]}
			>
				<ModelMark model={model} size={Math.round(size * 0.88)} />
			</span>
		);
	}
	// Lucide's glyphs keep a margin inside their square and the makers' marks fill theirs, so the marks are set smaller.
	return (
		<span
			aria-hidden="true"
			className={cx(
				"inline-flex shrink-0 items-center justify-center rounded-full",
				error ? "bg-k-error text-k-error-ink" : FAMILY_CLASSES[family].badge,
				className,
			)}
			style={{ width: size, height: size }}
			data-bullet={family}
			title={FAMILY_LABELS[family]}
		>
			{mark ? <ModelMark model={model} mono size={Math.round(size * 0.56)} /> : <Glyph name={glyph ?? FAMILY_GLYPHS[family]} size={Math.round(size * 0.66)} />}
		</span>
	);
}

/**
 * The kind of a record: `variant="bullet"` renders the landmark icon badge; `variant="dot"` (used in repeating Ledger
 * rows) renders a crisp 6px rounded dot in `--color-k-<kind>` + `11.5px` mono kind label without corporate logo clutter.
 */
export function KindBadge({
	record,
	family,
	glyph,
	model,
	label,
	error,
	variant = "bullet",
	className,
}: {
	record?: TraceRecord;
	family?: Family;
	glyph?: GlyphName;
	model?: string;
	label?: string;
	error?: boolean;
	variant?: "bullet" | "dot";
	className?: string;
}) {
	const kind = family ?? (record ? recordFamily(record) : "other");
	const text = label ?? (record ? recordBadge(record) : "");
	const failed = error ?? (record ? recordIsError(record) : false);
	const resolvedGlyph = glyph ?? (record ? recordGlyph(record) : undefined);
	if (variant === "dot") {
		return (
			<span className={cx("inline-flex w-[64px] shrink-0 items-center gap-2", className)} title={FAMILY_LABELS[kind]}>
				<span
					aria-hidden="true"
					className={cx("size-[6px] shrink-0 rounded-full", failed ? "bg-k-error" : FAMILY_CLASSES[kind].dot)}
					data-kind-dot={kind}
				/>
				<span className={cx("mono min-w-0 truncate text-[11.5px] leading-none lowercase", failed ? "font-medium text-red" : "text-muted")} data-badge={kind}>
					{text}
				</span>
			</span>
		);
	}
	return (
		<span className={cx("inline-flex w-[64px] shrink-0 items-center gap-1.5", className)}>
			<KindBullet
				family={kind}
				glyph={resolvedGlyph}
				model={model ?? (record?.kind === "llm" ? record.model : undefined)}
				error={failed}
			/>
			{/* The bullet names the kind; the text beside it is the stop's own name (the tool), so it is set as a quiet label. */}
			<span className={cx("mono min-w-0 truncate text-[11px] leading-none lowercase", failed ? "text-red" : "text-muted")} data-badge={kind}>
				{text}
			</span>
		</span>
	);
}

/** A file path set cleanly in monospace: muted directory prefix + crisp ink filename (no rainbow extension dots). */
export function PathChip({ path, className }: { path: string; className?: string }) {
	const slash = path.lastIndexOf("/");
	const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
	const file = slash >= 0 ? path.slice(slash + 1) : path;
	return (
		<span className={cx("mono inline-flex min-w-0 items-center truncate text-[12px]", className)} title={path}>
			<span className="text-muted">{dir}</span>
			<span className="text-ink">{file}</span>
		</span>
	);
}

export interface DiffStatValue {
	added: number;
	removed: number;
}

const diffCache = new WeakMap<object, DiffStatValue>();

/** Lines an edit or write call adds and removes, computed from its arguments. */
export function diffStatOf(call: ToolCall): DiffStatValue | undefined {
	const cached = diffCache.get(call);
	if (cached) return cached;
	const base = call.name.toLowerCase();
	let value: DiffStatValue | undefined;
	if (base === "write") {
		const content = argString(call, "content");
		if (content !== undefined) value = { added: lineCount(content), removed: 0 };
	} else if (base === "edit" || base === "multiedit") {
		const pairs = editPairs(call);
		if (pairs.length) value = countEditDiff(pairs);
	}
	if (value) diffCache.set(call, value);
	return value;
}

/** `+12 −3 ▮▮▮▯▯`, semantic green additions and red deletions. */
export function DiffStat({ value }: { value: DiffStatValue }) {
	const total = value.added + value.removed;
	const green = total ? Math.round((value.added / total) * 5) : 0;
	const red = total ? Math.min(5 - green, Math.round((value.removed / total) * 5)) : 0;
	return (
		<span className="mono tnum inline-flex items-center gap-1 text-[11px]" data-diffstat={`+${value.added} -${value.removed}`}>
			<span className="font-medium text-green">+{value.added}</span>
			<span className="font-medium text-red">−{value.removed}</span>
			<span aria-hidden="true" className="ml-0.5 inline-flex gap-px">
				{Array.from({ length: 5 }, (_, i) => (
					<span key={i} className={cx("size-[6px] rounded-[1.5px]", i < green ? "bg-green-glyph" : i < green + red ? "bg-red-glyph" : "bg-line-strong/60")} />
				))}
			</span>
		</span>
	);
}

export function Chip({ tone = "neutral", children, title }: { tone?: "neutral" | "red" | "green" | "accent" | "muted"; children: ReactNode; title?: string }) {
	return (
		<span
			title={title}
			className={cx(
				"mono tnum inline-flex h-[18px] items-center rounded-sm px-1.5 text-[11px] leading-none whitespace-nowrap",
				tone === "red" && "bg-red-soft text-red",
				tone === "green" && "bg-green-soft text-green",
				tone === "accent" && "bg-accent-soft text-accent",
				tone === "neutral" && "bg-soft text-ink",
				tone === "muted" && "text-muted",
			)}
		>
			{children}
		</span>
	);
}

/**
 * A crisp 4px (`rounded-sm`) metadata chip for one fact about a record. Neutral by default; `tone` tints it softly in a
 * kind's colour, or in red for a failure. `lead` is its icon, swatch, or gauge.
 */
export function Tag({
	tone = "neutral",
	lead,
	title,
	children,
	className,
	...data
}: {
	tone?: Family | "error" | "neutral";
	lead?: ReactNode;
	title?: string;
	children: ReactNode;
	className?: string;
} & { [key: `data-${string}`]: string | undefined }) {
	const tinted = tone !== "neutral" && tone !== "error";
	return (
		<span
			title={title}
			className={cx(
				"tnum inline-flex h-[22px] max-w-full min-w-0 shrink-0 items-center gap-1.5 rounded-sm border px-2 text-[11.5px] leading-none whitespace-nowrap",
				tone === "neutral" && "border-line bg-soft text-ink/85",
				tone === "error" && "border-red/35 bg-red-soft font-medium text-red",
				tinted && "font-medium text-ink",
				lead !== undefined && "pl-1.5",
				className,
			)}
			style={
				tinted
					? {
							borderColor: `color-mix(in srgb, ${familyColor(tone)} 38%, var(--color-line))`,
							background: familyTint(tone, 11),
						}
					: undefined
			}
			{...data}
		>
			{lead !== undefined && <span className="flex shrink-0 items-center text-muted">{lead}</span>}
			{children}
		</span>
	);
}

/** A share as a short gauge in a kind's line colour, for a tag's lead. */
export function Gauge({ share, family }: { share: number; family: Family }) {
	return (
		<span aria-hidden="true" className="relative h-[6px] w-5 overflow-hidden rounded-full bg-ink/10">
			<span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.max(0, Math.min(1, share)) * 100}%`, background: familyColor(family) }} />
		</span>
	);
}

/** A pulsing dot for work still in progress. */
export function RunningDot({ className }: { className?: string }) {
	return <span aria-hidden="true" className={cx("running-dot inline-block size-1.5 rounded-full bg-accent", className)} />;
}

/** A model call's phase as the timeline draws it: hatched and pale while waiting for the first token, solid while streaming. */
export function PhaseSwatch({ phase, className }: { phase: "waiting" | "streaming"; className?: string }) {
	return (
		<span
			aria-hidden="true"
			className={cx("inline-block h-[8px] w-[14px]", phase === "streaming" && "bg-k-llm", className)}
			style={
				phase === "waiting"
					? {
							backgroundColor: "color-mix(in srgb, var(--color-k-llm) 22%, transparent)",
							backgroundImage: "repeating-linear-gradient(135deg, var(--color-k-llm) 0 1px, transparent 1px 3.5px)",
						}
					: undefined
			}
		/>
	);
}

/**
 * A record's bar on its row's time scale. `tail`, a later time, extends a spawning call with a dashed line to when its
 * child last worked, cut at the window's edge.
 */
export function WaterfallBar({ record, window, running, tail }: { record: TraceRecord; window?: Interval; running?: boolean; tail?: number }) {
	const { start, end } = recordSpan(record);
	if (!window || start === undefined) return <span className="block h-full" />;
	const span = Math.max(1, window.end - window.start);
	const left = Math.max(0, Math.min(1, (start - window.start) / span));
	const stop = end ?? (running ? window.end : start);
	const width = Math.max(0, Math.min(1 - left, (stop - start) / span));
	const family = recordFamily(record);
	const error = recordIsError(record);
	return (
		<span className="relative block h-full" aria-hidden="true">
			<span className="absolute inset-x-0 top-1/2 h-px bg-line" />
			<span
				className={cx(
					"absolute top-1/2 h-[6px] min-w-[2px] -translate-y-1/2 rounded-[1.5px]",
					error ? "bg-k-error" : FAMILY_CLASSES[family].bar,
					running && end === undefined && "running-dot",
				)}
				style={{ left: `${left * 100}%`, width: `${width * 100}%`, opacity: error ? 0.9 : 0.75 }}
			/>
			{tail !== undefined && tail > stop && (
				<span
					className="absolute top-1/2 -translate-y-1/2 border-t-2 border-dashed border-k-agent"
					style={{ left: `${(left + width) * 100}%`, width: `${Math.max(0, Math.min(1, (tail - window.start) / span) - left - width) * 100}%` }}
					data-waterfall-tail=""
				/>
			)}
		</span>
	);
}

/** The tool call an assistant entry made, by id. */
export function callIn(entry: Entry | null | undefined, callId: string): ToolCall | undefined {
	const message = entry?.raw.message as { content?: unknown } | undefined;
	if (!message || !Array.isArray(message.content)) return undefined;
	return message.content.find((block): block is ToolCall => typeof block === "object" && block !== null && block.type === "toolCall" && block.id === callId);
}

/** Extracts a failed shell call's exit label from its loaded result entry. */
export function failedShellExitLabel(entry: Entry | null | undefined): string {
	const code = /Command exited with code (-?\d+)/.exec(JSON.stringify(entry?.raw.message ?? ""))?.[1];
	return code !== undefined ? `exit ${code}` : "failed";
}

/** Tracks an element's width via ResizeObserver, supporting either a RefObject or a callback-ref element. */
export function useElementWidth(target: HTMLElement | null | RefObject<HTMLElement | null>, initial: number, fallback: number, preferRect = false): number {
	const [width, setWidth] = useState(initial);
	useLayoutEffect(() => {
		const el = target && "current" in target ? target.current : target;
		if (!el) return;
		const measure = () =>
			setWidth(
				preferRect
					? Math.floor(el.getBoundingClientRect().width) || el.clientWidth || fallback
					: el.clientWidth || el.getBoundingClientRect().width || fallback,
			);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [target, fallback, preferRect]);
	return width;
}

/** A cost as a dot on the fixed four-step magnitude ramp, the same sizes on the strip map, the tree, and the lists. */
export function CostDot({ cost, scale, className }: { cost: number | null | undefined; scale: CostScale; className?: string }) {
	const step = costStep(cost, scale);
	const size = COST_DIAMETERS[step];
	return (
		<span className={cx("inline-flex size-[10px] shrink-0 items-center justify-center", className)} title={formatCost(cost)} aria-hidden="true" data-cost-step={step}>
			<span className={cx("rounded-full", cost ? "bg-ink" : "border border-ink/40")} style={{ width: size, height: size }} />
		</span>
	);
}
