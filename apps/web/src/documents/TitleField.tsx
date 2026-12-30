/**
 * A server-owned name field (document title or saved version name) backed by `@pika/outbox` (`kind: "title"` on `Holder`).
 * Replaces `SavedName` (no `localStorage` shadow copy).
 *
 * State machine (Rule 3):
 * - Untouched: writes nothing.
 * - Typing: `open` entry on `holder` via `OpenField` (protected by `wholeWords` during IME composition).
 * - Submit (Enter / blur / unmount): `open -> pending` (atomic `OpenField.commit`), then server call:
 *   - Confirmed: `pending -> removed` (`because: "kept by the server"`).
 *   - Refused (offline, conflict, deleted document A19): `pending -> returned` with reason (`giveBack`).
 *     If still mounted, reopens `returned -> open` inline so it is not duplicated in "Only here" while the field is on screen;
 *     when the field leaves, `giveBack` lists it in "Only here".
 */
import { Holder, OpenField, type Outbox } from "@pika/outbox";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { cn, Input } from "../components/ui";
import { type FieldEntryData, findReturnedField, type HolderRef, resolveHolder, wholeWords } from "../lib/useField";
import { sanitize } from "../nodes/contract";
import { errorText, isComposing, useComposition } from "./hooks";

const LEFT = "it had not reached the server when you left";

export interface TitleFieldProps {
	holder: HolderRef | undefined;
	/** Optional `Outbox` used to finalize an in-flight rename if `holder` already closed on unmount. */
	outbox?: Outbox | undefined;
	/** Key identifying what is being named (`"title"`, `"version:new"`, `"version:<id>"`). */
	of: string;
	/** Human-readable label shown in "Only here" (e.g. `"Title of the document"`). */
	what: string;
	initial: string;
	label: string;
	/** An empty name removes the old one. */
	clears?: boolean;
	/** The reason stands below the field, not beside it. */
	below?: boolean;
	className?: string;
	/** Sends the rename to the server; `began` is the initial value for optimistic conflict checks (`expectedTitle`). */
	save(name: string | null, began: string): Promise<unknown>;
	/** Saved, given up, or left as it was. */
	onEnd(): void;
	/** Refused after the field already unmounted; the entry stays in "Only here". */
	onLost(message: string): void;
}

/** Finalizes a `pending` title entry after the originating holder already closed (e.g. navigating back mid-rename). */
async function finalizeAfterClose(outbox: Outbox, address: string, pendingId: string, why: string | undefined): Promise<void> {
	const temp = outbox.open(address);
	try {
		await temp.ready;
		const entry = temp.get(pendingId);
		if (!entry) return;
		if (why === undefined) {
			if (entry.state === "pending") await temp.letGo([pendingId], { because: "kept by the server" });
			else if (entry.state === "returned") await temp.claimReturned(pendingId, "removed");
			else if (entry.state === "open") await temp.letGo([pendingId], { because: "cancelled" });
		} else if (entry.state === "pending") {
			await temp.giveBack([pendingId], why);
		}
		await temp.flush();
	} catch {
		// Best-effort cleanup; next open settles or lists it.
	} finally {
		await temp.close().catch(() => {});
	}
}

export function TitleField(props: TitleFieldProps) {
	const { holder: holderRef, outbox, of, what, initial, label, below = false, className } = props;
	const [initialResumed] = useState(() => (holderRef ? findReturnedField(holderRef, of, "title") : undefined));
	const [words, setWords] = useState(initialResumed?.words ?? initial);
	const [reason, setReason] = useState(initialResumed?.reason);
	const [saving, setSaving] = useState(false);

	const run = useRef<{
		openField: OpenField<FieldEntryData> | undefined;
		words: string;
		began: string;
		refused: string | undefined;
		refusedReason: string | undefined;
		saving: boolean;
		ended: boolean;
		gone: boolean;
		touched: boolean;
	}>({
		openField: undefined,
		words,
		began: initialResumed?.data.began ?? initial,
		refused: initialResumed?.words,
		refusedReason: initialResumed?.reason,
		saving: false,
		ended: false,
		gone: false,
		touched: false,
	});
	const latest = useRef(props);
	useLayoutEffect(() => {
		latest.current = props;
	});

	// Async IDB load (e.g., `ListTitleField` opening a fresh holder): pick up a returned title draft once loaded.
	useEffect(() => {
		if (!holderRef) return;
		let stopEntries: (() => void) | undefined;
		const adoptReturned = () => {
			const now = run.current;
			if (now.touched || now.saving || now.ended || now.gone) return;
			const found = findReturnedField(holderRef, of, "title");
			if (!found) return;
			now.words = found.words;
			now.began = found.data.began;
			now.refused = found.words;
			now.refusedReason = found.reason;
			setWords(found.words);
			setReason(found.reason);
			if (resolveHolder(holderRef)?.get(found.id)?.state === "returned") {
				void ensureOpenField()
					?.reopen(found)
					.catch(() => {});
			}
		};
		const watchHolder = () => {
			stopEntries?.();
			stopEntries = undefined;
			const holder = resolveHolder(holderRef);
			if (!holder) return;
			adoptReturned();
			stopEntries = holder.entries.subscribe(adoptReturned);
		};
		watchHolder();
		const stopRef = holderRef instanceof Holder ? undefined : holderRef.subscribe(watchHolder);
		return () => {
			stopRef?.();
			stopEntries?.();
		};
	}, [holderRef, of]);

	const input = useRef<HTMLInputElement>(null);
	const problem = useId();
	const composition = useComposition();

	const ensureOpenField = (): OpenField<FieldEntryData> | undefined => {
		if (!holderRef) return undefined;
		run.current.openField ??= new OpenField<FieldEntryData>(holderRef, {
			kind: "title",
			key: of,
			idPrefix: "ttl",
		});
		return run.current.openField;
	};

	/** Undefined when there is nothing to save. */
	const newName = (): string | null | undefined => {
		const name = wholeWords(run.current.words).trim();
		if (name === run.current.began.trim()) return undefined;
		return name || (latest.current.clears ? null : undefined);
	};

	const entryData = (): FieldEntryData => ({ label: what, began: run.current.began });

	const drop = () => {
		run.current.openField?.discard();
	};

	const end = () => {
		run.current.ended = true;
		drop();
		run.current.openField?.dispose();
		run.current.openField = undefined;
		latest.current.onEnd();
	};

	const send = async (name: string | null) => {
		const now = run.current;
		now.saving = true;
		if (!now.gone) setSaving(true);
		const full = wholeWords(now.words);
		const field = ensureOpenField();
		const address = holderRef ? resolveHolder(holderRef)?.address : undefined;
		const pendingId = field?.commit({ kind: "title", words: full, data: entryData() });
		let why: string | undefined;
		try {
			await latest.current.save(name, now.began);
		} catch (error) {
			why = sanitize(errorText(error)).replace(/\.$/, "");
		}
		now.saving = false;

		const liveHolder: Holder | undefined = holderRef ? resolveHolder(holderRef) : undefined;
		const holderLive = liveHolder !== undefined && liveHolder.ended.get() === undefined;
		const settlePending = async (failureReason: string | undefined) => {
			if (!pendingId) return;
			if (holderLive) {
				try {
					if (failureReason === undefined) await liveHolder.letGo([pendingId], { because: "kept by the server" });
					else await liveHolder.giveBack([pendingId], failureReason);
					return;
				} catch {
					// Holder was draining/closing concurrently; finalize via outbox below.
				}
			}
			if (outbox && address) await finalizeAfterClose(outbox, address, pendingId, failureReason);
		};

		if (now.ended) {
			if (why === undefined) void settlePending(undefined);
			return;
		}

		if (why === undefined) {
			void settlePending(undefined);
			if (!now.gone) return end();
			now.ended = true;
			now.openField?.dispose();
			now.openField = undefined;
			return;
		}

		// Refused / offline / conflict / deleted document (A19).
		now.refused = now.words;
		now.refusedReason = why;

		if (now.gone) {
			void settlePending(why);
			now.openField?.dispose();
			now.openField = undefined;
			return latest.current.onLost(`“${sanitize(now.words)}” was not saved: ${why}.`);
		}

		// Still mounted: transition `pending -> returned` and immediately reopen `returned -> open` inline so it stays in the field
		// and does not duplicate into "Only here" until the field actually leaves.
		if (pendingId && holderLive) {
			void liveHolder.giveBack([pendingId], why).catch(() => {});
			const ret = liveHolder.get(pendingId);
			if (ret?.state === "returned") {
				void field?.reopen(ret).catch(() => {});
			}
		} else {
			field?.type(full, entryData(), { key: of, reason: why });
		}
		setReason(why);
		setSaving(false);
	};

	/** `again`: also the words that were refused, as Enter asks for. */
	const commit = (again: boolean) => {
		const now = run.current;
		if (now.saving || now.ended) return;
		const name = newName();
		if (name === undefined) return end();
		if (again || now.words !== now.refused) void send(name);
	};

	const leave = () => {
		const now = run.current;
		now.gone = true;
		if (now.ended) return;
		if (now.saving) return;
		const name = newName();
		if (name === undefined) {
			drop();
			now.openField?.dispose();
			now.openField = undefined;
			return;
		}
		if (now.words === now.refused) {
			ensureOpenField()?.giveBack(now.refusedReason ?? LEFT, entryData(), wholeWords(now.words));
			now.openField?.dispose();
			now.openField = undefined;
			return;
		}
		void send(name);
	};

	const leaveNow = useRef(leave);
	useLayoutEffect(() => {
		leaveNow.current = leave;
	});

	useLayoutEffect(() => {
		const now = run.current;
		now.gone = false;
		input.current?.focus();
		input.current?.select();
		// React sends no blur for a field that it removes.
		return () => leaveNow.current();
	}, []);

	useEffect(() => {
		const now = run.current;
		if (!holderRef) return;
		const field = ensureOpenField();
		if (field && initialResumed && resolveHolder(holderRef)?.get(initialResumed.id)?.state === "returned") {
			void field.reopen(initialResumed).catch(() => {});
		}
		return () => {
			if (now.openField === field) {
				now.openField?.dispose();
				now.openField = undefined;
			}
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [holderRef]);

	return (
		<span
			className={cn("flex min-w-0 flex-1", below ? "flex-col gap-1" : "flex-col items-stretch gap-0 sm:flex-row sm:items-center sm:gap-2")}
		>
			<Input
				ref={input}
				className={cn(
					"h-6 min-w-0 rounded-xs border border-blue-glyph bg-page px-1 text-ui text-ink outline-none",
					!below && "w-full sm:w-auto sm:min-w-28 sm:flex-1",
					className,
				)}
				value={words}
				aria-label={label}
				aria-invalid={reason !== undefined}
				aria-describedby={reason === undefined ? undefined : problem}
				maxLength={120}
				spellCheck={false}
				readOnly={saving}
				onChange={(event) => {
					const value = event.target.value;
					run.current.touched = true;
					run.current.words = value;
					setWords(value);
					setReason(undefined);
					if (newName() === undefined) drop();
					else ensureOpenField()?.type(wholeWords(value), entryData(), { key: of, reason: LEFT });
				}}
				onKeyDown={(event) => {
					event.stopPropagation();
					if (isComposing(event)) return;
					if (event.key === "Enter") commit(true);
					else if (event.key === "Escape") end();
					else return;
					event.preventDefault();
				}}
				onBlur={() => commit(false)}
				{...composition}
				onClick={(event) => event.stopPropagation()}
				data-inline-rename=""
			/>
			{reason !== undefined && (
				<span
					id={problem}
					role="alert"
					className={cn("min-w-0 text-meta text-red", below ? "break-words" : "truncate leading-4 sm:leading-normal")}
					title={`Not saved: ${reason}.`}
					data-name-refused=""
				>
					Not saved: {reason}.
				</span>
			)}
		</span>
	);
}
