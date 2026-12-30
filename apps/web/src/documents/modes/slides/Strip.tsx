import { ChevronDown, Plus } from "lucide-react";
import { type MutableRefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStore as useZustand } from "zustand";
import { uiIcon } from "../../../components/icons";
import { Button } from "../../../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "../../../components/ui/dropdown-menu";
import { tip } from "../../../nodes/chrome/Tooltips";
import { markWords, pictureClass, StripDot, StripFrame, useClosePhoneStrip } from "../../canvas/Strip";
import { TypedAway } from "../../canvas/typedAway";
import { useCanvasClipboard } from "../../canvas/useClipboard";
import type { ModeProps } from "../../mode";
import { returnFocusTo } from "../../returnFocus";
import { Scene } from "./Scene";
import { slideNumbers } from "./slideNumbers";
import { useReorder } from "./useReorder";
import { type SlidesView, viewOf } from "./view";

const MAC = /Mac|iP(hone|ad)/.test(navigator.platform);

/** The slides as pictures, beside the canvas. */
export function Strip({ session, shell }: ModeProps) {
	const view = viewOf(session);
	const slides = useZustand(view.store, (state) => state.deck?.slides);
	const slideId = useZustand(view.store, (state) => state.slideId);
	const focusCurrent = useRef<() => void>(() => {});
	const onAdded = useCallback(() => focusCurrent.current(), []);
	if (!slides) return null;
	const numbers = slideNumbers(slides, shell);
	const place = { at: numbers.get(slideId ?? "") ?? 0, of: numbers.size };
	return (
		<StripFrame
			type="slides"
			label="Slides"
			place={place}
			{...(shell.readOnly ? {} : { foot: <AddSlide view={view} onAdded={onAdded} />, history: view.undo })}
		>
			<SlideList view={view} shell={shell} focusCurrentRef={focusCurrent} />
		</StripFrame>
	);
}

const thumbOf = (list: HTMLElement | null, id: string | null) => list?.querySelector<HTMLElement>(`[data-slide-thumb="${id}"]`);

function SlideList({
	view,
	shell,
	focusCurrentRef,
}: {
	view: SlidesView;
	shell: ModeProps["shell"];
	focusCurrentRef: MutableRefObject<() => void>;
}) {
	const { deck: open, slideId, slides: picked, assets } = useZustand(view.store);
	// The strip shows this list only when there is a deck.
	const deck = open!;
	const list = useRef<HTMLDivElement>(null);
	/** The slide that has the focus, or had it when its picture went away. */
	const focused = useRef<string | null>(null);
	/** The focus goes to the open slide with the next change: after undo that is the one that came back. */
	const follow = useRef(false);
	const prevSlideId = useRef<string | null>(slideId);
	const [focusTick, setFocusTick] = useState(0);
	const [typedAway] = useState(() => new TypedAway());
	focusCurrentRef.current = () => {
		follow.current = true;
		setFocusTick((n) => n + 1);
	};
	useLayoutEffect(() => {
		const active = document.activeElement;
		const inList = active !== null && list.current !== null && list.current.contains(active);
		const slideChanged = slideId !== prevSlideId.current;
		prevSlideId.current = slideId;
		const gone = focused.current !== null && active === document.body && !thumbOf(list.current, focused.current);
		const staleThumb = inList && slideChanged && slideId !== null && (active as HTMLElement).dataset?.slideThumb !== slideId;
		if (!gone && !follow.current && !staleThumb) return;
		const moved = follow.current || staleThumb;
		follow.current = false;
		// Of a deck without slides the list itself, so that undo still has somebody who hears it.
		const thumb = thumbOf(list.current, slideId);
		(thumb ?? list.current)?.focus({ preventScroll: true });
		// The browser keeps the other slides in place when one leaves from above them, which can push it past the edge.
		if (moved) thumb?.scrollIntoView({ block: "nearest" });
	}, [deck, slideId, focusTick]);
	useEffect(() => {
		list.current?.querySelector(`[data-slide-thumb="${slideId}"]`)?.scrollIntoView({ block: "nearest" });
	}, [slideId]);
	const { slides } = deck;
	const numbers = slideNumbers(slides, shell);
	const index = slides.findIndex((slide) => slide.id === slideId);
	const { readOnly } = shell;

	const closePhoneStrip = useClosePhoneStrip();
	const pick = (id: string, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
		typedAway.clear();
		if (event.shiftKey && slideId) {
			const [a, b] = [index, slides.findIndex((slide) => slide.id === id)].sort((x, y) => x - y) as [number, number];
			view.pickSlides(
				slides.slice(a, b + 1).map((slide) => slide.id),
				slideId,
			);
		} else if (MAC ? event.metaKey : event.ctrlKey) {
			const next = picked.includes(id) ? picked.filter((entry) => entry !== id) : [...picked, id];
			if (next.length > 0) view.pickSlides(next, next.includes(slideId!) ? slideId! : next[0]!);
		} else {
			view.pickSlides([id], id);
			closePhoneStrip?.();
		}
	};
	const onKeyDown = (event: React.KeyboardEvent) => {
		if (typedAway.swallows(event, picked)) return;
		const command = MAC ? event.metaKey : event.ctrlKey;
		const { key } = event;
		const go = (to: number) => {
			const next = slides[Math.max(0, Math.min(slides.length - 1, to))];
			if (!next) return;
			view.pickSlides([next.id], next.id);
			requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-slide-thumb="${next.id}"]`)?.focus());
		};
		const run = (): boolean => {
			if (command && key.toLowerCase() === "a")
				return (
					view.pickSlides(
						slides.map((slide) => slide.id),
						slideId!,
					),
					true
				);
			if (event.altKey && (key === "ArrowUp" || key === "ArrowDown") && !readOnly) {
				const chosen = slides.filter((slide) => picked.includes(slide.id));
				const edge = key === "ArrowUp" ? slides.indexOf(chosen[0]!) - 2 : slides.indexOf(chosen.at(-1)!) + 1;
				if (key === "ArrowUp" ? edge < -1 : edge >= slides.length) return true;
				return (view.moveSlides(slides[edge]?.id ?? null), true);
			}
			if (key === "ArrowDown") return (go(index + 1), true);
			if (key === "ArrowUp") return (go(index - 1), true);
			if (key === "Home") return (go(0), true);
			if (key === "End") return (go(slides.length - 1), true);
			if (key === "Enter" || key === "Escape") return (view.open(slideId!), view.focus(), true);
			if (readOnly) return false;
			if (key === "Delete" || key === "Backspace") return (view.deleteSlides(), true);
			if (command && key.toLowerCase() === "d") return (view.duplicateSlides(), true);
			if (command && key.toLowerCase() === "z") {
				follow.current = true;
				if (!(event.shiftKey ? view.undo.redo() : view.undo.undo())) follow.current = false;
				return true;
			}
			return false;
		};
		if (run()) event.preventDefault();
	};
	const { drag, ghost, lineIn, onPointerDown } = useReorder(view, list, readOnly, () => {
		follow.current = true;
	});
	useCanvasClipboard(list, {
		copy(data, cut) {
			if (!view.copy(data)) return false;
			if (!cut || readOnly) return true;
			if (view.get().slidesPicked) {
				follow.current = true;
				view.deleteSlides();
			} else view.deleteSelected();
			return true;
		},
		paste(data) {
			if (readOnly) return false;
			view
				.paste(data)
				.then((pasted) => {
					if (!pasted) return;
					if (!view.get().slidesPicked && view.get().selected.length > 0) view.focus();
				})
				.catch((error: unknown) => shell.notify(`Pasting failed: ${error instanceof Error ? error.message : String(error)}`, "error"));
			return true;
		},
	});
	const carried = slides.filter((slide) => drag?.ids.includes(slide.id));
	const shown = carried.find((slide) => slide.id === drag?.slide) ?? carried[0];
	const drop = shown ? lineIn(slides.map((slide) => slide.id)) : null;
	return (
		<div
			ref={list}
			role="listbox"
			aria-label="Slides"
			aria-multiselectable="true"
			tabIndex={-1}
			onFocus={(event) => {
				focused.current = (event.target as HTMLElement).dataset.slideThumb ?? null;
			}}
			onBlur={(event) => {
				if (event.relatedTarget && !list.current?.contains(event.relatedTarget as Node)) focused.current = null;
			}}
			onPointerDown={onPointerDown}
			onDragStart={(event) => event.preventDefault()}
			onKeyDown={onKeyDown}
			className="min-h-0 flex-1 overflow-y-auto px-0.5 pb-2 outline-none"
		>
			{slides.map((slide, i) => {
				const number = numbers.get(slide.id);
				const words = markWords(shell, "slide", slide.id);
				const proposal = shell.changes.find((c) => c.part && (c.anchor.data as { slide?: string }).slide === slide.id);
				const removed = proposal?.part?.kind === "deleted" && proposal.part.anchor?.kind === "slide";
				return (
					<div
						key={slide.id}
						role="option"
						aria-selected={picked.includes(slide.id)}
						aria-label={[number ? `Slide ${number}` : "Deleted slide", words, removed && "Proposed deletion"].filter(Boolean).join(", ")}
						tabIndex={slide.id === slideId ? 0 : -1}
						onClick={(event) => pick(slide.id, event)}
						onDoubleClick={() => view.focus()}
						className="relative flex gap-1.5 rounded-sm p-1.5 data-review-selected:bg-yellow-soft [contain-intrinsic-size:auto_80px] [content-visibility:auto] focus-visible:-outline-offset-2"
						data-slide-thumb={slide.id}
						data-review-selected={proposal?.active || undefined}
						data-removed-slide={removed || undefined}
						onPointerEnter={() => shell.highlightPlace?.(proposal?.part?.key)}
						onPointerLeave={() => shell.highlightPlace?.()}
					>
						{removed && (
							<span aria-hidden="true" className="pointer-events-none absolute inset-x-2 top-1/2 z-10 h-px -rotate-[24deg] bg-red" />
						)}
						{drop === i && <span className="absolute inset-x-1 -top-px h-0.5 rounded-full bg-ink" />}
						{drop === slides.length && i === slides.length - 1 && (
							<span className="absolute inset-x-1 -bottom-px h-0.5 rounded-full bg-ink" />
						)}
						<span className="flex w-4 shrink-0 flex-col items-end gap-1 text-meta text-subtle tnum">
							{number}
							<StripDot words={words} />
						</span>
						<div
							className={`pointer-events-none min-w-0 flex-1 ${pictureClass({ current: slide.id === slideId, chosen: picked.includes(slide.id) })}`}
							style={{ aspectRatio: `${deck.size.w} / ${deck.size.h}` }}
						>
							<Scene
								deck={deck}
								slide={slide}
								assets={assets}
								scope="thumb"
								label={number ? `Preview of slide ${number}` : "Preview of deleted slide"}
							/>
						</div>
					</div>
				);
			})}
			{shown &&
				createPortal(
					<div ref={ghost} aria-hidden="true" className="pointer-events-none fixed top-0 left-0 z-50 w-24" data-slide-ghost="">
						<div
							className="overflow-hidden rounded-xs border border-line-strong shadow-float"
							style={{ aspectRatio: `${deck.size.w} / ${deck.size.h}` }}
						>
							<Scene deck={deck} slide={shown} assets={assets} scope="ghost" />
						</div>
						{carried.length > 1 && (
							<span className="absolute -top-2 -right-2 flex h-5 min-w-5 items-center justify-center rounded-full bg-ink px-1 text-meta text-page tnum">
								{carried.length}
							</span>
						)}
					</div>,
					document.body,
				)}
		</div>
	);
}

/** Below the list, so that it is in reach with any number of slides. */
function AddSlide({ view, onAdded }: { view: SlidesView; onAdded: () => void }) {
	const deck = useZustand(view.store, (state) => state.deck);
	const [layouts, setLayouts] = useState<HTMLElement | null>(null);
	const pickedLayout = useRef(false);
	const add = (layout?: string) => {
		const id = view.addSlide(layout);
		view.pickSlides([id], id);
		onAdded();
	};
	return (
		<>
			<Button type="button" variant="ghost" className="min-w-0 flex-1 px-1" onClick={() => add()} data-add-slide="">
				<Plus {...uiIcon()} />
				Add slide
			</Button>
			<Button
				type="button"
				variant="ghost"
				className="w-7 px-0"
				aria-label="Add a slide with a layout"
				onClick={(event) => setLayouts(event.currentTarget)}
				{...tip("Add a slide with a layout")}
				data-add-slide-layout=""
			>
				<ChevronDown {...uiIcon(14)} />
			</Button>
			<DropdownMenu open={layouts !== null} onOpenChange={(open) => !open && setLayouts(null)}>
				<DropdownMenuContent
					anchor={layouts}
					side="top"
					align="end"
					finalFocus={() => {
						if (!pickedLayout.current) return true;
						pickedLayout.current = false;
						return returnFocusTo(onAdded)();
					}}
				>
					{Object.values(deck!.layouts).map((layout) => (
						<DropdownMenuItem
							key={layout.id}
							onClick={() => {
								pickedLayout.current = true;
								setLayouts(null);
								add(layout.id);
							}}
						>
							{layout.name}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	);
}
