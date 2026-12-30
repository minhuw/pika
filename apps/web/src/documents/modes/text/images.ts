/** Images from files, the clipboard, and drops: stored with the document, then written as `![](asset:ID)`. */
import { sourceOf } from "@pika/docs-text";
import { schema } from "@pika/docs-text/rich";
import { ASSET_MIME_TYPES, type DocumentSession } from "@pika/documents";
import type { EditorView } from "prosemirror-view";
import * as Y from "yjs";
import type { ModeShell } from "../../mode";
import { ASSET_SCHEME } from "./render";

export const isImage = (file: File): boolean => file.type.startsWith("image/");

/** Uploads the files and hands over their Markdown addresses. What fails is reported by name. */
export async function uploadImages(
	session: DocumentSession,
	shell: Pick<ModeShell, "notify">,
	files: readonly File[],
): Promise<{ src: string; alt: string }[]> {
	const done: { src: string; alt: string }[] = [];
	for (const file of files) {
		const name = file.name || "image";
		try {
			if (!(ASSET_MIME_TYPES as readonly string[]).includes(file.type))
				throw new Error(`${file.type || "this file type"} is not supported`);
			const { id } = await session.assets.upload(new Uint8Array(await file.arrayBuffer()), file.type);
			done.push({ src: `${ASSET_SCHEME}${id}`, alt: name.replace(/\.[^.]+$/, "") });
		} catch (error) {
			shell.notify(`${name} was not added: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}
	return done;
}

/** Inserts the images where `pos` was when the upload began, whatever was typed meanwhile. */
export async function insertImages(
	view: EditorView,
	session: DocumentSession,
	shell: Pick<ModeShell, "notify">,
	files: readonly File[],
	place: { toSource: (pos: number) => number; toPos: (offset: number) => number; composing: () => boolean; atEnd: () => boolean },
	pos = view.state.selection.from,
): Promise<void> {
	const atEnd = place.atEnd();
	const text = sourceOf(session.doc);
	const at = Y.createRelativePositionFromTypeIndex(text, place.toSource(pos), -1);
	const images = await uploadImages(session, shell, files);
	// The place is one of the document, which the view does not show while an input method composes.
	while (place.composing()) await new Promise((resolve) => setTimeout(resolve, 100));
	if (images.length === 0 || view.isDestroyed) return;
	const now = Y.createAbsolutePositionFromRelativePosition(at, session.doc)?.index ?? text.length;
	const $pos = view.state.doc.resolve(place.toPos(now));
	const nodes = images.map((image) => schema.nodes.image.create(image));
	const { tr } = view.state;
	if (atEnd) {
		// The caret was in the empty paragraph that only the view has; it may be gone.
		const { size } = tr.doc.content;
		tr.replaceWith(place.atEnd() ? size - 2 : size, size, schema.nodes.paragraph.create(null, nodes));
	} else if ($pos.parent.inlineContent && !$pos.parent.type.spec.code) tr.insert($pos.pos, nodes);
	else tr.insert($pos.depth > 0 ? $pos.after(1) : $pos.pos, schema.nodes.paragraph.create(null, nodes));
	view.dispatch(tr);
}

/** Pasted `data:` images become files of the document; the text stays small. */
export async function storeDataImages(view: EditorView, session: DocumentSession, shell: Pick<ModeShell, "notify">): Promise<void> {
	const found = new Set<string>();
	view.state.doc.descendants((node) => {
		if (node.type === schema.nodes.image && String(node.attrs.src).startsWith("data:")) found.add(node.attrs.src);
	});
	for (const src of found) {
		const blob = await (await fetchData(src)).blob();
		const [image] = await uploadImages(session, shell, [new File([blob], "pasted image", { type: blob.type })]);
		if (!image || view.isDestroyed) continue;
		const { tr } = view.state;
		view.state.doc.descendants((node, pos) => {
			if (node.type === schema.nodes.image && node.attrs.src === src)
				tr.setNodeMarkup(pos, undefined, { ...node.attrs, src: image.src }, node.marks);
		});
		view.dispatch(tr);
	}
}

/** The page's policy allows no `fetch` of `data:` addresses. */
async function fetchData(src: string): Promise<Response> {
	const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(src);
	if (!match) throw new Error("Not a data address");
	const text = match[2] ? atob(match[3]) : decodeURIComponent(match[3]);
	return new Response(
		Uint8Array.from(text, (char) => char.charCodeAt(0)),
		{ headers: { "content-type": match[1] } },
	);
}

export function pickImages(onFiles: (files: File[]) => void): void {
	const input = document.createElement("input");
	input.type = "file";
	input.accept = ASSET_MIME_TYPES.filter((type) => type.startsWith("image/")).join(",");
	input.multiple = true;
	input.addEventListener("change", () => onFiles([...(input.files ?? [])]));
	input.click();
}
