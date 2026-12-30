import type { Proposal, ProposalPart } from "@pika/documents";
import { expect, it } from "vitest";
import { decisionNotice } from "../src/documents/decisionNotice";

const why = "This place has changed since the proposal.";
const words = (key: string): ProposalPart => ({
	key,
	label: key,
	kind: "replaced",
	why,
	before: { text: "Earlier" },
	current: { text: "Owner" },
	after: { text: "Proposed" },
});
const group = (...scripts: ProposalPart[][]): Proposal => ({
	id: "p",
	document: { kind: "cloud", id: "d" },
	author: { kind: "owner" },
	turnId: "t",
	createdAt: 1,
	updatedAt: 1,
	state: "open",
	edits: scripts.map((parts, i) => ({ id: String(i), revision: 1, label: "Review", state: "open", kind: "replaced", parts })),
});
const fresh: ProposalPart = { key: "ok", label: "New slide", kind: "inserted" };

it("reports all four stale places once, across separate proposals or several places in one script", () => {
	for (const sizes of [[1, 1, 1, 1], [2, 2], [4]]) {
		const proposal = group(...sizes.map((size) => Array.from({ length: size }, (_, i) => words(String(i)))));
		proposal.edits[0]!.parts!.push(fresh);
		const message = decisionNotice("accept", proposal.edits, [proposal], {
			decided: ["split"],
			places: [{ id: "split", revision: 1, count: 1 }],
			left: sizes.map((size, i) => ({ id: String(i), why: size + (size === 1 ? " place" : " places") + " left open. " + why })),
		});
		expect(message).toBe("Accepted 1. 4 left open, because their words have changed.");
	}
});

it("counts only the submitted subset and distinguishes a text conflict from a dependency or a new revision", () => {
	const proposal = group([words("one"), words("two"), fresh, { ...fresh, key: "also" }], [fresh]);
	const items = [{ id: "0", revision: 1, places: ["one", "ok", "also"] }];
	const result = {
		decided: ["split"],
		places: [{ id: "split", revision: 1, count: 2 }],
		left: [{ id: "0", why: "1 place left open. " + why }],
	};
	expect(decisionNotice("accept", items, [proposal], result)).toBe("Accepted 2. 1 place left open, because its words have changed.");
	result.left[0]!.why = "1 place left open. The line needs both shapes.";
	expect(decisionNotice("accept", items, [proposal], result)).toBe("Accepted 2. 1 place left open. The line needs both shapes.");
	result.left.push({ id: "1", why: "The agent updated this proposal. Review it again." });
	expect(decisionNotice("accept", [...items, proposal.edits[1]!], [proposal], result)).toBe("Accepted 2. 2 left open for review.");
});

it("does not use a revised script to count a decision on the previous version", () => {
	const proposal = group([fresh, words("changed")]);
	const update = "The agent updated this proposal. Review it again.";
	expect(
		decisionNotice("reject", [{ id: "0", revision: 2 }], [proposal], {
			decided: [],
			left: [{ id: "0", why: update }],
		}),
	).toBe("Not rejected. " + update);
	expect(
		decisionNotice("reject", proposal.edits, [proposal], {
			decided: ["0"],
			places: [{ id: "0", revision: 1, count: 2 }],
			left: [],
		}),
	).toBe("Rejected 2.");
});
