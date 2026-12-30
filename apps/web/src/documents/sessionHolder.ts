/**
 * Maps any `DocumentSession` (cloud `LiveSession`, local `FileSession`/`FolderSession`, row-page text session,
 * or mock test session) to its `@pika/outbox` `HolderRef` and optional place suffix (e.g. `"on the page of “Library”"`).
 */
import type { DocumentSession } from "@pika/documents";
import { createMemoryDevice, Outbox } from "@pika/outbox";
import { useEffect, useState } from "react";
import { type HolderRef, type ReturnedFieldEntry, resolveHolder, returnedFieldEntries } from "../lib/useField";

const boundHolders = new WeakMap<DocumentSession, HolderRef>();
const boundPlaces = new WeakMap<DocumentSession, () => string>();

/** Binds an explicit `HolderRef` (and optional place suffix) to a session that has no `.holder` of its own. */
export function bindSessionHolder(session: DocumentSession, holder: HolderRef, place?: () => string): void {
	boundHolders.set(session, holder);
	if (place) boundPlaces.set(session, place);
}

/** Optional place suffix for fields inside a sub-session (e.g. a table row page). */
export function sessionPlaceOf(session: DocumentSession): string | undefined {
	return boundPlaces.get(session)?.();
}

/** The `@pika/outbox` `HolderRef` backing `session` (falls back to an in-memory holder for isolated mock sessions). */
export function sessionHolderOf(session: DocumentSession): HolderRef {
	if (session.holder) return session.holder;
	let ref = boundHolders.get(session);
	if (!ref) {
		const outbox = new Outbox(createMemoryDevice(), { openThrottleMs: 0, beforeUnload: false });
		ref = outbox.open(`doc:${session.id}`);
		boundHolders.set(session, ref);
	}
	return ref;
}

const EMPTY: readonly ReturnedFieldEntry[] = [];

/** Reactive list of `returned` field/title entries on `session`'s holder. */
export function useReturnedFields(session: DocumentSession, kinds: readonly string[] = ["field", "title"]): readonly ReturnedFieldEntry[] {
	const ref = sessionHolderOf(session);
	const key = kinds.join(",");
	const [items, setItems] = useState<readonly ReturnedFieldEntry[]>(() => {
		const found = returnedFieldEntries(resolveHolder(ref), kinds);
		return found.length === 0 ? EMPTY : found;
	});

	useEffect(() => {
		let stopHolder: (() => void) | undefined;
		const publish = () => {
			const next = returnedFieldEntries(resolveHolder(ref), kinds);
			setItems((prev) => {
				if (
					prev.length === next.length &&
					prev.every(
						(item, i) =>
							item.id === next[i]!.id &&
							item.text === next[i]!.text &&
							item.reason === next[i]!.reason &&
							item.label === next[i]!.label &&
							item.unkept === next[i]!.unkept,
					)
				) {
					return prev;
				}
				return next.length === 0 ? EMPTY : next;
			});
		};
		const attach = () => {
			stopHolder?.();
			const holder = resolveHolder(ref);
			if (!holder) return;
			const s1 = holder.entries.subscribe(publish);
			const s2 = holder.atRisk.subscribe(publish);
			const s3 = holder.ended.subscribe(publish);
			stopHolder = () => {
				s1();
				s2();
				s3();
			};
			publish();
		};
		attach();
		const stopRef = "subscribe" in ref && !("write" in ref) ? ref.subscribe(attach) : undefined;
		return () => {
			stopRef?.();
			stopHolder?.();
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ref, key]);

	return items;
}
