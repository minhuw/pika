import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TraceRecord } from "../src/lib/types";
import { installMatchMedia } from "./support/media";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { rows, session } from "./support/trajectory";

const rendered = vi.hoisted(() => [] as string[]);
vi.mock("../src/trace/kinds", async (importOriginal) => {
	const kinds = await importOriginal<typeof import("../src/trace/kinds")>();
	return {
		...kinds,
		recordGlyph: (r: TraceRecord) => (rendered.push(r.kind === "tool" ? r.callId : `${r.kind}:${r.seq}`), kinds.recordGlyph(r)),
	};
});

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
async function mountSession() {
	renderApp("/s/t1", createFakeServer({ sessions: [session()] }).fetch);
	await waitFor(() => expect(rows()).toHaveLength(9), firstRender);
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
	rendered.length = 0;
});
afterEach(() => {
	restore();
	vi.useRealTimers();
});

describe("replay rendering", () => {
	it("re-renders only the rows whose state a replay frame changes", async () => {
		const restoreMedia = installMatchMedia((q) => q.includes("reduce"));
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			await mountSession();
			const current = () => document.querySelector<HTMLElement>("[data-replay-current]");
			fireEvent.click(screen.getByRole("button", { name: "Replay the session" }));
			await advance(700);
			await waitFor(() => expect(current()?.dataset.seq).toBe("2"));
			rendered.length = 0;
			await advance(650);
			await waitFor(() => expect(current()?.dataset.kind).toBe("shell"));
			const touched = [...new Set(rendered)];
			expect([
				touched.every((k) => k === "c_bash" || k === "llm:2"),
				touched.includes("c_bash"),
				document.querySelectorAll("[data-replay-current]").length,
				rendered.length <= 4,
			]).toEqual([true, true, 1, true]);
			rendered.length = 0;
			fireEvent.click(screen.getByRole("button", { name: "Pause replay" }));
			await waitFor(() => expect(document.querySelector("[data-replay]")?.getAttribute("data-status")).toBe("paused"));
			expect([...new Set(rendered)]).toEqual(["c_bash"]);
		} finally {
			restoreMedia();
		}
	});

	it("re-renders no row for a frame that only moves the playhead", async () => {
		vi.useFakeTimers({
			shouldAdvanceTime: true,
			toFake: ["setTimeout", "setInterval", "Date", "requestAnimationFrame", "cancelAnimationFrame", "performance"],
		});
		await mountSession();
		fireEvent.click(screen.getByRole("button", { name: "1×" }));
		fireEvent.click(screen.getByRole("button", { name: "Replay the session" }));
		await advance(100);
		const playhead = () => document.querySelector<HTMLElement>("[data-playhead]")?.style.left;
		const before = playhead();
		rendered.length = 0;
		await advance(400);
		expect([playhead() !== before, rendered]).toEqual([true, []]);
	});
});
