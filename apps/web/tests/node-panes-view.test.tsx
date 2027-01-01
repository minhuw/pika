import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leaf as L, moveLeaf, type PaneTree } from "../src/nodes/panes/pane-tree";
import { type TerminalSlots, TerminalSlotsContext } from "../src/nodes/panes/slot-contract";
import { nearestEdge, TerminalSplitView, type TerminalSplitViewProps } from "../src/nodes/panes/TerminalSplitView";

const S = (direction: "row" | "column", first: PaneTree, second: PaneTree, ratio = 0.5): PaneTree => ({
	type: "split",
	direction,
	ratio,
	first,
	second,
});
const R = (a: PaneTree, b: PaneTree, r?: number) => S("row", a, b, r);
const C = (a: PaneTree, b: PaneTree, r?: number) => S("column", a, b, r);
const ab = R(L("a"), L("b"));
const abc = R(L("a"), C(L("b"), L("c")));
const pane = (id: string) => document.querySelector(`[data-pane="${id}"]`) as HTMLElement;
const slot = (id: string) => document.querySelector(`[data-pane-slot="${id}"]`) as HTMLElement;
const divider = (path = "") => document.querySelector(`[data-pane-divider="${path}"]`) as HTMLElement;

function fakeSlots() {
	const calls: [string, HTMLElement | null][] = [];
	const current = new Map<string, HTMLElement>();
	return {
		calls,
		current,
		resizeEnd: vi.fn<() => void>(),
		command: () => false,
		offersFit: () => false,
		attach(id: string, el: HTMLElement | null) {
			calls.push([id, el]);
			if (el) current.set(id, el);
			else current.delete(id);
		},
	};
}
const props = (tree: PaneTree, focused: string, more: Partial<TerminalSplitViewProps> = {}): TerminalSplitViewProps => ({
	tree,
	focused,
	onChange: vi.fn(),
	onFocus: vi.fn(),
	onSplit: vi.fn(),
	onClose: vi.fn(),
	...more,
});
const view = (slots: TerminalSlots, value: TerminalSplitViewProps) => (
	<TerminalSlotsContext.Provider value={slots}>
		<div style={{ width: 1000, height: 600 }}>
			<TerminalSplitView {...value} />
		</div>
	</TerminalSlotsContext.Provider>
);
const mountView = (tree: PaneTree, focused: string, more: Partial<TerminalSplitViewProps> = {}) => {
	const [slots, value] = [fakeSlots(), props(tree, focused, more)];
	return { ...render(view(slots, value)), slots, value, onChange: value.onChange as ReturnType<typeof vi.fn> };
};
function Controlled({ slots }: { slots: TerminalSlots }) {
	const [tree, setTree] = useState(abc);
	return view(slots, props(tree, "a", { onChange: setTree }));
}
const place = (boxes: [Element, number, number, number, number][]) => {
	for (const [el, left, top, width, height] of boxes) {
		(el as HTMLElement).getBoundingClientRect = () =>
			({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
	}
};

let frames: FrameRequestCallback[];
beforeEach(() => {
	frames = [];
	vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
	vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
		frames[id - 1] = () => {};
	});
});
afterEach(() => {
	frames = [];
});
const flushFrames = () => {
	for (const f of frames.splice(0)) f(0);
};

describe("slots & layout", () => {
	it("register each pane's empty slot with the terminal layer, and release them on unmount", () => {
		const { slots, unmount } = mountView(abc, "a");
		expect([...slots.current.keys()].sort()).toEqual(["a", "b", "c"]);
		for (const id of ["a", "b", "c"]) expect([slots.current.get(id), slot(id).childElementCount]).toEqual([slot(id), 0]);
		unmount();
		expect([
			slots.current.size,
			slots.calls
				.filter(([, el]) => el === null)
				.map(([id]) => id)
				.sort(),
		]).toEqual([0, ["a", "b", "c"]]);
	});
	it("do not register again on a render that changes nothing about the pane", () => {
		const { slots, rerender } = mountView(ab, "a");
		const before = slots.calls.length;
		rerender(view(slots, props(ab, "b")));
		rerender(view(slots, props(R(L("a"), L("b"), 0.7), "b")));
		expect(slots.calls.length).toBe(before);
	});
	it("follow the panes through a split and a close", () => {
		const { slots, rerender } = mountView(L("a"), "a");
		expect(slots.current.get("a")).toBe(slot("a"));
		rerender(view(slots, props(ab, "b")));
		expect([slots.current.get("a"), slots.current.get("b")]).toEqual([slot("a"), slot("b")]);
		rerender(view(slots, props(L("b"), "b")));
		expect([[...slots.current.keys()], slots.current.get("b")]).toEqual([["b"], slot("b")]);
	});
	it("need the terminal layer: without a provider the view says so", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		expect(() => render(<TerminalSplitView {...props(L("a"), "a")} />)).toThrow(/TerminalSlotsContext provider/);
	});
	it("nests flex boxes by direction with each side's share, and a lone pane has no chrome", () => {
		const { slots, rerender } = mountView(L("a"), "a");
		expect([document.querySelector("[data-pane-divider]"), screen.queryByRole("button")]).toEqual([null, null]);
		rerender(view(slots, props(R(L("a"), C(L("b"), L("c"), 0.25), 0.6), "a")));
		const outer = document.querySelector('[data-pane-split=""]') as HTMLElement;
		const inner = document.querySelector('[data-pane-split="second"]') as HTMLElement;
		expect([
			outer.className.includes("flex-row"),
			pane("a").style.flex,
			inner.className.includes("flex-col"),
			inner.style.flex,
			pane("b").style.flex,
		]).toEqual([true, "0.6 1 0%", true, "0.4 1 0%", "0.25 1 0%"]);
		expect(screen.getAllByRole("separator").map((el) => el.getAttribute("aria-orientation"))).toEqual(["vertical", "horizontal"]);
	});
	it("outlines the focused pane, and a pointer down on a pane focuses it", () => {
		const onFocus = vi.fn();
		mountView(ab, "a", { onFocus });
		expect([
			pane("a").hasAttribute("data-focused"),
			pane("a").className.includes("border-accent"),
			pane("b").hasAttribute("data-focused"),
		]).toEqual([true, true, false]);
		fireEvent.pointerDown(pane("b"), { pointerId: 1, button: 0 });
		fireEvent.pointerDown(pane("a"), { pointerId: 1, button: 0 });
		expect(onFocus.mock.calls).toEqual([["b"]]);
	});
	it("offers split and close on each pane's header", () => {
		const { value } = mountView(ab, "a", { label: (id) => `shell ${id}` });
		fireEvent.click(screen.getAllByRole("button", { name: "Split right" })[0]!);
		fireEvent.click(screen.getAllByRole("button", { name: "Split down" })[1]!);
		fireEvent.click(screen.getByRole("button", { name: "Close shell b" }));
		expect([(value.onSplit as ReturnType<typeof vi.fn>).mock.calls, (value.onClose as ReturnType<typeof vi.fn>).mock.calls]).toEqual([
			[["row"], ["column"]],
			[["b"]],
		]);
	});
	it("renames an unfocused split pane across animation frames without focusing its terminal or dismissing InlineRename, and resets when split collapses", () => {
		const onFocus = vi.fn();
		const onRename = vi.fn();
		const { slots, rerender } = mountView(ab, "a", { label: (id) => `shell ${id}`, onFocus, onRename });
		const renameBtn = pane("b").querySelector<HTMLButtonElement>("[data-pane-rename='b']")!;
		expect(renameBtn).not.toBeNull();

		// Pointer-down + click on unfocused pane B's rename button must NOT bubble to pane onPointerDown={focus}.
		fireEvent.pointerDown(renameBtn, { pointerId: 1, button: 0 });
		fireEvent.click(renameBtn);
		expect(onFocus).not.toHaveBeenCalled();

		const input = pane("b").querySelector<HTMLInputElement>("[data-inline-rename]")!;
		expect(input).not.toBeNull();
		expect(input.value).toBe("shell b");
		expect(document.activeElement).toBe(input);

		// Pointer-down inside the InlineRename container also stops propagation, and edit mode survives RAF.
		fireEvent.pointerDown(input, { pointerId: 1, button: 0 });
		act(() => flushFrames());
		expect(onFocus).not.toHaveBeenCalled();
		expect(pane("b").querySelector("[data-inline-rename]")).toBe(input);
		expect(document.activeElement).toBe(input);

		fireEvent.change(input, { target: { value: "logs" } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onRename).toHaveBeenCalledWith("b", "logs");
		expect(pane("b").querySelector("[data-inline-rename]")).toBeNull();

		// Starting rename then collapsing split to single pane clears renamingTerminalId so re-splitting doesn't reopen edit mode.
		fireEvent.click(pane("b").querySelector<HTMLButtonElement>("[data-pane-rename='b']")!);
		expect(pane("b").querySelector("[data-inline-rename]")).not.toBeNull();
		rerender(view(slots, props(L("b"), "b", { label: (id) => `shell ${id}`, onFocus, onRename })));
		rerender(view(slots, props(ab, "a", { label: (id) => `shell ${id}`, onFocus, onRename })));
		expect(pane("b").querySelector("[data-inline-rename]")).toBeNull();
	});
});

describe("dragging a divider", () => {
	const setup = (tree: PaneTree = ab) => {
		const env = mountView(tree, "a");
		place([
			[pane("a"), 0, 0, 500, 600],
			[pane("b"), 505, 0, 500, 600],
		]);
		return env;
	};
	const down = (el: Element, init: Record<string, unknown>) => fireEvent.pointerDown(el, { pointerId: 1, button: 0, ...init });
	const move = (init: Record<string, unknown>) => fireEvent.pointerMove(window, { pointerId: 1, ...init });
	const up = (init: Record<string, unknown> = {}) => fireEvent.pointerUp(window, { pointerId: 1, ...init });
	const drag = (el: Element, from: Record<string, unknown>, to: Record<string, unknown> | null, end: Record<string, unknown> = {}) => {
		down(el, from);
		if (to) move(to);
		up(end);
	};

	it("moves the panes once a frame and commits the ratio once, on release", () => {
		const { slots, onChange } = setup();
		down(divider(), { clientX: 502, pointerType: "mouse", isPrimary: true });
		for (const clientX of [520, 560, 602]) move({ clientX });
		expect([frames.length, pane("a").style.flex]).toEqual([1, "0.5 1 0%"]);
		flushFrames();
		expect([pane("a").style.flex, pane("b").style.flex]).toEqual(["600 1 0%", "400 1 0%"]);
		move({ clientX: 652 });
		expect([onChange.mock.calls.length, slots.resizeEnd.mock.calls.length]).toEqual([0, 0]);
		up({ clientX: 652 });
		expect([onChange.mock.calls, slots.resizeEnd.mock.calls.length]).toEqual([[[R(L("a"), L("b"), 0.65)]], 1]);
		move({ clientX: 700 });
		up({ clientX: 700 });
		expect(onChange).toHaveBeenCalledTimes(1);
	});
	it("keeps each side at least 50 px", () => {
		const { onChange } = setup();
		drag(divider(), { clientX: 502 }, { clientX: -400 });
		expect(onChange.mock.calls[0]![0]).toMatchObject({ ratio: 0.05 });
	});
	it("follows the vertical axis for stacked panes and sets the nested split's ratio", () => {
		const { value } = mountView(abc, "a");
		place([
			[pane("b"), 505, 0, 500, 300],
			[pane("c"), 505, 305, 500, 300],
		]);
		drag(divider("second"), { pointerId: 2, clientY: 302 }, { pointerId: 2, clientY: 242 }, { pointerId: 2 });
		expect(value.onChange).toHaveBeenCalledWith(R(L("a"), C(L("b"), L("c"), 0.4)));
	});
	it("survives losing the pointer capture and still commits on release", () => {
		const { onChange } = setup();
		down(divider(), { clientX: 502 });
		fireEvent(divider(), new Event("lostpointercapture"));
		move({ clientX: 552 });
		up();
		expect([onChange.mock.calls.length, onChange.mock.calls[0]![0]]).toEqual([1, expect.objectContaining({ ratio: 0.55 })]);
	});
	it.each([
		["the window losing focus", () => fireEvent.blur(window)],
		["a pointer cancel", () => fireEvent.pointerCancel(window, { pointerId: 1 })],
		["Escape", () => fireEvent.keyDown(window, { key: "Escape" })],
	])("puts the panes back on %s, committing nothing", (_, end) => {
		const { slots, onChange } = setup();
		down(divider(), { clientX: 502 });
		move({ clientX: 602 });
		flushFrames();
		expect(pane("a").style.flex).toBe("600 1 0%");
		end();
		expect([pane("a").style.flex, pane("b").style.flex]).toEqual(["0.5 1 0%", "0.5 1 0%"]);
		up();
		expect([onChange.mock.calls.length, slots.resizeEnd.mock.calls.length]).toEqual([0, 1]);
	});
	it("commits nothing for a click without movement", () => {
		const { slots, onChange } = setup();
		drag(divider(), { clientX: 502 }, null);
		expect([onChange.mock.calls.length, slots.resizeEnd.mock.calls.length]).toEqual([0, 0]);
	});
	it("ignores another touch pointer, and a split that has no size", () => {
		const { onChange } = setup();
		down(divider(), { clientX: 502, pointerType: "touch", isPrimary: true });
		move({ pointerId: 9, clientX: 700, pointerType: "touch", isPrimary: false });
		up({ pointerId: 9 });
		expect(onChange).not.toHaveBeenCalled();
		up();
		place([
			[pane("a"), 0, 0, 0, 0],
			[pane("b"), 0, 0, 0, 0],
		]);
		drag(divider(), { pointerId: 3, clientX: 0 }, { pointerId: 3, clientX: 50 }, { pointerId: 3 });
		expect(onChange).not.toHaveBeenCalled();
	});
	it("moves by arrow keys and evens on a double-click, committing each", () => {
		const { slots, onChange } = setup(R(L("a"), L("b"), 0.3));
		fireEvent.keyDown(divider(), { key: "ArrowRight" });
		fireEvent.keyDown(divider(), { key: "ArrowLeft", shiftKey: true });
		fireEvent.keyDown(divider(), { key: "ArrowDown" });
		fireEvent.doubleClick(divider());
		expect([onChange.mock.calls.map(([t]) => (t as { ratio: number }).ratio), slots.resizeEnd.mock.calls.length]).toEqual([
			[0.35, 0.1, 0.5],
			3,
		]);
	});
});

describe("moving a pane", () => {
	function setupMove(controlled = false) {
		const [slots, onChange] = [fakeSlots(), vi.fn()];
		render(controlled ? <Controlled slots={slots} /> : view(slots, props(abc, "a", { onChange })));
		place([
			[document.querySelector("[data-terminal-split]")!, 0, 0, 1000, 600],
			[pane("a"), 0, 0, 500, 600],
			[pane("b"), 505, 0, 500, 300],
			[pane("c"), 505, 305, 500, 300],
		]);
		return { slots, onChange };
	}
	const downGrip = (id: string, pointerId: number, clientX: number, clientY: number) =>
		fireEvent.pointerDown(document.querySelector(`[data-pane-grip="${id}"]`)!, { pointerId, button: 0, clientX, clientY });
	const dropMarker = () => document.querySelector("[data-pane-drop]") as HTMLElement | null;
	const move = (pointerId: number, clientX: number, clientY: number) =>
		act(() => {
			fireEvent.pointerMove(window, { pointerId, clientX, clientY });
		});

	it("drops a pane on another pane's nearest edge past the threshold", () => {
		const { slots } = setupMove(true);
		downGrip("a", 4, 10, 10);
		fireEvent.pointerMove(window, { pointerId: 4, clientX: 13, clientY: 12 });
		expect(pane("a").className).not.toContain("opacity-outgoing");
		move(4, 980, 450);
		const m = dropMarker()!;
		expect([
			pane("a").className.includes("opacity-outgoing"),
			m.dataset.paneDrop,
			m.style.left,
			m.style.top,
			m.style.width,
			m.style.height,
		]).toEqual([true, "c:right", "755px", "305px", "250px", "300px"]);
		act(() => {
			fireEvent.pointerUp(window, { pointerId: 4, clientX: 980, clientY: 450 });
		});
		expect([
			dropMarker(),
			document.querySelector('[data-pane-split=""]')!.getAttribute("data-direction"),
			slots.current.get("a"),
			slots.resizeEnd.mock.calls.length,
		]).toEqual([null, "column", slot("a"), 1]);
	});
	it("marks nothing over a drop that changes nothing, and Escape cancels", () => {
		const { slots, onChange } = setupMove();
		downGrip("b", 5, 600, 5);
		move(5, 750, 310);
		expect(dropMarker()).toBeNull();
		move(5, 10, 300);
		expect(dropMarker()!.dataset.paneDrop).toBe("a:left");
		act(() => {
			fireEvent.keyDown(window, { key: "Escape" });
		});
		fireEvent.pointerUp(window, { pointerId: 5 });
		expect([dropMarker(), onChange.mock.calls.length, slots.resizeEnd.mock.calls.length]).toEqual([null, 0, 0]);
	});
	it("commits what the drop showed", () => {
		const { onChange } = setupMove();
		downGrip("c", 6, 600, 310);
		move(6, 250, 5);
		fireEvent.pointerUp(window, { pointerId: 6 });
		expect(onChange).toHaveBeenCalledWith(moveLeaf(abc, "c", "a", "top"));
	});
	it("picks the nearest edge, never a centre", () => {
		const rect = { left: 0, top: 0, width: 100, height: 50 };
		for (const [x, y, edge] of [
			[50, 2, "top"],
			[50, 48, "bottom"],
			[3, 25, "left"],
			[97, 25, "right"],
		] as const)
			expect(nearestEdge(x, y, rect)).toBe(edge);
		expect(nearestEdge(50, 25, rect)).toMatch(/^(top|bottom|left|right)$/);
	});
});
