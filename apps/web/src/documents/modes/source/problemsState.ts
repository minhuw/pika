/** Whether the problems list of a document is open. Closed by default, remembered per document. */
import { createStore, type DocumentSession, type Store } from "@pika/documents";

type Flag = Store<boolean> & { set(value: boolean): void };

const openBySession = new WeakMap<DocumentSession, Flag>();

export function problemsOpenOf(session: DocumentSession): Flag {
	let store = openBySession.get(session);
	if (!store) openBySession.set(session, (store = createStore(false)));
	return store!;
}

export function setProblemsOpen(session: DocumentSession, open: boolean): void {
	const store = problemsOpenOf(session);
	if (store.get() !== open) store.set(open);
}

export function toggleProblemsOpen(session: DocumentSession): void {
	setProblemsOpen(session, !problemsOpenOf(session).get());
}

/** A DOM id for `aria-controls`, unique for the document. */
export function problemsIdOf(session: DocumentSession): string {
	const id = typeof session.id === "string" && session.id.length > 0 ? session.id : "document";
	return `problems-${id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}
