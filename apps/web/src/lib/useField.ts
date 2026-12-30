/**
 * Shared outbox-backed editable field primitive (`OutboxField` + `useField`) over `@pika/outbox`'s `OpenField`.
 *
 * RULE FOR NEW TEXT FIELDS:
 * Every user-typed field whose words must survive a reload, tab close, offline period, or refusal MUST go
 * through `useField` / `OutboxField` / `OpenField` on `@pika/outbox` (`outboxForScope`). Never add ad-hoc
 * `localStorage` keys, custom IndexedDB stores, or shadow draft maps for user text.
 *
 * Used by every editable field that writes on leave or confirmation: document titles, version names, chart data cells,
 * diagram/Typst names, formulas, Markdown source blocks, web page elements, and bot identity files (`SOUL.md` / `MEMORY.md`).
 *
 * Contract guarantees:
 * - Untouched fields write nothing.
 * - Every non-trivial edit lives in one `open` entry on its `Holder` (disappearing on revert, discard, or successful write).
 * - Words that cannot be written transition `open -> returned` (`giveBack`) and appear once in "Only here".
 * - Reopening a field claims its `returned` entry (`returned -> open` with `prior`) so it leaves "Only here" while open.
 * - Leaving the page (`pagehide`, `beforeunload`, `visibilitychange`) or view (`finishFields`) finishes open fields without
 *   cutting short an IME composition over a selection (`wholeWords`).
 */
import { type Entry, type Holder, OpenField, type Store } from "@pika/outbox";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export type HolderRef = Holder | Store<Holder>;

function isHolderStore(value: HolderRef): value is Store<Holder> {
	return "get" in value && "subscribe" in value && !("write" in value);
}

export function resolveHolder(ref: HolderRef | undefined): Holder | undefined {
	if (!ref) return undefined;
	return isHolderStore(ref) ? ref.get() : ref;
}

export interface FieldEntryData {
	/** Human-readable label shown in "Only here" (e.g. "Title of the document", "Chart data (Q1)"). */
	readonly label: string;
	/** What the field began with when editing started. */
	readonly began: string;
	/** Optional caller metadata to re-locate the place (e.g. `HeldElement` in web pages). */
	readonly held?: unknown;
}

export interface ReturnedFieldEntry {
	readonly id: string;
	readonly kind: string;
	readonly key: string;
	readonly label: string;
	readonly text: string;
	readonly reason: string;
	readonly began: string;
	readonly held?: unknown;
	readonly at: number;
	readonly unkept?: true;
}

export function isFieldEntryData(value: unknown): value is FieldEntryData {
	if (typeof value !== "object" || value === null) return false;
	const { label, began } = value as Partial<FieldEntryData>;
	return typeof label === "string" && typeof began === "string";
}

/** Finds the newest `returned` entry of `kind` and `key` on `holder`. */
export function findReturnedField(holderRef: HolderRef | undefined, key: string, kind = "field"): Entry<FieldEntryData> | undefined {
	const holder = resolveHolder(holderRef);
	if (!holder) return undefined;
	let best: Entry<FieldEntryData> | undefined;
	for (const entry of holder.entries.get()) {
		if (entry.kind !== kind || entry.key !== key || entry.state !== "returned") continue;
		if (!isFieldEntryData(entry.data)) continue;
		if (!best || entry.at >= best.at) best = entry as Entry<FieldEntryData>;
	}
	return best;
}

/** Lists all `returned` field/title entries on `holder` for "Only here". */
export function returnedFieldEntries(holder: Holder | undefined, kinds: readonly string[] = ["field", "title"]): ReturnedFieldEntry[] {
	if (!holder) return [];
	const unkept = holder.atRisk.get() || holder.ended.get() !== undefined;
	const out: ReturnedFieldEntry[] = [];
	for (const entry of holder.entries.get()) {
		if (entry.state !== "returned" || !kinds.includes(entry.kind)) continue;
		if (!isFieldEntryData(entry.data)) continue;
		out.push({
			id: entry.id,
			kind: entry.kind,
			key: entry.key ?? entry.id,
			label: entry.data.label,
			text: entry.words,
			reason: entry.reason ?? "it was not saved",
			began: entry.data.began,
			...(entry.data.held !== undefined && { held: entry.data.held }),
			at: entry.at,
			...(unkept && { unkept: true as const }),
		});
	}
	return out;
}

/** Discards one field/title entry according to its current outbox state (Rule 3). */
export function discardFieldEntry(holderRef: HolderRef | undefined, id: string): Promise<boolean> {
	const holder = resolveHolder(holderRef);
	if (!holder) return Promise.resolve(false);
	const entry = holder.get(id);
	if (!entry) return Promise.resolve(false);
	if (entry.state === "returned") return holder.claimReturned(id, "removed").catch(() => false);
	if (entry.state === "open") {
		return holder
			.letGo([id], { because: "cancelled" })
			.then(() => true)
			.catch(() => false);
	}
	if (entry.state === "pending") {
		return holder
			.letGo([id], { because: "discarded" })
			.then(() => true)
			.catch(() => false);
	}
	return Promise.resolve(false);
}

/** Removes any `returned` entry matching `key` whose trimmed text already matches the confirmed `value`. */
export function settleFieldEntry(holderRef: HolderRef | undefined, key: string, value: string, kind = "title"): void {
	const holder = resolveHolder(holderRef);
	if (!holder) return;
	const target = value.trim();
	for (const entry of holder.entries.get()) {
		if (entry.kind === kind && entry.key === key && entry.state === "returned" && entry.words.trim() === target) {
			void holder.claimReturned(entry.id, "removed").catch(() => {});
		}
	}
}

// --- IME composition-over-selection protection -----------------------------------------------------------------

/** What the last composition began over. The page can end, or the field go, without an end of the composition. */
let over: { field: HTMLInputElement | HTMLTextAreaElement; value: string; emptied: string } | undefined;
if (typeof window !== "undefined") {
	window.addEventListener(
		"compositionstart",
		({ target: field }) => {
			over = undefined;
			if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
			const { value, selectionStart: from, selectionEnd: to } = field;
			if (from !== null && to !== null && from < to) over = { field, value, emptied: value.slice(0, from) + value.slice(to) };
		},
		true,
	);
	// After the field has heard of it.
	window.addEventListener("compositionend", () => (over = undefined));
}

/**
 * `words` as a composition that ends now leaves them: letters on the screen stay, but where none is left the text
 * that it began over is there, and not a gap (`FieldHistory` puts it back when the field hears of the end).
 */
export const wholeWords = (words: string): string =>
	over?.field.isConnected && over.field.value === words && over.emptied === words ? over.value : words;

// --- Page-end & view-unmount registry --------------------------------------------------------------------------

const openFields = new Set<OutboxField>();
const finishAll = () => {
	for (const field of [...openFields]) field.finish();
};
const onHidden = () => void (document.visibilityState === "hidden" && finishAll());

function register(field: OutboxField): void {
	if (openFields.size === 0 && typeof window !== "undefined") {
		window.addEventListener("pagehide", finishAll);
		// Before the question whether the page may go, which depends on what could be kept.
		window.addEventListener("beforeunload", finishAll, true);
		document.addEventListener("visibilitychange", onHidden);
	}
	openFields.add(field);
}

function unregister(field: OutboxField): void {
	if (!openFields.delete(field) || openFields.size > 0 || typeof window === "undefined") return;
	window.removeEventListener("pagehide", finishAll);
	window.removeEventListener("beforeunload", finishAll, true);
	document.removeEventListener("visibilitychange", onHidden);
}

/** Finishes every open `OutboxField` owned by `owner` (e.g. when a ProseMirror view unmounts while its session lives). */
export function finishFields(owner: object): void {
	for (const field of [...openFields]) if (field.owner === owner) field.finish();
}

// --- Imperative OutboxField over OpenField ---------------------------------------------------------------------

export interface OutboxFieldPlace {
	readonly key: string;
	readonly label: string;
	readonly held?: unknown;
	/** Cheap validation while typing; returns reason without mutating the target. */
	check?(words: string): string | undefined;
	/** Writes the words synchronously; returns reason if it cannot (nothing written then). */
	write(words: string): string | undefined;
}

export interface OutboxFieldOptions {
	readonly owner?: object;
	readonly kind?: string;
	readonly idPrefix?: string;
	/** Suffix appended to `place.label` (e.g. `"on the page of “Library”"`), captured at open time. */
	readonly where?: string;
	/** Previously returned entry to resume (`returned -> open`). */
	readonly resumed?: Entry<FieldEntryData>;
}

const UNWRITTEN_ON_LEAVE = "it was not saved before you left";

export class OutboxField {
	readonly owner: object | undefined;
	readonly finish: () => void;
	readonly #holderRef: HolderRef;
	readonly #place: () => OutboxFieldPlace;
	readonly #where: string;
	readonly #openField: OpenField<FieldEntryData>;
	readonly #resumed: Entry<FieldEntryData> | undefined;
	#reason: string | undefined;
	#ended = false;
	began: string;
	words: string;

	constructor(holderRef: HolderRef, place: () => OutboxFieldPlace, began: string, finish: () => void, options: OutboxFieldOptions = {}) {
		this.#holderRef = holderRef;
		this.#place = place;
		this.owner = options.owner;
		this.finish = finish;
		this.#where = options.where ? ` ${options.where}` : "";
		this.#resumed = options.resumed;
		this.#reason = options.resumed?.reason;
		this.began = began;
		this.words = options.resumed?.words ?? began;
		this.#openField = new OpenField<FieldEntryData>(holderRef, {
			kind: options.kind ?? "field",
			idPrefix: options.idPrefix ?? "fld",
			...(options.resumed?.key !== undefined && { key: options.resumed.key }),
		});
	}

	get unkept(): boolean {
		const holder = resolveHolder(this.#holderRef);
		return (
			this.#openField.unkept.get() || Boolean(this.#openField.id && holder && (holder.atRisk.get() || holder.ended.get() !== undefined))
		);
	}

	/** Mounts the field: listens for page end and claims any resumed `returned` entry to `open`. */
	open(): void {
		register(this);
		if (this.#resumed && resolveHolder(this.#holderRef)?.get(this.#resumed.id)?.state === "returned") {
			void this.#openField.reopen(this.#resumed).catch(() => {});
		}
	}

	#data(): FieldEntryData {
		const { label, held } = this.#place();
		return {
			label: label + this.#where,
			began: this.began,
			...(held !== undefined && { held }),
		};
	}

	#drop(): void {
		this.#openField.discard();
		this.#reason = undefined;
	}

	/** Every change. Stores non-trivial changes as `open` on the holder; reverting to `began` cancels the entry. */
	typed(words: string): void {
		this.words = words;
		const full = wholeWords(words);
		if (full === this.began) {
			this.#drop();
			return;
		}
		const place = this.#place();
		const reason = place.check ? place.check(full) : this.#reason;
		this.#reason = reason;
		this.#openField.type(full, this.#data(), { key: place.key, reason });
	}

	/** Writes the words synchronously unless unchanged. Returns refusal reason if it could not be written (stays `open`). */
	commit(typed = this.words): string | undefined {
		const full = wholeWords(typed);
		this.words = full;
		if (full === this.began) {
			this.#drop();
			return undefined;
		}
		const place = this.#place();
		const reason = place.write(full);
		if (reason === undefined) {
			this.#drop();
			this.began = full;
		} else {
			this.#reason = reason;
			this.#openField.type(full, this.#data(), { key: place.key, reason });
		}
		return reason;
	}

	/** The field unmounts/leaves. Tries to write; if refused, transitions `open -> returned` (`giveBack`) so "Only here" lists it. */
	leave(words = this.words): string | undefined {
		if (this.#ended) return undefined;
		this.#ended = true;
		unregister(this);
		const full = wholeWords(words);
		this.words = full;
		if (full === this.began) {
			this.#drop();
			this.#openField.dispose();
			return undefined;
		}
		const place = this.#place();
		const reason = place.write(full);
		if (reason === undefined) {
			this.#drop();
			this.began = full;
		} else {
			this.#reason = reason;
			this.#openField.giveBack(reason, this.#data(), full);
		}
		this.#openField.dispose();
		return reason;
	}

	/** Target disappeared before `leave`: stores remaining words as `returned` with `reason` and closes. */
	lost(reason: string): void {
		if (this.#ended) return;
		this.#ended = true;
		unregister(this);
		const full = wholeWords(this.words);
		this.words = full;
		if (full !== this.began) {
			this.#reason = reason || UNWRITTEN_ON_LEAVE;
			this.#openField.giveBack(this.#reason, this.#data(), full);
		} else {
			this.#drop();
		}
		this.#openField.dispose();
	}

	/** User explicitly discarded (Escape) or finished after writing. */
	discard(): void {
		this.#ended = true;
		unregister(this);
		this.#drop();
		this.#openField.dispose();
	}
}

// --- React hook: useField --------------------------------------------------------------------------------------

export interface UseFieldOptions extends OutboxFieldPlace {
	/** Current committed value shown until the owner edits or a returned entry is resumed. */
	readonly value: string;
	readonly kind?: string;
	readonly idPrefix?: string;
	readonly owner?: object;
	readonly where?: string;
	/** Called when the words were written or discarded. */
	onEnd?(): void;
}

interface FieldViewState {
	words: string;
	began: string;
	reason?: string | undefined;
}

/**
 * Controlled editable field backed by `@pika/outbox` (`OpenField` on `holderRef`).
 * Give the component a React `key` matching what the field edits.
 */
export function useField(holderRef: HolderRef, options: UseFieldOptions) {
	const kind = options.kind ?? "field";
	const [draft, setDraft] = useState<FieldViewState | null>(() => {
		const resumed = findReturnedField(holderRef, options.key, kind);
		return resumed ? { words: resumed.words, began: resumed.data.began, reason: resumed.reason } : null;
	});
	const [unkept, setUnkept] = useState(false);
	const fieldRef = useRef<OutboxField | null>(null);
	const latest = useRef(options);
	useLayoutEffect(() => {
		latest.current = options;
	});

	const close = () => {
		fieldRef.current = null;
		setDraft(null);
		setUnkept(false);
		latest.current.onEnd?.();
	};

	const commit = (): void => {
		const now = fieldRef.current;
		if (!now) return latest.current.onEnd?.();
		const reason = now.commit();
		if (reason !== undefined) {
			setUnkept(now.unkept);
			return setDraft({ words: now.words, began: now.began, reason });
		}
		now.discard();
		close();
	};

	const begin = (began: string, resumed?: Entry<FieldEntryData>): OutboxField => {
		const opts = latest.current;
		const made = new OutboxField(holderRef, () => latest.current, began, commit, {
			...(opts.owner !== undefined && { owner: opts.owner }),
			...(opts.kind !== undefined && { kind: opts.kind }),
			...(opts.idPrefix !== undefined && { idPrefix: opts.idPrefix }),
			...(opts.where !== undefined && { where: opts.where }),
			...(resumed !== undefined && { resumed }),
		});
		made.open();
		fieldRef.current = made;
		return made;
	};

	const beginNow = useRef(begin);
	useLayoutEffect(() => {
		beginNow.current = begin;
	});

	const { key } = options;
	useLayoutEffect(() => {
		const resumed = findReturnedField(holderRef, key, kind);
		if (resumed) beginNow.current(resumed.data.began, resumed);
		return () => {
			// React sends no blur for a field that it removes.
			fieldRef.current?.leave();
			fieldRef.current = null;
		};
	}, [holderRef, key, kind]);

	// Watch holder `ready` / entries so an asynchronously loaded returned entry (after IDB reload) resumes cleanly if untouched.
	useEffect(() => {
		let stopHolder: (() => void) | undefined;
		const sync = () => {
			if (fieldRef.current) {
				setUnkept(fieldRef.current.unkept);
				return;
			}
			const resumed = findReturnedField(holderRef, key, kind);
			if (resumed) {
				beginNow.current(resumed.data.began, resumed);
				setDraft({ words: resumed.words, began: resumed.data.began, reason: resumed.reason });
			}
		};
		const attach = (h: Holder) => {
			stopHolder?.();
			const s1 = h.entries.subscribe(sync);
			const s2 = h.atRisk.subscribe(sync);
			const s3 = h.ended.subscribe(sync);
			stopHolder = () => {
				s1();
				s2();
				s3();
			};
			sync();
		};
		const initial = resolveHolder(holderRef);
		if (initial) attach(initial);
		const stopRef = isHolderStore(holderRef) ? holderRef.subscribe(() => attach(holderRef.get())) : undefined;
		return () => {
			stopRef?.();
			stopHolder?.();
		};
	}, [holderRef, key, kind]);

	return {
		words: draft?.words ?? options.value,
		/** Whether the owner changed anything or resumed a returned entry. */
		isOpen: draft !== null,
		/** Why the words could not be written. */
		reason: draft?.reason,
		/** True when the entry could not be kept on this device. */
		unkept,
		type(words: string): void {
			const now = fieldRef.current ?? begin(options.value);
			now.typed(words);
			setUnkept(now.unkept);
			setDraft({ words, began: now.began });
		},
		/** After a composition without a result: remote changes show again. */
		settle(): void {
			const now = fieldRef.current;
			if (!now || now.words !== now.began) return;
			now.discard();
			fieldRef.current = null;
			setDraft(null);
			setUnkept(false);
		},
		commit,
		/** Escape: drops the open/resumed entry and closes. */
		discard(): void {
			fieldRef.current?.discard();
			close();
		},
	};
}
