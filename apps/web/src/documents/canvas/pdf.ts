import { type PdfImage, type Picture, writePdf } from "@pika/docs-canvas/pdf";
import type { DocumentSession } from "@pika/documents";
import { late } from "../../lib/late";
import { unpack } from "../modes/typst/engine/download";

const pdfFonts = late(() => import("./pdfFonts"));

/** Pixels for a drawing, which has none of its own. */
const DRAWN = 1600;

async function readImage(session: DocumentSession, id: string, unsized: { w: number; h: number }): Promise<PdfImage> {
	const { bytes, mimeType } = await session.assets.get(id);
	const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType }));
	try {
		const image = new Image();
		image.src = url;
		await image.decode();
		const [w, h] = [image.naturalWidth || unsized.w, image.naturalHeight || unsized.h];
		const k = mimeType === "image/svg+xml" ? Math.max(1, DRAWN / w) : 1;
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(w * k);
		canvas.height = Math.round(h * k);
		const context = canvas.getContext("2d");
		if (!context) throw new Error("The browser cannot read the pixels of an image.");
		context.drawImage(image, 0, 0, canvas.width, canvas.height);
		const size = { w: canvas.width, h: canvas.height };
		if (mimeType === "image/jpeg") {
			// Photos stay small. Written again, because a PDF knows neither the turn nor the colour space noted in the file.
			const photo = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
			if (!photo) throw new Error("An image could not be converted for the PDF.");
			return { ...size, jpeg: new Uint8Array(await photo.arrayBuffer()) };
		}
		return { ...size, rgba: context.getImageData(0, 0, canvas.width, canvas.height).data };
	} finally {
		URL.revokeObjectURL(url);
	}
}

/** Pictures as a PDF, each on a page of its own size, with real text and embedded fonts. Throws `MissingGlyphs` for characters that no font has. */
export async function pdfBlob(
	session: DocumentSession,
	pictures: readonly Picture[],
	{ title, unsized }: { title: string /** For an image that names no size. */; unsized: { w: number; h: number } },
): Promise<Blob> {
	const { HAN_FONTS, MATHS_FONT, PDF_FONTS, SIGN_FONTS } = await pdfFonts();
	const loaded = new Map<string, Promise<Uint8Array>>();
	const load = async (url: string): Promise<Uint8Array> => {
		const response = await fetch(url);
		if (!response.ok) throw new Error(`A font for the PDF did not load (${response.status}).`);
		return unpack(new Uint8Array(await response.arrayBuffer()));
	};
	const once = (url: string) => (): Promise<Uint8Array> => {
		if (!loaded.has(url)) loaded.set(url, load(url));
		return loaded.get(url)!;
	};
	const bytes = await writePdf(pictures, {
		// Letters that a family lacks, such as Greek in Gelasio, come from the sans serif one.
		fonts: (family, key) =>
			[...new Set([...PDF_FONTS[family][key], ...PDF_FONTS.arial[key], MATHS_FONT, SIGN_FONTS[key], ...HAN_FONTS[key]])].map(once),
		loadImage: (id) => readImage(session, id, unsized),
		title,
	});
	return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
}
