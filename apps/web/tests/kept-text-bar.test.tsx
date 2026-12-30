// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KeptTextBar } from "../src/nodes/KeptTextBar";
import type { KeptText } from "../src/nodes/kept-text";

const record: KeptText = {
	id: "a",
	node: "n1",
	nodeName: "Mac Studio",
	path: "/r/plan.md",
	realPath: "/r/plan.md",
	text: "mine",
	base: "old",
	hasLeadingBom: false,
	baseHasLeadingBom: false,
	at: 0,
};
const node = { id: "n1", name: "Mac Studio", connected: true, canSave: true };
const bar = () => document.querySelector("[data-kept-text]")?.textContent;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

function show(props: Partial<Parameters<typeof KeptTextBar>[0]>) {
	const [onOpen, onDiscard] = [vi.fn(), vi.fn()];
	render(<KeptTextBar kept={{ left: [record], open: [], ready: true }} nodes={[node]} onOpen={onOpen} onDiscard={onDiscard} {...props} />);
	expect(bar()).toBeUndefined();
	act(() => void vi.advanceTimersByTime(2_000));
	return { onOpen, onDiscard };
}

it("offers text that no tab has, and discards it only when asked twice", () => {
	const { onOpen, onDiscard } = show({});
	expect(bar()).toContain("Unsaved text of plan.md on Mac Studio");
	expect(bar()).toContain(
		"is only on this device. Open the file, and it is saved, or you are asked if the file or its branch was changed.",
	);
	fireEvent.click(screen.getByText("Open"));
	expect(onOpen).toHaveBeenCalledWith(record);
	fireEvent.click(screen.getByText("Discard"));
	expect(onDiscard).not.toHaveBeenCalled();
	fireEvent.click(screen.getByText("Discard for good"));
	expect(onDiscard).toHaveBeenCalledWith("a");
});

it("tells of text on a machine that was removed or is away, which cannot be opened", () => {
	show({ nodes: [{ ...node, id: "n2" }] });
	expect(bar()).toContain("on Mac Studio");
	expect(bar()).toContain("It cannot be saved without the machine.");
	expect(screen.queryByText("Open")).toBeNull();
	cleanup();
	show({ kept: { left: [], open: [record], ready: true }, nodes: [{ ...node, connected: false }] });
	expect(bar()).toContain("It is saved when the machine is back, or you are asked");
	expect(screen.queryByText("Discard")).toBeNull();
});

it("says nothing of a tab that is on the screen", () => {
	show({ kept: { left: [], open: [record], ready: true }, nodes: [{ ...node, connected: false }], shown: "n1" });
	expect(bar()).toBeUndefined();
});

it("says whether the text is saved by itself when the machine is back", () => {
	const away = [{ ...node, connected: false, canSave: false }];
	show({ nodes: away });
	expect(bar()).toContain("It is not saved by itself: open the file when the machine is back.");
	cleanup();
	show({ nodes: away, returning: { node: "n1", paths: ["/r/other.md"] } });
	expect(bar()).toContain("It is not saved by itself");
	cleanup();
	show({ nodes: away, returning: { node: "n2", paths: ["/r/plan.md"] } });
	expect(bar()).toContain("It is not saved by itself");
	cleanup();
	show({ nodes: away, returning: { node: "n1", paths: ["/r/plan.md"] } });
	expect(bar()).toContain(
		"When the machine is back and the tab of the file opens again, it is saved, or you are asked if the file or its branch was changed.",
	);
});

it("says that an older machine cannot take the text", () => {
	show({ nodes: [{ ...node, canSave: false }] });
	expect(bar()).toContain("too old to put it back into the file: copy it.");
});
