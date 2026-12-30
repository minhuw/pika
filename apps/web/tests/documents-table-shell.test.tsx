/** The shell around a type whose places are not in the `Y.Doc`: the session's `anchors` answer, sometimes later. */
import { tableType } from "@pika/docs-table";
import type { MemoryTables } from "@pika/docs-table/memory";
import { sourceOf } from "@pika/docs-text";
import type { AgentRef, AnchorResolution, DocAnchor, DocumentSession, RevertKept } from "@pika/documents";
import { type AgentRowEdit, cellAnchor, rangeLabel, rowAnchor, type TableOp, tableAnchor } from "@pika/documents/table";
import { act, cleanup, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { addressOf, usePlaced } from "../src/documents/hooks";
import type { DocumentMode, ModeHandle, ModeProps } from "../src/documents/mode";
import { describeCells } from "../src/documents/modes/table/describe";
import { takeBack } from "../src/documents/modes/table/edit/send";
import { MenuItems } from "../src/documents/modes/table/MenuItems";
import { RowPageFrame } from "../src/documents/modes/table/page";
import { revertedText, stayedText } from "../src/documents/revertedText";
import { formatSurfaceContextPrefix } from "../src/nodes/workspace/surfaceContext";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { memoryTables, TABLE } from "./support/memory-table";
import { renderWithApi } from "./support/render";

const NAME = "col_name";
const ATLAS: AgentRef = { sessionId: "s-atlas", name: "Atlas", nodeId: "n1", agentId: "atlas" };
const shown = (quote: string) => ({ quote, label: `Label of ${quote}` });

let backend: MemoryTables;
let session: DocumentSession;
let reveal: ModeHandle["reveal"];
let shellNow: ModeProps["shell"];
const ask = vi.fn();
const revealed: DocAnchor[] = [];
/** What the view answers besides. */
let more: Partial<ModeHandle> = {};

function Canvas({ session: opened, shell }: ModeProps) {
	useEffect(() => {
		shellNow = shell;
	});
	useEffect(() => {
		session = opened;
		return shell.bind({
			reveal: (anchor) => {
				revealed.push(anchor);
				return reveal(anchor);
			},
			rectOf: () => null,
			focus: () => {},
			...more,
		});
	}, [opened, shell.bind]);
	return <div data-table-canvas="" />;
}
const tableMode: DocumentMode = { module: tableType, Sidebar: () => null, Canvas, MenuItems };

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string): Promise<T> =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (selector: string) => {
	const target = await el(selector);
	await act(async () => void fireEvent.click(target));
};
/** What came after the document was opened has only a mark until the owner asks for the column. */
const showCards = () => click("[data-document-panel-toggle='comments']");
const card = (id: string) => q(`[data-document-thread="${id}"]`);
const revealButton = (id: string) => card(id)?.querySelector<HTMLButtonElement>("[data-reveal-thread]");
const notice = () => q("[data-document-notice]")?.textContent ?? null;

function Harness() {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	return (
		<WorkspaceShellProvider store={store}>
			<DocumentsWorkspace
				client={backend.client}
				loaders={{ table: async () => ({ default: tableMode }) }}
				darwinDesktop={false}
				column={{ open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} }}
				activityRail={null}
				documentId={TABLE}
				onOpenDocument={() => {}}
				keysRef={{ current: {} }}
				agents={{ targets: [], missingAccess: () => undefined, activeId: "", select: () => {}, track: () => {}, ask }}
				dock={() => null}
			/>
		</WorkspaceShellProvider>
	);
}
async function mount() {
	renderWithApi(<Harness />, (async () => new Response("{}")) as typeof fetch);
	await el("[data-table-canvas]");
	await waitFor(() => expect(session.connection.get().state).toBe("live"));
}

beforeEach(async () => {
	vi.stubGlobal("innerWidth", 1512);
	Element.prototype.scrollIntoView = () => {};
	revealed.length = 0;
	more = {};
	reveal = () => true;
	backend = await memoryTables({
		revision: 1,
		primaryColumnId: NAME,
		columns: [{ id: NAME, name: "Name", type: "text", options: {} }],
		views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
	});
	backend.table(TABLE).edit({
		changeId: "chg_seed",
		ops: [
			{
				op: "rows.insert",
				rows: ["Alpha", "Beta", "Gamma"].map((name, i) => ({ rowId: `row_${i}`, cells: { [NAME]: name } })),
				place: "start",
			},
		],
	});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("comments on a table", () => {
	it("shows a place that is not known yet among the others, and calls it detached only when the row is deleted", async () => {
		await mount();
		backend.pause();
		let id = "";
		act(() => {
			id = session.createThread(cellAnchor("row_1", NAME, shown("Beta")), "Why?").id;
		});
		expect(session.anchors!.resolve(session.threads.get()[0]!.anchor)).toBeUndefined();
		await showCards();
		await waitFor(() => expect(card(id)?.textContent).toContain("Label of Beta"));
		expect(q("[data-detached]")).toBeNull();
		expect(card(id)?.hasAttribute("data-detached")).toBe(false);
		expect(revealButton(id)?.disabled).toBe(false);
		// The address of a cell is known without the row, so an agent gets it at once.
		expect(addressOf(session, tableMode, session.threads.get()[0]!.anchor)).toBe(`row:row_1/${NAME}`);

		await act(async () => backend.resume());
		await waitFor(() => expect(card(id)?.textContent).toContain("Beta · Name"));
		await act(async () => void backend.table(TABLE).edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: ["row_1"] }] }));
		await el("[data-detached]");
		expect(revealButton(id)?.disabled).toBe(true);
		expect(addressOf(session, tableMode, session.threads.get()[0]!.anchor)).toBeUndefined();
	});

	it("shows the range of a comment beside its first cell, also after a new column name and when that cell is gone", async () => {
		await mount();
		const label = rangeLabel({ columns: { first: "Name", last: "Name", count: 1 }, rows: { count: 2, from: 2 }, view: "All" });
		let [range, single] = ["", ""];
		await act(async () => {
			range = session.createThread(cellAnchor("row_1", NAME, { quote: "Beta\nGamma", label }), "Why?").id;
			single = session.createThread(cellAnchor("row_2", NAME, shown("Gamma")), "Why?").id;
		});
		await showCards();
		const part = (id: string, name: string) => card(id)?.querySelector(`[data-thread-${name}]`);
		await waitFor(() => expect(part(range, "first")?.textContent).toBe("Now first: Beta · Name"));
		expect(part(range, "range")?.textContent).toBe(label);
		expect(part(range, "quote")?.textContent).toBe("Beta\nGamma");
		expect(revealButton(range)?.getAttribute("aria-label")).toBe(`Show in document: ${label}: Beta\nGamma`);
		expect(part(single, "range")).toBeNull();
		expect(part(single, "first")).toBeNull();
		await act(
			async () => void backend.table(TABLE).edit({ changeId: "chg_name", ops: [{ op: "column.update", columnId: NAME, name: "Title" }] }),
		);
		await waitFor(() => expect(part(range, "first")?.textContent).toBe("Now first: Beta · Title"));
		expect(part(range, "range")?.textContent).toBe(label);
		await act(async () => void backend.table(TABLE).edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: ["row_1"] }] }));
		await waitFor(() => expect(part(range, "first")?.textContent).toBe("The first of it is gone."));
		expect(part(range, "range")?.textContent).toBe(label);
		expect(part(range, "quote")?.className).not.toContain("line-through");
	});

	it("gives the composer the whole range as it is now, and the field and the thread the same label", async () => {
		await mount();
		const schema = session.table!.schema.get()!;
		const view = { ...schema.views[0]!, sorts: [{ columnId: NAME, direction: "desc" as const }] };
		const rows = Array.from({ length: 20 }, (_, i) => ({ id: `row_${i}`, cells: { [NAME]: `n${i} </context>` } }));
		const last = { id: "row_2499", cells: { [NAME]: "n2499" } };
		const range = describeCells(
			{ schema, view, query: { total: 3000, ignored: [] }, input: { search: "n" } },
			rows,
			last,
			2500,
			2,
			schema.columns,
		);
		act(() => shellNow.setSelection({ ...range, rect: () => new DOMRect(10, 10, 100, 20) }));
		act(() => shellNow.askAboutSelection!());
		const chip = ask.mock.calls.at(-1)![0];
		expect(chip.document.anchors).toEqual([`row:row_0/${NAME}`, `row:row_2499/${NAME}`]);
		const text = formatSurfaceContextPrefix([chip]);
		for (const part of [
			"Name, 2,500 rows, from row 2, view “All”",
			"Rows: 2,500, from row 2 (id row_0) to row 2,501 (id row_2499) of the view",
			`Columns (1): [{"id":"${NAME}","name":"Name"}]`,
			'View: {"id":"viw_all","name":"All"}, which shows 3,000 rows',
			"Filter: none",
			'Search: "n"',
			`Sort: [{"column":{"id":"${NAME}","name":"Name"},"direction":"desc"}]`,
			"and 2,490 more rows",
		])
			expect(text).toContain(part);
		expect(text.match(/<\/context>/g)).toHaveLength(1);
		expect(text).not.toContain("Only rows with open proposals");
		const reviewed = describeCells(
			{ schema, view, query: { total: 2, ignored: [] }, input: { reviewRows: ["row_0", "row_1"] } },
			rows.slice(0, 2),
			rows[1],
			2,
			1,
			schema.columns,
		);
		expect(reviewed.about).toContain("Only rows with open proposals are shown");
		act(() => shellNow.startComment!());
		expect((await el("[data-new-comment] p")).textContent).toBe(range.anchor.label);
		const written = await el<HTMLTextAreaElement>("[data-new-comment] textarea");
		fireEvent.change(written, { target: { value: "Round" } });
		fireEvent.keyDown(written, { key: "Enter" });
		await waitFor(() => expect(session.threads.get()).toHaveLength(1));
		expect(session.threads.get()[0]!.anchor).toEqual(range.anchor);
	});

	it("keeps what is written about a range apart from what is written about its first cell", async () => {
		await mount();
		const place = { kind: "cell", rowId: "row_0", columnId: NAME } as const;
		const label = rangeLabel({ columns: { first: "Name", last: "Name", count: 1 }, rows: { count: 2, from: 1 }, view: "All" });
		const range = tableAnchor(place, { quote: "Alpha\nBeta", label }, { rowIds: ["row_0", "row_1"], columnIds: [NAME] });
		const turned = tableAnchor(place, { quote: "Alpha\nBeta", label }, { rowIds: ["row_1", "row_0"], columnIds: [NAME] });
		const cell = tableAnchor(place, { quote: "Alpha", label: "Alpha · Name" });
		const write = async (anchor: typeof range) => {
			act(() => shellNow.setSelection({ anchor, quote: anchor.quote, label: anchor.label, rect: () => new DOMRect(10, 10, 100, 20) }));
			act(() => void shellNow.startComment!());
			return el<HTMLTextAreaElement>("[data-new-comment] textarea");
		};
		const leave = async (written: HTMLTextAreaElement) => {
			fireEvent.keyDown(written, { key: "Escape" });
			await waitFor(() => expect(q("[data-new-comment]")).toBeNull());
		};
		const written = await write(range);
		fireEvent.change(written, { target: { value: "About both" } });
		await leave(written);
		const other = await write(cell);
		expect(other.value).toBe("");
		await leave(other);
		const again = await write(turned);
		expect(again.value).toBe("About both");
		fireEvent.keyDown(again, { key: "Enter" });
		await waitFor(() => expect(session.threads.get()).toHaveLength(1));
		expect(session.threads.get()[0]!.anchor).toEqual(range);
	});

	it("still leads to a range whose first row is deleted", async () => {
		await mount();
		const label = rangeLabel({ rows: { count: 2, from: 1 }, view: "All" });
		let id = "";
		await act(async () => {
			id = session.createThread(
				tableAnchor({ kind: "row", rowId: "row_0" }, { quote: "Alpha\nBeta", label }, { rowIds: ["row_0", "row_1"] }),
				"?",
			).id;
		});
		await showCards();
		await act(async () => void backend.table(TABLE).edit({ changeId: "chg_first", ops: [{ op: "rows.delete", rowIds: ["row_0"] }] }));
		await el("[data-detached]");
		expect(revealButton(id)?.disabled).toBe(false);
		await click(`[data-document-thread="${id}"] [data-reveal-thread]`);
		expect(revealed).toHaveLength(1);
	});

	it("waits for the canvas, and says that a place is gone only when the answer is no", async () => {
		await mount();
		let ids: string[] = [];
		await act(async () => {
			ids = [0, 1].map((i) => session.createThread(rowAnchor(`row_${i}`, shown(`${i}`)), "?").id);
		});
		await showCards();
		const answers: ((found: boolean) => void)[] = [];
		reveal = () => new Promise((resolve) => answers.push(resolve));
		await click(`[data-document-thread="${ids[0]}"] [data-reveal-thread]`);
		await click(`[data-document-thread="${ids[1]}"] [data-reveal-thread]`);
		await act(async () => answers[0]!(false));
		expect(notice()).toBeNull();
		await act(async () => answers[1]!(true));
		expect(notice()).toBeNull();
		await click(`[data-document-thread="${ids[1]}"] [data-reveal-thread]`);
		expect(notice()).toBeNull();
		await act(async () => answers[2]!(false));
		expect(notice()).toContain("This place is no longer in the document.");
		reveal = () => Promise.reject(new Error("The line was cut"));
		await click(`[data-document-thread="${ids[0]}"] [data-reveal-thread]`);
		expect(notice()).toContain("The place could not be shown: The line was cut");
	});

	it("reveals an agent's proposal whose place is not known, and says so when all of it is gone", async () => {
		await mount();
		await act(() => session.review!.setMode("review"));
		await act(
			async () =>
				void backend.tableAgent(ATLAS).editRows(TABLE, [{ update: "row_2", cells: { Name: "Delta" }, expected: { Name: "Gamma" } }]),
		);
		await el("[data-next-change]");
		await showCards();
		await el("[data-proposal]");
		const resolve = vi.spyOn(session.anchors!, "resolve").mockReturnValue(undefined);
		await click("[data-single-place]");
		expect(revealed).toHaveLength(1);
		expect(notice()).toBeNull();
		resolve.mockReturnValue({ state: "detached" });
		await click("[data-single-place]");
		expect(revealed).toHaveLength(1);
		expect(notice()).toBeNull();
	});
});

describe("what a reverted change left in place", () => {
	const OLD = "Reverted, except where somebody changed a cell or row since. What was changed since stays.";
	const agent = async (...edits: AgentRowEdit[]) => {
		let made: string[] = [];
		await act(async () => {
			const answer = backend.tableAgent(ATLAS).editRows(TABLE, edits);
			if (!answer.ok) throw new Error(JSON.stringify(answer));
			made = answer.rows.map(({ row }) => row);
		});
		await el("[data-undo-decision]");
		// Direct mode has zero right-margin review cards and no amber change pill.
		expect(q("[data-document-change]")).toBeNull();
		expect(q("[data-next-change]")).toBeNull();
		return made;
	};
	const three = () => agent(...["One", "Two", "Three"].map((Name) => ({ insert: { Name } })));
	/** In this window. */
	const owner = async (...ops: TableOp[]) => {
		await act(async () => void expect((await session.table!.edit(ops).result).ok).toBe(true));
	};
	const rename = (rowId: string, name: string): TableOp => ({ op: "cells.set", rows: [{ rowId, cells: { [NAME]: name } }] });
	const names = () =>
		backend
			.table(TABLE)
			.reads.query({ limit: 500 })
			.rows.map((row) => row.cells.Name);
	const said = async () => {
		await click("[data-undo-decision]");
		return waitFor(() => {
			const text = q("[data-document-notice] span")?.textContent ?? null;
			if (!text || text.startsWith("Atlas ")) throw new Error("no revert notice yet");
			return text;
		});
	};
	const undoFromHistory = async () => {
		await click("[data-document-menu]");
		await click("[data-document-panel-toggle='history']");
		await click("[data-recent-decisions] button[aria-label^='Undo']");
		return waitFor(() => {
			const text = q("[data-document-notice] span")?.textContent ?? null;
			if (!text || text.startsWith("Atlas ")) throw new Error("no revert notice yet");
			return text;
		});
	};
	/** As an older server, or one that had reverted the change before. */
	const saysNoNumbers = () => {
		const revert = session.revertChange.bind(session);
		vi.spyOn(session, "revertChange").mockImplementation(async (id) => {
			const result = await revert(id);
			return result.ok ? { ok: true } : result;
		});
	};

	it("is a new row that the owner wrote in", async () => {
		await mount();
		const [, two] = await three();
		await owner(rename(two!, "Mine"));
		expect(await said()).toBe("Reverted. 1 row kept, because it was changed since.");
		expect(names()).toEqual(["Alpha", "Beta", "Gamma", "Mine"]);
	});

	it("is nothing when nobody wrote there", async () => {
		await mount();
		await three();
		expect(await said()).toBe("Reverted.");
		expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
	});

	it("is a cell of a row that was there before", async () => {
		await mount();
		await agent(...["Alpha", "Beta"].map((name, i) => ({ update: `row_${i}`, cells: { Name: `${name} 2` }, expected: { Name: name } })));
		await owner(rename("row_0", "Mine"));
		expect(await said()).toBe("Reverted. 1 cell kept, because it was changed since.");
		expect(names()).toEqual(["Mine", "Beta", "Gamma"]);
	});

	it.each([
		[false, "Reverted. 1 cell kept, because the option it had was deleted since."],
		[true, "Reverted. 1 cell kept, because it was changed since. 1 cell kept, because the option it had was deleted since."],
	])("is a cell whose former option was deleted, beside a changed one: %s", async (changed, words) => {
		await mount();
		const options = ["Old", "New"].map((name) => ({ id: `opt_${name}`, name, color: "gray" as const }));
		await owner({ op: "column.add", column: { id: "col_status", name: "Status", type: "select", options: { options } } });
		await owner({ op: "cells.set", rows: [{ rowId: "row_0", cells: { col_status: "opt_Old" } }] });
		await agent(
			{ update: "row_0", cells: { Status: "New" }, expected: { Status: "Old" } },
			...["Beta", "Gamma"].map((name, i) => ({ update: `row_${i + 1}`, cells: { Name: `${name} 2` }, expected: { Name: name } })),
		);
		await owner({ op: "option.delete", columnId: "col_status", optionId: "opt_Old" });
		if (changed) await owner(rename("row_1", "Mine"));
		expect(await said()).toBe(words);
		expect(names()).toEqual(["Alpha", changed ? "Mine" : "Beta", "Gamma"]);
		expect(backend.table(TABLE).reads.query({ limit: 500 }).rows[0]!.cells.Status).toBe("New");
	});

	it("is a page of a row that was there before", async () => {
		await mount();
		await agent({ insert: { Name: "One" } }, { page: "row_1", ops: [{ op: "insert", at: "end", content: "By Atlas." }] });
		const page = session.table!.openRowText("row_1");
		await waitFor(() => expect(sourceOf(page.doc).toString()).toContain("By Atlas."));
		await act(async () => {
			const text = sourceOf(page.doc);
			page.doc.transact(() => {
				text.delete(0, text.length);
				text.insert(0, "Mine");
			}, page.localOrigin);
		});
		await waitFor(() => {
			const stored = new Y.Doc();
			Y.applyUpdate(stored, backend.table(TABLE).pageContent("row_1", new Uint8Array([0])));
			expect(sourceOf(stored).toString()).toBe("Mine");
		});
		expect(await said()).toBe("Reverted. 1 page kept, because it was changed since.");
		expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
	});

	it("is more than rows, cells, and pages when a new column was changed", async () => {
		await mount();
		await act(async () => {
			const answer = backend.tableAgent(ATLAS).editSchema(TABLE, [
				{ op: "add_column", name: "Notes", type: "text" },
				{ op: "add_column", name: "More", type: "text" },
			]);
			if (!answer.ok) throw new Error(JSON.stringify(answer));
		});
		const columns = () => backend.table(TABLE).reads.schema.columns;
		await waitFor(() => expect(session.table!.schema.get()!.columns).toHaveLength(3));
		await owner({ op: "column.update", columnId: columns().find(({ name }) => name === "Notes")!.id, name: "Remarks" });
		expect(await said()).toBe("Reverted, except for some parts of the change.");
		expect(columns().map(({ name }) => name)).toEqual(["Name", "Remarks"]);
	});

	it("is not known when the server does not say", async () => {
		await mount();
		await three();
		saysNoNumbers();
		expect(await said()).toBe(OLD);
	});

	it("is everything: surfaces an error notice saying why and leaves the owner's edits intact", async () => {
		await mount();
		const made = await three();
		await owner(...made.map((rowId) => rename(rowId, "Mine")));
		expect(await said()).toBe("Not reverted. The content this change wrote has been changed since");
		expect(q("[data-document-notice]")?.dataset.documentNotice).toBe("error");
		expect(names()).toEqual(["Alpha", "Beta", "Gamma", "Mine", "Mine", "Mine"]);
	});

	it.each<[string, boolean, boolean, string]>([
		["nothing", false, true, "Reverted."],
		["a row", true, true, "Reverted. 1 row kept, because it was changed since."],
		["what the server does not say", false, false, OLD],
	])("is told when undoing a Direct change from History: %s", async (_, writes, numbers, words) => {
		await mount();
		const [one] = await three();
		await waitFor(() => expect(session.changes.get()).toHaveLength(1));
		if (writes) await owner(rename(one!, "Mine"));
		if (!numbers) saysNoNumbers();
		expect(await undoFromHistory()).toBe(words);
		expect(names()).toEqual(["Alpha", "Beta", "Gamma", ...(writes ? ["Mine"] : [])]);
	});

	it.each<[Partial<RevertKept> | undefined, string]>([
		[undefined, OLD],
		[{}, "Reverted."],
		[{ rows: 1 }, "Reverted. 1 row kept, because it was changed since."],
		[{ rows: 2 }, "Reverted. 2 rows kept, because they were changed since."],
		[{ cells: 1_299 }, "Reverted. 1,299 cells kept, because they were changed since."],
		[{ pages: 2 }, "Reverted. 2 pages kept, because they were changed since."],
		[{ rows: 1, cells: 3 }, "Reverted. 1 row and 3 cells kept, because they were changed since."],
		[{ cells: 1, pages: 1 }, "Reverted. 1 cell and 1 page kept, because they were changed since."],
		[{ rows: 2, cells: 1, pages: 3 }, "Reverted. 2 rows, 1 cell, and 3 pages kept, because they were changed since."],
		[{ other: 1 }, "Reverted, except for some parts of the change."],
		[{ rows: 1, other: 2 }, "Reverted. 1 row kept, because it was changed since. Some other parts of the change were not reverted."],
		[{ cells: 1, cellsWithoutOption: 1 }, "Reverted. 1 cell kept, because the option it had was deleted since."],
		[{ cells: 3, cellsWithoutOption: 3 }, "Reverted. 3 cells kept, because the options they had were deleted since."],
		[
			{ rows: 2, cells: 2, cellsWithoutOption: 1 },
			"Reverted. 2 rows and 1 cell kept, because they were changed since. 1 cell kept, because the option it had was deleted since.",
		],
		[
			{ pages: 1, cells: 1_200, cellsWithoutOption: 1_200 },
			"Reverted. 1 page kept, because it was changed since. 1,200 cells kept, because the options they had were deleted since.",
		],
		[
			{ cells: 1, cellsWithoutOption: 1, other: 1 },
			"Reverted. 1 cell kept, because the option it had was deleted since. Some other parts of the change were not reverted.",
		],
	])("in words: %j", (kept, words) => {
		expect(revertedText(kept && { rows: 0, cells: 0, pages: 0, other: 0, ...kept })).toBe(words);
	});
});

describe("what the undo of an accepted proposal left in place", () => {
	const propose = async (...edits: AgentRowEdit[]) => {
		const before = session.review!.entries.get().length;
		await act(async () => {
			const answer = backend.tableAgent(ATLAS).editRows(TABLE, edits);
			if (!answer.ok) throw new Error(JSON.stringify(answer));
		});
		await waitFor(() => expect(session.review!.entries.get().length).toBeGreaterThan(before));
	};
	const names = () =>
		backend
			.table(TABLE)
			.reads.query({ limit: 500 })
			.rows.map((row) => row.cells.Name as string);
	const says = (words: string) => waitFor(() => expect(q("[data-document-notice] span")?.textContent).toBe(words));
	/** Accepts all of it: so many places, each proposal in one step. */
	const accept = async (count: number) => {
		await click("[data-change-menu]");
		await click("[data-change-action='accept']");
		await says(`Accepted ${count}.`);
	};
	const three = () => propose(...["One", "Two", "Three"].map((Name) => ({ insert: { Name } })));
	const begin = async () => {
		await mount();
		await act(() => session.review!.setMode("review"));
	};
	/** The owner writes in a row that the proposal added. */
	const write = async (name: string) => {
		const { id } = backend
			.table(TABLE)
			.reads.query({ limit: 500 })
			.rows.find((row) => row.cells.Name === name)!;
		await act(
			async () =>
				void expect((await session.table!.edit([{ op: "cells.set", rows: [{ rowId: id, cells: { [NAME]: "Mine" } }] }]).result).ok).toBe(
					true,
				),
		);
	};
	const undo = async (way: "notice" | "history") => {
		if (way === "notice") return click("[data-undo-decision]");
		await click("[data-document-menu]");
		await click("[data-document-panel-toggle='history']");
		await click("[data-recent-decisions] button[aria-label^='Undo']");
	};
	const DID = { notice: "Undid 1.", history: "Undid the accepted change." };
	/** Changes what the server answers about the changes that were kept. */
	const answers = (
		change: (result: { ok: true; kept?: RevertKept }, nth: number) => Awaited<ReturnType<DocumentSession["revertChange"]>>,
	) => {
		const revert = session.revertChange.bind(session);
		let nth = 0;
		vi.spyOn(session, "revertChange").mockImplementation(async (id) => {
			const result = await revert(id);
			return result.ok ? change(result, nth++) : result;
		});
	};

	it.each(["notice", "history"] as const)("is told with its number: %s", async (way) => {
		await begin();
		await three();
		await accept(3);
		await write("Two");
		await undo(way);
		await says(`${DID[way]} 1 row kept, because it was changed since.`);
		expect(names()).toEqual(["Alpha", "Beta", "Gamma", "Mine"]);
	});

	it.each(["notice", "history"] as const)("is not told when it is nothing: %s", async (way) => {
		await begin();
		await three();
		await accept(3);
		await undo(way);
		await says(`${DID[way]} 3 places changed.`);
		expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
	});

	it.each(["notice", "history"] as const)("is told in general when the server does not say: %s", async (way) => {
		await begin();
		await three();
		await accept(3);
		answers(() => ({ ok: true }));
		await undo(way);
		await says(`${DID[way]} What was changed since stays.`);
	});

	it.each([true, false])("has no number for several, because a cell could count twice: written %s", async (written) => {
		await begin();
		await three();
		await propose({ insert: { Name: "Four" } });
		await accept(4);
		if (written) await write("Two");
		await undo("notice");
		await says(written ? "Undid 2. What was changed since stays." : "Undid 2. 4 places changed.");
		expect(names()).toEqual(["Alpha", "Beta", "Gamma", ...(written ? ["Mine"] : [])]);
	});

	it("is told beside a failure", async () => {
		await begin();
		await three();
		await propose({ insert: { Name: "Four" } });
		await accept(4);
		await write("Two");
		answers((result) => (result.kept?.rows ? result : { ok: false, reason: "expired", detail: "This change is too old." }));
		await undo("notice");
		await says("Undid 1. What was changed since stays. This change is too old.");
		expect(q("[data-document-notice]")?.dataset.documentNotice).toBe("error");
	});

	it("is not a question after a rejection", async () => {
		await begin();
		await three();
		await click("[data-change-menu]");
		await click("[data-change-action='reject']");
		await says("Rejected 3.");
		await undo("notice");
		await says("Undid 1.");
	});

	it.each<[Partial<RevertKept> | undefined, string]>([
		[undefined, "What was changed since stays."],
		[{}, ""],
		[{ rows: 1, cells: 3 }, "1 row and 3 cells kept, because they were changed since."],
		[{ cells: 1, cellsWithoutOption: 1 }, "1 cell kept, because the option it had was deleted since."],
		[{ other: 1 }, "Some parts of the change were not reverted."],
	])("in words: %j", (kept, words) => {
		expect(stayedText(kept && { rows: 0, cells: 0, pages: 0, other: 0, ...kept })).toBe(words);
	});
});

describe("the message of an undo from the menu of the document", () => {
	const KEPT = "Undone. 1 row kept: Atlas wrote on its page.";
	const undoOne = async () => {
		await mount();
		await act(async () => {
			const rows = ["One", "Two"].map((name) => ({ rowId: `row_${name}`, cells: { [NAME]: name } }));
			await session.table!.edit([{ op: "rows.insert", rows, place: { after: null, before: null } }]).result;
		});
		await act(async () => {
			const answer = backend
				.tableAgent(ATLAS)
				.editRows(TABLE, [{ page: "row_One", ops: [{ op: "insert", at: "end", content: "By Atlas." }] }]);
			if (!answer.ok) throw new Error(JSON.stringify(answer));
		});
		await click("[data-document-menu]");
		await click("[data-table-undo]");
		await waitFor(() => expect(notice()).toBe(KEPT));
	};
	const redoElsewhere = async () => {
		await act(async () => takeBack(session.table!, "redo", () => {}));
		await waitFor(() => expect(backend.table(TABLE).reads.query({ limit: 500 }).rows).toHaveLength(5));
		await act(async () => {});
	};

	it("goes with a redo in the grid, on the board or on a page", async () => {
		await undoOne();
		await redoElsewhere();
		expect(notice()).toBeNull();
	});

	it("is the only one that goes", async () => {
		await undoOne();
		act(() => void shellNow.notify("Pasting failed.", "error"));
		await redoElsewhere();
		expect(notice()).toBe("Pasting failed.");
	});
});

it("keeps an item in its place while the answer is missing, and hears of an answer that came before it listened", async () => {
	const places = new Map<string, AnchorResolution | undefined>();
	const listeners = new Set<() => void>();
	const at = (order: number): AnchorResolution => ({ state: "attached", order, address: `row:${order}`, label: "", excerpt: "" });
	const fake = {
		anchors: {
			resolve: (anchor: DocAnchor) => places.get(anchor.quote),
			subscribe: (listener: () => void) => {
				listeners.add(listener);
				return () => void listeners.delete(listener);
			},
		},
	} as unknown as DocumentSession;
	const items = ["new", "gone", "last", "first"].map((id) => ({ id, anchor: rowAnchor("row_0", { quote: id, label: "" }) }));
	const set = (next: Record<string, AnchorResolution | undefined>) =>
		act(() => {
			for (const [id, place] of Object.entries(next)) places.set(id, place);
			for (const listener of listeners) listener();
		});
	places.set("gone", { state: "detached" });
	places.set("first", at(1));
	const { result, unmount } = renderHook(() => usePlaced(fake, tableMode, items));
	const order = () => result.current.map(({ item }) => item.id).join();
	expect(order()).toBe("first,new,last,gone");
	// Nobody is told of this one.
	places.set("last", at(9));
	await waitFor(() => expect(order()).toBe("first,last,new,gone"));
	set({ first: undefined });
	await waitFor(() => expect(result.current[0]!.place).toBeUndefined());
	expect(order()).toBe("first,last,new,gone");
	set({ new: at(5) });
	await waitFor(() => expect(order()).toBe("first,new,last,gone"));
	unmount();
	expect(listeners.size).toBe(0);
});

describe("the undo of a decision shows its place", () => {
	const decide = async (action: "accept" | "reject", ...edits: AgentRowEdit[]) => {
		await mount();
		await act(() => session.review!.setMode("review"));
		await act(async () => {
			const answer = backend.tableAgent(ATLAS).editRows(TABLE, edits);
			if (!answer.ok) throw new Error(JSON.stringify(answer));
		});
		await click("[data-change-menu]");
		await click(`[data-change-action='${action}']`);
		await el("[data-undo-decision]");
		revealed.length = 0;
	};
	const base = (rowId: string) => {
		const { rows } = backend.table(TABLE).reads.query({ limit: 10 });
		return rows.find(({ id }) => id === rowId)!;
	};
	const rename = (rowId: string, name: string): AgentRowEdit => ({
		update: rowId,
		cells: { Name: name },
		expected: { Name: base(rowId).cells.Name! },
	});
	const undo = async (way: "notice" | "history") => {
		if (way === "notice") return click("[data-undo-decision]");
		await click("[data-document-menu]");
		await click("[data-document-panel-toggle='history']");
		await click("[data-recent-decisions] button[aria-label^='Undo']");
	};
	const places = () =>
		revealed.map((anchor) => (anchor.data as { rowId?: string; row?: string }).rowId ?? (anchor.data as { row?: string }).row);

	it.each(["notice", "history"] as const)("of the first cell that has its value back: %s", async (way) => {
		await decide("accept", rename("row_2", "Third"), rename("row_1", "Second"));
		await undo(way);
		await waitFor(() => expect(places()).toEqual(["row_1"]));
		expect(notice()).toContain("2 places changed.");
	});

	it("of a row that came back", async () => {
		await decide("accept", { delete: "row_1", expected: { Name: base("row_1").cells.Name! } });
		await undo("notice");
		await waitFor(() => expect(places()).toEqual(["row_1"]));
	});

	it("unless it is in view beside an open row", async () => {
		const noteArea = document.createElement("div");
		noteArea.getBoundingClientRect = () => new DOMRect(0, 0, 500, 500);
		more = { noteArea, rectOf: () => new DOMRect(10, 10, 50, 20) };
		await decide("accept", rename("row_1", "Second"));
		await undo("notice");
		await waitFor(() => expect(base("row_1").cells.Name).toBe("Beta"));
		await waitFor(() => expect(notice()).toContain("Undid 1."));
		expect(places()).toEqual([]);
	});

	it("unless it is in view inside a side-by-side row page", async () => {
		const frame = document.createElement("div");
		const noteArea = frame.appendChild(document.createElement("div"));
		const rowPage = frame.appendChild(document.createElement("div"));
		rowPage.setAttribute("data-row-page", "");
		noteArea.getBoundingClientRect = () => new DOMRect(0, 0, 500, 500);
		rowPage.getBoundingClientRect = () => new DOMRect(500, 0, 400, 500);
		more = { noteArea, rectOf: () => new DOMRect(520, 40, 200, 24) };
		await decide("accept", rename("row_1", "Second"));
		await undo("notice");
		await waitFor(() => expect(base("row_1").cells.Name).toBe("Beta"));
		await waitFor(() => expect(notice()).toContain("Undid 1."));
		expect(places()).toEqual([]);
	});

	it.each(["notice", "history"] as const)("of a proposal that is open again: %s", async (way) => {
		await decide("reject", rename("row_1", "Second"));
		await undo(way);
		await waitFor(() => expect(places()).toEqual(["row_1"]));
	});
});

describe("folded marks beside the table grid", () => {
	it("reserves the mark strip width to the right of the grid scroll area only while folded marks are shown", async () => {
		const framedMode: DocumentMode = {
			module: tableType,
			Sidebar: () => null,
			MenuItems,
			Canvas: (props) => (
				<RowPageFrame session={props.session} shell={props.shell} view={undefined}>
					<Canvas {...props} />
				</RowPageFrame>
			),
		};
		function FramedHarness() {
			const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
			return (
				<WorkspaceShellProvider store={store}>
					<DocumentsWorkspace
						client={backend.client}
						loaders={{ table: async () => ({ default: framedMode }) }}
						darwinDesktop={false}
						column={{ open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} }}
						activityRail={null}
						documentId={TABLE}
						onOpenDocument={() => {}}
						keysRef={{ current: {} }}
						agents={{ targets: [], missingAccess: () => undefined, activeId: "", select: () => {}, track: () => {}, ask }}
						dock={() => null}
					/>
				</WorkspaceShellProvider>
			);
		}
		renderWithApi(<FramedHarness />, (async () => new Response("{}")) as typeof fetch);
		await el("[data-table-rows-area]");
		const rowsWrap = () => q("[data-table-rows-area]")?.parentElement;
		expect(q("[data-document-margin]")).toBeNull();
		expect(rowsWrap()?.style.paddingRight).toBe("");
		await act(() => session.review!.setMode("review"));
		await act(async () => {
			const answer = backend.tableAgent(ATLAS).editRows(TABLE, [
				{ update: "row_0", cells: { Name: "Alpha 2" }, expected: { Name: "Alpha" } },
				{ update: "row_1", cells: { Name: "Beta 2" }, expected: { Name: "Beta" } },
			]);
			if (!answer.ok) throw new Error(JSON.stringify(answer));
		});
		await el("[data-document-margin][data-overlay] [data-change-mark]");
		expect(rowsWrap()?.style.paddingRight).toBe("48px");
		await click("[data-change-menu]");
		await click("[data-change-action='reject']");
		await waitFor(() => expect(q("[data-document-margin]")).toBeNull());
		expect(rowsWrap()?.style.paddingRight).toBe("");
	});
});
