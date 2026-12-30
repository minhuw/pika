/**
 * Undo of a file that others write too. Yjs takes back the letters of a step wherever they are now, which gives a text
 * that nobody wrote when others have changed the same words since: "lazy" typed over to "sleepy", then changed to
 * "tired", would become "lazytired" and be saved. Such a step can no longer be taken back.
 */
import type { TextChange } from "@pika/docs-text/merge";
import * as Y from "yjs";

type Steps = Y.UndoManager["undoStack"];
type Deletes = Steps[number]["insertions"];

const WORD = /[\p{L}\p{N}_]/u;
const isWord = (char: string | undefined): boolean => char !== undefined && WORD.test(char);

function has(set: Deletes, client: number, clock: number, length: number): boolean {
	return (set.clients.get(client) ?? []).some((range) => range.clock < clock + length && clock < range.clock + range.len);
}

interface Letters {
	client: number;
	clock: number;
	length: number;
}

/** What a step wrote, also where undo or redo has written it again since: Yjs makes new letters then, and links the old ones (`redone`) to them. */
function written({ insertions }: Steps[number], redone: readonly Y.Item[]): Letters[] {
	const all: Letters[] = [...insertions.clients].flatMap(([client, ranges]) =>
		ranges.map(({ clock, len }) => ({ client, clock, length: len })),
	);
	const meets = (item: Y.Item) =>
		all.some(
			({ client, clock, length }) => client === item.id.client && clock < item.id.clock + item.length && item.id.clock < clock + length,
		);
	for (let left = redone, found = true; found; ) {
		const next = left.filter((item) => !meets(item) || !all.push({ ...item.redone!, length: item.length }));
		found = next.length < left.length;
		left = next;
	}
	return all;
}

/** Drops the steps whose words `change` is about to replace. Call it before the change is made. */
export function dropOverwritten(undo: Y.UndoManager, text: Y.Text, { from, to, insert }: TextChange): void {
	/** Whether a step wrote any of the replaced letters, or both neighbours of the place of an insertion. */
	const shown: Letters[] = [];
	/** What stood there before, letter by letter: Yjs joins the words of several steps into one item. */
	const deleted: { client: number; clock: number; letter: string; place: "before" | "inside" | "after" }[] = [];
	const [first, last] = from === to ? [from - 1, to + 1] : [from, to];
	let at = 0;
	for (let item = text._start; item !== null && at <= last; item = item.right) {
		const { client, clock } = item.id;
		if (item.deleted) {
			const words = item.content instanceof Y.ContentString ? item.content.str : "";
			const place = at > from && at < to ? "inside" : at === from ? "before" : at === to ? "after" : undefined;
			if (place) for (let n = 0; n < words.length; n++) deleted.push({ client, clock: clock + n, letter: words[n]!, place });
			continue;
		}
		const [start, end] = [Math.max(first, at), Math.min(last, at + item.length)];
		if (start < end) shown.push({ client, clock: clock + start - at, length: end - start });
		at += item.length;
	}
	const inserted = from === to;
	const letters = shown.flatMap(({ client, clock, length }) =>
		Array.from({ length: inserted ? length : 1 }, (_, i) => ({ client, clock: clock + i, length: inserted ? 1 : length })),
	);
	const hit = ({ insertions, deletions }: Steps[number], wrote: Letters[]): boolean => {
		const own = letters.filter((each) =>
			wrote.some(({ client, clock, length }) => client === each.client && clock < each.clock + each.length && each.clock < clock + length),
		).length;
		if (inserted ? own === 2 : own > 0) return true;
		const back = deleted.filter(({ client, clock }) => has(deletions, client, clock, 1) && !has(insertions, client, clock, 1));
		if (back.some(({ place }) => place === "inside")) return true;
		if (insert === "") return false;
		const [before, after] = (["before", "after"] as const).map((side) =>
			back.flatMap(({ letter, place }) => (place === side ? [letter] : [])).join(""),
		) as [string, string];
		// Others write where the owner took words out: both would stand there.
		if (inserted) return before.trim() !== "";
		// At the edge it would come back as a part of the new word, which Yjs puts behind all that was deleted there.
		return (isWord(insert[0]) && (isWord(before.at(-1)) || isWord(after.at(-1)))) || (isWord(insert.at(-1)) && isWord(after[0]));
	};
	const redone: Y.Item[] = [];
	for (let item = text._start; item !== null; item = item.right) if (item.redone) redone.push(item);
	let dropped = false;
	for (const stack of [undo.undoStack, undo.redoStack]) {
		// The last step is taken back first. Without it, those that wrote what it replaced have nothing to take back.
		const gone: Steps = [];
		for (const step of [...stack].reverse()) {
			const wrote = written(step, redone);
			if (
				hit(step, wrote) ||
				gone.some(({ deletions }) => wrote.some(({ client, clock, length }) => has(deletions, client, clock, length)))
			)
				gone.push(step);
		}
		if (gone.length === 0) continue;
		dropped = true;
		stack.splice(0, stack.length, ...stack.filter((step) => !gone.includes(step)));
	}
	if (!dropped) return;
	// The next letter must not join a step from before. The buttons ask again whether there is something to undo.
	undo.stopCapturing();
	undo.emit("stack-cleared", [{ undoStackCleared: false, redoStackCleared: false }]);
}
