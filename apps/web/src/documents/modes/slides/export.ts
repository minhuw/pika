import { type Deck, exportPptx, PPTX_IMAGE_TYPES, readDeck, slideMarkup } from "@pika/docs-slides";
import type { DocumentSession } from "@pika/documents";

const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export const fileName = (session: DocumentSession): string =>
	(session.summary.get()?.title ?? "").replace(/[\\/:*?"<>|\n]/g, " ").trim() || "Slides";

/** PowerPoint reads PNG, JPEG and GIF. The browser can read the rest, so it turns them into PNG. */
async function toPng(bytes: Uint8Array, mimeType: string): Promise<Uint8Array> {
	const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType }));
	try {
		const image = new Image();
		image.src = url;
		await image.decode();
		const w = image.naturalWidth || 1280;
		const h = image.naturalHeight || 720;
		// A drawing has no pixels of its own; give it enough for a full slide.
		const k = mimeType === "image/svg+xml" ? Math.max(1, 1600 / w) : 1;
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(w * k);
		canvas.height = Math.round(h * k);
		canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
		const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
		if (!blob) throw new Error("An image could not be converted for PowerPoint.");
		return new Uint8Array(await blob.arrayBuffer());
	} finally {
		URL.revokeObjectURL(url);
	}
}

export async function pptxFile(session: DocumentSession): Promise<{ filename: string; blob: Blob }> {
	const name = fileName(session);
	const bytes = await exportPptx(
		readDeck(session.doc),
		async (id) => {
			const file = await session.assets.get(id);
			return PPTX_IMAGE_TYPES.includes(file.mimeType) ? file : { bytes: await toPng(file.bytes, file.mimeType), mimeType: "image/png" };
		},
		name,
	);
	return { filename: `${name}.pptx`, blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: PPTX }) };
}

const imagesOf = (deck: Deck): string[] => [
	...new Set(deck.slides.flatMap((slide) => slide.elements.flatMap((el) => (el.type === "image" && el.asset ? [el.asset] : [])))),
];

/** The deck as a page to print, one slide per sheet. */
export async function printDocument(session: DocumentSession): Promise<string> {
	const deck = readDeck(session.doc);
	const urls = new Map(await Promise.all(imagesOf(deck).map(async (id) => [id, await session.assets.url(id)] as const)));
	const { w, h } = deck.size;
	const slides = deck.slides
		.map((slide, i) => `<section>${slideMarkup(deck, slide, { asset: (id) => urls.get(id) ?? null, scope: `p${i}` })}</section>`)
		.join("");
	return `<style>@page{size:${w / 96}in ${h / 96}in;margin:0}html,body{margin:0}section{width:${w / 96}in;height:${h / 96}in;break-after:page;overflow:hidden}section:last-child{break-after:auto}svg{display:block;width:100%;height:100%}*{print-color-adjust:exact;-webkit-print-color-adjust:exact}</style>${slides}`;
}

/** Opens the print dialog. It is also the way to a PDF with characters that only the fonts of this computer have. */
export async function printDeck(session: DocumentSession): Promise<void> {
	const html = await printDocument(session);
	const frame = document.createElement("iframe");
	frame.setAttribute("aria-hidden", "true");
	frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
	document.body.append(frame);
	const page = frame.contentDocument!;
	page.title = fileName(session);
	page.body.innerHTML = html;
	try {
		// `document.images` leaves out the images inside of SVG.
		await Promise.all(
			[...page.querySelectorAll("image")].map(
				(image) =>
					new Promise((resolve, reject) => {
						image.addEventListener("load", resolve, { once: true });
						image.addEventListener("error", () => reject(new Error("An image of the deck did not load.")), { once: true });
					}),
			),
		);
	} catch (error) {
		frame.remove();
		throw error;
	}
	const show = frame.contentWindow!;
	show.addEventListener("afterprint", () => frame.remove(), { once: true });
	show.focus();
	show.print();
}
