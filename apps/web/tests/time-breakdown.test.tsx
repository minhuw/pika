import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionTrace, TraceRecord } from "../src/lib/types";
import { BREAKDOWN_OPEN_KEY, TimeBreakdown } from "../src/trace/TimeBreakdown";
import { renderWithApi } from "./support/render";

const T = 1_000_000;
const zeroTok = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const trace = (): SessionTrace => ({
	sessionId: "s1",
	startedAt: T,
	lastAt: T + 6000,
	children: [],
	turns: [
		{
			index: 0,
			startSeq: 1,
			endSeq: 15,
			at: T,
			durationMs: 6000,
			userText: "",
			modelCalls: 1,
			toolCalls: 14,
			toolErrors: 0,
			cost: 0,
			tokens: zeroTok,
		},
	],
	records: [
		{ kind: "llm", seq: 1, turn: 0, start: T, end: T + 4000, model: "gpt-6-astra", ...zeroTok, cost: 0 },
		...Array.from(
			{ length: 14 },
			(_, i): TraceRecord => ({
				kind: "tool",
				seq: 2 + i,
				turn: 0,
				callId: `c${i}`,
				name: `mcp__tracker__step_${i}`,
				start: T + 4000,
				end: T + 4000 + (14 - i) * 100,
				isError: false,
			}),
		),
	],
});
const renderBreakdown = () =>
	renderWithApi(<TimeBreakdown trace={trace()} live={false} />, (async () => new Response("{}")) as typeof fetch);

describe("time breakdown details", () => {
	it("lists each kind's models and tools in a table, longest first, and sums up the rest", () => {
		localStorage.setItem(BREAKDOWN_OPEN_KEY, "open");
		renderBreakdown();
		const rows = (r: HTMLElement) => [...r.querySelectorAll<HTMLElement>("[data-breakdown-item]")];
		const [gpt] = rows(screen.getByRole("region", { name: "Model call" }));
		const tools = screen.getByRole("region", { name: "Other tool" });
		const toolRows = rows(tools);
		const rest = tools.querySelector<HTMLElement>("[data-breakdown-rest]")!;
		expect([
			gpt.querySelector("[data-model-mark]")?.getAttribute("data-model-mark"),
			within(gpt).getByText("gpt-6-astra").className.includes("sr-only"),
			gpt.textContent?.includes("1×"),
			toolRows.map((r) => r.dataset.breakdownItem),
			...["tracker · step_0", "1.4s", "9%"].map((t) => toolRows[0].textContent?.includes(t)),
			toolRows[0].getAttribute("title"),
			toolRows[0].querySelector("[data-glyph]")?.getAttribute("data-glyph"),
			rest.textContent?.includes("6 more"),
			rest.textContent?.includes("2.1s"),
		]).toEqual([
			"openai",
			false,
			true,
			Array.from({ length: 8 }, (_, i) => `mcp__tracker__step_${i}`),
			true,
			true,
			true,
			"tracker · step_0: 1 call, 1.4s",
			"mcp",
			true,
			true,
		]);
	});
	it("starts folded to a single summary bar and reveals kind chips + details on click", () => {
		localStorage.removeItem(BREAKDOWN_OPEN_KEY);
		const { container } = renderBreakdown();
		const has = (s: string) => container.querySelector(s) !== null;
		expect([has("[data-breakdown-bar]"), has("[data-breakdown-kinds]"), has("[data-breakdown-details]")]).toEqual([true, false, false]);
		fireEvent.click(screen.getByRole("button", { name: /By model and tool/ }));
		expect([has("[data-breakdown-kinds]"), has("[data-breakdown-details]")]).toEqual([true, true]);
	});
});
