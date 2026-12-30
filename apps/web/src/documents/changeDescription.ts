import type { AgentChange, DocAnchor, EditPair } from "@pika/documents";
import { sanitize } from "../nodes/contract";
import { compareTexts } from "./compareTexts";

/** Older clients still receive status "pending". The optional flag is
 * reversible: undoing the owner's overwrite restores the original decision. */
export function replacedByOwner(change: AgentChange): boolean {
	return change.status === "pending" && "replaced" in change && change.replaced === true;
}

export function pendingDecision(change: AgentChange): boolean {
	return change.status === "pending" && !replacedByOwner(change);
}

/** Slide numbers can change after the edit. Use the current place and
 * only shorten generated summaries, leaving an agent's own words intact. */
export function changeCaption(summary: string, place?: DocAnchor) {
	if (place?.kind === "slide" && /^Added a slide on slide \d+$/.test(summary)) {
		const number = /^Slide (\d+)$/.exec(place.label)?.[1];
		if (number) return { label: "", summary: "Added slide " + number };
	}
	return { label: place?.label ?? "", summary: /^Edited an element on slide \d+$/.test(summary) ? "Edited text" : summary };
}

type Words = Pick<EditPair, "before" | "after">;
const words = new Intl.Segmenter(undefined, { granularity: "word" });
const count = (text: string) => Array.from(words.segment(text)).filter((word) => word.isWordLike).length;

/** A supplied sentence is useful in the margin. The module's generic
 * "Edited a paragraph in …" repeats a heading the reader already sees. */
export function changeDescription(edits: readonly Words[], summary?: string, look?: string) {
	if (
		summary &&
		!/^(?:(?:Edited|Replaced|Deleted|Added|Inserted|Moved) (?:a |an )?(?:paragraph|heading|sentence|line|block|text|passage|section)(?: in “.*”)?|Made \d+ edits)$/.test(
			summary,
		)
	)
		return sanitize(summary);
	if (edits.length > 1) return "Edited " + edits.length + " places";
	if (look) return look;
	const edit = edits[0];
	if (!edit) return "Edited text";
	const before = edit.before?.text ?? "";
	const after = edit.after?.text ?? "";
	if (before === after) return "Formatting changed";
	const changes = compareTexts(before, after);
	const from = changes.map((piece) => piece.old).join(" ");
	const to = changes.map((piece) => after.slice(piece.from, piece.to)).join(" ");
	const action = !from.trim() ? "Added" : !to.trim() ? "Deleted" : "Replaced";
	const amount = count(from.trim() || to);
	return action + (amount && !edit.before?.cut && !edit.after?.cut ? " " + amount + (amount === 1 ? " word" : " words") : " text");
}

/** Generated words in the editor are hidden from assistive technology. */
export function readChange(edits: readonly Words[]) {
	return edits
		.map((edit) =>
			[edit.before && "Old text: “" + sanitize(edit.before.text) + "”.", edit.after && "New text: “" + sanitize(edit.after.text) + "”."]
				.filter(Boolean)
				.join(" "),
		)
		.join(" ");
}
