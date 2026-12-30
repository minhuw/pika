/** Two panes with a movable border, or one of them alone. Both stay mounted, so neither loses its scroll position. */
import { type ReactNode, useRef, useState } from "react";
import { cn } from "../../../components/ui";

export type SplitView = "split" | "source" | "preview";

export function Split({ view, source, preview, onMove }: { view: SplitView; source: ReactNode; preview: ReactNode; onMove?: () => void }) {
	const [share, setShare] = useState(0.5);
	const [dragging, setDragging] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const set = (value: number) => {
		setShare(Math.min(0.8, Math.max(0.2, value)));
		onMove?.();
	};
	return (
		<div ref={box} className="flex min-h-0 min-w-0 flex-1" data-split={view}>
			<div
				className={cn("min-h-0 min-w-0 flex-col", view === "preview" ? "hidden" : "flex")}
				style={{ flex: view === "split" ? `${share} 1 0` : "1 1 0" }}
			>
				{source}
			</div>
			{view === "split" && (
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label="Width of source and preview"
					aria-valuenow={Math.round(share * 100)}
					aria-valuemin={20}
					aria-valuemax={80}
					tabIndex={0}
					className="relative z-1 w-px shrink-0 cursor-col-resize bg-line outline-none after:absolute after:inset-y-0 after:-left-1 after:w-2 hover:bg-line-strong focus-visible:bg-blue-glyph"
					onPointerDown={(event) => {
						event.currentTarget.setPointerCapture(event.pointerId);
						setDragging(true);
					}}
					onPointerMove={(event) => {
						const rect = box.current?.getBoundingClientRect();
						if (dragging && rect) set((event.clientX - rect.left) / rect.width);
					}}
					onLostPointerCapture={() => setDragging(false)}
					onKeyDown={(event) => {
						if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
						event.preventDefault();
						set(share + (event.key === "ArrowLeft" ? -0.02 : 0.02));
					}}
				/>
			)}
			{/* While dragging, the preview takes no pointer events: a frame in it would swallow them. */}
			<div
				className={cn("min-h-0 min-w-0 flex-col", view === "source" ? "hidden" : "flex", dragging && "pointer-events-none")}
				style={{ flex: view === "split" ? `${1 - share} 1 0` : "1 1 0" }}
			>
				{preview}
			</div>
		</div>
	);
}

const VIEWS: readonly { id: SplitView; label: string }[] = [
	{ id: "source", label: "Source" },
	{ id: "split", label: "Split" },
	{ id: "preview", label: "Preview" },
];

export { VIEWS };
