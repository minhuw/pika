import { MissingGlyphs } from "@pika/docs-canvas/pdf";
import {
	type Diagram,
	extentOf,
	importMermaid,
	pageMarkup,
	readDiagram,
	readDrawio,
	renderPage,
	writeDrawio,
	writeImported,
} from "@pika/docs-diagram";
import type { DocumentSession } from "@pika/documents";
import type * as Y from "yjs";
import { pdfBlob } from "../../canvas/pdf";
import type { ModeProps } from "../../mode";
import { viewOf } from "./view";

const fileName = (session: DocumentSession): string =>
	(session.summary.get()?.title ?? "").replace(/[\\/:*?"<>|\n]/g, " ").trim() || "Diagram";

/** What an import left behind, by document. An import has no page to say it on, so the canvas does when it opens. */
const left = new Map<string, readonly string[]>();
export function takeLosses(id: string): readonly string[] {
	const found = left.get(id) ?? [];
	left.delete(id);
	return found;
}
const textOf = async (file: File): Promise<string> => {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
	} catch {
		throw new Error(`"${file.name}" is not a text file.`);
	}
};

export async function openDrawio([file]: File[], doc: Y.Doc, session: DocumentSession): Promise<void> {
	if (!file) throw new Error("No file was chosen.");
	const imported = await readDrawio(await textOf(file));
	const assets = new Map<string, string>();
	for (const [name, { bytes, mimeType }] of imported.images) assets.set(name, (await session.assets.upload(bytes, mimeType)).id);
	doc.transact(() => writeImported(doc, imported, assets), session.localOrigin);
	left.set(session.id, imported.lost);
}
export async function openMermaid([file]: File[], doc: Y.Doc, session: DocumentSession): Promise<void> {
	if (!file) throw new Error("No file was chosen.");
	const source = await textOf(file);
	left.set(
		session.id,
		doc.transact(() => importMermaid(doc, source), session.localOrigin),
	);
}

const imagesOf = (diagram: Diagram): string[] => [
	...new Set(diagram.pages.flatMap((page) => page.elements.flatMap((el) => (el.type === "node" && el.asset !== null ? [el.asset] : [])))),
];
const dataUrl = (bytes: Uint8Array, mimeType: string): Promise<string> =>
	new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result as string);
		reader.onerror = () => reject(reader.error ?? new Error("An image could not be read."));
		reader.readAsDataURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType }));
	});

/** The open page, or the first one when no canvas shows the document. */
function openPage(session: DocumentSession, displayed = session) {
	const diagram = readDiagram(session.doc);
	const pageId = viewOf(displayed).get().pageId;
	const page = diagram.pages.find((entry) => entry.id === pageId) ?? (displayed === session ? diagram.pages[0] : undefined);
	if (!page) throw new Error("The open page does not exist in this version. Choose another page.");
	if (page.elements.length === 0) throw new Error("The page is empty.");
	return { diagram, page, name: diagram.pages.length > 1 ? `${fileName(session)} - ${page.name || "Page"}` : fileName(session) };
}

/** The open page, cut to the figure, with its images inside. */
export async function svgOf(
	session: DocumentSession,
	displayed = session,
): Promise<{ markup: string; w: number; h: number; name: string }> {
	const { diagram, page, name } = openPage(session, displayed);
	const images = new Map<string, string>();
	for (const id of imagesOf({ ...diagram, pages: [page] })) {
		const { bytes, mimeType } = await session.assets.get(id);
		images.set(id, await dataUrl(bytes, mimeType));
	}
	const { w, h } = extentOf(page, diagram.theme);
	return { markup: pageMarkup(page, diagram.theme, { asset: (id) => images.get(id) ?? null }), w, h, name };
}
export async function svgFile({ session, displayed }: ModeProps & { displayed?: DocumentSession }) {
	const { markup, name } = await svgOf(session, displayed);
	return { filename: `${name}.svg`, blob: new Blob([markup], { type: "image/svg+xml" }) };
}

/** Pixels that browsers can still hold in one canvas. */
const MOST_PIXELS = 100e6;
export async function pngFile({ session, displayed }: ModeProps & { displayed?: DocumentSession }) {
	const { markup, w, h, name } = await svgOf(session, displayed);
	// 288 pixels per inch, less for a very large figure.
	const k = Math.min(3, Math.sqrt(MOST_PIXELS / (w * h)));
	const url = URL.createObjectURL(new Blob([markup], { type: "image/svg+xml" }));
	try {
		const image = new Image();
		image.src = url;
		await image.decode();
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(w * k);
		canvas.height = Math.round(h * k);
		canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
		const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
		if (!blob) throw new Error("The browser could not make the picture.");
		return { filename: `${name}.png`, blob };
	} finally {
		URL.revokeObjectURL(url);
	}
}

export async function drawioFile({ session, shell }: ModeProps) {
	const diagram = readDiagram(session.doc);
	const files = new Map<string, { bytes: Uint8Array; mimeType: string }>();
	for (const id of imagesOf(diagram)) files.set(id, await session.assets.get(id));
	const { xml, lost } = await writeDrawio(diagram, { asset: (id) => files.get(id)! });
	if (lost.length > 0) shell.notify(`Not in the draw.io file: ${lost.join("; ")}.`, "info");
	return { filename: `${fileName(session)}.drawio`, blob: new Blob([xml], { type: "application/vnd.jgraph.mxfile" }) };
}

export async function pdfFile({ session, displayed }: ModeProps & { displayed?: DocumentSession }) {
	const { diagram, page, name } = openPage(session, displayed);
	const { w, h } = extentOf(page, diagram.theme);
	const picture = {
		size: { w, h },
		node: (asset: (id: string) => string | null) => renderPage(page, diagram.theme, { asset }),
	};
	try {
		return { filename: `${name}.pdf`, blob: await pdfBlob(session, [picture], { title: name, unsized: { w: 320, h: 200 } }) };
	} catch (error) {
		if (!(error instanceof MissingGlyphs)) throw error;
		const chars = [...new Set(error.pages.flatMap((page) => page.chars))].join(" ");
		throw new Error(`The fonts for PDF files have no "${chars}". Export the SVG or PNG instead, which use the fonts of this computer.`);
	}
}
