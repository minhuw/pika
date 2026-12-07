import { useEffect, useMemo, useRef, useState } from "react";
import { modelMetrics, type ModelCatalogEntry } from "./modelCatalogClient";
import { MakerLogo, makerColorVar, ServiceTierIcon } from "./modelIcons";
import {
	CHART_EFFORTS,
	EFFORT_LABELS,
	fmtCost,
	fmtSec,
	TIER_META,
	type ChartEffort,
	type ServiceTier,
} from "./types";

export type ChartMode = "cost" | "speed";

export interface Segment2D {
	x1: number;
	y1: number;
	x2: number;
	y2: number;
}

export interface Rect2D {
	x1: number;
	y1: number;
	x2: number;
	y2: number;
}

export interface Point2D {
	x: number;
	y: number;
}

export interface LabelAnchor {
	x: number;
	y: number;
	pref: number;
}

export interface LabelRequest {
	id: string;
	text: string;
	color: string;
	opacity: number;
	weight: number;
	priority: number;
	anchors: LabelAnchor[];
}

export interface PlacedLabel {
	id: string;
	text: string;
	color: string;
	opacity: number;
	weight: number;
	box: Rect2D;
	tx: number;
	ty: number;
	textAnchor: "start" | "middle" | "end";
	leader?: Segment2D;
}

export interface PlottedPoint {
	key: string;
	model: ModelCatalogEntry;
	tier: ServiceTier;
	effort: ChartEffort;
	effortIndex: number;
	x: number;
	y: number;
	score: number;
	cost: number;
	speed: number;
	isEquipped: boolean;
}

export interface EquippedLoadoutRef {
	familyId?: string;
	tier: ServiceTier;
	effort: ChartEffort;
}

export interface ModelCatalogChartProps {
	model: ModelCatalogEntry;
	tier: ServiceTier;
	comparedModels: readonly ModelCatalogEntry[];
	chartMode: ChartMode;
	showPareto: boolean;
	equipped: EquippedLoadoutRef;
	equippedModel?: ModelCatalogEntry;
	onSelectPoint: (model: ModelCatalogEntry, tier: ServiceTier, effort: ChartEffort) => void;
}

const COST_LADDER = [0.02, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5, 0.8, 1.0, 1.5, 2.0, 3.0, 5.0, 8.0, 10.0, 15.0, 20.0, 30.0, 50.0, 80.0];
const SPEED_STEPS = [5, 10, 20, 25, 40, 50];
const ANGLES_12 = [0, 30, -30, 60, -60, 90, -90, 120, -120, 150, -150, 180].map((d) => (d * Math.PI) / 180);
const LABEL_RINGS = [
	{ dist: 10, cost: 0 },
	{ dist: 19, cost: 14 },
	{ dist: 31, cost: 34 },
	{ dist: 46, cost: 60 },
] as const;

/** Liang-Barsky exact line-segment / axis-aligned rectangle intersection test. */
export function segIntersectsRect(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	rx1: number,
	ry1: number,
	rx2: number,
	ry2: number,
): boolean {
	if (Math.max(x1, x2) < rx1 || Math.min(x1, x2) > rx2 || Math.max(y1, y2) < ry1 || Math.min(y1, y2) > ry2) {
		return false;
	}
	let t0 = 0;
	let t1 = 1;
	const dx = x2 - x1;
	const dy = y2 - y1;
	const clip = (p: number, q: number): boolean => {
		if (p === 0) return q >= 0;
		const r = q / p;
		if (p < 0) {
			if (r > t1) return false;
			if (r > t0) t0 = r;
		} else {
			if (r < t0) return false;
			if (r < t1) t1 = r;
		}
		return true;
	};
	return clip(-dx, x1 - rx1) && clip(dx, rx2 - x1) && clip(-dy, y1 - ry1) && clip(dy, ry2 - y1);
}

export function ptToSegDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const len2 = dx * dx + dy * dy;
	if (len2 < 1e-6) return Math.hypot(px - x1, py - y1);
	const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
	return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function rectToSegDist(b: Rect2D, s: Segment2D): number {
	if (segIntersectsRect(s.x1, s.y1, s.x2, s.y2, b.x1, b.y1, b.x2, b.y2)) return 0;
	const cx1 = Math.max(b.x1, Math.min(s.x1, b.x2));
	const cy1 = Math.max(b.y1, Math.min(s.y1, b.y2));
	const d1 = Math.hypot(s.x1 - cx1, s.y1 - cy1);
	const cx2 = Math.max(b.x1, Math.min(s.x2, b.x2));
	const cy2 = Math.max(b.y1, Math.min(s.y2, b.y2));
	const d2 = Math.hypot(s.x2 - cx2, s.y2 - cy2);
	return Math.min(
		d1,
		d2,
		ptToSegDist(b.x1, b.y1, s.x1, s.y1, s.x2, s.y2),
		ptToSegDist(b.x2, b.y1, s.x1, s.y1, s.x2, s.y2),
		ptToSegDist(b.x1, b.y2, s.x1, s.y1, s.x2, s.y2),
		ptToSegDist(b.x2, b.y2, s.x1, s.y1, s.x2, s.y2),
	);
}

export function rectsOverlap(a: Rect2D, b: Rect2D, pad = 3): boolean {
	return !(a.x2 + pad < b.x1 || a.x1 - pad > b.x2 || a.y2 + pad < b.y1 || a.y1 - pad > b.y2);
}

/**
 * Computes the strict Pareto frontier over ONLY the provided plotted points.
 * - `cost` mode: minimizes cost while maximizing score.
 * - `speed` mode: maximizes speed while maximizing score (ordered left-to-right by speed ascending for drawing).
 */
export function computeParetoFrontier<T extends { score: number; cost: number; speed: number }>(
	points: readonly T[],
	mode: ChartMode,
): T[] {
	const sorted = [...points];
	const frontier: T[] = [];
	if (mode === "cost") {
		sorted.sort((a, b) => a.cost - b.cost || b.score - a.score);
		let best = -Infinity;
		for (const pt of sorted) {
			if (pt.score > best) {
				best = pt.score;
				frontier.push(pt);
			}
		}
		return frontier;
	}
	sorted.sort((a, b) => b.speed - a.speed || b.score - a.score);
	let best = -Infinity;
	for (const pt of sorted) {
		if (pt.score > best) {
			best = pt.score;
			frontier.push(pt);
		}
	}
	frontier.reverse();
	return frontier;
}

/**
 * Multi-ring Liang-Barsky collision-aware label placer avoiding curves, scatter dots, plot bounds, and sibling labels.
 */
export function placeLabels(
	requests: readonly LabelRequest[],
	allSegments: readonly Segment2D[],
	allDots: readonly Point2D[],
	bounds: { minX: number; maxX: number; minY: number; maxY: number },
): PlacedLabel[] {
	const sorted = [...requests].sort((a, b) => a.priority - b.priority);
	const placedBoxes: Rect2D[] = [];
	const results: PlacedLabel[] = [];

	for (const req of sorted) {
		const tw = req.text.length * 5.8 + 4;
		const th = 12;
		let best: {
			pen: number;
			box: Rect2D;
			tx: number;
			ty: number;
			textAnchor: "start" | "middle" | "end";
			anc: LabelAnchor;
			ringDist: number;
		} | null = null;

		for (const anc of req.anchors) {
			for (const ring of LABEL_RINGS) {
				for (const ang of ANGLES_12) {
					const cos = Math.cos(ang);
					const sin = Math.sin(ang);
					const px = anc.x + cos * ring.dist;
					const py = anc.y + sin * ring.dist;

					let x1: number;
					let textAnchor: "start" | "middle" | "end";
					let tx: number;
					if (cos > 0.35) {
						x1 = px;
						textAnchor = "start";
						tx = x1 + 2;
					} else if (cos < -0.35) {
						x1 = px - tw;
						textAnchor = "end";
						tx = x1 + tw - 2;
					} else {
						x1 = px - tw / 2;
						textAnchor = "middle";
						tx = x1 + tw / 2;
					}
					const y1 = sin > 0.35 ? py - 2 : sin < -0.35 ? py - th + 2 : py - th / 2;
					const box: Rect2D = { x1, y1, x2: x1 + tw, y2: y1 + th };

					let pen = anc.pref + ring.cost;
					if (box.x1 < bounds.minX) pen += 20_000 + (bounds.minX - box.x1) * 50;
					if (box.x2 > bounds.maxX) pen += 20_000 + (box.x2 - bounds.maxX) * 50;
					if (box.y1 < bounds.minY) pen += 20_000 + (bounds.minY - box.y1) * 50;
					if (box.y2 > bounds.maxY) pen += 20_000 + (box.y2 - bounds.maxY) * 50;

					for (const pb of placedBoxes) {
						if (rectsOverlap(box, pb, 3.5)) pen += 12_000;
					}

					const inf: Rect2D = { x1: box.x1 - 3, y1: box.y1 - 2.5, x2: box.x2 + 3, y2: box.y2 + 2.5 };
					let minSegDist = 999;
					for (const s of allSegments) {
						if (segIntersectsRect(s.x1, s.y1, s.x2, s.y2, inf.x1, inf.y1, inf.x2, inf.y2)) {
							pen += 3_200;
							minSegDist = 0;
						} else {
							const d = rectToSegDist(box, s);
							if (d < minSegDist) minSegDist = d;
						}
					}
					if (minSegDist > 0 && minSegDist < 12) {
						pen += (12 - minSegDist) * 32;
					}

					for (const dt of allDots) {
						const cx = Math.max(box.x1, Math.min(dt.x, box.x2));
						const cy = Math.max(box.y1, Math.min(dt.y, box.y2));
						const dd = Math.hypot(dt.x - cx, dt.y - cy);
						if (dd < 9.2) pen += 2_200;
						else if (dd < 15) pen += (15 - dd) * 24;
					}

					if (!best || pen < best.pen) {
						best = { pen, box, tx, ty: y1 + th - 2.5, textAnchor, anc, ringDist: ring.dist };
					}
				}
			}
		}

		if (best) {
			placedBoxes.push(best.box);
			let leader: Segment2D | undefined;
			if (best.ringDist > 16) {
				const nearX = Math.max(best.box.x1, Math.min(best.anc.x, best.box.x2));
				const nearY = Math.max(best.box.y1, Math.min(best.anc.y, best.box.y2));
				const dx = nearX - best.anc.x;
				const dy = nearY - best.anc.y;
				const d = Math.hypot(dx, dy) || 1;
				if (d > 8) {
					leader = {
						x1: best.anc.x + (dx / d) * 5.2,
						y1: best.anc.y + (dy / d) * 5.2,
						x2: nearX - (dx / d) * 2,
						y2: nearY - (dy / d) * 2,
					};
				}
			}
			results.push({
				id: req.id,
				text: req.text,
				color: req.color,
				opacity: req.opacity,
				weight: req.weight,
				box: best.box,
				tx: best.tx,
				ty: best.ty,
				textAnchor: best.textAnchor,
				...(leader ? { leader } : {}),
			});
		}
	}

	return results;
}

/** Chooses the emptiest chart corner so the frosted tooltip never blocks the hovered point, crosshair, or data. */
export function chooseTooltipCorner(
	px: number,
	py: number,
	width: number,
	height: number,
	padL: number,
	padR: number,
	padT: number,
	padB: number,
	chartMode: ChartMode,
	allDots: readonly Point2D[],
	allSegments: readonly Segment2D[],
): { left: number; top: number } {
	const tipW = 212;
	const tipH = 122;
	const corners = [
		{ x: width - padR - 6 - tipW, y: height - padB - 6 - tipH, bias: chartMode === "cost" ? 0 : 8 },
		{ x: padL + 6, y: padT + 4, bias: chartMode === "cost" ? 10 : 14 },
		{ x: padL + 6, y: height - padB - 6 - tipH, bias: chartMode === "cost" ? 18 : 0 },
		{ x: width - padR - 6 - tipW, y: padT + 4, bias: 24 },
	];
	let bestCorner = corners[0]!;
	let bestScore = Infinity;
	for (const c of corners) {
		const box: Rect2D = { x1: c.x, y1: c.y, x2: c.x + tipW, y2: c.y + tipH };
		let sc = c.bias;
		if (px >= box.x1 - 14 && px <= box.x2 + 14 && py >= box.y1 - 14 && py <= box.y2 + 14) sc += 10_000;
		if (py >= box.y1 && py <= box.y2) sc += 220;
		if (px >= box.x1 && px <= box.x2) sc += 220;
		for (const dt of allDots) {
			if (dt.x >= box.x1 - 4 && dt.x <= box.x2 + 4 && dt.y >= box.y1 - 4 && dt.y <= box.y2 + 4) sc += 260;
		}
		for (const s of allSegments) {
			if (segIntersectsRect(s.x1, s.y1, s.x2, s.y2, box.x1, box.y1, box.x2, box.y2)) sc += 95;
		}
		if (sc < bestScore) {
			bestScore = sc;
			bestCorner = c;
		}
	}
	return { left: Math.max(0, bestCorner.x), top: Math.max(0, bestCorner.y) };
}

export function ModelCatalogChart({
	model,
	tier,
	comparedModels,
	chartMode,
	showPareto,
	equipped,
	equippedModel,
	onSelectPoint,
}: ModelCatalogChartProps) {
	const wrapRef = useRef<HTMLDivElement>(null);
	const [dims, setDims] = useState<{ width: number; height: number }>({ width: 484, height: 328 });
	const hoverScopeKey = `${model.familyId}:${tier}:${chartMode}:${showPareto}:${comparedModels.map((m) => m.familyId).join(",")}`;
	const [hoveredState, setHoveredState] = useState<{ scope: string; key: string } | null>(null);
	const hoveredKey = hoveredState?.scope === hoverScopeKey ? hoveredState.key : null;
	const setHoveredKey = (next: string | null | ((cur: string | null) => string | null)) => {
		setHoveredState((prev) => {
			const current = prev?.scope === hoverScopeKey ? prev.key : null;
			const resolved = typeof next === "function" ? next(current) : next;
			return resolved ? { scope: hoverScopeKey, key: resolved } : null;
		});
	};

	useEffect(() => {
		const el = wrapRef.current;
		if (!el) return;
		const measure = () => {
			const rect = el.getBoundingClientRect();
			if (rect.width >= 100 && rect.height >= 100) {
				const w = Math.max(320, Math.round(rect.width));
				const h = Math.max(328, Math.round(rect.height));
				setDims((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
			}
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => {
			const cr = entries[0]?.contentRect;
			if (!cr || cr.width < 100 || cr.height < 100) return;
			const w = Math.max(320, Math.round(cr.width));
			const h = Math.max(328, Math.round(cr.height));
			setDims((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const W = dims.width;
	const H = dims.height;
	const padL = 24;
	const padR = 4;
	const padT = 12;
	const padB = 20;
	const plotW = W - padL - padR;
	const plotH = H - padT - padB;

	const layout = useMemo(() => {
		const peers = comparedModels.filter((peer) => peer.familyId !== model.familyId);
		const isComparing = peers.length > 0;
		const paretoActive = showPareto && isComparing;
		const activeTier: ServiceTier = model.tiers.includes(tier) ? tier : "standard";

		const plottedSeries: Array<{ model: ModelCatalogEntry; tier: ServiceTier; isPrimary: boolean }> = [
			{ model, tier: activeTier, isPrimary: true },
			...peers.map((peer) => ({ model: peer, tier: "standard" as ServiceTier, isPrimary: false })),
		];

		const rawStats: Array<{ score: number; cost: number; speed: number }> = [];
		for (const series of plottedSeries) {
			CHART_EFFORTS.forEach((ef, idx) => {
				const pm = modelMetrics(series.model, series.tier, ef);
				rawStats.push({
					score: pm.score,
					cost: pm.taskCost,
					speed: Math.max(10, pm.tps - idx * 4.5),
				});
			});
		}

		// Dynamic Y-Axis (Score) with crisp round step & breathing room
		const rawMinY = Math.min(...rawStats.map((p) => p.score));
		const rawMaxY = Math.max(...rawStats.map((p) => p.score));
		const ySpanRaw = Math.max(10, rawMaxY - rawMinY);
		const yStep = ySpanRaw <= 22 ? 5 : 10;
		const minY = Math.floor((rawMinY - Math.max(2, ySpanRaw * 0.14)) / yStep) * yStep;
		const maxY = Math.ceil((rawMaxY + Math.max(2, ySpanRaw * 0.14)) / yStep) * yStep;
		const yOf = (score: number) => padT + (1 - (score - minY) / Math.max(1, maxY - minY)) * plotH;

		const yTicks: number[] = [];
		for (let v = minY; v <= maxY; v += yStep) {
			yTicks.push(v);
		}

		let xOfPoint: (m: ModelCatalogEntry, t: ServiceTier, idx: number) => number;
		const xTicks: Array<{ x: number; label: string }> = [];

		if (chartMode === "cost") {
			const rawMinC = Math.max(0.005, Math.min(...rawStats.map((p) => p.cost)));
			const rawMaxC = Math.max(rawMinC * 1.6, Math.max(...rawStats.map((p) => p.cost)));
			let minLog = Math.log10(rawMinC);
			let maxLog = Math.log10(rawMaxC);
			const logSpan = Math.max(0.55, maxLog - minLog);
			const logPad = Math.max(0.11, logSpan * 0.14);
			minLog -= logPad;
			maxLog += logPad;

			xOfPoint = (m, t, idx) => {
				const pm = modelMetrics(m, t, CHART_EFFORTS[idx]!);
				const clamped = Math.max(10 ** minLog, Math.min(10 ** maxLog, pm.taskCost));
				return padL + ((Math.log10(clamped) - minLog) / (maxLog - minLog)) * plotW;
			};

			const candTicks = COST_LADDER.filter((val) => Math.log10(val) >= minLog + 0.03 && Math.log10(val) <= maxLog - 0.03)
				.map((val) => ({
					x: padL + ((Math.log10(val) - minLog) / (maxLog - minLog)) * plotW,
					label: fmtCost(val),
				}))
				.filter((tk) => tk.x >= padL + 16 && tk.x <= W - padR - 18);

			for (const tk of candTicks) {
				if (xTicks.length === 0 || tk.x - xTicks[xTicks.length - 1]!.x >= 60) {
					xTicks.push(tk);
				}
			}
		} else {
			const rawMinS = Math.min(...rawStats.map((p) => p.speed));
			const rawMaxS = Math.max(...rawStats.map((p) => p.speed));
			const spdSpanRaw = Math.max(24, rawMaxS - rawMinS);
			const spdPad = Math.max(6, spdSpanRaw * 0.16);
			const targetStep = (spdSpanRaw + spdPad * 2) / 5;
			const spdStep = SPEED_STEPS.find((s) => s >= targetStep) ?? 50;
			const minSpd = Math.max(0, Math.floor((rawMinS - spdPad) / spdStep) * spdStep);
			const maxSpd = Math.ceil((rawMaxS + spdPad) / spdStep) * spdStep;

			xOfPoint = (m, t, idx) => {
				const pm = modelMetrics(m, t, CHART_EFFORTS[idx]!);
				const effSpeed = Math.max(minSpd, Math.min(maxSpd, pm.tps - idx * 4.5));
				return padL + ((effSpeed - minSpd) / Math.max(1, maxSpd - minSpd)) * plotW;
			};

			for (let v = minSpd; v <= maxSpd; v += spdStep) {
				const x = padL + ((v - minSpd) / Math.max(1, maxSpd - minSpd)) * plotW;
				if (x < padL + 22 || x > W - padR - 26) continue;
				if (xTicks.length === 0 || x - xTicks[xTicks.length - 1]!.x >= 68) {
					xTicks.push({ x, label: `${v} tok/s` });
				}
			}
		}

		const seriesData = plottedSeries.map((series) => {
			const color = makerColorVar(series.model.maker);
			const points: PlottedPoint[] = CHART_EFFORTS.map((ef, idx) => {
				const pm = modelMetrics(series.model, series.tier, ef);
				return {
					key: `${series.model.familyId}:${series.tier}:${ef}`,
					model: series.model,
					tier: series.tier,
					effort: ef,
					effortIndex: idx,
					x: xOfPoint(series.model, series.tier, idx),
					y: yOf(pm.score),
					score: pm.score,
					cost: pm.taskCost,
					speed: Math.max(10, pm.tps - idx * 4.5),
					isEquipped:
						series.model.familyId === equipped.familyId && series.tier === equipped.tier && ef === equipped.effort,
				};
			});
			return { ...series, color, points };
		});

		const allPlottedPoints = seriesData.flatMap((s) => s.points);
		const frontierPts = paretoActive ? computeParetoFrontier(allPlottedPoints, chartMode) : [];
		const frontierKeys = new Set(frontierPts.map((pt) => pt.key));
		const frontierModels = new Set(frontierPts.map((pt) => pt.model.familyId));

		const allSegments: Segment2D[] = [];
		const allDots: Point2D[] = [];
		for (const s of seriesData) {
			for (let i = 0; i < s.points.length - 1; i++) {
				allSegments.push({ x1: s.points[i]!.x, y1: s.points[i]!.y, x2: s.points[i + 1]!.x, y2: s.points[i + 1]!.y });
			}
			for (const p of s.points) {
				allDots.push({ x: p.x, y: p.y });
			}
		}
		if (paretoActive && frontierPts.length >= 2) {
			for (let i = 0; i < frontierPts.length - 1; i++) {
				allSegments.push({
					x1: frontierPts[i]!.x,
					y1: frontierPts[i]!.y,
					x2: frontierPts[i + 1]!.x,
					y2: frontierPts[i + 1]!.y,
				});
			}
		}

		const labelRequests: LabelRequest[] = [];
		if (!isComparing) {
			const primarySeries = seriesData[0]!;
			for (const pt of primarySeries.points) {
				labelRequests.push({
					id: `ef:${pt.key}`,
					text: EFFORT_LABELS[pt.effort],
					color: pt.isEquipped ? "var(--color-ink)" : "var(--color-muted)",
					opacity: 1,
					weight: pt.isEquipped ? 600 : 500,
					priority: pt.isEquipped ? 0 : 1,
					anchors: [{ x: pt.x, y: pt.y, pref: 0 }],
				});
			}
		} else {
			for (const s of seriesData) {
				const onF = frontierModels.has(s.model.familyId);
				const pts = s.points;
				labelRequests.push({
					id: `model:${s.model.familyId}`,
					text: s.model.short,
					color: s.color,
					opacity: paretoActive ? (onF ? 1 : 0.24) : 0.95,
					weight: paretoActive ? (onF ? 600 : 400) : s.isPrimary ? 600 : 500,
					priority: s.isPrimary ? 0 : paretoActive && onF ? 1 : 2,
					anchors: [
						{ x: pts[pts.length - 1]!.x, y: pts[pts.length - 1]!.y, pref: 0 },
						{ x: pts[0]!.x, y: pts[0]!.y, pref: 16 },
						{ x: pts[2]!.x, y: pts[2]!.y, pref: 32 },
					],
				});
			}
		}

		const placedLabels = placeLabels(labelRequests, allSegments, allDots, {
			minX: padL + 3,
			maxX: W - padR - 3,
			minY: padT + 1,
			maxY: H - padB - 4,
		});

		const pointByKey = new Map<string, PlottedPoint>();
		for (const pt of allPlottedPoints) {
			pointByKey.set(pt.key, pt);
		}

		return {
			isComparing,
			paretoActive,
			yTicks,
			xTicks,
			yOf,
			seriesData,
			frontierPts,
			frontierKeys,
			allSegments,
			allDots,
			placedLabels,
			pointByKey,
		};
	}, [W, H, plotW, plotH, model, tier, comparedModels, chartMode, showPareto, equipped]);

	const hoveredPt = hoveredKey ? layout.pointByKey.get(hoveredKey) : undefined;
	const hoveredMetrics = hoveredPt ? modelMetrics(hoveredPt.model, hoveredPt.tier, hoveredPt.effort) : undefined;
	const hoveredColor = hoveredPt ? makerColorVar(hoveredPt.model.maker) : "var(--color-ink)";

	const eqModel = equippedModel ?? model;
	const eqMetrics = modelMetrics(eqModel, equipped.tier, equipped.effort);

	const tooltipPos = useMemo(() => {
		if (!hoveredPt) return null;
		return chooseTooltipCorner(
			hoveredPt.x,
			hoveredPt.y,
			W,
			H,
			padL,
			padR,
			padT,
			padB,
			chartMode,
			layout.allDots,
			layout.allSegments,
		);
	}, [hoveredPt, W, H, chartMode, layout.allDots, layout.allSegments]);

	const xAxisVal =
		hoveredPt && hoveredMetrics
			? chartMode === "cost"
				? fmtCost(hoveredMetrics.taskCost)
				: `${Math.round(hoveredPt.speed)} tok/s`
			: "";
	const xPillW = Math.max(38, xAxisVal.length * 6.2 + 10);
	const xPillX = hoveredPt ? Math.max(padL, Math.min(W - padR - xPillW, hoveredPt.x - xPillW / 2)) : padL;

	const peerSeries = layout.seriesData.filter((s) => !s.isPrimary);
	const primarySeries = layout.seriesData[0]!;

	const isSameAsEquipped =
		hoveredPt !== undefined &&
		hoveredPt.model.familyId === equipped.familyId &&
		hoveredPt.tier === equipped.tier &&
		hoveredPt.effort === equipped.effort;

	const dScore = hoveredMetrics ? hoveredMetrics.score - eqMetrics.score : 0;
	const dCostPct =
		hoveredMetrics && eqMetrics.taskCost > 0
			? Math.round(((hoveredMetrics.taskCost - eqMetrics.taskCost) / eqMetrics.taskCost) * 100)
			: 0;
	const dTps = hoveredMetrics ? hoveredMetrics.tps - eqMetrics.tps : 0;

	return (
		<div ref={wrapRef} className="relative min-h-[320px] flex-1" data-model-chart-wrap="">
			<svg
				viewBox={`0 0 ${W} ${H}`}
				className="hud-fig-svg block size-full overflow-visible select-none"
				role="img"
				aria-label={chartMode === "cost" ? "Model Intelligence Score versus Cost per Task" : "Model Intelligence Score versus Output Speed"}
				data-model-chart-svg=""
				data-chart-mode={chartMode}
				data-pareto-active={layout.paretoActive ? "true" : "false"}
			>
				{/* Horizontal grid lines & Y ticks */}
				{layout.yTicks.map((val) => {
					const y = layout.yOf(val);
					return (
						<g key={`y-${val}`}>
							<line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--color-line)" strokeDasharray="2 3" />
							<text x={padL - 7} y={y + 3.5} textAnchor="end" fill="var(--color-subtle)" fontSize={11} fontWeight={500}>
								{val}
							</text>
						</g>
					);
				})}

				{/* X-axis & dynamic ticks */}
				<line x1={padL} y1={H - padB} x2={W - padR} y2={H - padB} stroke="var(--color-line-strong)" />
				{layout.xTicks.map((tk) => (
					<g key={`x-${tk.label}`}>
						<line x1={tk.x} y1={H - padB} x2={tk.x} y2={H - padB + 3.5} stroke="var(--color-line-strong)" />
						<text x={tk.x} y={H - 3} textAnchor="middle" fill="var(--color-subtle)" fontSize={11} fontWeight={500}>
							{tk.label}
						</text>
					</g>
				))}

				{/* Peer curves */}
				{peerSeries.map((s) => (
					<polyline
						key={`curve-${s.model.familyId}`}
						points={s.points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
						fill="none"
						stroke={s.color}
						strokeOpacity={layout.paretoActive ? 0.16 : 0.85}
						strokeWidth={layout.paretoActive ? 1.45 : 2.25}
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				))}

				{/* Primary inspected model curve */}
				<polyline
					points={primarySeries.points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
					fill="none"
					stroke={primarySeries.color}
					strokeOpacity={layout.paretoActive ? 0.2 : 1}
					strokeWidth={layout.paretoActive ? 1.75 : 3.0}
					strokeLinecap="round"
					strokeLinejoin="round"
				/>

				{/* Non-frontier / normal dots layer */}
				{[...peerSeries, primarySeries].map((s) =>
					s.points.map((p) => {
						const onFrontier = layout.frontierKeys.has(p.key);
						if (layout.paretoActive && onFrontier) return null;
						return (
							<g
								key={`dot-${p.key}`}
								className="cursor-pointer"
								opacity={layout.paretoActive ? 0.2 : 1}
								data-chart-point={`${p.model.familyId}:${p.tier}:${p.effort}`}
								data-on-frontier="false"
								aria-label={`${p.model.short} ${EFFORT_LABELS[p.effort]} (${TIER_META[p.tier].name}) Score ${p.score}`}
								onMouseEnter={() => setHoveredKey(p.key)}
								onMouseLeave={() => setHoveredKey((cur) => (cur === p.key ? null : cur))}
								onClick={() => onSelectPoint(p.model, p.tier, p.effort)}
							>
								<circle cx={p.x} cy={p.y} r={s.isPrimary ? 12.5 : 11.5} fill="transparent" />
								{p.isEquipped && (
									<>
										<circle cx={p.x} cy={p.y} r={s.isPrimary ? 10.2 : 9.6} fill={s.color} opacity={0.16} />
										<circle
											cx={p.x}
											cy={p.y}
											r={s.isPrimary ? 10.2 : 9.6}
											fill="none"
											stroke={s.color}
											strokeOpacity={s.isPrimary ? 0.52 : 0.5}
											strokeWidth={s.isPrimary ? 1.4 : 1.35}
										/>
									</>
								)}
								<circle
									cx={p.x}
									cy={p.y}
									r={layout.paretoActive ? (s.isPrimary ? 3.5 : 3.3) : s.isPrimary ? 5.6 : 4.9}
									fill={s.color}
									stroke="var(--color-hud-float, var(--color-float))"
									strokeWidth={s.isPrimary ? 1.65 : 1.5}
								/>
							</g>
						);
					}),
				)}

				{/* Highlighted Pareto Frontier dashed curve (only when Pareto active & >=2 frontier pts) */}
				{layout.paretoActive && layout.frontierPts.length >= 2 && (
					<g pointerEvents="none" data-pareto-frontier-line="">
						<polyline
							points={layout.frontierPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
							fill="none"
							stroke="var(--color-ink)"
							strokeOpacity={0.12}
							strokeWidth={8.5}
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
						<polyline
							points={layout.frontierPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
							fill="none"
							stroke="var(--color-ink)"
							strokeOpacity={0.86}
							strokeWidth={2.2}
							strokeDasharray="5 3.5"
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
					</g>
				)}

				{/* Frontier dots cleanly on top when Pareto is active */}
				{layout.paretoActive &&
					[...peerSeries, primarySeries].map((s) =>
						s.points.map((p) => {
							if (!layout.frontierKeys.has(p.key)) return null;
							return (
								<g
									key={`fdot-${p.key}`}
									className="cursor-pointer"
									data-chart-point={`${p.model.familyId}:${p.tier}:${p.effort}`}
									data-on-frontier="true"
									aria-label={`${p.model.short} ${EFFORT_LABELS[p.effort]} (${TIER_META[p.tier].name}) Score ${p.score} Pareto optimal`}
									onMouseEnter={() => setHoveredKey(p.key)}
									onMouseLeave={() => setHoveredKey((cur) => (cur === p.key ? null : cur))}
									onClick={() => onSelectPoint(p.model, p.tier, p.effort)}
								>
									<circle cx={p.x} cy={p.y} r={s.isPrimary ? 12.5 : 12} fill="transparent" />
									<circle cx={p.x} cy={p.y} r={s.isPrimary ? 9.6 : 9.4} fill={s.color} opacity={s.isPrimary ? 0.24 : 0.22} />
									{p.isEquipped && (
										<circle
											cx={p.x}
											cy={p.y}
											r={s.isPrimary ? 10.8 : 10.4}
											fill="none"
											stroke={s.color}
											strokeOpacity={0.6}
											strokeWidth={1.4}
										/>
									)}
									<circle
										cx={p.x}
										cy={p.y}
										r={s.isPrimary ? 6.2 : 6.0}
										fill={s.color}
										stroke="var(--color-hud-float, var(--color-float))"
										strokeWidth={1.8}
									/>
								</g>
							);
						}),
					)}

				{/* Collision-free labels + subtle leader ticks */}
				<g pointerEvents="none" data-chart-labels="">
					{layout.placedLabels.map((lbl) => (
						<g key={lbl.id}>
							{lbl.leader && (
								<line
									x1={lbl.leader.x1}
									y1={lbl.leader.y1}
									x2={lbl.leader.x2}
									y2={lbl.leader.y2}
									stroke={lbl.color}
									strokeOpacity={lbl.opacity * 0.45}
									strokeWidth={0.9}
								/>
							)}
							<text
								x={lbl.tx}
								y={lbl.ty}
								textAnchor={lbl.textAnchor}
								fill={lbl.color}
								opacity={lbl.opacity}
								fontSize={11}
								fontWeight={lbl.weight}
								paintOrder="stroke"
								stroke="var(--color-hud-float, var(--color-float))"
								strokeWidth={3.2}
								strokeLinejoin="round"
							>
								{lbl.text}
							</text>
						</g>
					))}
				</g>

				{/* Full-span dynamic hover crosshair + axis value pills */}
				{hoveredPt && hoveredMetrics && (
					<g pointerEvents="none" data-chart-crosshair="">
						<line
							x1={padL}
							y1={hoveredPt.y}
							x2={W - padR}
							y2={hoveredPt.y}
							stroke={hoveredColor}
							strokeOpacity={0.6}
							strokeWidth={1.3}
							strokeDasharray="3.5 3"
						/>
						<line
							x1={hoveredPt.x}
							y1={padT}
							x2={hoveredPt.x}
							y2={H - padB}
							stroke={hoveredColor}
							strokeOpacity={0.6}
							strokeWidth={1.3}
							strokeDasharray="3.5 3"
						/>
						<g>
							<rect
								x={0}
								y={hoveredPt.y - 8}
								width={padL - 3}
								height={16}
								rx={3}
								fill="var(--color-raised)"
								stroke={hoveredColor}
								strokeOpacity={0.65}
								strokeWidth={1}
							/>
							<text x={(padL - 3) / 2} y={hoveredPt.y + 3.5} textAnchor="middle" fill="var(--color-ink)" fontSize={11} fontWeight={600}>
								{hoveredMetrics.score}
							</text>
						</g>
						<g>
							<rect
								x={xPillX}
								y={H - padB + 3}
								width={xPillW}
								height={16}
								rx={4}
								fill="var(--color-raised)"
								stroke={hoveredColor}
								strokeOpacity={0.55}
								strokeWidth={1}
							/>
							<text
								x={xPillX + xPillW / 2}
								y={H - padB + 14.5}
								textAnchor="middle"
								fill="var(--color-ink)"
								fontSize={11}
								fontWeight={600}
							>
								{xAxisVal}
							</text>
						</g>
						<circle cx={hoveredPt.x} cy={hoveredPt.y} r={11.5} fill={hoveredColor} opacity={0.22} />
						<circle cx={hoveredPt.x} cy={hoveredPt.y} r={6.2} fill={hoveredColor} stroke="var(--color-hud-float, var(--color-float))" strokeWidth={1.8} />
					</g>
				)}
			</svg>

			{/* Frosted translucent glass tooltip auto-docked to the emptiest chart corner */}
			{hoveredPt && hoveredMetrics && tooltipPos && (
				<div
					data-chart-tooltip=""
					className="surface-popover pointer-events-none absolute z-30 w-[220px] overflow-hidden rounded-[12px] border border-menu-line text-[11px] text-ink shadow-[var(--shadow-popover,var(--shadow-float))] transition-[left,top] duration-100 ease-out"
					style={{
						left: `${tooltipPos.left.toFixed(1)}px`,
						top: `${tooltipPos.top.toFixed(1)}px`,
						background: "var(--color-tip-glass)",
						backdropFilter: "blur(10px)",
						WebkitBackdropFilter: "blur(10px)",
					}}
				>
					<div>
						<div
							className="flex items-center justify-between gap-2 border-b border-line px-2.5 py-2"
							style={{ background: "var(--color-tip-head)" }}
						>
							<div className="flex min-w-0 items-center gap-1.5">
								<MakerLogo maker={hoveredPt.model.maker} size={13} />
								<span className="hud-model-title truncate text-[12px] font-semibold text-ink">{hoveredPt.model.short}</span>
							</div>
							<div className="flex shrink-0 items-center gap-1">
								{!isSameAsEquipped && dScore !== 0 && (
									<span className="text-[11px] font-medium tnum" style={{ color: dScore > 0 ? "var(--color-green)" : "var(--color-red)" }}>
										{dScore > 0 ? "+" : ""}
										{dScore}
									</span>
								)}
								<span
									className="inline-flex h-[20px] min-w-[26px] items-center justify-center rounded-[4px] bg-soft px-1.5 text-[12px] leading-none font-semibold tnum"
									style={{ color: hoveredColor }}
								>
									{hoveredMetrics.score}
								</span>
							</div>
						</div>

						<div className="flex items-center gap-1.5 px-2.5 pt-2">
							<span className="rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] font-medium text-muted">
								{EFFORT_LABELS[hoveredPt.effort]}
							</span>
							<span
								className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium"
								style={{
									background:
										hoveredMetrics.tier === "fast"
											? "var(--color-yellow-soft)"
											: hoveredMetrics.tier === "flex"
												? "var(--color-green-soft)"
												: "var(--color-soft)",
									color:
										hoveredMetrics.tier === "fast"
											? "var(--color-yellow)"
											: hoveredMetrics.tier === "flex"
												? "var(--color-green)"
												: "var(--color-subtle)",
								}}
							>
								<ServiceTierIcon tier={hoveredMetrics.tier} size={10} />
								<span>{TIER_META[hoveredMetrics.tier].name}</span>
							</span>
						</div>

						<div className="grid grid-cols-2 gap-x-2.5 gap-y-1.5 px-2.5 py-2 text-[11px]">
							<div>
								<div className="text-[11px] text-subtle">Cost / Task</div>
								<div className="flex items-baseline gap-1 tnum">
									<span className="text-[12px] font-semibold text-ink">{fmtCost(hoveredMetrics.taskCost)}</span>
									{!isSameAsEquipped && dCostPct !== 0 && (
										<span className="text-[11px]" style={{ color: dCostPct < 0 ? "var(--color-green)" : "var(--color-red)" }}>
											{dCostPct > 0 ? "+" : ""}
											{dCostPct}%
										</span>
									)}
								</div>
							</div>
							<div>
								<div className="text-[11px] text-subtle">Speed</div>
								<div className="flex items-baseline gap-1 tnum">
									<span className="text-[12px] font-semibold text-ink">{hoveredMetrics.tps} tok/s</span>
									{!isSameAsEquipped && dTps !== 0 && (
										<span className="text-[11px]" style={{ color: dTps > 0 ? "var(--color-green)" : "var(--color-red)" }}>
											{dTps > 0 ? "+" : ""}
											{dTps}
										</span>
									)}
								</div>
							</div>
							<div>
								<div className="text-[11px] text-subtle">Duration / TTFT</div>
								<div className="text-[11px] text-muted tnum">
									{fmtSec(hoveredMetrics.taskSec)} / {hoveredMetrics.ttft.toFixed(2)}s
								</div>
							</div>
							<div>
								<div className="text-[11px] text-subtle">Thinking</div>
								<div className="text-[11px] text-muted tnum">{hoveredPt.model.thinkTokByEffort[hoveredPt.effort]}</div>
							</div>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
