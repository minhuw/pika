/** Word export with the document's own images; other formats than Word reads are drawn as PNG. */
import { parsedOf } from "@pika/docs-text";
import { type DocxImage, imageSources, toDocx } from "@pika/docs-text/docx";
import type { DocumentSession } from "@pika/documents";
import type { ModeShell } from "../../mode";
import { ASSET_SCHEME } from "./render";

const NATIVE: Record<string, DocxImage["extension"]> = { "image/png": "png", "image/jpeg": "jpeg", "image/gif": "gif" };

export async function exportDocx(session: DocumentSession, shell: Pick<ModeShell, "notify">): Promise<Blob> {
	const { doc } = parsedOf(session.doc);
	const images = new Map<string, DocxImage>();
	const missing: string[] = [];
	for (const src of imageSources(doc)) {
		try {
			if (!src.startsWith(ASSET_SCHEME)) throw new Error("not stored with the document");
			images.set(src, await load(session, src.slice(ASSET_SCHEME.length)));
		} catch (error) {
			console.error("pika: an image is not in the Word file", src, error);
			missing.push(src);
		}
	}
	if (missing.length > 0)
		shell.notify(`${missing.length === 1 ? "One image is" : `${missing.length} images are`} in the Word file as an address only.`, "info");
	return new Blob([toDocx(doc, images) as Uint8Array<ArrayBuffer>], {
		type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	});
}

async function load(session: DocumentSession, id: string): Promise<DocxImage> {
	const { bytes, mimeType } = await session.assets.get(id);
	const image = new Image();
	image.src = await session.assets.url(id);
	await image.decode();
	const width = image.naturalWidth || 600;
	const height = image.naturalHeight || 400;
	const extension = NATIVE[mimeType];
	if (extension) return { bytes, extension, width, height };
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext("2d");
	if (!context) throw new Error("no canvas");
	context.drawImage(image, 0, 0, width, height);
	const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
	if (!blob) throw new Error("the image could not be converted");
	return { bytes: new Uint8Array(await blob.arrayBuffer()), extension: "png", width, height };
}
