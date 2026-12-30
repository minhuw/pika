// @vitest-environment jsdom
/** An agent's change inside the paragraph: where it stands, that its old words are never content, and what a decision does. */
import { resolveAnchorRange, sourceOf, textModule } from "@pika/docs-text";
import { RichDocument } from "@pika/docs-text/rich";
import type { AgentChange, AgentOp, DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { StrictMode, useState, useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWaiting } from "../src/documents/ChangeMenu";
import type { DocumentAgents } from "../src/documents/host";
import type { DocumentMode, ModeHandle, ModeShell } from "../src/documents/mode";
import { planChanges, shortened } from "../src/documents/modes/text/changes";
import { RichView } from "../src/documents/modes/text/RichView";
import { undoOf, viewStore } from "../src/documents/modes/text/state";
import { Notes } from "../src/documents/Notes";
import { stackNotes } from "../src/documents/noteStacks";
import { useReview } from "../src/documents/useReview";
import { cleanup, SHELL, wait } from "./support/text-document";

const ATLAS = { sessionId: "s1", name: "Atlas", nodeId: "n", agentId: "atlas" };
const NOVA = { sessionId: "s2", name: "Nova", nodeId: "n", agentId: "nova" };
const OLD = "日志过长时，服务端会清理。";
const NEW = "日志超过 256 KB 或 500 条时，服务端合并出一份新快照，再删除旧的 update。";
const MAIN = `# 设计\n\n每次编辑都写入日志。${OLD}客户端只补上缺少的部分。\n\nEnd.\n`;
const PLAN = "# Plan\n\nThe quick fox jumps over the lazy dog today.\n\nLast.\n";

type Step = [needle: string, op: (address: string, base: string) => AgentOp, agent?: typeof ATLAS];
const say = (expected: string, content: string): Step => [expected, (address) => ({ op: "replace_text", address, expected, content })];
const by = (agent: typeof ATLAS, [needle, op]: Step): Step => [needle, op, agent];

function open(source: string, steps: readonly Step[]) {
	const memory = createMemoryDocuments({ modules: [textModule], seed: [{ id: "doc", type: "text", title: "T", source }] });
	const { doc } = memory.authority("doc");
	const edit = ([needle, op, agent = ATLAS]: Step) => {
		const read = (address?: string) => textModule.read(doc, { maxBytes: 1_000_000, ...(address && { address }) }).content;
		const all = [...read().matchAll(/^@(\S+) ~(\S+)\n([\s\S]*?)\n\n(?=@b|$)/gm)];
		const found = all.find((match) => match[3]!.includes(needle));
		if (!found && needle) throw new Error(`no ${needle}`);
		return memory.agent(agent).edit("doc", [op(found?.[1] ?? "", found?.[2] ?? "")]).change;
	};
	const changes = steps.map(edit);
	return { memory, doc, changes, edit };
}
/** The document with `[-old-]` and `{+new+}`, `<`...`>` around the blocks of a change, and `#n` for its footer. */
function drawn(source: string, steps: readonly Step[], adapt: (change: AgentChange) => AgentChange = (change) => change) {
	const { doc, changes } = open(source, steps);
	const rich = RichDocument.parse(sourceOf(doc).toString());
	const blocks = planChanges(rich.doc, changes.map(adapt), (anchor) => {
		const range = resolveAnchorRange(doc, anchor);
		return range && { from: rich.toPos(range.from, 1), to: rich.toPos(range.to, -1) };
	});
	const signs: [number, number, string][] = [];
	for (const block of blocks) {
		for (const { from, to } of block.marks) signs.push([from, 2, "{+"], [to, 0, "+}"]);
		for (const { at, text } of block.olds) signs.push([at, 1, `[-${text}-]`]);
		if (block.kind === "text") signs.push([block.units[0]!.from, 3, "<"], [block.end, -1, `>#${block.changes.length}`]);
	}
	signs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let text = "";
	let at = 0;
	for (const [pos, , sign] of signs) {
		text += rich.doc.textBetween(at, pos, "|") + sign;
		at = pos;
	}
	return { text: text + rich.doc.textBetween(at, rich.doc.content.size, "|"), blocks, changes };
}
const line = (source: string, ...steps: Step[]) => drawn(source, steps).text;

describe("where a change is drawn", () => {
	it("strikes and marks only the words that differ, in the paragraph", () => {
		expect(line(PLAN, say("quick", "quiet"))).toContain("<The [-quick-]{+quiet+} fox jumps over the lazy dog today.>#1");
		expect(line(MAIN, say(OLD, NEW))).toContain(`<每次编辑都写入日志。[-${OLD}-]{+${NEW}+}客户端只补上缺少的部分。>#1`);
	});
	it("draws an insertion without old words, and words that were taken out where they stood, though nothing is anchored there", () => {
		expect(line(PLAN, say("lazy dog", "lazy and old dog"))).toContain("the lazy {+and old +}dog today.>#1");
		expect(line(PLAN, say(" over the lazy dog", ""))).toMatch(/<The quick fox jumps \[-over the lazy dog -\]today\.>#1/);
	});
	it("marks a whole new paragraph, and leaves its neighbours out", () => {
		expect(line(PLAN, ["Last", (after) => ({ op: "insert", after, content: "One.\n\nTwo." })])).toContain("Last.<{+One.|Two.+}>#1");
	});
	it("puts a deleted paragraph below the heading of its section, and nowhere when two sections have that name", () => {
		const gone: Step = ["quick", (address, base) => ({ op: "delete", address, base })];
		const { blocks } = drawn(PLAN, [gone]);
		expect(blocks).toMatchObject([{ kind: "gone", end: 6, olds: [{ at: 6, text: "The quick fox jumps over the lazy dog today." }] }]);
		expect(drawn(`${PLAN}\n# Plan\n`, [gone]).blocks).toEqual([]);
		expect(drawn("Gone.\n\nLast.\n", [["Gone", (address, base) => ({ op: "delete", address, base })]]).blocks).toEqual([]);
	});
	it("draws one block over neighbouring paragraphs, but only over those that differ", () => {
		const source = "One stays as it is.\n\n- first point of it\n- second point of it\n";
		expect(
			line(source, [
				"first",
				(address, base) => ({ op: "replace", address, base, content: "- first point of that\n- second point of that" }),
			]),
		).toContain("<first point of [-it-]{+that+}|second point of [-it-]{+that+}>#1");
	});
	it("knows a heading, a list item, and code", () => {
		expect(line("## The old name of it\n\nText.\n", say("old", "new"))).toContain("<The [-old-]{+new+} name of it>#1");
		const item = drawn("- one\n  - the deep item here\n", [say("deep", "low")]);
		expect(item.text).toContain("<the [-deep-]{+low+} item here>#1");
		expect(item.blocks[0]!.units[0]!.inset).toBe(40);
		expect(line("```js\nlet a = 1;\nlet b = 2;\n```\n", say("b = 2", "b = 3"))).toContain("let b = [-2-]{+3+};>#1");
	});
	it("stays inside a table cell, and takes the table when several cells changed", () => {
		const table = "| a | b |\n| - | - |\n| one long cell | two |\n";
		const { blocks, text } = drawn(table, [say("long", "short")]);
		expect(blocks.map((block) => block.kind)).toEqual(["cell"]);
		expect(text).toContain("one [-long-]{+short+} cell");
		const whole = drawn(table, [
			["one", (address, base) => ({ op: "replace", address, base, content: table.replace("two", "2").replace("one", "1") })],
		]);
		expect(whole.blocks).toMatchObject([{ kind: "text", units: [{ table: true }] }]);
	});
	it("has the old source of a formula above it, and marks the new formula as a whole", () => {
		const { blocks } = drawn("$$\nx^2\n$$\n", [say("x^2", "x^3")]);
		expect(blocks[0]).toMatchObject({ marks: [{ from: 0, to: 5 }], olds: [{ at: 0, text: "x^2", above: true }] });
	});
	it("shares one block among several changes and several agents, in the order of the text", () => {
		const { blocks, text } = drawn(PLAN, [say("today", "tonight"), by(NOVA, say("Last", "Final")), by(NOVA, say("jumps", "leaps"))]);
		expect(text).toContain("fox [-jumps-]{+leaps+} over the lazy dog [-today-]{+tonight+}.>#2");
		expect(text).toContain("[-Last.-]{+Final.+}>#1");
		expect(blocks).toHaveLength(2);
	});
	it("strikes each change of one sentence alone, also one that took words out, and one over another", () => {
		expect(line(PLAN, say(" lazy", ""), by(NOVA, say("quick", "quiet")))).toContain(
			"<The [-quick-]{+quiet+} fox jumps over the [-lazy -]dog today.>#2",
		);
		expect(line(PLAN, say("quick fox", "quiet old fox"), by(NOVA, say("old fox", "red fox")))).toMatch(
			/<The \[-quick-\].*\{\+.*red.*\+\} fox jumps over/,
		);
	});
	it.each(["中文quiet", "qui中文et", "quiet中文", "中文qui中文et中文", "quieXX"])(
		"strikes only the replacement after the owner writes %s",
		(typed) => {
			const { doc, changes } = open(PLAN, [say("quick", "quiet")]);
			const source = sourceOf(doc);
			const at = source.toString().indexOf("quiet");
			source.insert(source.toString().indexOf("today"), "right ");
			if (typed === "quieXX") {
				source.delete(at + 4, 1);
				source.insert(at + 4, "XX");
			} else {
				if (typed.endsWith("中文")) source.insert(at + 5, "中文");
				if (typed.includes("qui中文")) source.insert(at + 3, "中文");
				if (typed.startsWith("中文")) source.insert(at, "中文");
			}
			const rich = RichDocument.parse(source.toString());
			const [block] = planChanges(rich.doc, changes, (anchor) => {
				const range = resolveAnchorRange(doc, anchor)!;
				return { from: rich.toPos(range.from, 1), to: rich.toPos(range.to, -1) };
			});
			expect(block!.olds.map(({ text }) => text)).toEqual(["quick"]);
			expect(block!.marks.map(({ from, to }) => rich.doc.textBetween(from, to)).join("")).toBe(typed === "quieXX" ? "quie" : "quiet");
		},
	);
	it("marks the place of a record without edits, and of one that changed no words", () => {
		const { text, blocks } = drawn(PLAN, [say("quick", "quiet")], ({ edits: _edits, ...change }) => change);
		expect(text).toContain("<The {+quiet+} fox");
		expect(blocks[0]!.changes[0]!.unknown).toBe(true);
		const bold = drawn(PLAN, [say("quick", "**quick**")]);
		expect(bold.text).toContain("<The {+quick+} fox");
		expect(bold.blocks[0]!.changes[0]!.unknown).toBe(true);
	});
	it("tells a new look of the same words from new words", () => {
		const seen = (source: string, ...steps: Step[]) =>
			drawn(source, steps).blocks.map(({ marks, changes }) => [marks.map(({ look }) => look === true), changes[0]!.look]);
		expect(seen(PLAN, say("quick", "**quick**"))).toEqual([[[true], "Formatting changed"]]);
		expect(seen(PLAN, say("quick", "quiet"))).toEqual([[[false], undefined]]);
		// Which language code is in is no formatting: the summary tells more.
		expect(seen("```js\na\n```\n", ["a", (address, base) => ({ op: "replace", address, base, content: "```ts\na\n```" })])).toEqual([
			[[false], undefined],
		]);
	});
	it("starts new words on a line of their own when the old ones before them fill more than one", () => {
		const long = "很长的一段旧的文字，".repeat(5);
		const breaks = (source: string, ...steps: Step[]) =>
			drawn(source, steps).blocks.flatMap(({ olds }) => olds.map((old) => old.breaks === true));
		const replace = (needle: string, content: string): Step => [needle, (address, base) => ({ op: "replace", address, base, content })];
		expect(breaks(`${long}\n`, replace("很长", "New words."))).toEqual([true]);
		expect(breaks(MAIN, say(OLD, NEW))).toEqual([false]);
		// Nothing new follows: the text goes on in the line.
		expect(breaks(`Start. ${long}。The end stays.\n`, say(`${long}。`, ""))).toEqual([false]);
	});
	it("keeps the start of a text that the server cut", () => {
		const { blocks } = drawn(`${"长".repeat(3_000)}\n`, [["长", (address, base) => ({ op: "replace", address, base, content: "短。" })]]);
		expect(blocks[0]!.olds).toMatchObject([{ cut: true }]);
		expect(shortened(blocks[0]!.olds[0]!.text)!.length).toBeLessThan(100);
		expect(shortened("短")).toBeUndefined();
	});
});

interface Watch {
	ask: ReturnType<typeof vi.fn<import("../src/documents/ProposalCard").ProposalActions["ask"]>>;
	notify: Parameters<typeof useReview>[3];
	handle?: ModeHandle;
	history: ReturnType<typeof vi.fn<() => void>>;
	active: string | null;
}
function Shell({ session, watch, readOnly }: { session: DocumentSession; watch: Watch; readOnly: boolean }) {
	const pending = useSyncExternalStore(
		(listener) => session.changes.subscribe(listener),
		() => session.changes.get(),
	);
	const [activeChange, activateChange] = useState<string | null>(null);
	watch.active = activeChange;
	const [revision, setRevision] = useState(0);
	const [host, setHost] = useState<HTMLDivElement | null>(null);
	const [stable] = useState(() => ({
		...SHELL,
		showHistory: watch.history,
		layoutChanged: () => setRevision((n) => n + 1),
		bind: (handle: ModeHandle) => {
			watch.handle = handle;
			return () => {};
		},
	}));
	const review = useReview(session, textModule, "direct", watch.notify);
	const controls = {
		groups: review.groups,
		show: () => review.setShow(true),
		actions: { ask: watch.ask, decide: review.decide, busy: review.busy },
	};
	const waiting = pending.filter((change) => change.status === "pending");
	const cards = useWaiting(session, { module: textModule } as DocumentMode, waiting, review.groups, watch.handle, revision);
	return (
		<>
			<div ref={setHost} />
			{host && watch.handle && (
				<Notes
					flow
					wide
					handle={{ ...watch.handle, notesHost: host }}
					threads={[]}
					changes={cards.filter((card) => !card.awaitingLayout)}
					session={session}
					activeThread={null}
					onThread={() => {}}
					onReveal={() => {}}
					revision={revision}
					lastAgent={undefined}
					agents={{} as DocumentAgents}
					activeChange={activeChange}
					proposalActions={controls.actions}
					onChange={activateChange}
					onHistory={watch.history}
					readOnly={readOnly}
					notify={watch.notify}
					onChangeFocusLost={() => {
						const next = host.querySelector<HTMLElement>("[data-reveal-change]");
						if (next) next.focus();
						else watch.handle?.focus();
					}}
				/>
			)}
			<RichView
				session={session}
				shell={{ ...stable, readOnly, review: controls, pending: waiting, activeChange, activateChange } as unknown as ModeShell}
			/>
		</>
	);
}
async function show(source: string, steps: readonly Step[], { readOnly = false } = {}) {
	const { memory, edit, changes } = open(source, steps);
	const session = memory.client.open("doc");
	cleanup.push(() => session.close());
	await waitFor(() => expect(session.connection.get().state).toBe("live"));
	const watch: Watch = { ask: vi.fn(), notify: vi.fn(), history: vi.fn(), active: null };
	const mounted = render(
		<StrictMode>
			<Shell session={session} watch={watch} readOnly={readOnly} />
		</StrictMode>,
	);
	const view = viewStore(session).getState().editor!;
	const blocks = () => [...mounted.container.querySelectorAll<HTMLElement>("[data-document-change], [data-proposal]")];
	if (steps.length > 0) await waitFor(() => expect(blocks()).toHaveLength(steps.length));
	const text = () => sourceOf(session.doc).toString();
	return { memory, session, view, watch, blocks, text, edit: (step: Step) => act(async () => void edit(step)), changes };
}
const olds = (view: EditorView) => [...view.dom.querySelectorAll<HTMLElement>("[data-old]")].map((node) => node.dataset.old);
const caret = (view: EditorView, needle: string, side = 0) => {
	let at = -1;
	view.state.doc.descendants((node, pos) => {
		if (at < 0 && node.isText && node.text!.includes(needle)) at = pos + node.text!.indexOf(needle) + side;
	});
	act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at))));
	return at;
};
const press = (view: EditorView, key: string, shiftKey = false) => act(() => void fireEvent.keyDown(view.dom, { key, shiftKey }));

beforeEach(() => {
	// jsdom has no layout, and ProseMirror asks for places when the pointer or an arrow key is used.
	Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
	Range.prototype.getBoundingClientRect = () => new DOMRect();
	document.elementFromPoint = () => null;
});

describe("the block in the text", () => {
	it("says that only the formatting changed, without the look of new words", async () => {
		const { view, blocks } = await show(PLAN, [say("quick", "**quick**")]);
		expect(blocks()[0]!.textContent).toContain("Formatting changed");
		expect(view.dom.querySelector("[data-doc-change]")!.className).toBe("doc-look");
	});

	it("says that it can be the target of a link", async () => {
		const { blocks } = await show("The [quick](https://a.example) fox.\n", [
			["quick", (address) => ({ op: "replace_text", address, expected: "https://a.example", content: "https://b.example" })],
		]);
		expect(blocks()[0]!.textContent).toContain("Link or formatting changed");
	});

	it("marks a new formula, a changed one and one in a new passage", async () => {
		const { view } = await show("Text.\n\n$$\nx^2\n$$\n\nLast.\n", [
			say("x^2", "x^3"),
			["Last", (after) => ({ op: "insert", after, content: "One.\n\n$$\ny\n$$" })],
		]);
		expect([...view.dom.querySelectorAll(".doc-code")].map((node) => node.classList.contains("doc-add"))).toEqual([true, true]);
	});

	it("breaks the line after long old words without adding anything to the text", async () => {
		const long = "很长的旧文字，".repeat(30);
		const { view, text } = await show(`${long}\n`, [
			["很长", (address, base) => ({ op: "replace", address, base, content: "New words." })],
		]);
		expect(view.dom.querySelector("[data-old-words]")!.classList.contains("doc-old-breaks")).toBe(true);
		expect(view.dom.querySelector("p br")).toBeNull();
		expect([view.dom.querySelector("p")!.textContent!.replace("Show all", ""), view.state.doc.textContent, text()]).toEqual([
			"New words.",
			"New words.",
			"New words.\n",
		]);
		const at = caret(view, "New");
		press(view, "ArrowRight");
		press(view, "ArrowLeft");
		expect(view.state.selection.head).toBe(at);
	});

	it("leaves only the words in the document, including changes in neighbouring list items", async () => {
		const { view } = await show("- one old\n- two old\n- three\n- four old\n", [
			say("one old", "one new"),
			say("two old", "two new"),
			say("four old", "four new"),
		]);
		expect(view.dom.querySelector(".doc-change,.doc-change-footer,[data-keep-change]")).toBeNull();
		expect(view.dom.querySelectorAll("[data-doc-change]")).toHaveLength(3);
	});

	it("describes the change to those who do not see it, and names its buttons", async () => {
		const { view, blocks } = await show(MAIN, [say(OLD, NEW)]);
		const block = await screen.findByRole("group", { name: "Change by Atlas" });
		expect(blocks()).toEqual([block]);
		expect(block.getAttribute("aria-description")).toContain(OLD);
		expect(block.getAttribute("aria-description")).toContain(NEW);
		within(block).getByRole("button", { name: "Keep the change of Atlas" });
		within(block).getByRole("button", { name: "Revert the change of Atlas" });
		expect(view.dom.querySelector("[data-old]")!.getAttribute("aria-hidden")).toBe("true");
	});

	it("never has the old words in the document, the text of the page, or what is copied", async () => {
		const { view, text } = await show(MAIN, [say(OLD, NEW)]);
		expect(olds(view)).toEqual([OLD]);
		expect(view.dom.textContent).toContain(NEW);
		for (const all of [view.dom.querySelector("p")!.textContent, view.state.doc.textContent, text()]) expect(all).not.toContain("过长");
		const copied = view.serializeForClipboard(view.state.doc.slice(0, view.state.doc.content.size));
		expect(copied.text).toContain(`每次编辑都写入日志。${NEW}客户端`);
		for (const each of [copied.text, copied.dom.innerHTML]) expect(each).not.toMatch(/过长|data-old|Keep|Atlas/);
	});

	it("passes them with one press, and erases a letter beside them", async () => {
		const { view, text, session } = await show(PLAN, [say("quick", "quiet")]);
		const at = caret(view, "quiet");
		press(view, "ArrowLeft");
		expect(view.state.selection.head).toBe(at - 1);
		press(view, "ArrowRight");
		expect(view.state.selection.head).toBe(at);
		press(view, "ArrowRight", true);
		expect([view.state.selection.anchor, view.state.selection.head]).toEqual([at, at + 1]);
		caret(view, "quiet");
		press(view, "Backspace");
		expect(olds(view)).toEqual(["quick"]);
		expect(text()).toContain("Thequiet fox");
		press(view, "Delete");
		expect(text()).toContain("Theuiet fox");
		act(() => undoOf(session).undo());
		await waitFor(() => expect(text()).toContain("The quiet fox"));
	});

	it("puts the caret beside the words when they are clicked", async () => {
		const { view, watch, changes } = await show(PLAN, [say("quick", "quiet")]);
		const at = caret(view, "quiet");
		caret(view, "Last");
		act(() => void fireEvent.mouseDown(view.dom.querySelector("[data-old]")!));
		expect(view.state.selection.head).toBe(at);
		expect(watch.active).toBe(changes[0]!.id);
	});

	it("keeps its element and the focus in it while the paragraph is written in", async () => {
		const { view, blocks } = await show(PLAN, [say("quick", "quiet")]);
		const [block] = blocks();
		const keep = block!.querySelector<HTMLElement>("[data-keep-change]")!;
		const word = view.dom.querySelector("[data-old-words]");
		act(() => keep.focus());
		for (const letter of "abc") act(() => view.dispatch(view.state.tr.insertText(letter, view.state.doc.content.size - 1)));
		await act(() => wait(250));
		expect(document.activeElement).toBe(keep);
		expect(blocks()).toEqual([block]);
		expect(view.dom.querySelector("[data-old-words]")).toBe(word);
	});

	it("keeps one change and goes to the next, then back into the text", async () => {
		const { view, blocks, text } = await show(PLAN, [say("quick", "quiet"), say("Last", "Final")]);
		const [first, second] = blocks();
		act(() => first!.querySelector<HTMLElement>("[data-keep-change]")!.focus());
		await act(async () => void fireEvent.click(first!.querySelector("[data-keep-change]")!));
		await waitFor(() => expect(blocks()).toEqual([second]));
		expect(document.activeElement).toBe(second!.querySelector("[data-reveal-change]"));
		await act(async () => void fireEvent.click(second!.querySelector("[data-revert-change]")!));
		await waitFor(() => expect(blocks()).toEqual([]));
		expect(document.activeElement).toBe(view.dom);
		expect(text()).toBe(PLAN.replace("quick", "quiet"));
	});

	it("says why a change was not reverted, and keeps it", async () => {
		const { view, blocks, text } = await show(PLAN, [say("quick", "quiet")]);
		const at = caret(view, "quiet", 4);
		act(() => view.dispatch(view.state.tr.insertText("XX", at, at + 1)));
		await waitFor(() => expect(text()).toContain("quieXX fox"));
		await act(() => wait(200));
		await act(async () => void fireEvent.click(blocks()[0]!.querySelector("[data-revert-change]")!));
		expect((await screen.findByRole("alert")).textContent).toMatch(/^Not reverted\. /);
		expect(blocks()).toHaveLength(1);
	});

	it("keeps separate decisions for two agents in one line", async () => {
		const { view, blocks, text } = await show(PLAN, [say("quick", "quiet"), by(NOVA, say("today", "tonight"))]);
		expect(view.dom.querySelectorAll("[data-doc-change]")).toHaveLength(2);
		const [first, second] = blocks();
		expect(second!.getAttribute("aria-label")).toBe("Change by Nova");
		await act(async () => void fireEvent.click(within(first!).getByRole("button", { name: "Revert the change of Atlas" })));
		await waitFor(() => expect(blocks()).toEqual([second]));
		expect(text()).toBe(PLAN.replace("today", "tonight"));
	});
	it("groups by the closed height of the first stack, leaving distant places alone", () => {
		const at = (top: number, height = 96) => ({ id: String(top), top, height });
		expect(stackNotes([at(5), at(13, 148), at(87), at(166), at(168), at(169)])).toEqual([
			{ ids: ["5", "13", "87", "166", "168"], top: 5, height: 148 },
			{ ids: ["169"], top: 169, height: 96 },
		]);
	});
	it("keeps words without an anchor in their place while the sentence beside them is written in", async () => {
		const { view, blocks } = await show("The first one stays. The second one goes.\n\nLast.\n", [say(" The second one goes.", "")]);
		expect(olds(view)).toEqual([" The second one goes."]);
		caret(view, "first");
		for (const letter of "very ") act(() => view.dispatch(view.state.tr.insertText(letter)));
		await act(() => wait(250));
		expect(olds(view)).toHaveLength(1);
		expect(blocks()).toHaveLength(1);
	});

	it("shows no decision in a document that can only be read", async () => {
		const { view, blocks } = await show(PLAN, [say("quick", "quiet")], { readOnly: true });
		expect(olds(view)).toEqual(["quick"]);
		expect(blocks()[0]!.querySelectorAll("[data-keep-change],[data-revert-change]")).toHaveLength(0);
		expect(blocks()[0]!.textContent).toContain("Atlas");
	});

	it("opens a long old text in place, and the history for one that was cut", async () => {
		const long = "很长的旧文字，".repeat(30);
		const { view } = await show(`${long}\n`, [["很长", (address, base) => ({ op: "replace", address, base, content: "New words." })]]);
		expect(olds(view)[0]!.length).toBeLessThan(100);
		const more = await screen.findByRole("button", { name: "Show all of the old text" });
		act(() => void fireEvent.click(more));
		expect(olds(view)).toEqual([long]);
		expect(more.getAttribute("aria-expanded")).toBe("true");
		const cut = await show(`${"长".repeat(3_000)}\n`, [["长", (address, base) => ({ op: "replace", address, base, content: "短。" })]]);
		act(() => void fireEvent.click(within(cut.view.dom).getByRole("button", { name: "Show in history" })));
		expect(cut.watch.history).toHaveBeenCalledTimes(1);
	});

	it("tells the shell which changes it has a place for", async () => {
		const { watch, changes } = await show("Gone.\n\nThe quick fox jumps over the dog.\n", [
			["Gone", (address, base) => ({ op: "delete", address, base })],
			say("quick", "quiet"),
		]);
		let found: (boolean | undefined)[] = [];
		act(() => {
			found = changes.map(({ id }) => watch.handle!.revealChange?.(id));
		});
		expect(found).toEqual([false, true]);
		expect(watch.handle!.changePlaces?.().get(changes[1]!.id)?.inline).toBe(true);
	});

	it("does not draw again while an input method composes", async () => {
		const { view, edit, blocks } = await show(PLAN, [say("quick", "quiet")]);
		caret(view, "quiet");
		act(() => {
			view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			view.dispatch(view.state.tr.insertText("zhong"));
		});
		const word = view.dom.querySelector("[data-old-words]");
		await edit(say("Last", "Final"));
		await act(() => wait(250));
		expect(blocks()).toHaveLength(1);
		expect(view.dom.querySelector("[data-old-words]")).toBe(word);
		act(() => void view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
		await waitFor(() => expect(blocks()).toHaveLength(2));
	});
});

describe("a proposal in the editable paragraph", () => {
	it("marks the owner's real words, draws its replacement after them and asks about exactly that revision", async () => {
		const { session, view, text, edit, watch, blocks } = await show(PLAN, []);
		await act(async () => session.review!.setMode("review"));
		await edit(say("quick", "slow"));
		await waitFor(() => expect(view.dom.querySelector(".doc-replaced")?.textContent).toBe("quick"));
		const shown = view.dom.querySelector<HTMLElement>(".doc-suggested")!;
		expect(shown.dataset.old).toBe("slow");
		expect(shown.textContent).toBe("");
		expect(shown.closest<HTMLElement>("[data-old-words]")?.contentEditable).toBe("false");
		expect(view.dom.querySelector(".doc-replaced")!.compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(view.state.doc.textContent).not.toContain("slow");
		expect(text()).toBe(PLAN);
		const card = blocks()[0]!;
		expect(card.textContent).toContain("Proposed");
		fireEvent.click(card.querySelector("[data-ask-proposal]")!);
		expect(watch.ask).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ id: session.review!.entries.get()[0]!.edit.id, revision: 1 }),
			false,
		);
		fireEvent.click(card.querySelector("[data-proposal-action=accept]")!);
		await waitFor(() => expect(text()).toBe(PLAN.replace("quick", "slow")));
		await waitFor(() => expect(blocks()).toHaveLength(0));
		expect(session.changes.get().at(-1)?.accepted).toBe(true);
	});

	it("keeps Direct and Review actions distinct in one document, then rejects a proposal without changing the owner's undo stack", async () => {
		const { session, view, text, edit, blocks } = await show(PLAN, [say("Last", "Final")]);
		await act(async () => session.review!.setMode("review"));
		await edit(say("fox", "hare"));
		await waitFor(() => expect(blocks()).toHaveLength(2));
		const [proposal, direct] = blocks();
		expect(proposal!.textContent).toContain("Proposed");
		expect(direct!.textContent).toContain("Applied");
		expect(proposal!.hasAttribute("data-proposal")).toBe(true);
		expect(direct!.querySelector("[data-proposal-action]")).toBeNull();
		expect(proposal!.querySelector("[data-keep-change]")).toBeNull();
		const before = text();
		fireEvent.click(proposal!.querySelector("[data-proposal-action=reject]")!);
		await waitFor(() => expect(blocks()).toHaveLength(1));
		expect(text()).toBe(before);
		expect(view.dom.querySelector(".doc-suggested")).toBeNull();
		expect(session.changes.get()[0]?.status).toBe("pending");
	});

	it("draws a single old formula even when several terms changed", () => {
		const old = "alpha + baseline + beta";
		const next = "gamma + baseline + delta";
		const { blocks } = drawn("Calculate $" + old + "$ at home.\n", [say(old, next)]);
		expect(blocks[0]?.olds.map((words) => words.text)).toEqual([old]);
	});

	it("keeps a quote and inline math in the right direction for both kinds of change", async () => {
		const source =
			"> The first motion was slow.\n\nEnergy follows $x^2$ here.\n\n> The second motion was uncertain.\n\nThe next case uses $y^2$ instead.\n";
		const { session, view, text, edit, blocks } = await show(source, [say("slow", "fast"), say("x^2", "x^3")]);
		await act(async () => session.review!.setMode("review"));
		await edit(say("uncertain", "clear"));
		await edit(say("y^2", "y^3"));
		await waitFor(() => expect(blocks()).toHaveLength(4));
		expect(view.dom.querySelector("blockquote .doc-add")?.textContent).toBe("fast");
		expect(view.dom.querySelector("blockquote .doc-replaced")?.textContent).toBe("uncertain");
		expect(view.dom.querySelector<HTMLElement>("blockquote .doc-suggested")?.dataset.old).toBe("clear");
		expect(view.dom.querySelector('[data-kind="math_inline"].doc-add')).toBeTruthy();
		expect(view.dom.querySelector('[data-kind="math_inline"].doc-replaced')).toBeTruthy();
		expect(olds(view)).toEqual(expect.arrayContaining(["x^2", "y^3"]));
		expect(text()).toBe(source.replace("slow", "fast").replace("x^2", "x^3"));
	});

	it("keeps the card revision if the agent updates a proposal between pointer down and click", async () => {
		const { session, memory, edit, watch, blocks, text } = await show(PLAN, []);
		await act(async () => session.review!.setMode("review"));
		await edit(say("quick", "slow"));
		await waitFor(() => expect(blocks()).toHaveLength(1));
		const accept = blocks()[0]!.querySelector("[data-proposal-action=accept]")!;
		fireEvent.pointerDown(accept);
		const agent = memory.agent(ATLAS);
		const address = /^@(\S+) ~[^\n]+\nThe slow/m.exec(agent.read("doc").content)![1]!;
		await act(async () => {
			agent.edit("doc", [{ op: "replace_text", address, expected: "slow", content: "sleepy" }]);
		});
		await waitFor(() => expect(blocks()[0]!.textContent).toContain("Updated · revision 2"));
		fireEvent.click(accept);
		await waitFor(() => expect(watch.notify).toHaveBeenCalledWith(expect.stringContaining("Review it again"), "info", undefined, true));
		expect(text()).toBe(PLAN);
		expect(blocks()).toHaveLength(1);
	});
});

it("draws a proposed first paragraph in an empty document without writing a character", async () => {
	const { session, edit, view, text } = await show("", []);
	await act(async () => session.review!.setMode("review"));
	await edit(["", () => ({ op: "replace_document", expected: "", content: "Welcome here.\n" })]);
	await waitFor(() => expect(olds(view)).toEqual(["Welcome here."]));
	expect(text()).toBe("");
	expect(view.state.doc.textContent).toBe("");
});

it("a proposed deletion marks just the deleted sentence while the rest of the paragraph stays readable", async () => {
	const { session, edit, view, text } = await show("First here. Second here. Last here.\n", []);
	await act(async () => session.review!.setMode("review"));
	await edit(say("Second here. ", ""));
	await waitFor(() => expect(view.dom.querySelector(".doc-replaced")?.textContent?.trim()).toBe("Second here."));
	expect(view.dom.querySelector(".doc-suggested")).toBeNull();
	expect(text()).toBe("First here. Second here. Last here.\n");
});
