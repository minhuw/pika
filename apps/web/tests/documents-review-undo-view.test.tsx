// @vitest-environment jsdom
/** The undo of a decision in Review leads to what it changed. The server makes it, so it arrives like an edit of somebody else. */
import { diagramModule } from "@pika/docs-diagram";
import { slidesModule } from "@pika/docs-slides";
import {
	addSourceFile,
	latexModule,
	resolveFileAnchor,
	resolveWebAnchor,
	sourceFiles,
	typstModule,
	webModule,
	webSource,
} from "@pika/docs-source";
import { resolveAnchorRange, sourceOf, textModule } from "@pika/docs-text";
import type { AgentOp, AgentRef, DocAnchor, DocumentSession, DocumentTypeModule } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentMode, ModeHandle } from "../src/documents/mode";
import { viewOf as diagramViewOf } from "../src/documents/modes/diagram/view";
import latexMode from "../src/documents/modes/latex/index";
import { viewOf } from "../src/documents/modes/slides/view";
import { useComposing } from "../src/documents/modes/table/composing";
import textMode from "../src/documents/modes/text/index";
import typstMode from "../src/documents/modes/typst/index";
import webMode from "../src/documents/modes/web/index";
import { followUndo } from "../src/documents/undoneView";
import { useReview } from "../src/documents/useReview";

const ATLAS: AgentRef = { sessionId: "s-atlas", name: "Atlas", nodeId: "n1", agentId: "atlas" };
const PAUSE_MS = 30;
let edits = 0;
const pause = (ms = PAUSE_MS) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

beforeEach(() => void vi.stubGlobal("innerWidth", 1512));
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function open(module: DocumentTypeModule, mode: Pick<DocumentMode, "changedPlaces">, source?: string) {
	const backend = createMemoryDocuments({
		modules: [module],
		seed: [{ id: "a", type: module.type, title: "A", ...(source !== undefined && { source }) }],
	});
	const session = backend.client.open("a");
	await waitFor(() => expect(session.connection.get().state).toBe("live"));
	const other = backend.addClient().client.open("a");
	await waitFor(() => expect(other.connection.get().state).toBe("live"));
	const notify = vi.fn<Parameters<typeof useReview>[3]>();
	const shown: DocAnchor[] = [];
	let handle: ModeHandle = {
		reveal: (anchor) => {
			shown.push(anchor);
			return true;
		},
		rectOf: () => null,
		focus: () => {},
	};
	const reopened = vi.fn<(ids: readonly string[], isFree: () => boolean, done: () => void) => void>();
	const follow = (deleted?: readonly DocAnchor[]) =>
		followUndo(
			{
				session,
				mode: { module, ...mode } as DocumentMode,
				handle: () => handle,
				openProposals: (ids, isFree, done) => {
					reopened(ids, isFree, done);
					done();
				},
			},
			deleted,
		);
	const { result } = renderHook(() => {
		// As the shell does.
		useComposing(false);
		return useReview(session, module, "review", notify, follow);
	});
	return {
		backend,
		session,
		other,
		notify,
		shown,
		reopened,
		review: result,
		bind: (next: Partial<ModeHandle>) => {
			handle = { ...handle, ...next };
		},
		direct: (ops: AgentOp[]) => backend.agent(ATLAS).edit("a", ops),
		/** An agent proposes each list by itself, and the owner decides about all at once. */
		async decide(action: "accept" | "reject", ...proposals: AgentOp[][]) {
			await session.flush();
			await act(() => session.review!.setMode("review"));
			for (const ops of proposals) backend.agent(ATLAS).edit("a", ops, { turnId: `turn-${++edits}`, changeId: `chg-${edits}` });
			await waitFor(() => expect(result.current.groups.flatMap((group) => group.edits)).toHaveLength(proposals.length));
			await act(
				async () =>
					void (await result.current.decide(
						action,
						result.current.groups.flatMap((group) => group.edits),
					)),
			);
			await waitFor(() => expect(result.current.count).toBe(0));
		},
		/** From the notice of the decision, or from History. */
		async undo(way: "notice" | "history" = "notice") {
			const press = notify.mock.calls.at(-1)![2]!;
			const id = session.changes.get().findLast((change) => change.accepted)?.id ?? "";
			await act(async () => (way === "notice" ? press() : result.current.undo(id)));
			await pause();
		},
		said: () => notify.mock.calls.at(-1)![0],
	};
}

const element = (slide: string, text: string): AgentOp =>
	({ op: "add", slide, element: { type: "text", x: 10, y: 600, w: 300, h: 40, text } }) as AgentOp;

async function slides(count = 6) {
	const all = await open(slidesModule, {});
	const view = viewOf(all.session);
	const other = viewOf(all.other);
	for (let i = 1; i < count; i++) view.addSlide("blank");
	const ids = view.get().deck!.slides.map((slide) => slide.id);
	view.undo.clear();
	all.bind({ readChange: view.readChange, showChange: view.showChange });
	await all.session.flush();
	await waitFor(() => expect(other.get().deck?.slides).toHaveLength(count));
	return { ...all, view, ids, theirs: other };
}

describe("the undo of an accepted change in slides", () => {
	it.each(["notice", "history"] as const)("opens the slide that it changed: %s", async (way) => {
		const { view, ids, decide, undo, said } = await slides();
		await decide("accept", [element(ids[2]!, "Arrival")]);
		view.open(ids[5]!);
		await undo(way);
		expect(view.get().deck!.slides[2]!.elements).toHaveLength(0);
		expect(view.get().slideId).toBe(ids[2]);
		expect(said()).toBe(way === "notice" ? "Undid 1." : "Undid the accepted change.");
	});

	it.each(["before", "after"])("opens it when the update comes %s the answer, whatever others write", async (order) => {
		const { backend, session, view, theirs, ids, decide, undo, direct } = await slides();
		await decide("accept", [element(ids[2]!, "Arrival")]);
		await act(() => session.review!.setMode("direct"));
		view.open(ids[5]!);
		await act(async () => void direct([element(ids[0]!, "By the agent")]));
		const revert = session.revertChange.bind(session);
		const write = async (slide: string) => {
			theirs.open(slide);
			theirs.insertShape("rect");
			await theirs.session.flush();
		};
		vi.spyOn(session, "revertChange").mockImplementation(async (id) => {
			const opened: (string | null)[] = [];
			const stop = view.store.subscribe(({ slideId }) => opened.push(slideId));
			const work = async () => {
				await write(ids[0]!);
				const answer = await revert(id);
				await write(ids[4]!);
				return answer;
			};
			if (order === "before") {
				const answer = await work();
				stop();
				expect(new Set(opened)).toEqual(new Set([ids[5]]));
				return answer;
			}
			setTimeout(() => void work(), 10);
			return { ok: true };
		});
		await undo();
		await waitFor(() => expect(view.get().slideId).toBe(ids[2]));
		await waitFor(() => expect(view.get().deck!.slides[4]!.elements).toHaveLength(1));
		expect(view.get().slideId).toBe(ids[2]);
		backend.setDelay(0);
	});

	it("stays where one of the changed places is, and otherwise opens the first and says how many there are", async () => {
		const { view, ids, decide, undo, said } = await slides();
		await decide("accept", [element(ids[4]!, "Five"), element(ids[1]!, "Two"), element(ids[2]!, "Three")]);
		view.open(ids[5]!);
		await undo();
		expect(view.get().slideId).toBe(ids[1]);
		expect(said()).toBe("Undid 1. 3 places changed.");
		await decide("accept", [element(ids[4]!, "Five")], [element(ids[1]!, "Two")]);
		view.open(ids[4]!);
		await undo();
		expect(view.get().slideId).toBe(ids[4]);
		expect(said()).toBe("Undid 2.");
	});

	it("opens the first of several changes", async () => {
		const { view, ids, decide, undo } = await slides();
		await decide("accept", [element(ids[4]!, "Five")], [element(ids[1]!, "Two")], [element(ids[2]!, "Three")]);
		view.open(ids[5]!);
		await undo();
		expect(view.get().slideId).toBe(ids[1]);
	});

	it("stays when another window or an agent changes something, and when the undo fails or was made already", async () => {
		const { session, other, view, ids, decide, undo, direct } = await slides();
		await decide("accept", [element(ids[2]!, "Arrival")]);
		view.open(ids[5]!);
		const refuse = vi.spyOn(session, "revertChange").mockResolvedValueOnce({ ok: false, reason: "expired", detail: "Too old." });
		await undo();
		refuse.mockRestore();
		expect(view.get().slideId).toBe(ids[5]);
		await act(() => session.review!.setMode("direct"));
		await act(async () => void direct([element(ids[0]!, "By the agent")]));
		const { id } = session.changes.get().find((change) => change.accepted)!;
		await act(async () => void (await other.revertChange(id)));
		await waitFor(() => expect(view.get().deck!.slides[2]!.elements).toHaveLength(0));
		await undo("history");
		expect(view.get().slideId).toBe(ids[5]);
	});

	it("stays when the owner has gone on before the answer, and while an input method writes", async () => {
		const { session, view, ids, decide, notify } = await slides();
		const revert = session.revertChange.bind(session);
		const field = document.body.appendChild(document.createElement("textarea"));
		for (const act_ of [() => fireEvent.pointerDown(field), () => fireEvent.compositionStart(field)]) {
			await decide("accept", [element(ids[2]!, "Arrival")]);
			view.open(ids[5]!);
			vi.spyOn(session, "revertChange").mockImplementationOnce(async (id) => {
				act_();
				return revert(id);
			});
			await act(async () => notify.mock.calls.at(-1)![2]!());
			await pause();
			expect(view.get().deck!.slides[2]!.elements).toHaveLength(0);
			expect(view.get().slideId).toBe(ids[5]);
		}
		fireEvent.compositionEnd(field);
		field.remove();
		await pause(120);
	});

	it("hands over the proposals of a rejection that are open again", async () => {
		const { ids, decide, undo, reopened, session, view } = await slides();
		await decide("reject", [element(ids[2]!, "Arrival")]);
		view.open(ids[5]!);
		await undo();
		expect(reopened.mock.calls.map(([names]) => names)).toEqual([[session.review!.entries.get()[0]!.edit.id]]);
		expect(reopened.mock.calls[0]![1]()).toBe(true);
	});
});

describe("the undo of an accepted change in a diagram", () => {
	it("opens the page that it changed, and leaves it alone when it is open", async () => {
		const { session, decide, undo, bind } = await open(diagramModule, {});
		const view = diagramViewOf(session);
		view.addPage();
		view.addPage();
		const ids = view.get().diagram!.pages.map((page) => page.id);
		bind({ readChange: view.readChange, showChange: view.showChange });
		const node = (page: string): AgentOp => ({ op: "add", page, nodes: [{ text: "Boil", x: 40, y: 40, w: 100, h: 50 }] }) as AgentOp;
		await decide("accept", [node(ids[1]!)]);
		view.open(ids[2]!);
		await undo();
		expect(view.page()!.id).toBe(ids[1]);
		expect(view.page()!.elements).toHaveLength(0);
		await decide("accept", [node(ids[1]!)]);
		const { port } = view.get();
		await undo("history");
		expect(view.get().port).toEqual(port);
		expect(view.page()!.id).toBe(ids[1]);
	});
});

const LINES = ["# Trip", "Meet at the east gate.", "Bring water.", "Leave at nine."].join("\n\n");

describe("the undo of an accepted change in a text", () => {
	const wordsAt = (doc: DocumentSession["doc"], anchor: DocAnchor | undefined) => {
		const range = anchor && resolveAnchorRange(doc, anchor);
		return range && sourceOf(doc).toString().slice(range.from, range.to);
	};
	it("shows the words that came back, or the paragraph that lost some, and the first of several", async () => {
		const { session, decide, undo, shown, said } = await open(textModule, textMode, LINES);
		const replace = (expected: string, text: string): AgentOp => {
			const { content } = textModule.read(session.doc, { maxBytes: 65_536 });
			const blocks = content.split("\n@").slice(1);
			const address = blocks.find((block) => block.includes(expected))!.split(" ")[0]!;
			return { op: "replace_text", address, expected, content: text };
		};
		await decide("accept", [replace("water", "tea")]);
		await undo();
		expect(wordsAt(session.doc, shown.at(-1))).toBe("water");
		await decide("accept", [replace("at the east gate", "at the big east gate")]);
		await undo("history");
		expect(wordsAt(session.doc, shown.at(-1))).toBe("Meet at the east gate.");
		await decide("accept", [replace("nine", "ten")], [replace("water", "tea")]);
		await undo();
		expect(wordsAt(session.doc, shown.at(-1))).toBe("water");
		expect(shown).toHaveLength(3);
		expect(said()).toBe("Undid 2.");
	});
});

describe("the undo of an accepted change in a source project", () => {
	it.each([
		["typst", typstModule, typstMode],
		["latex", latexModule, latexMode],
	] as const)("shows the file and its line: %s", async (_name, module, mode) => {
		const { session, decide, undo, shown } = await open(module, mode);
		session.doc.transact(() => addSourceFile(session.doc, "parts/agenda.txt", "One\nTwo\nThree\n"), session.localOrigin);
		const place = () => {
			const found = shown.at(-1) && resolveFileAnchor(session.doc, shown.at(-1)!);
			return found && [found.file.path, found.file.text!.toString().slice(found.from, found.to)];
		};
		await decide("accept", [{ op: "replace", address: "parts/agenda.txt", expected: "Two", content: "Second" }]);
		await undo();
		expect(place()).toEqual(["parts/agenda.txt", "Two"]);
		const file = sourceFiles(session.doc).find(({ path }) => path === "parts/agenda.txt")!;
		const base = /agenda\.txt base=(\S+)/.exec(module.read(session.doc, { maxBytes: 65_536 }).content)![1]!;
		await decide("accept", [{ op: "delete_file", address: file.path, base }]);
		await undo("history");
		expect(place()).toEqual(["parts/agenda.txt", "One"]);
	});

	it("shows the source of a web page", async () => {
		const { session, decide, undo, shown } = await open(webModule, webMode, "<main>\n<p>One</p>\n<p>Two</p>\n</main>");
		await decide("accept", [{ op: "replace", expected: "<p>Two</p>", content: "<p>Second</p>" }]);
		await undo();
		const place = resolveWebAnchor(session.doc, shown.at(-1)!)!;
		expect(webSource(session.doc).toString().slice(place.from, place.to)).toContain("Two");
	});
});
