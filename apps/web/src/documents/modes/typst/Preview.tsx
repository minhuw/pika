/** The typeset pages. Each page is an image, so nothing in a document can run or reach the page around it. */
import { type RefObject, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "../../../components/ui";
import { Button } from "../../../components/ui/button";
import { errorText, useStore } from "../../hooks";
import type { ModeShell } from "../../mode";
import type { SourceController } from "../source/controller";
import { setProblemsOpen } from "../source/problemsState";
import type { EnginePage, EngineRect } from "./engine/engine";
import { bitmapResolution, createPageDrawer, DRAW_WITHIN, imageKey, KEEP_WITHIN, nearest } from "./pages";

const CSS_PIXELS_PER_POINT = 96 / 72;
const MARGIN = 24;
/** Above page 1 (`pt-8`): room for a bar of one line, so that the usual bars come and go without moving anything. */
const TOP_PX = 32;
const NOT_AVAILABLE = "The preview is not available.";

/** What the source has selected, on the pages. */
export interface MarkedPlaces {
	rects: readonly EngineRect[];
	/** Scroll there. Not when only the pages are new, because the owner may be reading elsewhere. */
	follow: boolean;
}

/** Changes with the zoom of the browser, and when the window moves to another screen. */
function watchPixelRatio(listener: () => void): () => void {
	let query: MediaQueryList;
	const changed = () => {
		watch();
		listener();
	};
	const watch = () => {
		query?.removeEventListener("change", changed);
		query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
		query.addEventListener("change", changed);
	};
	watch();
	return () => query.removeEventListener("change", changed);
}

function Page({
	controller,
	page,
	index,
	scale,
	resolution,
	failed,
	root,
	marks,
	onError,
}: {
	controller: SourceController;
	page: EnginePage;
	index: number;
	scale: number;
	/** Device pixels per point; undefined when the images are sharp at every size. */
	resolution: number | undefined;
	/** The engine failed, so a page without an image may never get one. */
	failed: boolean;
	root: RefObject<HTMLDivElement | null>;
	marks: readonly EngineRect[];
	onError: (message: string) => void;
}) {
	const box = useRef<HTMLDivElement>(null);
	const [near, setNear] = useState(false);
	const [url, setUrl] = useState<string>();
	const shown = useRef<string>(undefined);
	const wanted = useRef(resolution);
	useEffect(() => {
		const pane = root.current!;
		const watch = (margin: number, value: boolean) => {
			const observer = new IntersectionObserver(
				(entries) => {
					// A hidden pane says that every page is far away; the images stay for when it is shown again.
					if (entries.at(-1)!.isIntersecting === value && pane.clientHeight > 0) setNear(value);
				},
				{ root: pane, rootMargin: `${margin}px` },
			);
			observer.observe(box.current!);
			return observer;
		};
		const observers = [watch(DRAW_WITHIN, true), watch(KEEP_WITHIN, false)];
		return () => observers.forEach((observer) => observer.disconnect());
	}, [root]);
	const drawer = useMemo(
		() =>
			createPageDrawer({
				load: (signal) => controller.engine?.pageImage(index, signal, wanted.current) ?? Promise.resolve(null),
				isCurrent: (key) => {
					const now = controller.state.get().pages[index];
					return now !== undefined && imageKey(now.hash, wanted.current) === key;
				},
				show: (image) => setUrl(image && URL.createObjectURL(image)),
				fail: (error) => onError(errorText(error)),
			}),
		[controller, index, onError],
	);
	// `page` is new after every compile, so an image that was dropped or failed gets another try.
	useEffect(() => {
		wanted.current = resolution;
		drawer.update(imageKey(page.hash, resolution), near);
	}, [drawer, page, near, resolution]);
	useEffect(() => () => drawer.clear(), [drawer]);
	useEffect(() => {
		// The old image stays until the new one is drawn, so the page does not flash.
		if (shown.current && shown.current !== url) URL.revokeObjectURL(shown.current);
		shown.current = url;
	}, [url]);
	useEffect(() => () => void (shown.current && URL.revokeObjectURL(shown.current)), []);
	const missing = failed && !url;
	return (
		<div
			ref={box}
			// White paper without content would look like an empty document.
			className={cn("relative mx-auto shrink-0", !missing && "bg-white shadow-composer")}
			style={{ width: page.width * scale, height: page.height * scale }}
			data-typst-page={index + 1}
		>
			{url && <img src={url} alt={`Page ${index + 1}`} draggable={false} className="block h-full w-full cursor-text select-none" />}
			{missing && <p className="absolute inset-x-0 top-1/3 px-6 text-center text-talk text-muted">{NOT_AVAILABLE}</p>}
			{marks.map((mark, index) => (
				<div
					key={index}
					className="pointer-events-none absolute rounded-xs bg-blue-glyph/20"
					style={{ left: mark.x * scale, top: mark.y * scale, width: Math.max(mark.width * scale, 2), height: mark.height * scale }}
					data-typst-place=""
				/>
			))}
		</div>
	);
}

export function Preview({
	controller,
	shell,
	places,
	overlay,
	emptyPreviewMessage,
}: {
	controller: SourceController;
	shell: ModeShell;
	places: MarkedPlaces;
	/** The bars over the top of the pane. It stays mounted, also without a bar. */
	overlay: RefObject<HTMLDivElement | null>;
	/** Why an empty preview is empty when the mode knows better than its source. */
	emptyPreviewMessage?: string;
}) {
	const state = useStore(controller.state);
	const root = useRef<HTMLDivElement>(null);
	const stack = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	const [paneHeight, setPaneHeight] = useState(0);
	const { notify } = shell;
	const [onError] = useState(() => (message: string) => notify(`A page could not be drawn: ${message}`, "error"));
	useEffect(() => {
		const observer = new ResizeObserver(([entry]) => {
			// Hidden, the pane has no width; the pages keep their size for when it is shown again.
			if (entry!.contentRect.width > 0) {
				setWidth(entry!.contentRect.width);
				setPaneHeight(entry!.contentRect.height ?? 0);
			}
		});
		observer.observe(root.current!);
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		const [pane, pages, bars] = [root.current!, stack.current!, overlay.current!];
		let top = TOP_PX;
		// Before the paint: the padding and the scroll position change in the same frame.
		const observer = new ResizeObserver(() => {
			const next = Math.max(TOP_PX, bars.offsetHeight);
			// A hidden pane measures nothing and keeps its place for when it is shown again.
			if (next === top || pane.clientHeight === 0) return;
			const scrolled = pane.scrollTop;
			pages.style.paddingTop = `${next}px`;
			if (scrolled > 0) pane.scrollTop = scrolled + next - top;
			top = next;
		});
		observer.observe(bars);
		return () => observer.disconnect();
	}, [overlay]);
	const widest = Math.max(1, ...state.pages.map((page) => page.width));
	const scale = state.zoom === "fit" ? Math.max(0.2, Math.min(2.5, (width - 2 * MARGIN) / widest)) : state.zoom * CSS_PIXELS_PER_POINT;
	const pixelRatio = useSyncExternalStore(watchPixelRatio, () => window.devicePixelRatio);
	const resolution = controller.mode.bitmapPages ? bitmapResolution(scale, pixelRatio) : undefined;
	// The zoom menu steps from the real fitted scale, not from 100%.
	const fittedZoom =
		state.pages.length > 0 ? Math.round((scale / CSS_PIXELS_PER_POINT) * 10_000) / 10_000 : state.zoom === "fit" ? 1 : state.zoom;
	useEffect(() => {
		controller.patchView({ fittedZoom });
	}, [controller, fittedZoom]);

	// One rAF-throttled scroll listener tracks the page on screen; only a new number reaches the status line.
	useEffect(() => {
		const pane = root.current;
		if (!pane) return;
		let frame = 0;
		const schedule = (callback: () => void) =>
			typeof requestAnimationFrame === "function"
				? requestAnimationFrame(() => callback())
				: (setTimeout(callback, 16) as unknown as number);
		const cancel = (id: number) => (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame(id) : clearTimeout(id));
		const publish = () => {
			frame = 0;
			if (pane.clientHeight === 0) return;
			const nodes = [...pane.querySelectorAll<HTMLElement>("[data-typst-page]")];
			if (nodes.length === 0) {
				controller.patchView({ page: 1 });
				return;
			}
			const anchor = pane.scrollTop + Math.min(pane.clientHeight * 0.35, 160);
			let current = 1;
			for (const node of nodes) {
				if (node.offsetTop <= anchor) current = Number(node.dataset.typstPage) || current;
				else break;
			}
			controller.patchView({ page: current });
		};
		const onScroll = () => {
			if (!frame) frame = schedule(publish);
		};
		onScroll();
		pane.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			pane.removeEventListener("scroll", onScroll);
			if (frame) cancel(frame);
		};
	}, [controller, paneHeight, scale, state.pages.length, state.view]);

	const scaleNow = useRef(scale);
	scaleNow.current = scale;
	useEffect(() => {
		const pane = root.current;
		if (!pane || !places.follow) return;
		// Only a new place scrolls, never a new size.
		const scale = scaleNow.current;
		const extents = places.rects.flatMap((place) => {
			const page = pane.querySelector<HTMLElement>(`[data-typst-page="${place.page + 1}"]`);
			if (!page) return [];
			const top = page.offsetTop + place.y * scale;
			return [{ top, bottom: top + place.height * scale }];
		});
		// One source place can be on several pages: a heading is also in the outline.
		const view = { top: pane.scrollTop, bottom: pane.scrollTop + pane.clientHeight };
		const target = extents[nearest(extents, view)];
		if (target && (target.top < view.top || target.bottom > view.bottom)) pane.scrollTo({ top: target.top - pane.clientHeight / 3 });
	}, [places]);

	const click = async (event: React.MouseEvent) => {
		const page = (event.target as HTMLElement).closest<HTMLElement>("[data-typst-page]");
		if (!page) return;
		const rect = page.getBoundingClientRect();
		try {
			const hit = await controller.engine?.hit(
				Number(page.dataset.typstPage) - 1,
				(event.clientX - rect.left) / scale,
				(event.clientY - rect.top) / scale,
			);
			if (hit?.kind === "source") controller.show(hit.place);
			else if (hit?.kind === "page") {
				const target = root.current?.querySelector<HTMLElement>(`[data-typst-page="${hit.page + 1}"]`);
				if (target) root.current?.scrollTo({ top: target.offsetTop + hit.y * scale - MARGIN });
			} else if (hit?.kind === "url") notify(`Link: ${hit.url}`, "info");
		} catch (error) {
			notify(errorText(error), "error");
		}
	};
	return (
		<div ref={root} className="relative min-h-0 flex-1 overflow-auto bg-sidebar" data-typst-preview="">
			{/* With the keyboard, the source editor is the way. */}
			<div ref={stack} className="flex w-max min-w-full flex-col gap-4 pt-8 pb-6" onClick={click}>
				{state.pages.map((page, index) => (
					<Page
						key={index}
						controller={controller}
						page={page}
						index={index}
						scale={scale}
						resolution={resolution}
						failed={state.phase === "failed"}
						root={root}
						marks={places.rects.filter((place) => place.page === index)}
						onError={onError}
					/>
				))}
			</div>
			{state.pages.length === 0 && (
				<div
					className="absolute inset-x-0 top-1/3 flex flex-col items-center gap-3 px-6 text-center text-talk text-muted"
					data-preview-empty=""
				>
					<p>
						{state.phase === "loading"
							? controller.mode.words.loading
							: state.phase === "failed"
								? NOT_AVAILABLE
								: emptyPreviewMessage !== undefined
									? emptyPreviewMessage
									: state.problems.some((problem) => problem.severity === "error")
										? "The pages appear here once the errors in the source are fixed."
										: "Nothing to show yet."}
					</p>
					{emptyPreviewMessage === undefined && state.problems.some((problem) => problem.severity === "error") && (
						<Button type="button" size="sm" variant="outline" onClick={() => setProblemsOpen(controller.session, true)} data-show-errors="">
							Show errors
						</Button>
					)}
				</div>
			)}
		</div>
	);
}
