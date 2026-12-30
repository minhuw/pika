/** Leads the owner to what the undo of a decision in Review changed, as undo and redo of their own steps do. */
import type { DocAnchor, DocumentSession, RemoteOrigin, RevertResult } from "@pika/documents";
import { anchorsOf } from "@pika/documents";
import type * as Y from "yjs";
import { type Changed, countPlaces } from "./canvas/changedPlace";
import { onPlacesChange, resolvePlace } from "./hooks";
import type { DocumentMode, ModeHandle } from "./mode";
import { composingNow } from "./modes/table/composing";

/** How long to wait for an update that comes after the answer, and for the places of rows that are not loaded. */
const LATE_MS = 2_000;
/** Of the places of one change, how many are tried when the first ones are gone. */
const TRIES = 5;

type Found = { changed?: Changed | undefined; anchors: readonly DocAnchor[] };

/** Distinct row, column or file key for counting how many places a non-canvas undo touched. */
function anchorPlace(anchor: DocAnchor): string | undefined {
	const data = anchor.data as { rowId?: string; row?: string; columnId?: string; fileId?: string } | null;
	if (typeof data?.rowId === "string") return `row:${data.rowId}`;
	if (typeof data?.row === "string") return `row:${data.row}`;
	if (typeof data?.columnId === "string") return `col:${data.columnId}`;
	if (typeof data?.fileId === "string") return `file:${data.fileId}`;
	return undefined;
}

/**
 * What `read` says of the update with which the server undid the change, or undefined when none came.
 *
 * The update has no name of its own. But the server sends it, then the change as reverted, in one step and on one connection. So it is
 * the last update of nobody named before the change is told as reverted, and what others wrote before or after it is not it.
 */
function undoOf<T>(
	session: DocumentSession,
	changeId: string,
	read: (transaction: Y.Transaction) => T,
): { found: Promise<T | undefined>; stop(): void } {
	let last: T | undefined;
	let stop = () => {};
	const isReverted = () => session.changes.get().some(({ id, status }) => id === changeId && status === "reverted");
	const found = new Promise<T | undefined>((resolve) => {
		// Another window was first, so this one changes nothing.
		if (isReverted()) return resolve(undefined);
		const anchors = anchorsOf(session.doc);
		const look = (transaction: Y.Transaction) => {
			const origin = transaction.origin as Partial<RemoteOrigin> | null;
			if (origin?.kind !== "remote" || origin.changeId) return;
			if (transaction.changed.size === 0) last = undefined;
			else if ([...transaction.changed.keys()].some((type) => (type as unknown) !== anchors)) last = read(transaction);
		};
		session.doc.on("afterTransaction", look);
		const stopChanges = session.changes.subscribe(() => isReverted() && end(last));
		const end = (value: T | undefined) => {
			session.doc.off("afterTransaction", look);
			stopChanges();
			resolve(value);
		};
		stop = () => end(undefined);
	});
	return { found, stop: () => stop() };
}

export interface UndoneView {
	/** `session.revertChange`, and remembers what it changed. */
	revertChange(changeId: string): Promise<RevertResult>;
	/** How many slides, pages, rows or files the undone changes touched, as far as it is known now. */
	readonly places: number;
	/** Shows the first place of them all, once. Not when the owner has gone on since, or an input method writes. */
	show(): void;
	/** The same for proposals that are open again: the shell shows them as it does for "Next change". */
	showProposals(ids: readonly string[]): void;
}

/** One for each time that the owner presses Undo. `deleted`: places of rows that the decision deleted. */
export function followUndo(
	{
		session,
		mode,
		handle,
		openProposals,
	}: {
		session: DocumentSession;
		mode: DocumentMode;
		handle: () => ModeHandle | undefined;
		openProposals: (ids: readonly string[], isFree: () => boolean, done: () => void) => void;
	},
	deleted: readonly DocAnchor[] = [],
): UndoneView {
	const undone: Found[] = [];
	const waiting: Promise<void>[] = [];
	let addedDeleted = false;
	let hasGoneOn = false;
	const goOn = () => {
		hasGoneOn = true;
	};
	const acts = ["pointerdown", "keydown", "wheel"] as const;
	for (const type of acts) window.addEventListener(type, goOn, { capture: true, once: true, passive: true });
	const isFree = () => !hasGoneOn && !composingNow();
	const end = () => {
		for (const type of acts) window.removeEventListener(type, goOn, true);
	};
	return {
		async revertChange(changeId) {
			const anchors = session.changes.get().find(({ id }) => id === changeId)?.anchors ?? [];
			const wasReverted = session.changes.get().some(({ id, status }) => id === changeId && status === "reverted");
			const { found, stop } = undoOf(
				session,
				changeId,
				(transaction): Found => ({
					changed: handle()?.readChange?.(transaction),
					anchors: mode.changedPlaces?.(transaction) ?? [],
				}),
			);
			let result: RevertResult | undefined;
			try {
				result = await session.revertChange(changeId);
				return result;
			} finally {
				if (!result?.ok || wasReverted) stop();
				// Its rows are not in the document, so no update tells what changed.
				else if (session.table) {
					stop();
					const extra = addedDeleted ? [] : deleted;
					addedDeleted = true;
					undone.push({ anchors: [...anchors, ...extra] });
				} else {
					const timer = setTimeout(stop, LATE_MS);
					const done = found.then((entry) => {
						clearTimeout(timer);
						if (entry) undone.push(entry);
					});
					waiting.push(done);
					// What came before the answer is there now.
					await Promise.race([done, Promise.resolve()]);
				}
			}
		},
		get places() {
			const changes = undone.flatMap(({ changed }) => changed ?? []);
			if (changes.length > 0) return countPlaces(changes);
			return new Set(undone.flatMap(({ anchors }) => anchors.flatMap((anchor) => anchorPlace(anchor) ?? []))).size;
		},
		show() {
			void Promise.all(waiting)
				.then(async () => {
					if (!isFree()) return;
					const view = handle();
					const changes = undone.flatMap(({ changed }) => changed ?? []);
					if (changes.length > 0) view?.showChange?.(changes);
					else if (view)
						await showFirst(
							session,
							mode,
							view,
							undone.flatMap(({ anchors }) => anchors),
							isFree,
						);
				})
				// The undo itself is done, and its message must stay.
				.catch((error: unknown) => console.error("pika: the undone change could not be shown", error))
				.finally(end);
		},
		showProposals(ids) {
			if (ids.length > 0) openProposals(ids, isFree, end);
			else end();
		},
	};
}

/** Viewport rectangle of a non-empty element, for checking whether a place is already in view. */
function visibleBounds(element: HTMLElement | null | undefined): DOMRect | undefined {
	const rect = element?.getBoundingClientRect();
	return rect && rect.width > 0 && rect.height > 0 ? rect : undefined;
}

/** The first in the document of the places that are still there. Nothing when one of them is already in view. */
async function showFirst(
	session: DocumentSession,
	mode: DocumentMode,
	view: ModeHandle,
	anchors: readonly DocAnchor[],
	isFree: () => boolean,
): Promise<void> {
	if (anchors.length === 0) return;
	const places = () => anchors.map((anchor) => ({ anchor, place: resolvePlace(session, mode, anchor) }));
	await new Promise<void>((resolve) => {
		const look = () => {
			if (places().some(({ place }) => !place)) return;
			stop();
			clearTimeout(timer);
			resolve();
		};
		const stop = onPlacesChange(session, look);
		const timer = setTimeout(() => {
			stop();
			resolve();
		}, LATE_MS);
		look();
	});
	const areas = [
		visibleBounds(view.noteArea),
		visibleBounds(view.noteArea?.parentElement?.querySelector<HTMLElement>("[data-row-page]")),
	].filter((rect): rect is DOMRect => rect !== undefined);
	const isSeen = (anchor: DocAnchor): boolean => {
		if (areas.length === 0) return false;
		const rect = view.rectOf(anchor);
		if (!rect) return false;
		const [x, y] = [rect.left + rect.width / 2, rect.top + rect.height / 2];
		return areas.some((area) => x > area.left && x < area.right && y > area.top && y < area.bottom);
	};
	if (anchors.some(isSeen)) return;
	const orderOf = ({ place }: ReturnType<typeof places>[number]) => (place?.state === "attached" ? place.order : Number.MAX_VALUE);
	const sorted = places().sort((a, b) => orderOf(a) - orderOf(b));
	for (const { anchor } of sorted.slice(0, TRIES)) {
		if (!isFree()) return;
		if (await view.reveal(anchor, false)) return;
	}
}
