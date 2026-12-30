import {
	memo,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { drawGlyph, type GlyphName } from "../components/glyphs";
import { cn, IconButton, TooltipSurface } from "../components/ui";
import { COST_DIAMETERS, costStep, formatCost, formatCount, plural } from "../lib/format";
import type { SessionTrace } from "../lib/types";
import {
	type Axis,
	agentRowBox,
	axisTicks,
	centreWindow,
	clampWindow,
	foldGaps,
	type Interval,
	isFullWindow,
	type LaneBox,
	layoutOverview,
	MIN_WINDOW_MS,
	makeScale,
	type OverviewItem,
	overviewLanes,
	packChildren,
	panWindow,
	providerY,
	type Scale,
	tickStep,
	traceIntervals,
	trunkY,
	windowAxis,
	zoomWindow,
} from "./axis";
import { formatClockTime, formatElapsed, formatGap, formatPhase, formatSpan, formatTick, plainLine } from "./format";
import {
	backgroundLabel,
	childRanPast,
	type Family,
	hasProviderTiming,
	recordDuration,
	recordKey,
	recordName,
	recordSpan,
	recordSummary,
	spawningCall,
	turnStart,
} from "./kinds";
import { KindBadge, KindBullet, useElementWidth } from "./parts";

const FAMILY_VARS: Record<Family | "turn" | "error" | "thinking", string> = {
	user: "--color-k-user",
	turn: "--color-k-user",
	llm: "--color-k-llm",
	thinking: "--color-k-thinking",
	shell: "--color-k-shell",
	read: "--color-k-read",
	write: "--color-k-write",
	other: "--color-k-other",
	agent: "--color-k-agent",
	compaction: "--color-k-compaction",
	error: "--color-k-error",
};

type Palette = Record<keyof typeof FAMILY_VARS | "ink" | "muted" | "line" | "page" | "agentInk" | "compactionInk", string>;

function readPalette(): Palette {
	const style = getComputedStyle(document.documentElement);
	const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
	const palette = {
		ink: read("--color-ink", "#0b0b0b"),
		muted: read("--color-muted", "#5e5e5e"),
		line: read("--color-line", "#e1e1e1"),
		page: read("--color-page", "#ffffff"),
		agentInk: read("--color-k-agent-ink", "#0b0b0b"),
		compactionInk: read("--color-k-compaction-ink", "#ffffff"),
	} as Palette;
	for (const [key, variable] of Object.entries(FAMILY_VARS)) palette[key as keyof typeof FAMILY_VARS] = read(variable, "#888888");
	return palette;
}

const CANVAS_FONT = `system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`;

let measurer: CanvasRenderingContext2D | null | undefined;

/** The width of a clock-row label, measured on a canvas in the row's face; an estimate where there is no canvas (tests). */
function labelWidth(text: string, size: number, italic = false): number {
	if (measurer === undefined)
		measurer = typeof document === "undefined" ? null : (document.createElement("canvas").getContext("2d") ?? null);
	if (!measurer) return text.length * size * 0.6;
	measurer.font = `${italic ? "italic " : ""}400 ${size}px ${CANVAS_FONT}`;
	return measurer.measureText(text).width;
}

/** jsdom has no canvas; drawing is skipped there and the DOM stays fully usable. */
function context2d(canvas: HTMLCanvasElement | null): CanvasRenderingContext2D | null {
	if (!canvas || /jsdom/i.test(navigator.userAgent)) return null;
	try {
		return canvas.getContext("2d");
	} catch {
		return null;
	}
}

/** Follows `<html data-theme>` / `<html class>` for palette caching and web font arrival for repaints. */
function usePaintState(): { palette: Palette; fontVersion: number } {
	const [palette, setPalette] = useState<Palette>(() => readPalette());
	const [fontVersion, setFontVersion] = useState(0);
	useEffect(() => {
		const observer = new MutationObserver(() => setPalette(readPalette()));
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
		let alive = true;
		document.fonts?.ready.then(() => alive && setFontVersion((v) => v + 1)).catch(() => {});
		return () => {
			alive = false;
			observer.disconnect();
		};
	}, []);
	return { palette, fontVersion };
}

interface IndexedEntry {
	item: OverviewItem;
	order: number;
}

interface HitBand {
	y0: number;
	y1: number;
	entries: IndexedEntry[];
	/** Segment tree of max `x1` over `entries` (sorted by `x0`), for O(log n + k) horizontal range lookup. */
	maxX1: Float64Array;
}

export interface OverviewHitIndex {
	bands: HitBand[];
}

function buildMaxTree(entries: IndexedEntry[]): Float64Array {
	const n = entries.length;
	const tree = new Float64Array(Math.max(1, n * 4));
	if (n === 0) return tree;
	const build = (node: number, left: number, right: number): number => {
		if (left === right) {
			const x1 = entries[left].item.x1;
			const val = Number.isFinite(x1) ? x1 : Number.NEGATIVE_INFINITY;
			tree[node] = val;
			return val;
		}
		const mid = (left + right) >> 1;
		const val = Math.max(build(node * 2, left, mid), build(node * 2 + 1, mid + 1, right));
		tree[node] = val;
		return val;
	};
	build(1, 0, n - 1);
	return tree;
}

/**
 * Indexes `OverviewItem`s by vertical band (`lane`, `y0`, `y1`) with a sorted horizontal interval index per band
 * so pointer hit-testing inspects only matching bands and overlapping subtrees instead of scanning every item.
 */
export function buildHitIndex(items: readonly OverviewItem[]): OverviewHitIndex {
	const grouped = new Map<string, { y0: number; y1: number; entries: IndexedEntry[] }>();
	for (let order = 0; order < items.length; order++) {
		const item = items[order];
		if (!Number.isFinite(item.x0) || !Number.isFinite(item.x1) || !Number.isFinite(item.y0) || !Number.isFinite(item.y1)) continue;
		const key = `${item.lane}:${item.y0}:${item.y1}`;
		let bucket = grouped.get(key);
		if (!bucket) {
			bucket = { y0: item.y0, y1: item.y1, entries: [] };
			grouped.set(key, bucket);
		}
		bucket.entries.push({ item, order });
	}
	const bands: HitBand[] = [];
	for (const { y0, y1, entries } of grouped.values()) {
		entries.sort((a, b) => a.item.x0 - b.item.x0 || a.order - b.order);
		bands.push({ y0, y1, entries, maxX1: buildMaxTree(entries) });
	}
	return { bands };
}

/**
 * Indexed equivalent of `hitTest(items, x, y, slop)`: checks only bands containing `y` within 1 px and prunes
 * non-overlapping horizontal subtrees while preserving exact scoring and tie-breaking.
 */
export function hitTestIndex(index: OverviewHitIndex, x: number, y: number, slop = 3): OverviewItem | undefined {
	if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
	const minX = x - slop;
	const maxX = x + slop;
	let best: OverviewItem | undefined;
	let bestScore = Number.POSITIVE_INFINITY;
	let bestOrder = Number.POSITIVE_INFINITY;

	for (const band of index.bands) {
		if (y < band.y0 - 1 || y > band.y1 + 1) continue;
		const { entries, maxX1 } = band;
		const n = entries.length;
		if (n === 0) continue;

		const search = (node: number, left: number, right: number) => {
			if (maxX1[node] < minX || entries[left].item.x0 > maxX) return;
			if (left === right) {
				const { item, order } = entries[left];
				const pad = Math.max(0, slop - (item.x1 - item.x0) / 2);
				if (x < item.x0 - pad || x > item.x1 + pad) return;
				const center = (item.x0 + item.x1) / 2;
				const score = (item.lane === "turns" ? 1e6 : 0) + Math.abs(x - center) + (item.x1 - item.x0) * 0.01;
				if (score < bestScore || (score === bestScore && order < bestOrder)) {
					best = item;
					bestScore = score;
					bestOrder = order;
				}
				return;
			}
			const mid = (left + right) >> 1;
			search(node * 2, left, mid);
			search(node * 2 + 1, mid + 1, right);
		};
		search(1, 0, n - 1);
	}
	return best;
}

interface ValueStore<T> {
	get(): T;
	set(next: T): void;
	subscribe(listener: () => void): () => void;
}

function createValueStore<T>(initial: T, equals: (a: T, b: T) => boolean = Object.is): ValueStore<T> {
	let current = initial;
	const listeners = new Set<() => void>();
	return {
		get: () => current,
		set(next) {
			if (equals(current, next)) return;
			current = next;
			for (const listener of listeners) listener();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

/** Lightweight subscription channel so external hover updates repaint the overlay without re-rendering parents. */
export type HoverChannel = ValueStore<string | undefined>;

export function createHoverChannel(): HoverChannel {
	return createValueStore<string | undefined>(undefined);
}

/** Ref-backed viewport channel so Ledger scroll updates never re-render Trajectory, Overview, or Inspector. */
export type ViewportChannel = ValueStore<Interval | undefined>;

export function createViewportChannel(): ViewportChannel {
	return createValueStore<Interval | undefined>(undefined, (a, b) => a === b || Boolean(a && b && a.start === b.start && a.end === b.end));
}

interface HoverPos {
	x: number;
	y: number;
}

type HoverItemStore = ValueStore<OverviewItem | undefined>;
type HoverPosStore = ValueStore<HoverPos | undefined>;

function createHoverItemStore(): HoverItemStore {
	return createValueStore<OverviewItem | undefined>(undefined);
}

function createHoverPosStore(): HoverPosStore {
	return createValueStore<HoverPos | undefined>(undefined, (a, b) => a === b || Boolean(a && b && a.x === b.x && a.y === b.y));
}

function prepareCanvas(canvas: HTMLCanvasElement | null, width: number, height: number): CanvasRenderingContext2D | null {
	const ctx = context2d(canvas);
	if (!canvas || !ctx || width <= 0) return null;
	const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
	const w = Math.round(width * dpr);
	const h = Math.round(height * dpr);
	if (canvas.width !== w || canvas.height !== h) {
		canvas.width = w;
		canvas.height = h;
	}
	canvas.style.width = `${width}px`;
	canvas.style.height = `${height}px`;
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	return ctx;
}

/** A round bullet with its glyph, the strip map's mark for compactions and branch lines. */
function bullet(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, fill: string, ink: string, glyph: GlyphName, page: string) {
	ctx.beginPath();
	ctx.arc(x, y, r + 1.5, 0, Math.PI * 2);
	ctx.fillStyle = page;
	ctx.fill();
	ctx.beginPath();
	ctx.arc(x, y, r, 0, Math.PI * 2);
	ctx.fillStyle = fill;
	ctx.fill();
	drawGlyph(ctx, glyph, x, y, r * 1.32, ink);
}

/** A model call's bar thickness: its cost on the fixed four-step magnitude ramp. */
function llmThickness(item: OverviewItem): number {
	const step = item.record?.kind === "llm" ? costStep(item.record.cost, "record") : 0;
	return COST_DIAMETERS[step];
}

/** A provider bar's thickness. */
const PROVIDER_THICKNESS = 6;

/** The rectangle a record, turn, or branch is painted in, for the hover and selection outlines. */
function drawnBox(item: OverviewItem, lanes: LaneBox[]): { x0: number; x1: number; y0: number; y1: number } {
	const trunk = trunkY(lanes);
	if (item.lane === "provider") {
		const mid = providerY(lanes) ?? (item.y0 + item.y1) / 2;
		const half = PROVIDER_THICKNESS / 2;
		return { x0: item.x0, x1: item.x1, y0: mid - half, y1: mid + half };
	}
	if (item.record?.kind === "llm") {
		const half = llmThickness(item) / 2;
		return { x0: item.x0, x1: item.x1, y0: trunk - half, y1: trunk + half };
	}
	if (item.lane === "agents") {
		const mid = (item.y0 + item.y1) / 2;
		return { x0: item.x0 - 6, x1: Math.max(item.x0 + 6, item.x1), y0: mid - 6, y1: mid + 6 };
	}
	return item;
}

/** The tool families in the order a dense column stacks them, from the bottom. */
const STACK: Family[] = ["shell", "read", "write", "other", "agent"];

/** A small red marker pointing down at a failed call's bar; the one error mark besides the bar's own colour. */
function errorMarker(ctx: CanvasRenderingContext2D, x: number, tip: number, color: string) {
	ctx.fillStyle = color;
	ctx.beginPath();
	ctx.moveTo(x - 3, tip - 4);
	ctx.lineTo(x + 3, tip - 4);
	ctx.lineTo(x, tip);
	ctx.closePath();
	ctx.fill();
}

/** An open arrowhead at the end of a line from (x0, y0) to (x1, y1). */
function arrowHead(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, size: number) {
	const angle = Math.atan2(y1 - y0, x1 - x0);
	ctx.beginPath();
	ctx.moveTo(x1 - size * Math.cos(angle - 0.5), y1 - size * Math.sin(angle - 0.5));
	ctx.lineTo(x1, y1);
	ctx.lineTo(x1 - size * Math.cos(angle + 0.5), y1 - size * Math.sin(angle + 0.5));
	ctx.stroke();
}

/** A call wide enough on the provider row for its sequence-diagram connectors. */
const CONNECTOR_MIN_PX = 14;

/**
 * The provider's side of each timed model call, opposite the model-call row as two lifelines of a sequence diagram:
 * a dashed lifeline, then each call as a hatched, pale bar while it waited for the first token and a solid one while it
 * streamed. Calls wide enough get the request going up at its start, the first token coming back down, and a tick
 * where the headers arrived; thin calls get only the bar, so dense sessions stay calm.
 */
function drawProvider(ctx: CanvasRenderingContext2D, items: OverviewItem[], lanes: LaneBox[], palette: Palette, scale: Scale) {
	const mid = providerY(lanes);
	if (mid === undefined) return;
	const trunk = trunkY(lanes);
	const half = PROVIDER_THICKNESS / 2;
	const top = mid - half;
	const bottom = mid + half;
	const bars = items.filter((item) => item.lane === "provider" && item.phases).sort((a, b) => Number(a.error) - Number(b.error));
	const llmBars = new Map(items.filter((item) => item.lane === "llm" && item.phases).map((item) => [item.key, item]));
	// A phase's x, kept on its call's bar.
	const x = (t: number, item: OverviewItem) => Math.max(item.x0, Math.min(item.x1, scale.x(t)));

	ctx.strokeStyle = palette.muted;
	ctx.globalAlpha = 0.5;
	ctx.lineWidth = 1;
	ctx.setLineDash([2, 3]);
	ctx.beginPath();
	ctx.moveTo(0, Math.round(mid) + 0.5);
	ctx.lineTo(scale.width, Math.round(mid) + 0.5);
	ctx.stroke();
	ctx.setLineDash([]);
	ctx.globalAlpha = 1;

	for (const item of bars) {
		const color = item.error ? palette.error : palette.llm;
		const first = x(item.phases!.firstToken, item);
		const waiting = first - item.x0;
		// Waiting: the page cut out under it so the lifeline does not run through, then a pale fill and a hatch.
		if (waiting > 0) {
			ctx.fillStyle = palette.page;
			ctx.fillRect(item.x0, top, waiting, bottom - top);
			ctx.fillStyle = color;
			ctx.globalAlpha = 0.22;
			ctx.fillRect(item.x0, top, waiting, bottom - top);
			ctx.globalAlpha = 1;
			if (waiting >= 4) {
				ctx.save();
				ctx.beginPath();
				ctx.rect(item.x0, top, waiting, bottom - top);
				ctx.clip();
				ctx.strokeStyle = color;
				ctx.lineWidth = 1;
				ctx.beginPath();
				for (let hx = item.x0 - (bottom - top); hx < first; hx += 3.5) {
					ctx.moveTo(hx, bottom);
					ctx.lineTo(hx + (bottom - top), top);
				}
				ctx.stroke();
				ctx.restore();
			}
		}
		ctx.fillStyle = color;
		ctx.fillRect(first, top, Math.max(1, item.x1 - first), bottom - top);
	}

	ctx.strokeStyle = palette.ink;
	ctx.fillStyle = palette.ink;
	ctx.lineWidth = 1;
	const slant = 3;
	for (const item of bars) {
		if (item.x1 - item.x0 < CONNECTOR_MIN_PX) continue;
		const llm = llmBars.get(item.key);
		const below = trunk - (llm ? llmThickness(llm) : 4) / 2;
		const { request, headers, firstToken } = item.phases!;
		const up = Math.min(item.x1 - slant, x(request, item));
		const down = Math.min(item.x1 - slant, x(firstToken, item));
		ctx.globalAlpha = 0.75;
		ctx.beginPath();
		ctx.moveTo(up, below);
		ctx.lineTo(up + slant, bottom + 0.5);
		ctx.moveTo(down, bottom + 0.5);
		ctx.lineTo(down + slant, below);
		ctx.stroke();
		arrowHead(ctx, up, below, up + slant, bottom + 0.5, 3.5);
		arrowHead(ctx, down, bottom + 0.5, down + slant, below, 3.5);
		ctx.globalAlpha = 1;
		if (headers !== undefined) {
			const hx = Math.round(x(headers, item));
			ctx.fillRect(hx - 0.5, top - 3, 1, bottom - top + 3);
		}
	}
}

function drawBase(
	ctx: CanvasRenderingContext2D,
	items: OverviewItem[],
	trace: SessionTrace,
	scale: Scale,
	lanes: ReturnType<typeof overviewLanes>,
	palette: Palette,
	height: number,
) {
	ctx.clearRect(0, 0, scale.width, height);
	const lane = Object.fromEntries(lanes.map((l) => [l.lane, l])) as Record<OverviewItem["lane"], (typeof lanes)[number]>;
	const trunk = trunkY(lanes);
	// Each child's branch runs along its own row of the subagents band; concurrent children are packed apart.
	const branchY = (item: OverviewItem) => (item.y0 + item.y1) / 2;
	const children = new Map(trace.children.map((child) => [child.sessionId, child]));
	const turns = items.filter((item) => item.lane === "turns");
	const llms = items.filter((item) => item.lane === "llm" && item.record?.kind === "llm");
	const tools = items.filter((item) => item.lane === "tools");
	const marks = items.filter((item) => item.record?.kind === "compaction" || item.record?.kind === "branch-summary");

	// Stations: each turn opens a station, spaced by at least 48px on dense runs so turn numbers read as calm milestones
	// rather than a wall of jammed numbers. Turns too close join the station before them.
	ctx.font = `600 10.5px ${CANVAS_FONT}`;
	ctx.textBaseline = "middle";
	const stations: { x0: number; x1: number; text: string; error: boolean; labelled: boolean; cut: boolean }[] = [];
	const windowStart = scale.axis.segments[0].start;
	const minStationGap = turns.length > 16 ? 48 : 16;
	let labelEnd = Number.NEGATIVE_INFINITY;
	for (const item of turns) {
		const text = String((item.turnIndex ?? 0) + 1);
		const w = ctx.measureText(text).width;
		const last = stations[stations.length - 1];
		const opens = !last || (item.x0 - last.x0 >= minStationGap && item.x0 + 3 > labelEnd + 12);
		if (!opens) {
			last.x1 = Math.max(last.x1, item.x1);
			if (item.error) last.error = true;
			continue;
		}
		const labelled = item.x0 + 3 + w <= scale.width;
		stations.push({ x0: item.x0, x1: item.x1, text, error: item.error, labelled, cut: item.start < windowStart });
		if (labelled) labelEnd = item.x0 + 3 + w;
	}

	// Every other station is tinted behind all the rows, so where one turn ends and the next begins reads at a glance.
	const bandBottom = lane.agents.y1 + 2;
	ctx.fillStyle = palette.ink;
	ctx.globalAlpha = 0.04;
	stations.forEach((station, i) => {
		if (i % 2 === 1) ctx.fillRect(station.x0, 0, Math.max(1, station.x1 - station.x0), bandBottom);
	});
	ctx.globalAlpha = 1;

	// Each turn's extent in the prompt colour, a pixel short of the next so adjacent turns stay apart.
	const barTop = lane.turns.y1 - 5;
	for (const item of turns) {
		const w = item.x1 - item.x0;
		const drawW = Math.max(1, w >= 4 ? w - 1 : w);
		ctx.fillStyle = item.error && turns.length > 32 ? palette.error : palette.user;
		ctx.fillRect(item.x0, barTop, drawW, lane.turns.y1 - barTop);
	}
	// A turn that began before a zoomed window has no station rule at its edge, only its number.
	ctx.fillStyle = palette.muted;
	ctx.globalAlpha = 0.7;
	for (const station of stations)
		if (!station.cut) ctx.fillRect(Math.round(station.x0) - 0.5, lane.turns.y0 + 1, 1, lane.turns.y1 - lane.turns.y0 - 1);
	ctx.globalAlpha = 1;

	// The trunk: a thin line through the model-call row, broken where idle time is folded. A break too narrow for its
	// "//" mark, or too close to the last one, is left unmarked; the clock row still names major gaps.
	ctx.fillStyle = palette.ink;
	ctx.globalAlpha = 0.75;
	ctx.fillRect(0, trunk - 0.5, scale.width, 1);
	ctx.globalAlpha = 1;
	let lastBreak = Number.NEGATIVE_INFINITY;
	for (const { x0, x1 } of scale.breaks()) {
		if (x1 - x0 < 10 || x0 - lastBreak < 28) continue;
		lastBreak = x1;
		ctx.fillStyle = palette.page;
		ctx.fillRect(x0 + 1, 0, Math.max(0, x1 - x0 - 2), bandBottom);
		ctx.strokeStyle = palette.muted;
		ctx.lineWidth = 1.3;
		const mid = (x0 + x1) / 2;
		for (const dx of [-2.5, 2.5]) {
			ctx.beginPath();
			ctx.moveTo(mid + dx - 2.5, trunk + 5);
			ctx.lineTo(mid + dx + 2.5, trunk - 5);
			ctx.stroke();
		}
	}

	// Station numbers go on after the breaks, set calmly in muted/ink (red only on sparse sessions).
	for (const station of stations) {
		if (!station.labelled) continue;
		ctx.fillStyle = station.error && turns.length <= 32 ? palette.error : palette.ink;
		ctx.fillText(station.text, station.x0 + 3, (lane.turns.y0 + barTop) / 2 + 0.5);
	}

	// Branch lines: each child leaves the trunk where it started and runs as long as it worked, by its own times, also
	// past the call that spawned it. Subagents are the agent kind and take its line colour; Herder steps are not a
	// record kind, so their branches are ink. Lower rows are drawn first, so an upper row's line crosses over them.
	const branches = items.filter((item) => item.lane === "agents").sort((a, b) => (b.agentRow ?? 0) - (a.agentRow ?? 0) || a.x0 - b.x0);
	const isStep = (item: OverviewItem) => (item.childId ? children.get(item.childId)?.kind === "herder-step" : false);
	ctx.lineWidth = 2;
	ctx.lineCap = "round";
	for (const item of branches) {
		const r = 4;
		ctx.strokeStyle = isStep(item) ? palette.ink : palette.agent;
		ctx.beginPath();
		const y = branchY(item);
		ctx.moveTo(item.x0, trunk);
		ctx.lineTo(item.x0, y - r);
		ctx.quadraticCurveTo(item.x0, y, item.x0 + r, y);
		ctx.lineTo(Math.max(item.x0 + r, item.x1), y);
		ctx.stroke();
	}
	ctx.lineCap = "butt";

	// Model calls: bars along the trunk as long as they ran, as thick as they cost. Cheap ones first so the costly stay
	// on top, and failures last so their red is never covered.
	const byWeight = [...llms].sort((a, b) => Number(a.error) - Number(b.error) || llmThickness(a) - llmThickness(b));
	for (const item of byWeight) {
		const t = llmThickness(item);
		ctx.fillStyle = item.error ? palette.error : palette.llm;
		ctx.fillRect(item.x0, trunk - t / 2, item.x1 - item.x0, t);
	}

	drawProvider(ctx, items, lanes, palette, scale);

	// Tool calls: bars on their overlap rows, in their kind's colour. On dense runs, 4px columns with 1px breathing gaps
	// stack each kind's share calmly instead of shimmering 2px confetti.
	const dense = tools.length > scale.width / 3;
	if (!dense) {
		for (const item of [...tools].sort((a, b) => Number(a.error) - Number(b.error))) {
			ctx.fillStyle = item.error ? palette.error : palette[item.family as Family];
			ctx.fillRect(item.x0, item.y0, item.x1 - item.x0, item.y1 - item.y0);
		}
	} else {
		const step = 5;
		const barWidth = 4;
		const columns = new Map<number, Map<Family | "error", number>>();
		for (const item of tools) {
			const key = item.error ? "error" : (item.family as Family);
			for (let b = Math.floor(item.x0 / step); b * step < item.x1; b++) {
				const cover = Math.min(item.x1, (b + 1) * step) - Math.max(item.x0, b * step);
				const column = columns.get(b) ?? new Map<Family | "error", number>();
				column.set(key, (column.get(key) ?? 0) + Math.max(0.25, cover));
				columns.set(b, column);
			}
		}
		// A column with a failure in it is capped in red, whatever the failure's share of the time.
		const cap = 2.5;
		const top = lane.tools.y0;
		ctx.globalAlpha = 0.88;
		for (const [b, column] of columns) {
			const failed = column.has("error");
			const span = lane.tools.y1 - top - (failed ? cap : 0);
			let total = 0;
			for (const [family, weight] of column) if (family !== "error") total += weight;
			let y = lane.tools.y1;
			const bx = b * step;
			const bw = Math.min(barWidth, Math.max(1, scale.width - bx));
			for (const family of STACK) {
				const weight = column.get(family);
				if (!weight) continue;
				const h = (weight / total) * span;
				ctx.fillStyle = palette[family];
				ctx.fillRect(bx, y - h, bw, h);
				y -= h;
			}
			if (failed) {
				ctx.globalAlpha = 1;
				ctx.fillStyle = palette.error;
				ctx.fillRect(bx, top, bw, total ? cap : lane.tools.y1 - top);
				ctx.globalAlpha = 0.88;
			}
		}
		ctx.globalAlpha = 1;
	}

	// Failures: clustered at >=16px intervals so dense runs never grow a jagged 6px red sawtooth roof.
	let lastMark = Number.NEGATIVE_INFINITY;
	const failed = [...llms, ...(dense ? [] : tools)].filter((item) => item.error).sort((a, b) => a.x0 - b.x0);
	for (const item of failed) {
		const x = (item.x0 + Math.min(item.x1, item.x0 + 6)) / 2;
		if (x - lastMark < 16) continue;
		lastMark = x;
		errorMarker(ctx, x, item.lane === "tools" ? lane.tools.y0 - 1 : trunk - llmThickness(item) / 2 - 1, palette.error);
	}

	// Compactions: landmark bullets when <=12 and uncrowded; subtle ticks beneath the trunk when >12 so the model line is never shredded.
	const cr = 6.5;
	const crowded = marks.length > 12 || llms.length > scale.width / 4;
	let lastCompaction = Number.NEGATIVE_INFINITY;
	for (const item of marks) {
		const x = item.x0 + 1;
		if (!crowded && x - lastCompaction >= 24) {
			bullet(ctx, x, trunk, cr, palette.compaction, palette.compactionInk, "compaction", palette.page);
			lastCompaction = x;
		} else if (x - lastCompaction >= 4) {
			ctx.fillStyle = palette.compaction;
			ctx.fillRect(Math.round(x) - 0.75, trunk + 2.5, 1.5, 5.5);
			lastCompaction = x;
		}
	}

	// Precompute the next branch's x0 on each row in O(B) (branches is already sorted by row desc, x0 asc).
	const nextBranchX = new Float64Array(branches.length);
	for (let i = branches.length - 1; i >= 0; i--) {
		const item = branches[i]!;
		const row = item.agentRow ?? 0;
		const right = i + 1 < branches.length ? branches[i + 1]! : undefined;
		if (!right || (right.agentRow ?? 0) !== row) {
			nextBranchX[i] = scale.width;
		} else if (right.x0 > item.x0) {
			nextBranchX[i] = right.x0;
		} else {
			nextBranchX[i] = nextBranchX[i + 1]!;
		}
	}

	// Branch bullets and names, drawn last so the lines run under them.
	for (let i = 0; i < branches.length; i++) {
		const item = branches[i];
		const r = 6.5;
		const step = isStep(item);
		const y = branchY(item);
		if (step) {
			// A Herder step stops at an open station ring.
			ctx.beginPath();
			ctx.arc(item.x0, y, r - 1, 0, Math.PI * 2);
			ctx.fillStyle = palette.page;
			ctx.fill();
			ctx.strokeStyle = palette.ink;
			ctx.lineWidth = 2;
			ctx.stroke();
		} else bullet(ctx, item.x0, y, r, palette.agent, palette.agentInk, "agent", palette.page);
		if (!item.childId) continue;
		const child = children.get(item.childId);
		// The label runs to the next branch on the same row.
		const room = nextBranchX[i]! - item.x0 - r - 12;
		if (room < 36) continue;
		const type = step ? `${child?.agentType || "Herder"} step` : child?.agentType || "Subagent";
		const name = [type, child?.description].filter(Boolean).join(" · ");
		ctx.font = `500 11px ${CANVAS_FONT}`;
		// A label names at least the agent's type, whole; a cut that leaves no description to read keeps only the type.
		if (ctx.measureText(type).width > room) continue;
		let text = fitText(ctx, name, Math.min(room, 260));
		if (text !== name && text.length - type.length < 3 + 6) text = type;
		const tx = item.x0 + r + 5;
		const tw = ctx.measureText(text).width;
		ctx.fillStyle = palette.page;
		ctx.fillRect(tx - 2, y - 7, tw + 4, 14);
		ctx.fillStyle = palette.ink;
		ctx.fillText(text, tx, y + 0.5);
	}
}

/** The longest prefix of `text` that fits `width`, with an ellipsis when cut. */
function fitText(ctx: CanvasRenderingContext2D, text: string, width: number): string {
	if (ctx.measureText(text).width <= width) return text;
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (ctx.measureText(`${text.slice(0, mid)}…`).width <= width) lo = mid;
		else hi = mid - 1;
	}
	return lo > 0 ? `${text.slice(0, lo)}…` : "";
}

/**
 * The "you are here" pin on the selection, and an outline on the hovered record. The pin stands in the turns row and
 * the selection is outlined, never filled, so no record is covered.
 */
function drawOverlay(
	ctx: CanvasRenderingContext2D,
	width: number,
	height: number,
	palette: Palette,
	hovered: OverviewItem | undefined,
	selected: OverviewItem | undefined,
	lanes: LaneBox[],
) {
	ctx.clearRect(0, 0, width, height);
	const turnsBottom = lanes[0].y1;
	const outline = (item: OverviewItem, pad: number, lineWidth: number) => {
		const box = drawnBox(item, lanes);
		ctx.strokeStyle = palette.ink;
		ctx.lineWidth = lineWidth;
		ctx.strokeRect(box.x0 - pad, box.y0 - pad, Math.max(1, box.x1 - box.x0) + pad * 2, box.y1 - box.y0 + pad * 2);
		return box;
	};
	if (hovered && hovered !== selected) outline(hovered, 1.5, 1);
	if (selected) {
		const box = outline(selected, 2, 2);
		const x = Math.round(Math.max(box.x0, Math.min(box.x1, selected.x0 + 1)));
		const foot = selected.lane === "turns" ? box.y0 - 2 : turnsBottom;
		ctx.fillStyle = palette.ink;
		ctx.fillRect(x - 0.75, 0, 1.5, foot);
		ctx.beginPath();
		ctx.arc(x, 3, 3, 0, Math.PI * 2);
		ctx.fill();
	}
}

/** The navigator strip's height, shown under the clock row while zoomed. */
const NAVIGATOR_HEIGHT = 14;

/**
 * The whole session in miniature for the navigator: every other turn tinted, turns in a pale prompt colour along the
 * bottom, and model calls in a pale model colour that deepens where they crowd. Folded gaps stay page-coloured.
 */
function drawNavigator(ctx: CanvasRenderingContext2D, trace: SessionTrace, scale: Scale, height: number, palette: Palette) {
	ctx.clearRect(0, 0, scale.width, height);
	const timed = trace.turns.filter((turn): turn is typeof turn & { at: number } => turn.at !== undefined && Number.isFinite(turn.at));
	timed.forEach((turn, i) => {
		const next = timed[i + 1];
		const x0 = scale.x(turn.at);
		const x1 = Math.max(x0 + 1, Math.min(scale.x(turn.at + Math.max(0, turn.durationMs || 0)), next ? scale.x(next.at) : scale.width));
		if (i % 2 === 1) {
			ctx.fillStyle = palette.ink;
			ctx.globalAlpha = 0.05;
			ctx.fillRect(x0, 0, Math.max(1, (next ? scale.x(next.at) : x1) - x0), height);
		}
		ctx.fillStyle = palette.user;
		ctx.globalAlpha = 0.45;
		ctx.fillRect(x0, height - 3, Math.max(1, x1 - x0 >= 3 ? x1 - x0 - 1 : x1 - x0), 3);
	});
	ctx.fillStyle = palette.llm;
	ctx.globalAlpha = 0.3;
	for (const record of trace.records) {
		if (record.kind !== "llm") continue;
		const { start, end } = recordSpan(record);
		if (start === undefined) continue;
		const x0 = scale.x(start);
		ctx.fillRect(x0, 3, Math.max(1, scale.x(end ?? start) - x0), height - 8);
	}
	ctx.globalAlpha = 1;
	ctx.fillStyle = palette.page;
	for (const { x0, x1 } of scale.breaks()) if (x1 - x0 >= 3) ctx.fillRect(x0 + 1, 0, x1 - x0 - 2, height);
}

function ZoomIcon({ kind }: { kind: "in" | "out" | "all" | "range" }) {
	return (
		<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
			{kind === "out" && <path d="M2 5h6" />}
			{kind === "in" && <path d="M2 5h6M5 2v6" />}
			{kind === "all" && <path d="M1 2v6M9 2v6M3 5h4M4.3 3.6 3 5l1.3 1.4M5.7 3.6 7 5 5.7 6.4" />}
			{kind === "range" && <path d="M3.2 1.5H1.5v7h1.7M6.8 1.5h1.7v7H6.8M4 5h2" />}
		</svg>
	);
}

export interface OverviewProps {
	trace: SessionTrace;
	selectedKey?: string;
	/** Optional ref-backed external hover subscription, avoiding parent React state updates. */
	hoverChannel?: HoverChannel;
	onHover?: (key: string | undefined) => void;
	onSelect?: (item: OverviewItem) => void;
	range?: Interval;
	onRange?: (range: Interval | undefined) => void;
	/** The time range the ledger shows right now. */
	viewport?: Interval;
	/** Optional ref-backed viewport subscription so ledger scrolling updates only the indicator leaf. */
	viewportChannel?: ViewportChannel;
	/** Replay playhead, in active ms, and a scrub handler. */
	playhead?: number;
	onScrub?: (position: number) => void;
}

export function Overview({
	trace,
	selectedKey,
	hoverChannel,
	onHover,
	onSelect,
	range,
	onRange,
	viewport,
	viewportChannel,
	playhead,
	onScrub,
}: OverviewProps) {
	const plotRef = useRef<HTMLDivElement>(null);
	const areaRef = useRef<HTMLDivElement>(null);
	const baseRef = useRef<HTMLCanvasElement>(null);
	const overlayRef = useRef<HTMLCanvasElement>(null);
	const navigatorRef = useRef<HTMLCanvasElement>(null);
	const width = useElementWidth(plotRef, 0, 800, true);
	const { palette, fontVersion } = usePaintState();
	// The provider row only once some model call has its first token timed; older sessions keep the layout they had.
	const timed = useMemo(() => hasProviderTiming(trace), [trace]);
	const packing = useMemo(() => packChildren(trace), [trace]);
	const lanes = useMemo(() => overviewLanes(timed, packing.rows), [timed, packing.rows]);
	const height = lanes[lanes.length - 1].y1 + 5;
	const clockHeight = 16;
	const axis = useMemo(() => foldGaps(traceIntervals(trace)), [trace]);
	// The zoom window, in active time, for this session only; none is the whole session.
	const [zoom, setZoom] = useState<{ sessionId: string; window: Interval } | undefined>();
	const stored = zoom?.sessionId === trace.sessionId ? zoom.window : undefined;
	const view = useMemo(
		() => (stored && !isFullWindow(axis, clampWindow(axis, stored)) ? clampWindow(axis, stored) : undefined),
		[axis, stored],
	);
	const zoomed = view !== undefined;
	// The whole session's scale maps replay positions, the playhead, and the navigator; `scale` is what is drawn.
	const fullScale = useMemo(() => makeScale(axis, Math.max(1, width)), [axis, width]);
	const scale = useMemo(() => (view ? makeScale(windowAxis(axis, view), Math.max(1, width)) : fullScale), [axis, view, width, fullScale]);
	const items = useMemo(() => layoutOverview(trace, scale, lanes, trace.sessionId, packing), [trace, scale, lanes, packing]);
	const turnsByIndex = useMemo(() => new Map(trace.turns.map((turn) => [turn.index, turn])), [trace.turns]);
	const childrenById = useMemo(() => new Map(trace.children.map((child) => [child.sessionId, child])), [trace.children]);
	const hitIndex = useMemo(() => buildHitIndex(items), [items]);
	// A provider bar shares its model call's key; the key means the model-call bar.
	const byKey = useMemo(() => new Map(items.filter((item) => item.lane !== "provider").map((item) => [item.key, item])), [items]);
	const breaks = useMemo(() => scale.breaks(), [scale]);
	// Elapsed clock ticks take precedence so the session's time scale always stays legible; up to 4 major folded idle
	// gaps fit quietly in the remaining clear spaces.
	const ticks = useMemo(() => {
		if (width <= 0) return [];
		const spacing = 84;
		const minStep = zoomed ? 100 : 1_000;
		const step = tickStep(scale, spacing, minStep);
		let right = Number.NEGATIVE_INFINITY;
		return axisTicks(scale, spacing, minStep).flatMap((tick, i) => {
			const text = formatTick(tick.elapsed, step);
			const w = labelWidth(text, 12);
			const left = i === 0 && tick.x <= 0 ? tick.x : tick.x - w / 2;
			if (left < 0 || left + w > width) return [];
			if (left < right + 10) return [];
			right = left + w;
			return [{ left, right: left + w, text }];
		});
	}, [scale, width, zoomed]);
	const gapLabels = useMemo(() => {
		if (width <= 0 || breaks.length === 0) return [];
		const maxLabels = Math.min(4, Math.max(1, Math.floor(width / 240)));
		const ranked = [...breaks].sort((a, b) => b.gap.end - b.gap.start - (a.gap.end - a.gap.start));
		const chosen: ((typeof breaks)[number] & { center: number; half: number })[] = [];
		for (const item of ranked) {
			if (chosen.length >= maxLabels) break;
			const center = (item.x0 + item.x1) / 2;
			const half = labelWidth(formatGap(item.gap.end - item.gap.start), 12, true) / 2 + 4;
			if (center - half < 0 || center + half > width) continue;
			const clearOfTicks = ticks.every((tick) => tick.right + 2 < center - half || tick.left - 2 > center + half);
			if (!clearOfTicks) continue;
			const clearOfGaps = chosen.every(
				(other) =>
					Math.abs(other.center - center) >= 110 &&
					(other.center + other.half + 12 < center - half || other.center - other.half - 12 > center + half),
			);
			if (!clearOfGaps) continue;
			chosen.push({ ...item, center, half });
		}
		return chosen.sort((a, b) => a.center - b.center);
	}, [breaks, ticks, width]);
	const hoverItemStore = useMemo(() => createHoverItemStore(), []);
	const hoverPosStore = useMemo(() => createHoverPosStore(), []);
	const [brush, setBrush] = useState<{ x0: number; x1: number } | undefined>();
	const drag = useRef<{ x0: number; moved: boolean; scrub: boolean } | null>(null);
	const rafId = useRef<number | null>(null);
	const pendingPoint = useRef<{ x: number; y: number } | null>(null);
	const wheelRafRef = useRef<number | null>(null);
	const pendingWheelWindowRef = useRef<Interval | undefined>(undefined);

	const selected = selectedKey ? byKey.get(selectedKey) : undefined;
	const overlayState = useRef({ width, height, palette, selected, lanes, byKey, hoverChannel });
	useLayoutEffect(() => {
		overlayState.current = { width, height, palette, selected, lanes, byKey, hoverChannel };
	}, [width, height, palette, selected, lanes, byKey, hoverChannel]);

	const paintOverlay = useCallback(() => {
		const { width, height, palette, selected, lanes, byKey, hoverChannel } = overlayState.current;
		const ctx = prepareCanvas(overlayRef.current, width, height);
		if (!ctx) return;
		const externalKey = hoverChannel?.get();
		const hovered = hoverItemStore.get() ?? (externalKey ? byKey.get(externalKey) : undefined);
		drawOverlay(ctx, width, height, palette, hovered, selected, lanes);
	}, [hoverItemStore]);

	const cancelHoverFrame = useCallback(() => {
		if (rafId.current !== null) {
			cancelAnimationFrame(rafId.current);
			rafId.current = null;
		}
		pendingPoint.current = null;
	}, []);

	const cancelWheelFrame = useCallback(() => {
		if (wheelRafRef.current !== null) {
			cancelAnimationFrame(wheelRafRef.current);
			wheelRafRef.current = null;
		}
		pendingWheelWindowRef.current = undefined;
	}, []);

	const clearLocalHover = useCallback(() => {
		cancelHoverFrame();
		const hadHover = hoverItemStore.get() !== undefined;
		hoverItemStore.set(undefined);
		hoverPosStore.set(undefined);
		if (hadHover) paintOverlay();
	}, [cancelHoverFrame, hoverItemStore, hoverPosStore, paintOverlay]);

	useEffect(() => cancelHoverFrame, [cancelHoverFrame]);
	useEffect(() => cancelWheelFrame, [cancelWheelFrame]);
	useLayoutEffect(() => {
		cancelWheelFrame();
	}, [trace.sessionId, cancelWheelFrame]);
	useEffect(() => {
		clearLocalHover();
	}, [trace.sessionId, clearLocalHover]);

	const setWindow = useCallback(
		(next: Interval | undefined) => {
			cancelWheelFrame();
			const window = next ? clampWindow(axis, next) : undefined;
			setZoom(window && !isFullWindow(axis, window) ? { sessionId: trace.sessionId, window } : undefined);
			// A hovered bar has moved; the next pointer move finds what is under it now.
			clearLocalHover();
		},
		[axis, trace.sessionId, cancelWheelFrame, clearLocalHover],
	);
	/** Zooms by `factor` keeping the instant at `x` where it is. */
	const zoomAt = useCallback(
		(factor: number, x: number) => {
			const anchor = fullScale.position(scale.time(x));
			setWindow(zoomWindow(axis, view ?? { start: 0, end: axis.activeMs }, factor, anchor, scale.width, x));
		},
		[axis, view, scale, fullScale, setWindow],
	);
	const latest = useRef({ axis, view, scale, fullScale, zoomAt, setWindow });
	useLayoutEffect(() => {
		latest.current = { axis, view, scale, fullScale, zoomAt, setWindow };
	}, [axis, view, scale, fullScale, zoomAt, setWindow]);

	// Wheel: ⌘/Ctrl (and a trackpad pinch, which arrives with ctrlKey) zooms around the pointer; while zoomed, Shift or a
	// sideways swipe pans. Batched to at most 1 zoom/pan commit per rAF while preserving synchronous preventDefault().
	useEffect(() => {
		const area = areaRef.current;
		if (!area) return;
		const scheduleWindow = (next: Interval) => {
			pendingWheelWindowRef.current = next;
			if (wheelRafRef.current !== null) return;
			wheelRafRef.current = requestAnimationFrame(() => {
				wheelRafRef.current = null;
				const commit = pendingWheelWindowRef.current;
				pendingWheelWindowRef.current = undefined;
				if (commit) latest.current.setWindow(commit);
			});
		};
		const onWheel = (event: WheelEvent) => {
			const { axis, view, scale, fullScale } = latest.current;
			const pending = pendingWheelWindowRef.current;
			const activeView = pending ?? view;
			const activeScale = pending ? makeScale(windowAxis(axis, pending), scale.width) : scale;
			const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? activeScale.width : 1;
			if (event.ctrlKey || event.metaKey) {
				event.preventDefault();
				const rect = area.getBoundingClientRect();
				const x = Math.max(0, Math.min(activeScale.width, event.clientX - rect.left));
				const factor = Math.max(0.25, Math.min(4, 2 ** (-event.deltaY * unit * 0.01)));
				const anchor = fullScale.position(activeScale.time(x));
				scheduleWindow(zoomWindow(axis, activeView ?? { start: 0, end: axis.activeMs }, factor, anchor, activeScale.width, x));
				return;
			}
			if (!activeView) return;
			const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
			if (!event.shiftKey && !sideways) return;
			const delta = (sideways ? event.deltaX : event.deltaY) * unit;
			if (!delta) return;
			event.preventDefault();
			scheduleWindow(panWindow(axis, activeView, delta / activeScale.pxPerMs));
		};
		area.addEventListener("wheel", onWheel, { passive: false });
		return () => {
			area.removeEventListener("wheel", onWheel);
			cancelWheelFrame();
		};
	}, [cancelWheelFrame]);

	// Follow: a selection outside the window brings the window to it, at the same zoom. Only a new selection moves the
	// window, so the reader can pan away from the one they have.
	const spans = useMemo(() => {
		const map = new Map<string, Interval>();
		for (const record of trace.records) {
			const { start, end } = recordSpan(record);
			if (start !== undefined) map.set(recordKey(trace.sessionId, record), { start, end: end ?? start });
		}
		for (const turn of trace.turns)
			if (turn.at !== undefined) map.set(`turn:${turn.index}`, { start: turn.at, end: turn.at + Math.max(0, turn.durationMs || 0) });
		return map;
	}, [trace]);
	const follow = useRef({ spans, fullScale });
	useLayoutEffect(() => {
		follow.current = { spans, fullScale };
	}, [spans, fullScale]);
	useEffect(() => {
		const { axis, view, setWindow } = latest.current;
		const span = selectedKey ? follow.current.spans.get(selectedKey) : undefined;
		if (!view || !span) return;
		const a = follow.current.fullScale.position(span.start);
		const b = follow.current.fullScale.position(span.end);
		if (b >= view.start && a <= view.end) return;
		const length = view.end - view.start;
		setWindow(b - a < length * 0.8 ? centreWindow(axis, view, (a + b) / 2) : { start: a - length * 0.1, end: a + length * 0.9 });
	}, [selectedKey]);
	// Replay: when the playhead leaves the window, the window turns a page so it is near the left edge again.
	useEffect(() => {
		const { view, setWindow } = latest.current;
		if (!view || playhead === undefined || (playhead >= view.start && playhead <= view.end)) return;
		const length = view.end - view.start;
		setWindow({ start: playhead - length * 0.1, end: playhead + length * 0.9 });
	}, [playhead]);

	useEffect(() => {
		const ctx = prepareCanvas(baseRef.current, width, height);
		if (ctx) drawBase(ctx, items, trace, scale, lanes, palette, height);
	}, [items, trace, scale, lanes, height, width, palette, fontVersion]);

	useEffect(() => {
		if (!zoomed) return;
		const ctx = prepareCanvas(navigatorRef.current, width, NAVIGATOR_HEIGHT);
		if (ctx) drawNavigator(ctx, trace, fullScale, NAVIGATOR_HEIGHT, palette);
	}, [zoomed, trace, fullScale, width, palette]);

	useEffect(() => {
		paintOverlay();
	}, [selected, width, height, palette, lanes, byKey, hoverChannel, paintOverlay]);

	useEffect(() => {
		if (!hoverChannel) return;
		return hoverChannel.subscribe(paintOverlay);
	}, [hoverChannel, paintOverlay]);

	const pointerState = useRef({ hitIndex, onHover });
	useLayoutEffect(() => {
		pointerState.current = { hitIndex, onHover };
	}, [hitIndex, onHover]);

	const applyHoverAt = useCallback(
		(x: number, y: number) => {
			const { hitIndex, onHover } = pointerState.current;
			const item = hitTestIndex(hitIndex, x, y);
			const prevItem = hoverItemStore.get();
			hoverPosStore.set(item ? { x, y } : undefined);
			hoverItemStore.set(item);
			if (item !== prevItem) paintOverlay();
			if (item?.key !== prevItem?.key) onHover?.(item?.key);
		},
		[hoverItemStore, hoverPosStore, paintOverlay],
	);

	const scheduleHoverFrame = useCallback(() => {
		rafId.current = requestAnimationFrame(() => {
			rafId.current = null;
			const next = pendingPoint.current;
			pendingPoint.current = null;
			if (next) {
				applyHoverAt(next.x, next.y);
				scheduleHoverFrame();
			}
		});
	}, [applyHoverAt]);

	const point = (event: ReactPointerEvent<HTMLElement>) => {
		const rect = plotRef.current!.getBoundingClientRect();
		return { x: event.clientX - rect.left, y: event.clientY - rect.top };
	};

	// The playhead only while it is inside the window.
	const playheadX =
		playhead !== undefined && (!view || (playhead >= view.start && playhead <= view.end)) ? scale.x(fullScale.timeAt(playhead)) : undefined;

	const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		cancelHoverFrame();
		const { x } = point(event);
		const scrub = playheadX !== undefined && Math.abs(x - playheadX) <= 6 && onScrub !== undefined;
		drag.current = { x0: x, moved: false, scrub };
		(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
	};

	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const { x, y } = point(event);
		const current = drag.current;
		if (current) {
			if (Math.abs(x - current.x0) > 3) current.moved = true;
			if (current.scrub) {
				onScrub?.(fullScale.position(scale.time(Math.max(0, Math.min(width, x)))));
				return;
			}
			if (current.moved && onRange) setBrush({ x0: current.x0, x1: Math.max(0, Math.min(width, x)) });
			return;
		}
		if (rafId.current === null) {
			applyHoverAt(x, y);
			scheduleHoverFrame();
		} else {
			pendingPoint.current = { x, y };
		}
	};

	const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
		const current = drag.current;
		drag.current = null;
		if (!current) return;
		const { x, y } = point(event);
		if (current.scrub) return;
		if (current.moved && onRange) {
			const a = Math.min(current.x0, x);
			const b = Math.max(current.x0, x);
			setBrush(undefined);
			onRange({ start: scale.time(a), end: scale.time(b) });
			return;
		}
		const item = hitTestIndex(hitIndex, x, y);
		if (item) onSelect?.(item);
	};

	const leave = useCallback(() => {
		clearLocalHover();
		pointerState.current.onHover?.(undefined);
	}, [clearLocalHover]);

	// The text alternative; computed per trace, not per replay frame.
	const label = useMemo(() => {
		let llmCount = 0;
		let toolCount = 0;
		for (const record of trace.records) {
			if (record.kind === "llm") llmCount++;
			else if (record.kind === "tool") toolCount++;
		}
		return `Session timeline: ${plural(trace.turns.length, "turn")}, ${plural(llmCount, "model call")}, ${plural(toolCount, "tool call")}, ${formatSpan(
			axis.activeMs,
		)} active${axis.gaps.length ? `, ${plural(axis.gaps.length, "idle gap")} folded` : ""}.`;
	}, [trace, axis]);

	const stepsOnly = trace.children.length > 0 && trace.children.every((child) => child.kind === "herder-step");
	// Marks for a time span, cut at the window's edges and left out beyond them.
	const shown = (span: Interval | undefined) =>
		span && span.end >= scale.axis.segments[0].start && span.start <= scale.axis.segments[scale.axis.segments.length - 1].end
			? span
			: undefined;
	const rangeShown = shown(range);
	const rangeBox = rangeShown ? { x0: scale.x(rangeShown.start), x1: scale.x(rangeShown.end) } : undefined;

	const zoomToRange = () => {
		if (!range) return;
		const a = fullScale.position(range.start);
		const b = fullScale.position(range.end);
		const length = Math.max(MIN_WINDOW_MS, (b - a) * 1.1);
		setWindow({ start: (a + b) / 2 - length / 2, end: (a + b) / 2 + length / 2 });
	};
	const atMinimum = view !== undefined && view.end - view.start <= Math.min(MIN_WINDOW_MS, axis.activeMs) + 0.5;
	const zoomBtn = "border border-line text-muted hover:bg-hover hover:text-ink";

	return (
		<div className="flex select-none" data-overview="" data-zoomed={zoomed || undefined} role="group" aria-label={label}>
			<div className="w-[76px] shrink-0">
				{/* Row labels in a gutter left of the plot, so every height on it says what it holds. */}
				<div className="relative" style={{ height }} aria-hidden="true" data-overview-rows="">
					{lanes.map((row) => (
						<span
							key={row.lane}
							className={cn(
								"absolute left-0 -translate-y-1/2 text-meta leading-none whitespace-nowrap",
								row.lane === "agents" && trace.children.length === 0 ? "text-muted/60" : "text-muted",
							)}
							style={{ top: row.lane === "agents" ? (agentRowBox(row, 0).y0 + agentRowBox(row, 0).y1) / 2 : (row.y0 + row.y1) / 2 }}
						>
							{row.lane === "agents" && stepsOnly ? "Herder steps" : row.label}
						</span>
					))}
					{packing.overflow > 0 &&
						lanes
							.filter((row) => row.lane === "agents")
							.map((row) => {
								const last = agentRowBox(row, (row.rows ?? 1) - 1);
								return (
									<span
										key="agents-overflow"
										className="absolute left-0 -translate-y-1/2 text-meta leading-none whitespace-nowrap text-muted"
										style={{ top: (last.y0 + last.y1) / 2 }}
										data-overview-overflow={packing.overflow}
										title={`${plural(packing.overflow, "child", "children")} share this row with another`}
									>
										+{packing.overflow} more
									</span>
								);
							})}
				</div>
				{/* Zoom controls beside the clock row: the keyboard's way to zoom, and the mouse's without a modifier. */}
				<div
					className="flex items-center gap-[2px]"
					style={{ height: clockHeight }}
					role="group"
					aria-label="Timeline zoom"
					data-overview-zoom=""
				>
					<IconButton
						label="Zoom out"
						size="icon-xs"
						variant="outline"
						className={zoomBtn}
						onClick={() => zoomAt(0.5, scale.width / 2)}
						disabled={!zoomed}
						title="Zoom out (⌘/Ctrl + scroll)"
					>
						<ZoomIcon kind="out" />
					</IconButton>
					<IconButton
						label="Zoom in"
						size="icon-xs"
						variant="outline"
						className={zoomBtn}
						onClick={() => zoomAt(2, scale.width / 2)}
						disabled={atMinimum || axis.activeMs <= MIN_WINDOW_MS}
						title="Zoom in (⌘/Ctrl + scroll)"
					>
						<ZoomIcon kind="in" />
					</IconButton>
					<IconButton
						label="Show the whole session"
						size="icon-xs"
						variant="outline"
						className={zoomBtn}
						onClick={() => setWindow(undefined)}
						disabled={!zoomed}
						title="Show the whole session"
					>
						<ZoomIcon kind="all" />
					</IconButton>
					{range && (
						<IconButton
							label="Zoom to the selected range"
							size="icon-xs"
							variant="outline"
							className={zoomBtn}
							onClick={zoomToRange}
							title="Zoom to the selected range"
							data-zoom-range=""
						>
							<ZoomIcon kind="range" />
						</IconButton>
					)}
				</div>
			</div>
			<div ref={plotRef} className="relative min-w-0 flex-1">
				<div
					ref={areaRef}
					className={cn("relative", onSelect && "cursor-pointer")}
					style={{ height }}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerUp}
					onPointerLeave={leave}
					data-overview-plot=""
				>
					<canvas ref={baseRef} className="absolute inset-0" aria-hidden="true" />
					<canvas ref={overlayRef} className="pointer-events-none absolute inset-0" aria-hidden="true" />
					<OverviewViewportIndicator viewport={viewport} viewportChannel={viewportChannel} scale={scale} />
					{rangeBox && (
						<div
							aria-hidden="true"
							className="pointer-events-none absolute inset-y-0 border-x border-ink bg-ink/[0.06]"
							style={{ left: rangeBox.x0, width: Math.max(2, rangeBox.x1 - rangeBox.x0) }}
							data-range=""
						/>
					)}
					{brush && (
						<div
							aria-hidden="true"
							className="pointer-events-none absolute inset-y-0 border-x border-ink/70 bg-ink/[0.06]"
							style={{ left: Math.min(brush.x0, brush.x1), width: Math.abs(brush.x1 - brush.x0) }}
						/>
					)}
					{playheadX !== undefined && (
						<div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 bg-page/60" style={{ left: playheadX }} />
					)}
					{playheadX !== undefined && (
						<div className="pointer-events-none absolute top-0 bottom-0" style={{ left: playheadX }} data-playhead="">
							<div className="absolute top-0 bottom-0 -ml-px w-[2px] bg-ink" />
							<div className="absolute -top-[2px] -ml-[6px] size-[12px] rounded-full border-2 border-page bg-ink" />
						</div>
					)}
					<OverviewHoverTooltip
						itemStore={hoverItemStore}
						posStore={hoverPosStore}
						width={width}
						origin={axis.origin}
						trace={trace}
						turnsByIndex={turnsByIndex}
						childrenById={childrenById}
					/>
				</div>
				{/* Elapsed time under the line, as a timetable's clock row; folded idle gaps say how long they were. */}
				<div className="relative overflow-hidden" style={{ height: clockHeight }} aria-hidden="true">
					{ticks.map((tick, i) => (
						<span
							key={i}
							className="tnum absolute top-[3px] text-meta leading-none whitespace-nowrap text-muted"
							style={{ left: tick.left }}
						>
							{tick.text}
						</span>
					))}
					{gapLabels.map(({ center, gap }) => (
						<span
							key={gap.start}
							className="tnum absolute top-[3px] -translate-x-1/2 bg-page px-1 text-meta leading-none whitespace-nowrap text-muted italic"
							style={{ left: center }}
							title={`Idle for ${formatGap(gap.end - gap.start)}, folded`}
							data-gap=""
						>
							{formatGap(gap.end - gap.start)}
						</span>
					))}
				</div>
				{view && <Navigator canvasRef={navigatorRef} axis={axis} scale={fullScale} view={view} onWindow={setWindow} />}
			</div>
		</div>
	);
}

/**
 * The whole session in miniature under the clock row while zoomed, with the window outlined on it. Dragging pans by
 * the active time the pointer passes over, so a folded gap is crossed, not jumped into; a click elsewhere centres the
 * window there.
 */
function Navigator({
	canvasRef,
	axis,
	scale,
	view,
	onWindow,
}: {
	canvasRef: React.RefObject<HTMLCanvasElement | null>;
	axis: Axis;
	scale: Scale;
	view: Interval;
	onWindow: (window: Interval) => void;
}) {
	const drag = useRef<{ x0: number; window: Interval } | null>(null);
	const panRafRef = useRef<number | null>(null);
	const pendingPanRef = useRef<Interval | null>(null);
	const onWindowRef = useRef(onWindow);
	useLayoutEffect(() => {
		onWindowRef.current = onWindow;
	}, [onWindow]);
	useEffect(() => {
		return () => {
			if (panRafRef.current !== null) cancelAnimationFrame(panRafRef.current);
		};
	}, []);
	const x0 = scale.x(scale.timeAt(view.start));
	const x1 = Math.max(x0 + 4, scale.x(scale.timeAt(view.end)));
	const at = (event: ReactPointerEvent<HTMLElement>) => {
		const rect = event.currentTarget.getBoundingClientRect();
		return Math.max(0, Math.min(scale.width, event.clientX - rect.left));
	};
	const position = (x: number) => scale.position(scale.time(x));
	const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		const x = at(event);
		let window = view;
		if (x < x0 - 2 || x > x1 + 2) {
			window = centreWindow(axis, view, position(x));
			onWindow(window);
		}
		drag.current = { x0: x, window };
		event.currentTarget.setPointerCapture?.(event.pointerId);
	};
	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const current = drag.current;
		if (!current) return;
		pendingPanRef.current = panWindow(axis, current.window, position(at(event)) - position(current.x0));
		if (panRafRef.current === null) {
			panRafRef.current = requestAnimationFrame(() => {
				panRafRef.current = null;
				const next = pendingPanRef.current;
				pendingPanRef.current = null;
				if (next) onWindowRef.current(next);
			});
		}
	};
	const onPointerUp = () => {
		drag.current = null;
		if (panRafRef.current !== null) {
			cancelAnimationFrame(panRafRef.current);
			panRafRef.current = null;
		}
		const next = pendingPanRef.current;
		pendingPanRef.current = null;
		if (next) onWindow(next);
	};
	return (
		<div
			className="relative mt-px mb-0.5 cursor-grab active:cursor-grabbing"
			style={{ height: NAVIGATOR_HEIGHT }}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={onPointerUp}
			onPointerCancel={onPointerUp}
			aria-hidden="true"
			data-overview-navigator=""
		>
			<canvas ref={canvasRef} className="absolute inset-0" />
			<div
				className="pointer-events-none absolute inset-y-[-1px] rounded-sm border border-ink bg-ink/[0.06]"
				style={{ left: x0, width: x1 - x0 }}
				data-navigator-window=""
			/>
		</div>
	);
}

const NOOP_SUBSCRIBE = () => () => {};
const UNDEFINED_SNAPSHOT = () => undefined;

const OverviewViewportIndicator = memo(function OverviewViewportIndicator({
	viewport,
	viewportChannel,
	scale,
}: {
	viewport?: Interval;
	viewportChannel?: ViewportChannel;
	scale: Scale;
}) {
	const channelViewport = useSyncExternalStore(
		viewportChannel ? viewportChannel.subscribe : NOOP_SUBSCRIBE,
		viewportChannel ? viewportChannel.get : UNDEFINED_SNAPSHOT,
		UNDEFINED_SNAPSHOT,
	);
	const active = viewportChannel ? channelViewport : viewport;
	const shown =
		active && active.end >= scale.axis.segments[0].start && active.start <= scale.axis.segments[scale.axis.segments.length - 1].end
			? active
			: undefined;
	if (!shown) return null;
	const x0 = scale.x(shown.start);
	const x1 = Math.max(x0 + 2, scale.x(shown.end));
	return (
		<div
			aria-hidden="true"
			className="pointer-events-none absolute inset-y-0"
			style={{ left: x0, width: Math.max(3, x1 - x0) }}
			data-viewport=""
		>
			<div className="absolute inset-0 bg-ink/[0.04]" />
			<div className="absolute inset-x-0 bottom-0 h-[2px] bg-ink/45" />
		</div>
	);
});

const OverviewHoverTooltip = memo(function OverviewHoverTooltip({
	itemStore,
	posStore,
	width,
	origin,
	trace,
	turnsByIndex,
	childrenById,
}: {
	itemStore: HoverItemStore;
	posStore: HoverPosStore;
	width: number;
	origin: number;
	trace: SessionTrace;
	turnsByIndex: ReadonlyMap<number, SessionTrace["turns"][number]>;
	childrenById: ReadonlyMap<string, SessionTrace["children"][number]>;
}) {
	const item = useSyncExternalStore(itemStore.subscribe, itemStore.get, itemStore.get);
	if (!item) return null;
	return (
		<OverviewTooltip
			item={item}
			posStore={posStore}
			width={width}
			origin={origin}
			trace={trace}
			turnsByIndex={turnsByIndex}
			childrenById={childrenById}
		/>
	);
});

function OverviewTooltip({
	item,
	posStore,
	width,
	origin,
	trace,
	turnsByIndex,
	childrenById,
}: {
	item: OverviewItem;
	posStore: HoverPosStore;
	width: number;
	origin: number;
	trace: SessionTrace;
	turnsByIndex: ReadonlyMap<number, SessionTrace["turns"][number]>;
	childrenById: ReadonlyMap<string, SessionTrace["children"][number]>;
}) {
	const tooltipRef = useRef<HTMLDivElement>(null);
	const applyPosition = useCallback(
		(pos: HoverPos | undefined) => {
			const el = tooltipRef.current;
			if (!el || !pos) return;
			const left = Math.min(Math.max(0, pos.x + 12), Math.max(0, width - 280));
			el.style.transform = `translate3d(${left}px, ${pos.y + 14}px, 0)`;
		},
		[width],
	);

	useLayoutEffect(() => {
		applyPosition(posStore.get());
		return posStore.subscribe(() => applyPosition(posStore.get()));
	}, [applyPosition, posStore, item]);

	const record = item.record;
	const turn = item.turnIndex !== undefined ? turnsByIndex.get(item.turnIndex) : undefined;
	const child = item.childId ? childrenById.get(item.childId) : undefined;
	const ranPast = child ? childRanPast(spawningCall(trace, child), child) : undefined;
	return (
		<TooltipSurface
			ref={tooltipRef}
			className="absolute top-0 left-0 z-20 w-[268px] rounded-md border border-line-strong bg-raised px-3 py-2 text-meta text-ink shadow-float will-change-transform"
			data-overview-tooltip=""
		>
			{record ? (
				<>
					<div className="flex min-w-0 items-center gap-2">
						<KindBadge record={record} />
						<span className="min-w-0 truncate font-medium">{recordName(record)}</span>
					</div>
					{recordSummary(record) && <div className="mt-1 line-clamp-2 text-muted [overflow-wrap:anywhere]">{recordSummary(record)}</div>}
					<div className="tnum mt-1 flex flex-wrap gap-x-3 text-muted">
						<span>{formatClockTime(item.start)}</span>
						<span className="mono text-meta">{formatElapsed(item.start - origin)}</span>
						<span>{formatSpan(recordDuration(record))}</span>
						{record.kind === "llm" && (
							<span>
								{formatCount(record.input + record.cacheRead + record.cacheWrite)}→{formatCount(record.output)} · {formatCost(record.cost)}
							</span>
						)}
					</div>
					{item.phases && (
						<div className="tnum text-muted" data-tooltip-ttft="">
							TTFT {formatPhase(item.phases.ttft)} · streamed {formatPhase(item.phases.streaming)}
							{item.phases.kind === "thinking" && " · first token: thinking"}
						</div>
					)}
				</>
			) : item.lane === "turns" ? (
				<>
					<div className="flex min-w-0 items-center gap-2">
						<KindBadge family="user" glyph={turn ? turnStart(turn).glyph : undefined} label={`#${(item.turnIndex ?? 0) + 1}`} />
						<span className="min-w-0 truncate font-medium">{turn ? plainLine(turn.userText) : "Turn"}</span>
					</div>
					<div className="tnum mt-1 flex flex-wrap gap-x-3 text-muted">
						<span>{formatClockTime(item.start)}</span>
						<span>{formatSpan((item.end ?? item.start) - item.start)}</span>
						{turn && (
							<span>
								{plural(turn.modelCalls, "model call")} · {plural(turn.toolCalls, "tool call")} · {formatCost(turn.cost)}
							</span>
						)}
					</div>
				</>
			) : (
				<>
					<div className="flex min-w-0 items-center gap-2">
						{child?.kind === "herder-step" ? (
							<span className="size-4 shrink-0 rounded-full border-2 border-ink" aria-hidden="true" />
						) : (
							<KindBullet family="agent" />
						)}
						<span className="shrink-0 font-medium">{child?.kind === "herder-step" ? "Herder step" : "Subagent"}</span>
						{child?.agentType && <span className="min-w-0 truncate text-muted">{child.agentType}</span>}
					</div>
					{child?.description && <div className="mt-1 line-clamp-2 text-muted">{child.description}</div>}
					<div className="tnum mt-1 text-muted">{formatSpan((item.end ?? item.start) - item.start)}</div>
					{ranPast !== undefined && (
						<div className="tnum text-muted" data-tooltip-ran-past="">
							{backgroundLabel(ranPast)}
						</div>
					)}
				</>
			)}
		</TooltipSurface>
	);
}
