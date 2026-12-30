// @vitest-environment jsdom

import { textModule } from "@pika/docs-text";
import type { DocumentSession, RevertResult } from "@pika/documents";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { useReview } from "../src/documents/useReview";

afterEach(cleanup);

const none = { rows: 0, cells: 0, pages: 0, other: 0 };
const store = <T,>(value: T) => ({ get: () => value, subscribe: () => () => {} });

/** What the owner reads after undoing an accepted proposal: from the notice of the decision, and from History. */
async function undone(result: RevertResult, table = true) {
	const session = {
		id: "doc",
		doc: new Y.Doc(),
		changes: store([]),
		table: table ? { schema: store(undefined) } : undefined,
		review: {
			entries: store([]),
			mode: store("review"),
			decide: async () => ({ decided: ["edit"], left: [] }),
		},
		revertChange: async () => result,
	} as unknown as DocumentSession;
	const notify = vi.fn<Parameters<typeof useReview>[3]>();
	const { result: review } = renderHook(() => useReview(session, textModule, "review", notify));
	await act(async () => void (await review.current.decide("accept", [{ id: "edit", revision: 1 }])));
	await act(async () => notify.mock.calls.at(-1)![2]!());
	const said = [notify.mock.calls.at(-1)![0]];
	await act(async () => review.current.undo("edit"));
	return [...said, notify.mock.calls.at(-1)![0]];
}

it("says that rows with later words stay when an accepted proposal is undone", async () => {
	expect(await undone({ ok: true, kept: { ...none, rows: 1 } })).toEqual([
		"Undid 1. 1 row kept, because it was changed since.",
		"Undid the accepted change. 1 row kept, because it was changed since.",
	]);
	expect(await undone({ ok: true })).toEqual([
		"Undid 1. What was changed since stays.",
		"Undid the accepted change. What was changed since stays.",
	]);
	expect(await undone({ ok: true, kept: none })).toEqual(["Undid 1.", "Undid the accepted change."]);
	expect(await undone({ ok: true }, false)).toEqual(["Undid 1.", "Undid the accepted change."]);
});
