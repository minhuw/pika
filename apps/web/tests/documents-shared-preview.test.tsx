import { sourceFiles, typstModule } from "@pika/docs-source";
import { createStore, type DocumentSession } from "@pika/documents";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ModeShell } from "../src/documents/mode";
import type { SourceController, SourceState } from "../src/documents/modes/source/controller";
import { SourceCanvas } from "../src/documents/modes/typst/Canvas";
import type { EngineRect } from "../src/documents/modes/typst/engine/engine";

let select: (from: number, to: number, byOwner: boolean) => void;
vi.mock("../src/documents/modes/source/SourceEditor", () => ({
	SourceEditor: ({ onSelect }: { onSelect: typeof select }) => {
		select = onSelect;
		return null;
	},
}));

const scrollTo = vi.fn();
beforeEach(() => {
	vi.useFakeTimers();
	class Observer {
		observe() {}
		disconnect() {}
	}
	vi.stubGlobal("ResizeObserver", Observer);
	vi.stubGlobal("IntersectionObserver", Observer);
	vi.stubGlobal("matchMedia", () => ({ addEventListener() {}, removeEventListener() {} }));
	Element.prototype.scrollTo = scrollTo as unknown as Element["scrollTo"];
	scrollTo.mockClear();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(Element.prototype, "scrollTo");
});

const page = (hash: string) => ({ width: 100, height: 100, hash });
/** Far below the view, so that following it has to scroll. */
const at = (y: number): EngineRect => ({ page: 0, x: 0, y, width: 10, height: 10 });

function show(state: Partial<SourceState>) {
	const doc = new Y.Doc();
	typstModule.initialize(doc, { title: "T", source: "some text" });
	const files = sourceFiles(doc);
	const store = createStore<SourceState>({
		files,
		mainId: "main",
		activeId: "main",
		view: "split",
		zoom: 1,
		phase: "ready",
		pages: [page("a")],
		problems: [],
		current: true,
		outline: [],
		...state,
	});
	const locate = vi.fn<() => Promise<EngineRect[]>>();
	const session = { doc } as unknown as DocumentSession;
	const patch = (change: Partial<SourceState>) => store.set({ ...store.get(), ...change });
	const viewInfo = createStore<import("../src/documents/modes/source/controller").SourceViewInfo>({});
	const controller = {
		session,
		mode: { words: {}, files: { language: () => "typst" } },
		state: store,
		viewInfo,
		engine: { locate },
		patch,
		patchView: (change: Partial<import("../src/documents/modes/source/controller").SourceViewInfo>) =>
			viewInfo.set({ ...viewInfo.get(), ...change }),
	} as unknown as SourceController;
	const shell = {
		readOnly: false,
		threads: [],
		changes: [],
		setSelection() {},
		bind: () => () => {},
		notify() {},
		layoutChanged() {},
	} as unknown as ModeShell;
	const { container } = render(<SourceCanvas session={session} shell={shell} controller={controller} />);
	const marks = () =>
		[...container.querySelectorAll<HTMLElement>("[data-typst-place]")].map((mark) => Math.round((parseFloat(mark.style.top) * 72) / 96));
	const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
	return { container, locate, marks, patch: (change: Partial<SourceState>) => act(() => patch(change)), settle };
}

it("looks a marked place up again on new pages, and scrolls only for the owner's selection", async () => {
	const { locate, marks, patch, settle } = show({});
	locate.mockResolvedValueOnce([at(5_000)]).mockResolvedValueOnce([at(6_000)]);
	act(() => select(0, 4, true));
	await settle(200);
	expect(marks()).toEqual([5_000]);
	expect(scrollTo).toHaveBeenCalledTimes(1);
	patch({ pages: [page("b")] });
	await settle();
	expect(marks()).toEqual([6_000]);
	expect(scrollTo).toHaveBeenCalledTimes(1);
	// An edit from elsewhere ends the mark, also for the pages after it.
	act(() => select(2, 6, false));
	patch({ pages: [page("c")] });
	await settle();
	expect(marks()).toEqual([]);
	expect(locate).toHaveBeenCalledTimes(2);
});

it("follows the owner although the pages change before the engine has answered", async () => {
	const { locate, marks, patch, settle } = show({});
	let answer = (_: EngineRect[]) => {};
	locate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve))).mockResolvedValueOnce([at(6_000)]);
	act(() => select(0, 4, true));
	await settle(200);
	patch({ pages: [page("b")] });
	await settle();
	answer([at(5_000)]);
	await settle();
	expect(marks()).toEqual([6_000]);
	expect(scrollTo).toHaveBeenCalledTimes(1);
});

it("says so in place of a page that the failed engine cannot draw", () => {
	const { container, patch } = show({ phase: "failed" });
	const paper = container.querySelector("[data-typst-page]")!;
	expect(paper.textContent).toBe("The preview is not available.");
	expect(paper.className).not.toContain("bg-white");
	patch({ phase: "working" });
	expect(paper.textContent).toBe("");
	expect(paper.className).toContain("bg-white");
});
