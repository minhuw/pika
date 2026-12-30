import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorSnapshot } from "../src/nodes/editor";
import type { WorkspaceTab } from "../src/nodes/workspace/model";
import { CodeTopTabs } from "../src/nodes/workspace/StudioBars";

afterEach(cleanup);

const emptySnapshot: EditorSnapshot = { tabs: [] };

const tabs: WorkspaceTab[] = [
	{ id: "file:/repo/walk/index.html", kind: "file", path: "/repo/walk/index.html", preview: false, pinned: false },
	{ id: "file:/repo/poster/main.typ", kind: "file", path: "/repo/poster/main.typ", preview: false, pinned: false },
];

describe("CodeTopTabs active tab visibility", () => {
	it("scrolls the selected tab into view when another tab is chosen or when the strip gets narrower", () => {
		const resizeCbs: ResizeObserverCallback[] = [];
		const OrigRO = globalThis.ResizeObserver;
		globalThis.ResizeObserver = class MockRO {
			constructor(cb: ResizeObserverCallback) {
				resizeCbs.push(cb);
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;

		try {
			const { rerender } = render(
				<CodeTopTabs tabs={tabs} activeTabId={tabs[0]!.id} editorSnapshot={emptySnapshot} onActivate={vi.fn()} onClose={vi.fn()} />,
			);

			const list = document.querySelector<HTMLElement>("[data-code-top-tabs]")!;
			const tab0 = list.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(tabs[0]!.id)}"]`)!;
			const tab1 = list.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(tabs[1]!.id)}"]`)!;

			let stripWidth = 400;
			let scrollLeft = 0;
			Object.defineProperty(list, "scrollLeft", {
				configurable: true,
				get: () => scrollLeft,
				set: (v: number) => {
					scrollLeft = Math.max(0, v);
				},
			});
			list.getBoundingClientRect = () => new DOMRect(0, 0, stripWidth, 44);
			tab0.getBoundingClientRect = () => new DOMRect(0 - scrollLeft, 0, 140, 28);
			tab1.getBoundingClientRect = () => new DOMRect(140 - scrollLeft, 0, 140, 28);

			// 1. Choosing tab1 while strip is narrow (120 px) must scroll tab1 into view
			stripWidth = 120;
			rerender(<CodeTopTabs tabs={tabs} activeTabId={tabs[1]!.id} editorSnapshot={emptySnapshot} onActivate={vi.fn()} onClose={vi.fn()} />);
			expect(tab1.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
			expect(tab1.getBoundingClientRect().left).toBeLessThan(stripWidth);

			// 2. Starting wide (400 px, scrollLeft 0) with tab1 active, then narrowing to 120 px must scroll tab1 into view
			stripWidth = 400;
			scrollLeft = 0;
			act(() => {
				for (const cb of resizeCbs) cb([], {} as ResizeObserver);
			});
			expect(scrollLeft).toBe(0);

			stripWidth = 120;
			act(() => {
				for (const cb of resizeCbs) cb([], {} as ResizeObserver);
			});
			expect(tab1.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
			expect(tab1.getBoundingClientRect().left).toBeLessThan(stripWidth);
		} finally {
			globalThis.ResizeObserver = OrigRO;
		}
	});
});
