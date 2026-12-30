import { useEffect, useRef, useState } from "react";
import { useStore as useZustand } from "zustand";
import { ModalSurface } from "../../../components/ui/modal-surface";
import { Sheet, SheetContent } from "../../../components/ui/sheet";
import { useCoversThreads } from "../../../nodes/onScreen";
import { Scene } from "./Scene";
import type { SlidesView } from "./view";

/** The slide show: full screen where the browser allows it, and otherwise a fullscreen Sheet over the whole window. */
export function Present({ view, owner = view }: { view: SlidesView; owner?: SlidesView }) {
	useCoversThreads();
	const root = useRef<HTMLDivElement>(null);
	const { deck, slideId, assets } = useZustand(view.store);
	const [black, setBlack] = useState(false);
	const [number, setNumber] = useState("");
	const [failsFullscreen, setFailsFullscreen] = useState(false);
	const slides = deck!.slides;
	const index = Math.max(
		0,
		slides.findIndex((slide) => slide.id === slideId),
	);

	useEffect(() => {
		const node = root.current!;
		const before = document.activeElement as HTMLElement | null;
		node.focus?.();
		let entered = false;
		// Refused inside some frames, by a setting of the system, or without the API. The show then fills the window as a Sheet.
		const request = node.requestFullscreen?.bind(node);
		if (request) {
			void request().then(
				() => {
					entered = true;
				},
				() => setFailsFullscreen(true),
			);
		} else {
			setFailsFullscreen(true);
		}
		const onChange = () => {
			if (entered && document.fullscreenElement !== node) owner.set({ presenting: false });
		};
		document.addEventListener("fullscreenchange", onChange);
		return () => {
			document.removeEventListener("fullscreenchange", onChange);
			if (document.fullscreenElement === node) void document.exitFullscreen();
			setFailsFullscreen(false);
			before?.focus?.();
		};
	}, [owner]);

	const go = (to: number) => {
		setBlack(false);
		setNumber("");
		const slide = slides[Math.max(0, Math.min(slides.length - 1, to))];
		if (slide && slide.id !== view.get().slideId) view.open(slide.id);
	};
	const onKeyDown = (event: React.KeyboardEvent) => {
		event.stopPropagation();
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		const { key } = event;
		const run = (): boolean => {
			if (["ArrowRight", "ArrowDown", "PageDown", " ", "n"].includes(key)) return (go(index + 1), true);
			if (["ArrowLeft", "ArrowUp", "PageUp", "Backspace", "p"].includes(key)) return (go(index - 1), true);
			if (key === "Home") return (go(0), true);
			if (key === "End") return (go(slides.length - 1), true);
			if (key === "Enter") return (go(number ? Number(number) - 1 : index + 1), true);
			if (/^\d$/.test(key)) return (setNumber((text) => text + key), true);
			if (key === "b" || key === ".") return (setBlack((on) => !on), true);
			if (key === "Escape") return (owner.set({ presenting: false }), true);
			return false;
		};
		if (run()) event.preventDefault();
	};
	const slide = slides[index];
	const frame = (
		<>
			{slide && !black && (
				<div
					className="slide-show-frame"
					style={{ aspectRatio: `${deck!.size.w} / ${deck!.size.h}`, width: `min(100vw, calc(100vh * ${deck!.size.w / deck!.size.h}))` }}
				>
					<Scene deck={deck!} slide={slide} assets={assets} scope="show" label={`Slide ${index + 1} of ${slides.length}`} />
				</div>
			)}
			<span className="sr-only" aria-live="polite">{`Slide ${index + 1} of ${slides.length}`}</span>
		</>
	);
	const onClick = (event: React.MouseEvent) => {
		if ((event.target as Element).closest("a")) return;
		go(index + (event.clientX < window.innerWidth / 4 ? -1 : 1));
	};
	const close = () => owner.set({ presenting: false });
	if (!failsFullscreen) {
		return (
			<ModalSurface
				ref={root}
				aria-label="Slide show"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: the show takes the keyboard
				tabIndex={0}
				onKeyDown={onKeyDown}
				onClick={onClick}
				className="fixed inset-0 z-[100] flex cursor-none items-center justify-center bg-black outline-none"
				data-slide-show={index + 1}
			>
				{frame}
			</ModalSurface>
		);
	}
	return (
		<Sheet open onOpenChange={(open) => !open && close()}>
			<SheetContent
				side="fullscreen"
				showBackdrop={false}
				aria-label="Slide show"
				onKeyDown={onKeyDown}
				onClick={onClick}
				className="z-[100] cursor-none items-center justify-center bg-black text-white"
				data-slide-show={index + 1}
			>
				<div ref={root} tabIndex={0} className="flex h-full w-full items-center justify-center outline-none">
					{frame}
				</div>
			</SheetContent>
		</Sheet>
	);
}
