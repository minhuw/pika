/**
 * A file of a worktree as the document editor needs it. The `Y.Doc` is only the model of the editor, in memory: the text
 * itself is the buffer in `EditorStore`, which the code view shows too. It has no comments, versions, or other people.
 */
import { sourceOf } from "@pika/docs-text";
import { hunks, type TextChange } from "@pika/docs-text/merge";
import {
	type AgentChange,
	type ConnectionState,
	createStore,
	type DocumentSession,
	type DocumentSummary,
	type LocalOrigin,
	type RemoteOrigin,
} from "@pika/documents";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { choiceAfter } from "../../nodes/document-sync";
import { toLf } from "../../nodes/document-text";
import { type EditorStore, type FileTab, splitLeadingBom, type SaveResult } from "../../nodes/editor";
import { undoOf } from "../modes/text/state";
import { type FileChange, FileChanges } from "./changes";
import { dropOverwritten } from "./undo";

const LIVE: ConnectionState = { state: "live", unsavedUpdates: 0, persistedLocally: true };
/** On a step of undo: the choice of the owner (`DocumentTab.step`) that it belongs to. */
const CHOICE = "pika-choice";
const never = (what: string) => (): never => {
	throw new Error(`A file has no ${what}`);
};

export interface FileSession extends DocumentSession {
	/** Keeps these marks, or all. */
	keepMarks(ids?: readonly string[]): void;
	/** Performs undo or redo on the session's own undo manager when it does not use the Markdown text manager. */
	undoStep?(which: "undo" | "redo"): void;
	/** Writes historical text as one ordinary, undoable edit and saves it; `bom` is explicit only for Git blobs. */
	restoreLocalText(text: string, relPath?: string, bom?: boolean): Promise<SaveResult>;
}

export function createFileSession(editors: EditorStore, tab: FileTab): FileSession {
	const { key } = tab;
	const doc = new Y.Doc();
	const text = sourceOf(doc);
	const localOrigin: LocalOrigin = { kind: "local" };
	/** Not `localOrigin`, so that undo never takes back what others wrote. */
	const diskOrigin: RemoteOrigin = { kind: "remote" };
	const changes = createStore<AgentChange[]>([]);
	const maker = new FileChanges();
	let listed: FileChange[] = [];
	let generation = tab.document?.generation ?? 0;
	let step = tab.document?.step ?? 0;
	let seen: { marks: unknown; text: string } | undefined;
	let pendingBom: boolean | undefined;

	const current = (): FileTab | undefined => {
		const now = editors.tab(key);
		return now?.kind === "file" && now.tabIncarnation === tab.tabIncarnation && now.body.kind === "text" ? now : undefined;
	};

	/**
	 * Brings the buffer into the editor. What others wrote comes change by change, so that a caret between two of them
	 * stays where it is, and stays out of undo. When the owner chose something, as in the bar above the text, only the
	 * owner's part of it is a step of undo.
	 */
	const follow = () => {
		const now = current();
		if (now?.body.kind !== "text") return;
		const { document } = now;
		const undo = undoOf(session);
		const next = toLf(now.body.text);
		const make = ({ from, to, insert }: TextChange) => {
			if (to > from) text.delete(from, to - from);
			if (insert) text.insert(from, insert);
		};
		const fresh = document !== undefined && document.generation !== generation;
		const chosen = document && choiceAfter(step, document, next);
		if (document) ({ generation, step } = document);
		for (const change of hunks(text.toString(), chosen ?? next).reverse()) {
			dropOverwritten(undo, text, change);
			doc.transact(() => make(change), diskOrigin);
		}
		if (fresh) {
			// Steps from before belong to the text of another branch.
			undo.clear();
		}
		if (chosen !== undefined) {
			const steps = undo.undoStack.length;
			undo.stopCapturing();
			doc.transact(() => hunks(chosen, next).reverse().forEach(make), localOrigin);
			undo.stopCapturing();
			if (undo.undoStack.length > steps) undo.undoStack.at(-1)!.meta.set(CHOICE, step);
		}
		if (!document) return;
		if (seen?.marks === document.marks && (document.marks.length === 0 || seen.text === next)) return;
		seen = { marks: document.marks, text: next };
		const made = maker.of(doc, document.marks);
		const same = made.length === listed.length && made.every((each, index) => each === listed[index]);
		listed = made;
		if (!same) changes.set(made.map(({ change }) => change));
	};
	const marksOf = (id: string): readonly string[] => listed.find(({ change }) => change.id === id)?.marks ?? [];

	const noAssets = async (): Promise<never> => {
		throw new Error("Images cannot be stored beside a file here yet. Put the image into the folder and write its path");
	};
	const summary: DocumentSummary = { id: key, type: "text", title: tab.name, createdAt: 0, updatedAt: 0, openThreads: 0 };
	const session: FileSession = {
		id: key,
		summary: createStore<DocumentSummary | undefined>(summary),
		doc,
		localOrigin,
		awareness: new Awareness(doc),
		readOnly: false,
		connection: createStore(LIVE),
		presence: createStore([]),
		threads: createStore([]),
		changes,
		batches: createStore([]),
		assets: { upload: noAssets, get: noAssets, url: noAssets, copyFrom: noAssets },
		createThread: never("comments"),
		reply: never("comments"),
		editMessage: never("comments"),
		deleteThread: never("comments"),
		resolve: never("comments"),
		reopen: never("comments"),
		sendThreads: never("comments"),
		announce: never("comments"),
		keepMarks(ids) {
			const marks = (current()?.document?.marks ?? []).filter(({ id }) => ids?.includes(id) ?? true);
			if (marks.length === 0) return;
			editors.keepMarks(
				key,
				marks.map(({ id }) => id),
			);
		},
		keepChange: (id) => session.keepMarks(marksOf(id)),
		revertChange: async (id) => {
			const marks = marksOf(id);
			if (marks.length === 0) return { ok: false, reason: "conflict", detail: "The text was changed since." };
			editors.undoMarks(key, marks);
			return { ok: true };
		},
		async restoreLocalText(next, _relPath, bom) {
			const { bodyText } = splitLeadingBom(next);
			const current = text.toString();
			const currentTab = editors.tab(key);
			const currentBom = currentTab?.kind === "file" && currentTab.body.kind === "text" ? currentTab.body.hasLeadingBom : false;
			const targetBom = bom ?? currentBom;
			if (current !== bodyText) {
				pendingBom = bom;
				const undo = undoOf(session);
				undo.stopCapturing();
				doc.transact(() => {
					for (const change of hunks(current, bodyText).reverse()) {
						if (change.to > change.from) text.delete(change.from, change.to - change.from);
						if (change.insert) text.insert(change.from, change.insert);
					}
				}, localOrigin);
				undo.stopCapturing();
				pendingBom = undefined;
			} else if (currentBom !== targetBom) {
				editors.editDocument(key, bodyText, undefined, undefined, targetBom);
			}
			return editors.save(key);
		},
		listVersions: never("versions"),
		createVersion: never("versions"),
		nameVersion: never("versions"),
		openVersion: never("versions"),
		restoreVersion: never("versions"),
		stored: never("comments"),
		flush: async () => void (await editors.save(key)),
		close() {
			unsubscribe();
			text.unobserve(write);
			session.awareness.destroy();
			doc.destroy();
		},
	};
	const write = (event: Y.YTextEvent) => {
		const { origin } = event.transaction;
		if (origin === diskOrigin) return;
		const undo = undoOf(session);
		const bom = pendingBom;
		pendingBom = undefined;
		if (origin === undo) {
			editors.editDocument(key, text.toString(), undo.undoing ? "undo" : "redo", undo.currStackItem?.meta.get(CHOICE));
		} else editors.editDocument(key, text.toString(), undefined, undefined, bom);
	};
	// Undo makes a new step for redo, and redo one for undo: it is still the same choice.
	undoOf(session).on("stack-item-added", ({ stackItem, origin }) => {
		const undo = undoOf(session);
		const choice = origin === undo ? undo.currStackItem?.meta.get(CHOICE) : undefined;
		if (choice !== undefined) stackItem.meta.set(CHOICE, choice);
	});
	follow();
	text.observe(write);
	const unsubscribe = editors.subscribe(follow);
	return session;
}
