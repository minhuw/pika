import { MissingGlyphs } from "@pika/docs-canvas/pdf";
import { readDeck } from "@pika/docs-slides";
import { slidePictures } from "@pika/docs-slides/pdf";
import type { DocumentSession } from "@pika/documents";
import { pdfBlob } from "../../canvas/pdf";
import { fileName } from "./export";

/** The deck as a PDF, one slide on a page of its own size, with real text and embedded fonts. */
export async function pdfFile(session: DocumentSession): Promise<{ filename: string; blob: Blob }> {
	const name = fileName(session);
	try {
		return {
			filename: `${name}.pdf`,
			blob: await pdfBlob(session, slidePictures(readDeck(session.doc)), { title: name, unsized: { w: 1280, h: 720 } }),
		};
	} catch (error) {
		if (!(error instanceof MissingGlyphs)) throw error;
		const places = error.pages.map(({ page, chars }) => `${chars.join(" ")} on slide ${page}`).join(", ");
		throw new Error(
			`the fonts for PDF files have no shape for ${places}. Remove them, or choose “Print…” and save a PDF there, which uses the fonts of this computer.`,
		);
	}
}
