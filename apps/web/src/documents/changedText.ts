import type * as Y from "yjs";

/**
 * The first piece of a text that a transaction changed: the new words, or where only words went away the line that they were in, or the
 * nearest one with words. Undefined when the text did not change or is blank.
 */
export function changedRange({ changedParentTypes }: Y.Transaction, text: Y.Text): { from: number; to: number } | undefined {
	const event = changedParentTypes.get(text as unknown as Y.AbstractType<Y.YEvent<any>>)?.find(({ target }) => target === text) as
		| Y.YTextEvent
		| undefined;
	if (!event) return undefined;
	const { delta } = event;
	let from = delta[0]?.retain ?? 0;
	let to = from;
	for (const { retain, insert } of delta[0]?.retain ? delta.slice(1) : delta) {
		if (retain) break;
		if (typeof insert === "string") to += insert.length;
	}
	const content = text.toString();
	while (from < to && /\s/.test(content[from]!)) from++;
	while (to > from && /\s/.test(content[to - 1]!)) to--;
	return to > from ? { from, to } : lineAt(content, from);
}

/** The line at an offset, or the nearest one that is not blank: before it, else after it. */
export function lineAt(content: string, at: number): { from: number; to: number } | undefined {
	const start = content.lastIndexOf("\n", at - 1) + 1;
	const end = content.indexOf("\n", at);
	const own = content.slice(start, end < 0 ? content.length : end);
	const before = content.slice(0, start).trimEnd().length;
	let inside = start + (own.length - own.trimStart().length);
	if (!own.trim()) inside = before > 0 ? before - 1 : content.length - content.trimStart().length;
	if (inside >= content.length) return undefined;
	const from = inside && content.lastIndexOf("\n", inside - 1) + 1;
	const to = content.indexOf("\n", inside);
	return { from, to: to < 0 ? content.length : to };
}
