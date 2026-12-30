import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/lib/types";
import { assistantMessage, entry, header, summary, toolCall, toolResultMessage, turn, userMessage } from "./support/fixtures";
import { firstRender, largeSessionTest, mockLayout, renderApp, scrollMain } from "./support/render";
import { createFakeServer, type FakeSession } from "./support/server";
import { entryCalls, manyTurns } from "./support/trajectory";

const entryNodeCount = () => document.querySelectorAll("[data-turn], [data-entry-seq]").length;
const renderedSeqs = () => [...document.querySelectorAll("[data-entry-seq]")].map((n) => Number(n.getAttribute("data-entry-seq")));
const scrollBy = (delta: number) =>
	act(async () => scrollMain(document.querySelector<HTMLElement>("[data-scroll-root]")!.scrollTop + delta));

function longTurn(): FakeSession {
	const entries: Entry[] = [
		entry(0, header("long")),
		entry(1, userMessage("Run the whole migration")),
		entry(2, { type: "thinking_level_change", id: "t1", parentId: null, timestamp: "2026-10-20T09:00:01.000Z", thinkingLevel: "high" }),
	];
	let [seq, call] = [3, 0];
	while (seq < 4998) {
		const id = `call_${call++}`;
		entries.push(
			entry(seq++, assistantMessage([toolCall(id, "bash", { command: `step ${id}` })])),
			entry(seq++, toolResultMessage(id, "bash", `done ${id}`)),
		);
	}
	entries.push(entry(seq, assistantMessage([{ type: "text", text: "Migration finished." }])));
	return {
		detail: summary("long", { entryCount: entries.length }),
		entries,
		turns: [turn(0, 1, seq, { userText: "Run the whole migration", finalText: "Migration finished." })],
	};
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 800, rowHeight: 100 });
});
afterEach(() => restore());

describe("virtualization", () => {
	it(
		"keeps a 5,000-entry session with 2,500 prompt cards under 300 entry nodes",
		async () => {
			const fixture = manyTurns("many", 2500);
			expect(fixture.entries).toHaveLength(5001);
			const server = createFakeServer({ sessions: [fixture] });
			renderApp("/s/many?view=transcript", server.fetch);
			await screen.findByText("Question 0", {}, firstRender);
			expect([entryNodeCount() > 0, entryNodeCount() < 300]).toEqual([true, true]);

			for (let step = 1; step <= 12; step++) {
				await scrollBy(5_000);
				await waitFor(() => expect(document.querySelectorAll("[data-turn]").length).toBeGreaterThan(0));
				expect(entryNodeCount()).toBeLessThan(300);
			}
			await waitFor(() => expect(server.calls.filter((c) => c.includes("/turns")).length).toBeGreaterThan(1));
			expect([
				screen.queryByText("Question 0"),
				Math.min(...[...document.querySelectorAll("[data-turn]")].map((n) => Number(n.getAttribute("data-turn")))) > 100,
			]).toEqual([null, true]);
		},
		largeSessionTest,
	);

	it(
		"keeps an expanded 5,000-entry turn under 300 entry nodes while paging",
		async () => {
			const fixture = longTurn();
			expect(fixture.entries).toHaveLength(5000);
			const server = createFakeServer({ sessions: [fixture] });
			renderApp("/s/long?view=transcript", server.fetch);
			fireEvent.click(await screen.findByRole("button", { name: /model calls/ }, firstRender));
			await waitFor(() => expect(document.querySelectorAll("[data-entry-seq]").length).toBeGreaterThan(0));
			expect([entryNodeCount() < 300, entryCalls(server.calls)]).toEqual([
				true,
				["/api/v1/sessions/long/entries?from=1&to=4999&limit=200"],
			]);

			let previousMax = Math.max(...renderedSeqs());
			for (let step = 1; step <= 14; step++) {
				await scrollBy(15_000);
				await waitFor(() => expect(Math.max(...renderedSeqs(), 0)).toBeGreaterThan(previousMax));
				expect(entryNodeCount()).toBeLessThan(300);
				previousMax = Math.max(...renderedSeqs());
			}
			const calls = entryCalls(server.calls);
			expect([calls.length > 2, calls.length < 25, calls[1], Math.min(...renderedSeqs()) > 1000]).toEqual([
				true,
				true,
				"/api/v1/sessions/long/entries?from=201&to=4999&limit=200",
				true,
			]);
		},
		largeSessionTest,
	);
});
