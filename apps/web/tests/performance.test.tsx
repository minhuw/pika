import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { TraceLlmRecord } from "../src/lib/types";
import { KpiStrip } from "../src/trace/Header";
import { callPerformance, sessionPerformance } from "../src/trace/performance";
import { summary } from "./support/fixtures";
import { firstRender, mockLayout, renderApp, renderWithApi } from "./support/render";
import { createFakeServer, traceOf } from "./support/server";
import { session } from "./support/trajectory";

const call = (override: Partial<TraceLlmRecord> = {}): TraceLlmRecord => ({
	kind: "llm",
	seq: 2,
	start: 1000,
	sentAt: 1100,
	firstTokenAt: 1500,
	end: 2500,
	input: 20,
	output: 100,
	cacheRead: 200,
	cacheWrite: 0,
	cost: 0.01,
	stopReason: "stop",
	...override,
});

describe("measured model performance", () => {
	it("uses request-to-first-token for TTFT and the whole call for the output rate", () => {
		expect([callPerformance(call()), callPerformance(call({ sentAt: undefined }))]).toEqual([
			{ ttftMs: 400, elapsedMs: 1400, tokensPerSecond: (100 * 1000) / 1400 },
			{ ttftMs: 500, elapsedMs: 1500, tokensPerSecond: (100 * 1000) / 1500 },
		]);
	});
	it("does not read a burst after a long wait, or hidden reasoning, as a fast stream", () => {
		expect([
			callPerformance(call({ sentAt: 1000, firstTokenAt: 24_996, end: 25_000, output: 1440 })).tokensPerSecond,
			callPerformance(call({ sentAt: 1000, firstTokenAt: 49_000, end: 50_000, output: 2450, firstToken: "text" })).tokensPerSecond,
		]).toEqual([60, 50]);
	});
	it("weights the rate by call time and keeps TTFT to calls with first-token timing", () => {
		expect(
			sessionPerformance([
				call(),
				call({ firstTokenAt: 1300, end: 4300, output: 150 }),
				call({ sentAt: undefined, firstTokenAt: undefined, end: 4300, output: 50 }),
			]),
		).toEqual({ ttftMs: 300, tokensPerSecond: (300 * 1000) / 7900, ttftCalls: 2, rateCalls: 3 });
	});
	it("leaves invalid timing out of TTFT and failed, empty, or unordered calls out of the rate", () => {
		for (const o of [{ firstTokenAt: undefined }, { firstTokenAt: Number.POSITIVE_INFINITY }, { firstTokenAt: 1000 }, { end: 1400 }])
			expect(callPerformance(call(o)).ttftMs).toBeUndefined();
		for (const o of [
			{ end: 1100 },
			{ end: undefined },
			{ output: 0 },
			{ stopReason: "error" },
			{ stopReason: "aborted" },
			{ error: "failed" },
			{ sentAt: undefined, start: undefined },
		])
			expect(callPerformance(call(o)).tokensPerSecond).toBeUndefined();
		expect(sessionPerformance([call({ firstTokenAt: undefined, end: undefined })])).toEqual({
			ttftMs: undefined,
			tokensPerSecond: undefined,
			ttftCalls: 0,
			rateCalls: 0,
		});
	});
	it("shows session performance and measurement coverage in the existing KPI strip", () => {
		renderWithApi(
			<KpiStrip
				session={summary("s1")}
				trace={{ sessionId: "s1", turns: [], records: [call(), call({ firstTokenAt: undefined })], children: [] }}
			/>,
			async () => Response.json({}),
		);
		const metric = document.querySelector('[data-kpi="performance"]')!;
		for (const text of ["71.4 tok/s", "avg TTFT 400ms", "1/2 timed"]) expect(metric.textContent).toContain(text);
		expect(metric.getAttribute("title")).toContain("from each request to its last token");
	});
	it("shows the same per-call performance in the ledger without loading raw entries", async () => {
		const restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
		try {
			const source = session();
			const server = createFakeServer({ sessions: [source] });
			const trace = traceOf(source);
			const first = trace.records.find((r) => r.kind === "llm")!;
			Object.assign(first, call({ seq: first.seq, turn: first.turn }));
			renderApp("/s/t1", (input, init) =>
				String(input).endsWith("/trace") ? Promise.resolve(Response.json(trace)) : server.fetch(input, init),
			);
			await waitFor(() => expect(document.querySelector("[data-call-performance]")?.textContent).toContain("400ms · 71.4/s"), firstRender);
			expect([screen.getAllByText("Performance", { selector: "span" }).length, server.calls.some((p) => p.includes("/entries"))]).toEqual([
				2,
				false,
			]);
		} finally {
			restore();
		}
	});
});
