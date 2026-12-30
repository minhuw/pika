/**
 * Documents that were left before their edits were stored. The session is the only copy of an edit that is neither on
 * the server nor on this device, and a write to this device can still fail after the view is gone. So a session with
 * unsaved edits outlives its view, however that was left: it goes on saving, and opening the document gives it back.
 *
 * It lives as long as the page. The browser asks before a reload or a closed tab; a crash loses it.
 */
import {
	type ConnectionState,
	createStore,
	type DocumentSession,
	type DocumentsClient,
	type Store,
	type WritableStore,
} from "@pika/documents";

/**
 * Whether closing the document would throw edits away: they are neither on the server nor kept on this device. What this
 * device keeps stays also when the document was deleted elsewhere, until the owner discards it in the list.
 */
export const losesEdits = ({ unsavedUpdates, persistedLocally, atRisk }: ConnectionState): boolean =>
	atRisk ?? (unsavedUpdates > 0 && !persistedLocally);

export const edits = (count: number): string => (count === 1 ? "1 edit" : `${count} edits`);
/** The title and the list say the same. Without a number for typed text, of which each key is stored. */
export const notSaved = (count: number | undefined): string => (count === undefined ? "Edits not saved" : `${edits(count)} not saved`);

interface HeldSessions {
	byId: Map<string, { session: DocumentSession; release: () => void }>;
	/** The sessions whose edits exist nowhere else. */
	atRisk: WritableStore<readonly DocumentSession[]>;
}

const heldByClient = new WeakMap<DocumentsClient, HeldSessions>();
const discarded = new WeakSet<DocumentSession>();

function heldOf(client: DocumentsClient): HeldSessions {
	let held = heldByClient.get(client);
	if (!held) {
		held = { byId: new Map(), atRisk: createStore<readonly DocumentSession[]>([]) };
		heldByClient.set(client, held);
	}
	return held;
}

function update({ byId, atRisk }: HeldSessions): void {
	atRisk.set([...byId.values()].map(({ session }) => session).filter((session) => losesEdits(session.connection.get())));
}

/** A refused document saves nothing any more, and what this device keeps of it is there when it is opened again. */
function mustStay(session: DocumentSession): boolean {
	const connection = session.connection.get();
	return losesEdits(connection) || (connection.unsavedUpdates > 0 && connection.state !== "rejected");
}

/** The view of the session is gone. */
export function leaveSession(client: DocumentsClient, session: DocumentSession): void {
	if (discarded.has(session) || !mustStay(session)) return session.close();
	// Nobody hears of a refusal any more, so the table keeps it.
	session.table?.leave?.();
	const held = heldOf(client);
	const release = session.connection.subscribe(() => {
		if (mustStay(session)) return update(held);
		takeHeld(client, session.id);
		// Not inside the session's own answer to the server.
		queueMicrotask(() => session.close());
	});
	held.byId.set(session.id, { session, release });
	update(held);
}

/** The session that was left with unsaved edits, for a new view of the document. */
export function takeHeld(client: DocumentsClient, id: string): DocumentSession | undefined {
	const held = heldOf(client);
	const entry = held.byId.get(id);
	if (!entry) return undefined;
	entry.release();
	held.byId.delete(id);
	update(held);
	return entry.session;
}

/** The owner chose to lose the unsaved edits: `leaveSession` closes this one. */
export const discardEdits = (session: DocumentSession): void => {
	discarded.add(session);
	session.discardUnsaved?.();
};

export const editsAtRisk = (client: DocumentsClient): Store<readonly DocumentSession[]> => heldOf(client).atRisk;
