import { act, fireEvent, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useHeldNotes } from "../src/documents/useHeldNotes";

it("keeps Space's target in place through a queued blur, pointer movement and an arriving card", () => {
	const list = document.body.appendChild(document.createElement("ul"));
	const previous = list.appendChild(document.createElement("li"));
	previous.dataset.note = "thread";
	const card = list.appendChild(document.createElement("li"));
	card.dataset.note = "change";
	card.dataset.noteCard = "change";
	const button = card.appendChild(document.createElement("button"));
	const groups = ["thread", "change"].map((id) => ({ ids: [id], top: 0, height: 80 }));
	const next = [{ ids: ["new"], top: 0, height: 92 }, ...groups];
	const frames = new Map<number, FrameRequestCallback>();
	let id = 0;
	vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
		frames.set(++id, cb);
		return id;
	});
	vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
	const paint = () =>
		act(() => {
			const callbacks = [...frames.values()];
			frames.clear();
			for (const cb of callbacks) cb(0);
		});
	const { result, rerender, unmount } = renderHook(
		({ incoming }) => useHeldNotes({ current: list }, list, true, incoming ? next : groups, incoming ? "new" : "change"),
		{ initialProps: { incoming: false } },
	);
	try {
		act(() => {
			result.current.hold(previous);
			result.current.release();
			button.focus();
			result.current.hold(card);
		});
		paint();
		act(() => result.current.press(card, " "));
		act(() => result.current.release());
		fireEvent.pointerUp(document);
		fireEvent.keyUp(document, { key: "Shift" });
		rerender({ incoming: true });
		paint();
		expect(result.current.groups).toBe(groups);
		expect(result.current.lock?.node).toBe(card);
		fireEvent.keyUp(document, { key: " " });
		paint();
		rerender({ incoming: true });
		expect(result.current.groups).toBe(next);
	} finally {
		unmount();
		list.remove();
		vi.unstubAllGlobals();
	}
});

it.each([
	["Space", " "],
	["the pointer", undefined],
] as const)(
	"shows a card that was selected during a press once %s is released, though the held one keeps the pointer over it",
	(_name, key) => {
		vi.useFakeTimers();
		const list = document.body.appendChild(document.createElement("ul"));
		const card = list.appendChild(document.createElement("li"));
		card.dataset.note = "change";
		card.dataset.noteCard = "change";
		const matches = card.matches.bind(card);
		vi.spyOn(card, "matches").mockImplementation((selector) => selector === ":hover" || matches(selector));
		const groups = [{ ids: ["change"], top: 0, height: 80 }];
		const next = [{ ids: ["new"], top: 0, height: 92 }, ...groups];
		const { result, rerender, unmount } = renderHook(
			({ incoming }) => useHeldNotes({ current: list }, list, true, incoming ? next : groups, incoming ? "new" : "change"),
			{ initialProps: { incoming: false } },
		);
		try {
			act(() => result.current.press(card, key));
			rerender({ incoming: true });
			expect(result.current.groups).toBe(groups);
			act(() => {
				if (key) fireEvent.keyUp(document, { key });
				else fireEvent.pointerUp(document);
				vi.advanceTimersByTime(50);
			});
			expect(result.current.groups).toBe(next);
		} finally {
			unmount();
			list.remove();
			vi.restoreAllMocks();
			vi.useRealTimers();
		}
	},
);
