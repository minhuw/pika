/** The outline of a text document: which headings have a row, how deep they stand, and where a waiting change is counted. */
import { textModule } from "@pika/docs-text";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Outline } from "../src/documents/modes/text/Outline";
import { viewStore } from "../src/documents/modes/text/state";
import { cleanup, SHELL } from "./support/text-document";

const AGENT = { sessionId: "s1", name: "Atlas", nodeId: "n", agentId: "atlas" };
const TITLED = "# Plan\n\nWhat it is about.\n\n## 1. Goal\n\nThe goal.\n\n### 1.1 Detail\n\nThe detail.\n\n## 2. Rest\n\nThe rest.\n";

/** `edits` are words that an agent replaces by "new". */
async function show(source: string, ...edits: string[]) {
	const memory = createMemoryDocuments({ modules: [textModule], seed: [{ id: "doc", type: "text", title: "Plan", source }] });
	const changes = edits.map((expected) => {
		const blocks = [
			...memory
				.agent(AGENT)
				.read("doc")
				.content.matchAll(/^@(\S+) ~\S+\n([\s\S]*?)(?=\n\n@b|$(?![\s\S]))/gm),
		];
		const address = blocks.find((block) => block[2]!.includes(expected))![1]!;
		return memory.agent(AGENT).edit("doc", [{ op: "replace_text", address, expected, content: "new" }]).change;
	});
	const session = memory.client.open("doc");
	cleanup.push(() => session.close());
	await waitFor(() => expect(session.connection.get().state).toBe("live"));
	const goTo = vi.fn();
	const read = (words: string) => viewStore(session).setState({ goTo, reading: source.indexOf(words) });
	read(source.slice(0, 1));
	const marks = changes.flatMap(({ id, anchors }) => anchors.map((anchor) => ({ id, anchor })));
	render(<Outline session={session} shell={{ ...SHELL, changes: marks } as never} />);
	return { goTo, source, read: (words: string) => act(async () => read(words)) };
}
const buttons = () => [...document.querySelectorAll<HTMLElement>("nav button")];
const rows = () => buttons().map((row) => row.title);
const waiting = () =>
	Object.fromEntries(
		buttons().flatMap((row) =>
			row.querySelector<HTMLElement>("[data-outline-changes]")?.dataset.outlineChanges
				? [[row.title, row.querySelector<HTMLElement>("[data-outline-changes]")!.dataset.outlineChanges]]
				: [],
		),
	);
const current = () => document.querySelector<HTMLElement>("[aria-current]")?.title;
const left = () => buttons().map((row) => row.style.paddingLeft);

describe("the rows of the outline", () => {
	it("leave out a title that is the only first level, and start at the left edge", async () => {
		await show(TITLED);
		expect(rows()).toEqual(["1. Goal", "1.1 Detail", "2. Rest"]);
		expect(left()).toEqual(["8px", "20px", "8px"]);
	});
	it("keep every first level when there are several, or when the only one is not the first heading", async () => {
		await show("# One\n\n## Part\n\n# Two\n");
		expect(rows()).toEqual(["One", "Part", "Two"]);
		expect(left()).toEqual(["8px", "20px", "8px"]);
		document.body.replaceChildren();
		await show("## Before\n\n# Title\n\n## After\n");
		expect(rows()).toEqual(["Before", "Title", "After"]);
	});
	it("keep a title that is the only heading", async () => {
		await show("# Plan\n\nText.\n");
		expect(rows()).toEqual(["Plan"]);
	});
	it("mark the section one reads, and none in the introduction", async () => {
		const { read } = await show(TITLED);
		expect(current()).toBeUndefined();
		await read("The detail");
		expect(current()).toBe("1.1 Detail");
	});
});

describe("a waiting change in the outline", () => {
	it("is counted at its section, without a row for the introduction", async () => {
		await show(TITLED, "The detail", "The rest");
		expect(rows()).toEqual(["1. Goal", "1.1 Detail", "2. Rest"]);
		expect(waiting()).toEqual({ "1.1 Detail": "1", "2. Rest": "1" });
	});
	it("under the title gets the row Introduction, which leads to the start", async () => {
		const { goTo, read } = await show(TITLED, "What it is", "The rest");
		expect(rows()).toEqual(["Introduction", "1. Goal", "1.1 Detail", "2. Rest"]);
		expect(waiting()).toEqual({ Introduction: "1", "2. Rest": "1" });
		expect(current()).toBe("Introduction");
		await read("The goal");
		expect(current()).toBe("1. Goal");
		fireEvent.click(buttons()[0]!);
		expect(goTo).toHaveBeenLastCalledWith(0);
	});
	it("before the first of several first levels gets it as well", async () => {
		await show("Some words.\n\n# One\n\n# Two\n", "Some words");
		expect(rows()).toEqual(["Introduction", "One", "Two"]);
		expect(waiting()).toEqual({ Introduction: "1" });
	});
});
