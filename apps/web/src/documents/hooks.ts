import type { AnchorResolution, ConnectionState, DocAnchor, DocumentSession, DocumentsClient, DocumentType, Store } from "@pika/documents";
import { addressOfPlace, placeOfAnchor } from "@pika/documents/table";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { keepLoading, LateError, type LateReason } from "../lib/late";
import { leaveSession, losesEdits, takeHeld } from "./held";
import type { DocumentMode } from "./mode";
import { loadMode, type ModeLoaders } from "./registry";

export function useStore<T>(store: Store<T>): T {
	return useSyncExternalStore(
		(listener) => store.subscribe(listener),
		() => store.get(),
	);
}

/** A part of a store: renders again only when that part is another value, so `select` must not make a new object. */
export function useStorePart<T, P>(store: Store<T>, select: (value: T) => P): P {
	return useSyncExternalStore(
		(listener) => store.subscribe(listener),
		() => select(store.get()),
	);
}

/**
 * The connection without the number of unsaved edits, which every letter changes twice. What draws a whole document has to
 * use this one, or a letter renders all of it, with the docked agent.
 */
export function useSteadyConnection({ connection }: DocumentSession): Pick<ConnectionState, "state" | "error"> & { atRisk: boolean } {
	const state = useStorePart(connection, (now) => now.state);
	const error = useStorePart(connection, (now) => now.error);
	const atRisk = useStorePart(connection, losesEdits);
	return { state, atRisk, ...(error && { error }) };
}

export { isComposing, useComposition } from "../lib/composition";

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The live session of a document, left when another one is opened or the page goes away. */
export function useDocumentSession(client: DocumentsClient, id: string): DocumentSession | undefined {
	const [open, setOpen] = useState<{ id: string; session: DocumentSession }>();
	useEffect(() => {
		const session = takeHeld(client, id) ?? client.open(id);
		setOpen({ id, session });
		return () => leaveSession(client, session);
	}, [client, id]);
	return open?.id === id ? open.session : undefined;
}

export type Loaded<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "failed"; error: string; reason?: LateReason };

export function useMode(loaders: ModeLoaders, type: DocumentType | undefined): Loaded<DocumentMode> & { retry: () => void } {
	const [result, setResult] = useState<{ type: DocumentType; loaded: Loaded<DocumentMode> }>();
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		if (!type) return;
		let current = true;
		const stop = keepLoading(
			() => loadMode(loaders, type).then((value) => current && setResult({ type, loaded: { state: "ready", value } })),
			(error) => {
				console.error(`pika: the mode for ${type} documents did not load`, error);
				setResult({
					type,
					loaded: { state: "failed", error: errorText(error), ...(error instanceof LateError ? { reason: error.reason } : {}) },
				});
			},
		);
		return () => {
			current = false;
			stop();
		};
	}, [loaders, type, attempt]);
	const loaded: Loaded<DocumentMode> = result && result.type === type ? result.loaded : { state: "loading" };
	return {
		...loaded,
		retry: () => {
			setResult(undefined);
			setAttempt((n) => n + 1);
		},
	};
}

/** Where the place is now. Undefined: not known yet. That never means detached, and `onPlacesChange` tells when the answer is there. */
export function resolvePlace(session: DocumentSession, mode: DocumentMode, anchor: DocAnchor): AnchorResolution | undefined {
	if (session.anchors) return session.anchors.resolve(anchor);
	if (mode.module.type === "table") throw new Error("The session of a table has no anchors.");
	return mode.module.resolveAnchor(session.doc, anchor);
}

/** The address of the place for an agent; undefined when it is gone. A place of a table has the same address before it is found. */
export function addressOf(session: DocumentSession, mode: DocumentMode, anchor: DocAnchor): string | undefined {
	const place = resolvePlace(session, mode, anchor);
	if (place) return place.state === "attached" ? place.address : undefined;
	const named = placeOfAnchor(anchor);
	return named && addressOfPlace(named);
}

/** Calls `listener` whenever `resolvePlace` may answer something else. Returns the function that stops it. */
export function onPlacesChange(session: DocumentSession, listener: () => void): () => void {
	if (session.anchors) return session.anchors.subscribe(listener);
	session.doc.on("update", listener);
	return () => session.doc.off("update", listener);
}

/** How long after an edit the places of comments and changes are looked up again. */
const RESOLVE_DELAY_MS = 150;

/** Counts the changes of places, at most once per `RESOLVE_DELAY_MS`. */
export function useContentVersion(session: DocumentSession): number {
	const [version, setVersion] = useState(0);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const onUpdate = () => {
			timer ??= setTimeout(() => {
				timer = undefined;
				setVersion((n) => n + 1);
			}, RESOLVE_DELAY_MS);
		};
		const stop = onPlacesChange(session, onUpdate);
		// An answer of the server can arrive between the rendering that asked and this effect, and it comes only once.
		if (session.anchors) onUpdate();
		return () => {
			clearTimeout(timer);
			stop();
		};
	}, [session]);
	return version;
}

export interface Placed<T> {
	order: number;
	item: T;
	/** Undefined while it is not known. */
	place: AnchorResolution | undefined;
}

/**
 * Where each item's place is in the present content: attached ones first and in document order, detached ones last.
 * One whose place is not known stays where it was, or comes after the attached ones when it never had a place.
 */
export function usePlaced<T extends { id: string; anchor: DocAnchor }>(
	session: DocumentSession,
	mode: DocumentMode,
	items: readonly T[],
): readonly Placed<T>[] {
	const version = useContentVersion(session);
	return useMemo(() => placeAll(session, mode, items, version), [items, mode, session, version]);
}

/** The last known order of each item. A row that is scrolled away can be unknown for a moment, and its comment must not jump. */
const lastOrders = new WeakMap<DocumentSession, Map<string, number>>();

/**
 * `_version` stands for the content of the document, which changes in place. It has to be an argument: React Compiler
 * finds the dependencies of a memo itself, by what is read, and drops one that is only listed.
 */
function placeAll<T extends { id: string; anchor: DocAnchor }>(
	session: DocumentSession,
	mode: DocumentMode,
	items: readonly T[],
	_version: number,
): readonly Placed<T>[] {
	const orders = lastOrders.get(session) ?? new Map<string, number>();
	lastOrders.set(session, orders);
	const orderOf = (id: string, place: AnchorResolution | undefined): number => {
		if (!place) return orders.get(id) ?? Number.MAX_SAFE_INTEGER;
		if (place.state === "detached") return Number.MAX_VALUE;
		orders.set(id, place.order);
		return place.order;
	};
	return items
		.map((item) => {
			const place = resolvePlace(session, mode, item.anchor);
			return { item, place, order: orderOf(item.id, place) };
		})
		.sort((a, b) => a.order - b.order);
}
