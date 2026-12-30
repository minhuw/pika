/** What differs between the screen and the document while an input method composes. */

/**
 * - `both`: on the screen and in the document.
 * - `typed`: only on the screen, written here. `cut`: only in the document, deleted here.
 * - `theirs`: only in the document, written by others. `gone`: only on the screen, deleted by others.
 */
type Kind = "both" | "typed" | "cut" | "theirs" | "gone";
interface Run {
	kind: Kind;
	length: number;
}
const ON_SCREEN: Record<Kind, boolean> = { both: true, typed: true, gone: true, cut: false, theirs: false };
const IN_DOCUMENT: Record<Kind, boolean> = { both: true, cut: true, theirs: true, typed: false, gone: false };

export class Draft {
	/** Together they are the screen and the document, in order. */
	#runs: Run[];

	constructor(length: number) {
		this.#runs = [{ kind: "both", length }];
	}

	/** The index of the run that begins at `offset`, counting only runs of `side`; splits a run where needed. */
	#cut(side: Record<Kind, boolean>, offset: number): number {
		let left = offset;
		for (let i = 0; i < this.#runs.length; i++) {
			if (left === 0) return i;
			const run = this.#runs[i]!;
			if (!side[run.kind]) continue;
			if (run.length > left) {
				this.#runs.splice(i, 1, { kind: run.kind, length: left }, { kind: run.kind, length: run.length - left });
				return i + 1;
			}
			left -= run.length;
		}
		if (left > 0) throw new Error("An edit lies outside of the text");
		return this.#runs.length;
	}

	#delete(side: Record<Kind, boolean>, offset: number, length: number, then: Partial<Record<Kind, Kind>>): void {
		if (length === 0) return;
		const from = this.#cut(side, offset);
		const to = this.#cut(side, offset + length);
		const kept = this.#runs.slice(from, to).flatMap((run) => {
			if (!side[run.kind]) return [run];
			const kind = then[run.kind];
			return kind ? [{ kind, length: run.length }] : [];
		});
		this.#runs.splice(from, to - from, ...kept);
	}

	/** An edit on the screen, in its offsets. */
	type(offset: number, removed: number, inserted: number): void {
		this.#delete(ON_SCREEN, offset, removed, { both: "cut" });
		if (inserted === 0) return;
		let index = this.#cut(ON_SCREEN, offset);
		// Every step of a composition replaces the one before it; what others wrote in front of it stays in front.
		while (this.#runs[index]?.kind === "theirs") index++;
		this.#runs.splice(index, 0, { kind: "typed", length: inserted });
	}

	/** An edit of the document by others, as a Yjs delta. */
	receive(delta: readonly { retain?: number; delete?: number; insert?: unknown }[]): void {
		let at = 0;
		for (const part of delta) {
			if (part.retain !== undefined) at += part.retain;
			else if (part.delete !== undefined) this.#delete(IN_DOCUMENT, at, part.delete, { both: "gone" });
			else if (typeof part.insert === "string") {
				this.#runs.splice(this.#cut(IN_DOCUMENT, at), 0, { kind: "theirs", length: part.insert.length });
				at += part.insert.length;
			}
		}
	}

	/** Nothing of what was written here is left on the screen. */
	get empty(): boolean {
		return !this.#runs.some((run) => run.kind === "typed");
	}

	/**
	 * The edits that make both sides equal: for the document one after another, for the screen all at once. With
	 * `restore`, what was deleted here comes back to the screen, and `restored` is where it is then.
	 */
	settle(screen: string, documentText: string, restore = false) {
		let restored: { from: number; to: number } | undefined;
		const toDocument: { at: number; remove: number; insert: string }[] = [];
		const toScreen: { from: number; to: number; text: string }[] = [];
		let [onScreen, inDocument, written] = [0, 0, 0];
		for (const { kind, length } of this.#runs) {
			if (kind === "typed") {
				toDocument.push({ at: written, remove: 0, insert: screen.slice(onScreen, onScreen + length) });
				written += length;
			} else if (kind === "cut" && restore) {
				toScreen.push({ from: onScreen, to: onScreen, text: documentText.slice(inDocument, inDocument + length) });
				restored = { from: restored?.from ?? written, to: written + length };
				written += length;
			} else if (kind === "cut") toDocument.push({ at: written, remove: length, insert: "" });
			else if (kind === "theirs")
				toScreen.push({ from: onScreen, to: onScreen, text: documentText.slice(inDocument, inDocument + length) });
			else if (kind === "gone") toScreen.push({ from: onScreen, to: onScreen + length, text: "" });
			if (kind === "both" || kind === "theirs") written += length;
			if (ON_SCREEN[kind]) onScreen += length;
			if (IN_DOCUMENT[kind]) inDocument += length;
		}
		return { toDocument, toScreen, restored };
	}
}
