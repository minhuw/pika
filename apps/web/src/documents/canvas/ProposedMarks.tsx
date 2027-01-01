import type { Box } from "@pika/docs-canvas";
import type { Proposal } from "@pika/documents";
import { type RefObject, useLayoutEffect } from "react";
import type { ChangeMark } from "../mode";

export function proposalMarks(
	groups: readonly Proposal[],
	active: string | null,
	highlight?: string,
	hovered?: string | null,
): ChangeMark[] {
	const marks: ChangeMark[] = [];
	for (const group of groups)
		for (const edit of group.edits)
			for (const part of edit.parts ?? []) {
				if (!part.anchor || (part.why && !part.anchor.kind.startsWith("table."))) continue;
				const common = {
					part,
					id: edit.id,
					author: group.author,
					active: highlight ? part.key === highlight : (edit.id === active || edit.id === hovered) && edit.parts?.length === 1,
				};
				if (part.elements?.length) {
					for (const el of part.elements)
						marks.push({
							...common,
							proposed: el.kind,
							anchor: { ...part.anchor, kind: "element", data: { ...(part.anchor.data as object), el: el.id } },
						});
				} else marks.push({ ...common, proposed: part.kind, anchor: part.anchor });
			}
	return marks;
}

/** The marks stay in CSS pixels, independent of the canvas zoom. The
 * underlying scene is never changed in an export or in a thumbnail. */
export function ProposedMarks({
	host,
	changes,
	id,
	selected,
	boxes,
	x,
	y,
	k,
}: {
	host: RefObject<HTMLElement | null>;
	changes: readonly ChangeMark[];
	id: string;
	selected: readonly string[];
	// Only lay out a line's label if the line actually has a mark.
	boxes: () => ReadonlyMap<string, Box | { line: () => string }>;
	x: number;
	y: number;
	k: number;
}) {
	const marked = new Map<string, ChangeMark>();
	for (const mark of changes) {
		if (!mark.proposed) continue;
		const data = mark.anchor.data as { slide?: string; page?: string; el?: string };
		if ((data.slide ?? data.page) === id && data.el) marked.set(data.el, mark);
	}
	useLayoutEffect(() => {
		if (!host.current || !marked.size) return;
		// The dashed outline is transparent to pointer input. Put the
		// note id on the actual drawing, leaving selection and drag intact.
		const touched: SVGElement[] = [];
		for (const node of host.current.querySelectorAll<SVGElement>("[data-el]")) {
			const mark = marked.get(node.dataset.el!);
			if (!mark) continue;
			node.dataset.docChange = mark.id;
			if (mark.proposed === "deleted") node.style.opacity = "var(--opacity-outgoing)";
			touched.push(node);
		}
		return () => {
			for (const node of touched) {
				delete node.dataset.docChange;
				if (marked.get(node.dataset.el!)?.proposed === "deleted") node.style.removeProperty("opacity");
			}
		};
	});
	if (!marked.size) return null;
	const positions = boxes();
	const skip = new Set(selected);
	const lines = [];
	const frames = [];
	for (const [key, mark] of marked) {
		const box = positions.get(key);
		if (!box || skip.has(key)) continue;
		if ("line" in box) {
			lines.push(
				<path
					key={key}
					data-proposed-element={key}
					data-proposed-operation={mark.proposed}
					d={box.line()}
					vectorEffect="non-scaling-stroke"
					strokeDasharray="4 3"
					strokeWidth={mark.active ? 3 : 2}
				/>,
			);
		} else {
			frames.push(
				<div
					key={key}
					aria-hidden="true"
					data-proposed-element={key}
					data-proposed-operation={mark.proposed}
					className={"pointer-events-none absolute rounded-xs border-dashed border-yellow-glyph " + (mark.active ? "border-2" : "border")}
					style={{ left: x + box.x * k - 2, top: y + box.y * k - 2, width: box.w * k + 4, height: box.h * k + 4 }}
				/>,
			);
		}
	}
	return (
		<>
			{frames}
			{lines.length > 0 && (
				<svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full fill-none stroke-yellow-glyph">
					<g transform={`translate(${x} ${y}) scale(${k})`}>{lines}</g>
				</svg>
			)}
		</>
	);
}
