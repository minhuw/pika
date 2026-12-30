import { type Box, bounds, type Point, toLocal, unionBounds } from "@pika/docs-canvas";
import {
	courseOf,
	type DiagramElement,
	type DiagramTheme,
	type EdgeElement,
	type EdgeEnd,
	layoutLabel,
	type NodeElement,
	outermost,
	type Page,
	project,
	touchAt,
} from "@pika/docs-diagram";

/** Places on a shape that hold the end of a line. */
export const PORTS: readonly [number, number][] = [
	...[0.25, 0.5, 0.75].flatMap((f): [number, number][] => [
		[f, 0],
		[f, 1],
		[0, f],
		[1, f],
	]),
];

export interface Hit {
	el: DiagramElement;
	/** The label of a line, and not the line itself. */
	label: boolean;
}

const contains = (box: Box, point: Point): boolean =>
	point.x >= box.x && point.y >= box.y && point.x <= box.x + box.w && point.y <= box.y + box.h;
const inNode = (el: NodeElement, point: Point, reach = 0): boolean => {
	const { x, y } = toLocal(point, el);
	return x >= -reach && y >= -reach && x <= el.w + reach && y <= el.h + reach;
};

/** What lies under a point, topmost first. A line counts within `reach`, also below a container that has no lines of its own there. */
export function elementAt(page: Page, theme: DiagramTheme, point: Point, reach: number): Hit | null {
	for (const el of page.elements.toReversed()) {
		if (el.type === "group") continue;
		if (el.type === "edge") {
			const label = layoutLabel(el, theme);
			if (label && contains(label.box, point)) return { el, label: true };
			if (project(courseOf(el), point).distance <= reach) return { el, label: false };
		} else if (!el.container && inNode(el, point)) return { el, label: false };
	}
	const container = page.elements.findLast((el) => el.type === "node" && el.container && inNode(el, point));
	return container ? { el: container, label: false } : null;
}

/** What a line would attach to at a point. In the middle of a container that is nothing: things are put there. */
export function attachAt(page: Page, point: Point, reach: number, moving?: string): EdgeEnd | null {
	for (const el of page.elements.toReversed()) {
		if (el.type !== "node" || el.id === moving || !inNode(el, point, reach)) continue;
		const near = PORTS.map((port) => ({ port, distance: distance(touchAt(el, port), point) })).reduce((a, b) =>
			b.distance < a.distance ? b : a,
		);
		if (near.distance <= reach) return { el: el.id, port: near.port };
		const { x, y } = toLocal(point, el);
		if (el.container && Math.min(x, y, el.w - x, el.h - y) > reach) continue;
		return { el: el.id, port: null };
	}
	return null;
}
const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

/** The outermost group an element is in, or the one below the group the owner went into. */
export function rootOf(page: Page, id: string, inside: string | null): string {
	const byId = new Map(page.elements.map((el) => [el.id, el]));
	let root = id;
	for (let up = byId.get(id)?.parent ?? null; up !== null && up !== inside; up = byId.get(up)?.parent ?? null)
		if (byId.get(up)?.type === "group") root = up;
	return root;
}

/** The shapes that a handle changes: groups by their members, containers as one. */
export function boxesOf(page: Page, ids: readonly string[]): NodeElement[] {
	const out: NodeElement[] = [];
	const add = (id: string): void => {
		const el = page.elements.find((entry) => entry.id === id);
		if (el?.type === "node") out.push(el);
		if (el?.type === "group") for (const child of page.elements) if (child.parent === id) add(child.id);
	};
	for (const id of outermost(page, ids)) add(id);
	return out;
}

/** Where an element is on the page. */
export function boxOf(el: DiagramElement): Box {
	if (el.type === "node") return bounds(el);
	return el.type === "group" ? el : unionBounds(courseOf(el).map((p) => ({ ...p, w: 0, h: 0 })));
}

/** Number of the bends of a line that come before one of its pieces. */
export const bendsBefore = (edge: EdgeElement, segment: number): number => {
	const lengths = edge.points.slice(1).map((q, i) => distance(edge.points[i]!, q));
	const total = lengths.reduce((sum, length) => sum + length, 0);
	const middle = (lengths.slice(0, segment).reduce((sum, length) => sum + length, 0) + lengths[segment]! / 2) / total;
	return edge.bends.filter((bend) => project(edge.points, bend).at < middle).length;
};
