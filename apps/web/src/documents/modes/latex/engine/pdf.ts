/** The pages of a PDF: sizes, hashes, pictures and links. pdf.js reads and draws in workers. */
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, PDFWorker } from "pdfjs-dist";
import { late } from "../../../../lib/late";
import type { EngineHit, EnginePage } from "../../typst/engine/engine";
import { Fingerprint } from "./fingerprint";

/** Above this, a page is drawn with fewer pixels: 16 million take 64 MB while they are drawn. */
const MAX_PIXELS = 16_000_000;
const MAX_SIDE = 8192;

/** What the pages show that their drawing instructions do not contain; see `fingerprint.ts`. */
export interface PdfResources {
	/** Changes when a figure of the document changes. */
	figures: string;
	/** Changes when a font file of the document changes. */
	fonts: string;
}

export interface PdfPages {
	readonly pages: readonly EnginePage[];
	/** Null when `signal` fired or the PDF was closed first. */
	draw(page: number, signal: AbortSignal, pixelsPerPoint: number): Promise<Blob | null>;
	/** The link at a point, which is in points from the top left. */
	link(page: number, x: number, y: number): Promise<EngineHit | null>;
	/** Frees the PDF once what was already asked for is drawn; with `now`, at once. */
	close(now?: boolean): void;
}
export interface PdfReader {
	/** Rejects when the bytes are not a PDF. */
	open(bytes: Uint8Array, resources: PdfResources): Promise<PdfPages>;
	dispose(): void;
}

type PdfJs = typeof import("./pdfjs");
const pdfJs = late(() => import("./pdfjs"));
interface Link {
	left: number;
	top: number;
	right: number;
	bottom: number;
	url?: string;
	dest?: string | unknown[];
}

const isWebLink = (url: string) => URL.canParse(url) && ["http:", "https:", "mailto:"].includes(new URL(url).protocol);

export function createPdfReader(load: () => Promise<PdfJs> = pdfJs): PdfReader {
	/** One worker reads all PDFs of this engine, so that a new one does not wait for a worker to start. */
	let worker: PDFWorker | undefined;
	let disposed = false;
	const opened = new Set<PdfPages>();
	return {
		async open(bytes, resources) {
			const pdfjs = await load();
			if (disposed) throw new Error("The document was closed");
			worker ??= new pdfjs.PDFWorker({ verbosity: pdfjs.VerbosityLevel.ERRORS });
			const task = pdfjs.getDocument({
				// pdf.js takes the buffer away.
				data: bytes.slice(),
				worker,
				verbosity: pdfjs.VerbosityLevel.ERRORS,
				BinaryDataFactory: pdfjs.BundledFiles,
				useWorkerFetch: false,
				// The same picture on every machine.
				useSystemFonts: false,
				enableXfa: false,
				// Names the fonts and numbers their glyphs, which the hashes need.
				fontExtraProperties: true,
			});
			try {
				const pages: PdfPages = await readPages(pdfjs, task, resources, () => opened.delete(pages));
				if (disposed) pages.close(true);
				else opened.add(pages);
				return pages;
			} catch (error) {
				void task.destroy();
				throw error;
			}
		},
		dispose() {
			disposed = true;
			for (const pages of opened) pages.close(true);
			worker?.destroy();
		},
	};
}

async function readPages(pdfjs: PdfJs, task: PDFDocumentLoadingTask, resources: PdfResources, onClosed: () => void): Promise<PdfPages> {
	const pdf: PDFDocumentProxy = await task.promise;
	const fingerprint = new Fingerprint(pdfjs.OPS, resources);
	const loaded = await Promise.all(
		Array.from({ length: pdf.numPages }, async (_unused, index) => {
			const page = await pdf.getPage(index + 1);
			const { width, height } = page.getViewport({ scale: 1 });
			const hash = await fingerprint.of(page);
			// Else the images of all pages stay in memory.
			page.cleanup();
			return { page, info: { width, height, hash } satisfies EnginePage };
		}),
	);
	const proxies: PDFPageProxy[] = loaded.map((item) => item.page);
	const pages: EnginePage[] = loaded.map((item) => item.info);

	const links = new Map<number, Promise<Link[]>>();
	const readLinks = async (index: number): Promise<Link[]> => {
		const page = proxies[index]!;
		const viewport = page.getViewport({ scale: 1 });
		const found: Link[] = [];
		for (const item of (await page.getAnnotations()) as { subtype: string; rect: number[]; url?: string; dest?: string | unknown[] }[]) {
			if (item.subtype !== "Link") continue;
			const [x1, y1] = viewport.convertToViewportPoint(item.rect[0]!, item.rect[1]!) as [number, number];
			const [x2, y2] = viewport.convertToViewportPoint(item.rect[2]!, item.rect[3]!) as [number, number];
			const box = { left: Math.min(x1, x2), right: Math.max(x1, x2), top: Math.min(y1, y2), bottom: Math.max(y1, y2) };
			if (item.url !== undefined && isWebLink(item.url)) found.push({ ...box, url: item.url });
			else if (item.dest) found.push({ ...box, dest: item.dest });
		}
		return found;
	};
	const follow = async (dest: string | unknown[]): Promise<EngineHit | null> => {
		const place = (typeof dest === "string" ? await pdf.getDestination(dest) : dest) as unknown[] | null;
		// A link to a label that is gone.
		if (!place?.[0]) return null;
		const page = typeof place[0] === "number" ? place[0] : await pdf.getPageIndex(place[0] as Parameters<typeof pdf.getPageIndex>[0]);
		const target = proxies[page];
		if (!target) return null;
		const kind = (place[1] as { name?: string } | undefined)?.name;
		const [left, top] = kind === "XYZ" ? [place[2], place[3]] : kind === "FitH" || kind === "FitBH" ? [null, place[2]] : [null, null];
		const viewport = target.getViewport({ scale: 1 });
		const [x, y] = viewport.convertToViewportPoint(
			typeof left === "number" ? left : target.view[0]!,
			typeof top === "number" ? top : target.view[3]!,
		) as [number, number];
		return { kind: "page", page, x: Math.max(0, x), y: Math.max(0, y) };
	};

	let closing = false;
	let closed = false;
	let waiting = 0;
	/** One page is drawn at a time, in the order they were asked for. */
	let queue: Promise<unknown> = Promise.resolve();
	const running = new AbortController();
	const destroy = () => {
		if (closed) return;
		closed = true;
		onClosed();
		task.destroy().catch((error: unknown) => console.error("pika: closing a PDF failed", error));
	};

	async function render(index: number, signal: AbortSignal, pixelsPerPoint: number): Promise<Blob | null> {
		if (signal.aborted) return null;
		const page = proxies[index];
		if (!page) throw new Error(`The PDF has no page ${index + 1}`);
		const { width, height } = pages[index]!;
		const scale = Math.min(pixelsPerPoint, Math.sqrt(MAX_PIXELS / (width * height)), MAX_SIDE / width, MAX_SIDE / height);
		const viewport = page.getViewport({ scale });
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(viewport.width));
		canvas.height = Math.max(1, Math.round(viewport.height));
		const drawing = page.render({ canvas, viewport });
		const stop = () => drawing.cancel();
		signal.addEventListener("abort", stop);
		try {
			await drawing.promise;
			if (signal.aborted) return null;
			return await new Promise<Blob>((resolve, reject) =>
				canvas.toBlob(
					(blob) => (blob ? resolve(blob) : reject(new Error(`Page ${index + 1} could not be turned into a picture`))),
					"image/png",
				),
			);
		} catch (error) {
			if (signal.aborted) return null;
			throw error;
		} finally {
			signal.removeEventListener("abort", stop);
			// Safari keeps the memory of a canvas for long otherwise.
			canvas.width = canvas.height = 0;
			page.cleanup();
		}
	}

	return {
		pages,
		draw(page, signal, pixelsPerPoint) {
			if (closing) return Promise.resolve(null);
			const either = AbortSignal.any([signal, running.signal]);
			waiting++;
			const drawn = queue.then(() => render(page, either, pixelsPerPoint));
			queue = drawn.then(
				() => {},
				() => {},
			);
			return drawn.finally(() => {
				if (--waiting === 0 && closing) destroy();
			});
		},
		async link(index, x, y) {
			if (closing || !proxies[index]) return null;
			let list = links.get(index);
			if (!list) links.set(index, (list = readLinks(index)));
			// Of links on top of each other, the last one was drawn last.
			const link = (await list).findLast((item) => x >= item.left && x <= item.right && y >= item.top && y <= item.bottom);
			if (!link) return null;
			return link.url !== undefined ? { kind: "url", url: link.url } : follow(link.dest!);
		},
		close(now) {
			closing = true;
			if (now) running.abort();
			if (now || waiting === 0) destroy();
		},
	};
}
