/** What sidebar, toolbar, and canvas of one open document share. */
import { type DocumentTarget, parsedOf, sourceOf, type Wikilink } from "@pika/docs-text";
import { anchorsOf, type DocumentSession, renewAnchors } from "@pika/documents";
import type { EditorState } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { useEffect, useState, useSyncExternalStore } from "react";
import * as Y from "yjs";
import { createStore, type StoreApi, useStore } from "zustand";
import { readLocal, writeLocal } from "../../../lib/storage";

export type ViewKind = "rich" | "split" | "source";

export interface TextViewState {
	kind: ViewKind;
	editor: EditorView | undefined;
	editorState: EditorState | undefined;
	/** Scrolls the open view to an offset of the source and puts the caret there. */
	goTo: ((offset: number) => void) | undefined;
	/** The first offset that is visible: the preview follows it. */
	top: number;
	/** The offset a little below that, where one reads: the outline shows its section. */
	reading: number;
	linkOpen: boolean;
	/** Where the menu of the line the caret is in is open. */
	blockMenu: DOMRect | undefined;
	tableMenu: boolean;
	/** Asks for image files and inserts them at the caret. */
	addImage: (() => void) | undefined;
	slash: SlashQuery | undefined;
	link: LinkQuery | undefined;
	/** Writes a composition of the open view that has ended. False while one runs. */
	finish: (() => boolean) | undefined;
}

/** "/query" being typed in the rich view, as positions of its document. */
export interface SlashQuery {
	from: number;
	to: number;
	query: string;
}

/** `[[query` being typed in the open view. */
export interface LinkQuery {
	query: string;
	/** Takes the keys while the menu is open. */
	keys: HTMLElement;
	/** Where the brackets stand on the screen. */
	rect(): DOMRect;
	/** Both put a link in the place of what was typed: to a document, or to a title. */
	insert(target: DocumentTarget): void;
	insertTitle(link: Wikilink): void;
}

const VIEW_KEY = "pika-text-view";
const stores = new WeakMap<DocumentSession, StoreApi<TextViewState>>();

export function viewStore(session: DocumentSession): StoreApi<TextViewState> {
	let store = stores.get(session);
	if (!store) {
		const saved = readLocal(VIEW_KEY);
		const kind: ViewKind = saved === "split" || saved === "source" ? saved : "rich";
		store = createStore<TextViewState>(() => ({
			kind,
			editor: undefined,
			editorState: undefined,
			goTo: undefined,
			top: 0,
			reading: 0,
			linkOpen: false,
			blockMenu: undefined,
			tableMenu: false,
			addImage: undefined,
			slash: undefined,
			link: undefined,
			finish: undefined,
		}));
		stores.set(session, store);
	}
	return store;
}

export function useView<T>(session: DocumentSession, select: (state: TextViewState) => T): T {
	return useStore(viewStore(session), select);
}

export function setViewKind(session: DocumentSession, kind: ViewKind): void {
	writeLocal(VIEW_KEY, kind);
	viewStore(session).setState({ kind });
}

export interface Heading {
	level: number;
	text: string;
	from: number;
}

function headingsOf(session: DocumentSession): Heading[] {
	return parsedOf(session.doc)
		.blocks.filter((block) => block.node.type.name === "heading")
		.map((block) => ({ level: block.node.attrs.level, text: block.node.textContent.trim(), from: block.from }));
}

export function useHeadings(session: DocumentSession): Heading[] {
	const [headings, setHeadings] = useState(() => headingsOf(session));
	useEffect(() => {
		const text = sourceOf(session.doc);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const onChange = () => {
			timer ??= setTimeout(() => {
				timer = undefined;
				setHeadings(headingsOf(session));
			}, 120);
		};
		setHeadings(headingsOf(session));
		text.observe(onChange);
		return () => {
			clearTimeout(timer);
			text.unobserve(onChange);
		};
	}, [session]);
	return headings;
}

const undoManagers = new WeakMap<DocumentSession, Y.UndoManager>();

/** One history for all views of a document. It holds only what was done here, never what an agent did. */
export function undoOf(session: DocumentSession): Y.UndoManager {
	let manager = undoManagers.get(session);
	if (!manager) {
		manager = new Y.UndoManager([sourceOf(session.doc), anchorsOf(session.doc)] as Y.AbstractType<unknown>[], {
			trackedOrigins: new Set([session.localOrigin]),
		});
		keepAnchors(session.doc, manager);
		undoManagers.set(session, manager);
	}
	return manager;
}

/**
 * Undo and redo write the replaced text again as new characters, and with it the anchors as they were, on the characters
 * that are gone: only this copy of the document knows which new one stands for which. So they are tied to the new ones, and
 * those that the step has written stay a part of it, for the next redo or undo to replace. An anchor that was removed since,
 * with its comment, does not come back.
 */
function keepAnchors(doc: Y.Doc, manager: Y.UndoManager): void {
	const anchors = anchorsOf(doc);
	let written: string[] = [];
	let revived: string[] = [];
	anchors.observe(({ transaction, changes }) => {
		if (transaction.origin !== manager) return;
		written = [...changes.keys.keys()];
		revived = written.filter((key) => changes.keys.get(key)?.action === "add");
	});
	manager.on("stack-item-popped", ({ type }) => {
		const start = Y.getState(doc.store, doc.clientID);
		doc.transact(() => {
			for (const key of revived) anchors.delete(key);
			renewAnchors(doc);
		}, "anchor");
		const renewed = Y.createDeleteSet();
		const own = written.flatMap((key) => {
			const id = anchors._map.get(key)?.id;
			return id && id.client === doc.clientID && id.clock >= start ? [{ clock: id.clock, len: 1 }] : [];
		});
		[written, revived] = [[], []];
		if (own.length === 0) return;
		renewed.clients.set(doc.clientID, own);
		const opposite = (type === "undo" ? manager.redoStack : manager.undoStack).at(-1);
		if (!opposite) throw new Error("An undo step has no opposite");
		opposite.insertions = Y.mergeDeleteSets([opposite.insertions, renewed]);
	});
}

/** Whether there is something to undo and to redo. */
export function useUndoState(session: DocumentSession): { canUndo: boolean; canRedo: boolean } {
	const manager = undoOf(session);
	const [subscribe] = useState(() => (listener: () => void) => {
		const events = ["stack-item-added", "stack-item-popped", "stack-cleared"] as const;
		for (const name of events) manager.on(name, listener);
		return () => {
			for (const name of events) manager.off(name, listener);
		};
	});
	const canUndo = useSyncExternalStore(subscribe, () => manager.undoStack.length > 0);
	const canRedo = useSyncExternalStore(subscribe, () => manager.redoStack.length > 0);
	return { canUndo, canRedo };
}

/** Undo and redo by key or button. Nothing happens while an input method composes: its text is not written yet. */
export function undoStep(session: DocumentSession, step: "undo" | "redo"): void {
	if (viewStore(session).getState().finish?.() === false) return;
	undoOf(session)[step]();
}
