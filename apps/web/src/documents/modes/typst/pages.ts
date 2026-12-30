/** What the preview decides about its pages, without the browser: when to draw or drop an image, and where to scroll. */

/** Pages this near to the view, in CSS pixels, are drawn. */
export const DRAW_WITHIN = 800;
/** An image is kept until its page is this far away, so that scrolling back and forth does not draw it again. */
export const KEEP_WITHIN = 4000;

/**
 * Device pixels per point for a bitmap at `scale` CSS pixels per point. In coarse steps, so that dragging the splitter
 * does not draw at every move, and always up, so that the image is never blurred.
 */
export const bitmapResolution = (scale: number, devicePixelRatio: number): number => Math.ceil(scale * devicePixelRatio * 2) / 2;

/** What `createPageDrawer` takes as the hash: a bitmap is another image at another resolution. */
export const imageKey = (hash: string, resolution: number | undefined): string =>
	resolution === undefined ? hash : `${hash}@${resolution}`;

export interface PageDrawer {
	/** Call it after every compile and when `near` or the resolution changes. */
	update(hash: string, near: boolean): void;
	/** Drops the image and any request for one. */
	clear(): void;
}

/**
 * Keeps the image of one page equal to its hash. An image is asked for only when the shown one has another hash. One
 * that was dropped or failed is asked for again at the next update, even when the hash is the same.
 */
export function createPageDrawer({
	load,
	isCurrent,
	show,
	fail,
}: {
	load(signal: AbortSignal): Promise<Blob | null>;
	/** Whether the layout in use still has this hash for the page. */
	isCurrent(hash: string): boolean;
	/** The old image stays until the new one is there, so the page does not flash. */
	show(image: Blob | undefined): void;
	fail(error: unknown): void;
}): PageDrawer {
	let shown: string | undefined;
	let pending: { hash: string; abort: AbortController } | undefined;
	const cancel = () => {
		pending?.abort.abort();
		pending = undefined;
	};
	const clear = () => {
		cancel();
		if (shown === undefined) return;
		shown = undefined;
		show(undefined);
	};
	return {
		clear,
		update(hash, near) {
			if (!near) return clear();
			if (pending?.hash === hash) return;
			cancel();
			if (shown === hash) return;
			const request = { hash, abort: new AbortController() };
			pending = request;
			load(request.abort.signal).then(
				(image) => {
					if (pending !== request) return;
					pending = undefined;
					// A newer layout may have come meanwhile; its own update follows.
					if (!image || !isCurrent(hash)) return;
					shown = hash;
					show(image);
				},
				(error: unknown) => {
					if (pending !== request) return;
					pending = undefined;
					fail(error);
				},
			);
		},
	};
}

export interface Extent {
	top: number;
	bottom: number;
}
/** The index of the extent nearest to the view, the first of several in view; -1 without any. */
export function nearest(extents: readonly Extent[], view: Extent): number {
	const distances = extents.map(({ top, bottom }) => Math.max(0, view.top - top, bottom - view.bottom));
	return distances.indexOf(Math.min(...distances));
}
