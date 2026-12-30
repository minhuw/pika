import type { Proposal, ProposalDecision, ProposalRef } from "@pika/documents";

/** Count the places the owner chose, not scripts. A partial acceptance
 * gets its own history id, so the ids in decided need not match the request. */
export function decisionNotice(
	action: "accept" | "reject",
	items: readonly ProposalRef[],
	groups: readonly Proposal[],
	{ decided, left, places }: ProposalDecision,
): string {
	const done = decided.length + (places?.reduce((sum, p) => sum + p.count - 1, 0) ?? 0);
	const outcome = done
		? (action === "accept" ? "Accepted " : "Rejected ") + done + "."
		: action === "accept"
			? "Not accepted."
			: "Not rejected.";
	if (!left.length) return outcome;
	const edits = new Map(groups.flatMap((group) => group.edits.map((edit) => [edit.id, edit] as const)));
	const failures = new Map(left.map(({ id, why }) => [id, why]));
	let requested = 0;
	let changedWords = 0;
	for (const item of items) {
		const edit = edits.get(item.id);
		// Never count a newer revision that arrived while the menu was open.
		if (!edit || edit.revision !== item.revision)
			return outcome + " " + (left.length === 1 ? left[0]!.why : "Review the remaining proposals.");
		const selected = item.places && new Set(item.places);
		requested += selected?.size ?? edit.parts?.length ?? 1;
		const why = failures.get(item.id);
		if (!why) continue;
		for (const part of edit.parts ?? []) {
			if (selected && !selected.has(part.key)) continue;
			// Only attribute a conflict to changed words if the server
			// confirmed the same reason the card showed before the decision.
			if (!part.why || !why.endsWith(part.why)) continue;
			if (part.anchor?.kind.startsWith("table.") || part.missing) continue;
			if (part.current && part.before && part.current.text !== part.before.text) changedWords++;
		}
	}
	const remaining = requested - done;
	if (remaining > 0 && changedWords === remaining) {
		const words =
			remaining === 1 ? "1 place left open, because its words have changed." : remaining + " left open, because their words have changed.";
		return outcome + " " + words;
	}
	// With just one failure, the authority already gives the number of
	// places and a specific explanation, e.g. a missing dependency.
	if (left.length === 1) return outcome + " " + left[0]!.why;
	return outcome + " " + remaining + " left open for review.";
}
