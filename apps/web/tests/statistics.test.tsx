import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PikaApi } from "../src/lib/api";
import { totalTokens } from "../src/lib/format";
import { guestPath } from "../src/lib/guestView";
import type { UsageGroup, UsageReport, UsageStatistics } from "../src/lib/types";
import {
	axisTicks,
	bucketParts,
	formatDateRange,
	layerOf,
	modelFamily,
	modelOrder,
	OTHER,
	type Series,
	splitSeries,
	tokenParts,
	UNNAMED,
	usageBuckets,
} from "../src/pages/Statistics";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const tok = (input = 0, output = 0, cacheRead = 0) => ({ input, output, cacheRead, cacheWrite: 0 });
const zero = { requests: 0, tokens: 0, ...tok(), cost: 0 };
const noMetrics = { completed: 0, failed: 0, aborted: 0, unknown: 0, ttftMs: null, tokensPerSecond: null, ttftCalls: 0, rateCalls: 0 };
const group = (name: string | null, tokens: number, extras: Partial<UsageGroup> = {}): UsageGroup => ({ ...zero, name, tokens, ...extras });
const day = (date: string, sessions = 0, requests = 0, tokens = tok(), cost = 0) => ({ date, sessions, requests, tokens, cost });
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const totals = () => q("[data-usage-totals]")!;
const btn = (name: string | RegExp) => screen.getByRole("button", { name });
const groupBtn = (grp: string, name: string) => within(screen.getByRole("group", { name: grp })).getByRole("button", { name });
const clickGroup = (grp: string, name: string) => fireEvent.click(groupBtn(grp, name));
const hasH = (name: string) => Boolean(screen.getByRole("heading", { name }));

const fixture = (exclude = false): UsageStatistics => ({
	from: "2026-11-01",
	to: "2026-11-03",
	excludeUnpublished: exclude,
	daily: [
		day("2026-11-01", 1, 2, tok(40, 40), 0.2),
		day("2026-11-02"),
		exclude ? day("2026-11-03") : day("2026-11-03", 1, 1, tok(60, 20, 300), 0.3),
	],
	totals: exclude
		? { sessions: 1, requests: 2, tokens: tok(40, 40), cost: 0.2, activeDays: 1 }
		: { sessions: 2, requests: 3, tokens: tok(100, 60, 300), cost: 0.5, activeDays: 2 },
});
function usageFixture(by: "model" | "project"): UsageReport {
	const [big, small] = by === "model" ? ["claude-opus-5-5", "gpt-6-luna"] : ["pika", "widgets"];
	const p = (d: string, tokens: number, groups: UsageGroup[]) => ({ ...zero, start: d, end: d, tokens, groups });
	return {
		from: "2026-11-01",
		to: "2026-11-03",
		interval: "day",
		by,
		excludeUnpublished: false,
		total: { ...zero, tokens: 460 },
		groups: [group(big, 300), group(small, 80), group(null, 80)],
		periods: [
			p("2026-11-01", 80, [group(small, 80, { requests: 2, cost: 0.2 })]),
			p("2026-11-02", 0, []),
			p("2026-11-03", 380, [group(big, 300, { requests: 1, cost: 0.25 }), group(null, 80, { cost: 0.05 })]),
		],
	};
}
function server(opts: { stats?: () => UsageStatistics; signedOut?: boolean } = {}) {
	const fallback = createFakeServer({});
	const state = { fail: false, empty: false, usage: false, breakdowns: false };
	const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input), "http://localhost");
		if (opts.signedOut && url.pathname.endsWith("/me"))
			return Response.json({ authenticated: false, passwordRequired: true, authMode: "password" });
		if (url.pathname.endsWith("/usage") && state.usage)
			return Response.json(usageFixture(url.searchParams.get("by") === "project" ? "project" : "model"));
		if (!url.pathname.endsWith("/statistics")) return fallback.fetch(input, init);
		if (state.fail) return Response.json({ error: "internal" }, { status: 500 });
		if (opts.stats) return Response.json(opts.stats());
		const data = fixture(url.searchParams.get("excludeUnpublished") === "true");
		if (state.breakdowns) {
			const r = (kind: "project" | "unpublished" | "model" | "other-usage", name: string | null, input: number) => ({
				kind,
				name,
				sessions: 1,
				requests: 1,
				tokens: tok(input),
				cost: 0,
				metrics: noMetrics,
			});
			data.projects = [r("project", "pika", 300), r("project", "widgets", 80), r("unpublished", null, 80)];
			data.models = [r("model", "claude-opus-5-5", 300), r("model", "gpt-6-luna", 80), r("other-usage", null, 80)];
		}
		if (state.empty) {
			data.totals = { sessions: 0, requests: 0, tokens: tok(), cost: 0, activeDays: 0 };
			data.daily = data.daily.map((d) => ({ ...d, ...data.totals }));
		}
		return Response.json(data);
	});
	const filter = (needle: string) => fetchImpl.mock.calls.filter(([path]) => String(path).includes(needle));
	return { fetch: fetchImpl, state, calls: () => filter("/statistics"), usageCalls: () => filter("/usage") };
}

describe("Statistics", () => {
	it("opens anonymously under a base path, includes unpublished by default, and keeps owner controls absent", async () => {
		const api = server();
		renderApp("/public/statistics", api.fetch, "/pika");
		await screen.findByRole("heading", { name: "Statistics", level: 1 }, firstRender);
		await waitFor(() => expect(totals().textContent).toContain("460"));
		const [url, init] = api.calls()[0];
		expect([
			screen.getByRole("checkbox", { name: "Exclude unpublished trajectories" }).getAttribute("aria-checked") === "true",
			String(url),
			Boolean(screen.getByText(/their contents stay private/)),
			screen.queryByRole("link", { name: "Devices" }),
			within(screen.getByRole("navigation", { name: "Public" }))
				.getByRole("link", { name: "Statistics" })
				.getAttribute("aria-current"),
			api.calls().length,
		]).toEqual([false, "/pika/api/public/statistics?days=30&excludeUnpublished=false", true, null, "page", 1]);
		expect(init).toMatchObject({ credentials: "omit", cache: "no-store" });
	});
	it("refetches aggregates on exclusion and period changes, preserving the chosen scope in the URL", async () => {
		const api = server();
		renderApp("/public/statistics", api.fetch);
		await waitFor(() => expect(totals()?.textContent).toContain("460"), firstRender);
		const toggle = () => fireEvent.click(screen.getByRole("checkbox", { name: "Exclude unpublished trajectories" }));
		toggle();
		await waitFor(() => expect(totals().textContent).toContain("80"));
		expect(screen.getByText("Showing published, visible trajectories only.")).toBeTruthy();
		fireEvent.click(btn("All time"));
		await waitFor(() => expect(api.calls().some(([u]) => String(u).endsWith("days=all&excludeUnpublished=true"))).toBe(true));
		toggle();
		await waitFor(() => expect(totals().textContent).toContain("460"));
		expect(api.calls().some(([u]) => String(u).endsWith("days=all&excludeUnpublished=false"))).toBe(true);
	});
	it("makes chart days keyboard selectable with exact values, including zero days", async () => {
		renderApp("/public/statistics?days=7", server().fetch);
		const last = await screen.findByRole("button", { name: "2026-11-03: 380 tokens" }, firstRender);
		last.focus();
		fireEvent.keyDown(last, { key: "ArrowLeft" });
		expect([document.activeElement?.getAttribute("aria-label"), q("[data-chart-selection]")?.textContent]).toEqual([
			"2026-11-02: 0 tokens",
			expect.stringContaining("0 tokens"),
		]);
		clickGroup("Chart metric", "Requests");
		expect(btn("2026-11-01: 2 requests")).toBeTruthy();
		clickGroup("Chart metric", "Cost");
		expect([Boolean(btn("2026-11-03: $0.30")), screen.queryByRole("table")]).toEqual([true, null]);
	});
	it("stacks total tokens by type by default and splits the chart and the breakdown together by model or project", async () => {
		const api = server();
		Object.assign(api.state, { usage: true, breakdowns: true });
		renderApp("/public/statistics?days=7", api.fetch);
		await screen.findByRole("heading", { name: "Breakdown by project" }, firstRender);
		const parts = (d: string) =>
			[...document.querySelectorAll(`[data-usage-bar="${d}"] [data-usage-part]`)].map((el) => el.getAttribute("data-usage-part"));
		const legend = (n: string) => q(`[data-legend="${n}"]`)!.textContent;
		const swatch = (n: string) => q(`[data-usage-group="${n}"] [data-usage-swatch]`)!.style.background;
		const partBg = (d: string, n: string) => q(`[data-usage-bar="${d}"] [data-usage-part="${n}"]`)!.style.background;
		const tooltipRows = () =>
			[...document.querySelectorAll("[data-tooltip-layer]")].map((el) => [el.getAttribute("data-tooltip-layer"), el.textContent]);

		expect([
			groupBtn("Split", "Total").getAttribute("aria-pressed"),
			parts("2026-11-03"),
			parts("2026-11-01"),
			q("[data-usage-swatch]"),
			api.usageCalls().length,
			Boolean(screen.getByRole("list", { name: "Nov 3 by token type" })),
			legend("Cache read"),
			legend("Input"),
		]).toEqual([
			"true",
			["Output", "Input", "Cache read"],
			["Output", "Input"],
			null,
			0,
			true,
			expect.stringContaining("300"),
			expect.stringContaining("60"),
		]);
		clickGroup("Chart metric", "Requests");
		expect([q("[data-usage-stack]"), q("[data-chart-legend]")]).toEqual([null, null]);
		clickGroup("Chart metric", "Tokens");
		clickGroup("Split", "By model");
		await waitFor(() => expect(q("[data-usage-stack]")).toBeTruthy());
		expect(
			api
				.usageCalls()
				.map(([u]) => String(u))
				.toSorted(),
		).toEqual([
			"/api/public/usage?days=7&by=model&excludeUnpublished=false",
			"/api/public/usage?days=all&by=model&interval=month&excludeUnpublished=false",
		]);
		await waitFor(() => expect(parts("2026-11-03")).toEqual(["claude-opus-5-5", "No model recorded"]));
		expect([
			hasH("Breakdown by model"),
			parts("2026-11-01"),
			q('[data-usage-bar="2026-11-02"] [data-usage-stack]'),
			swatch("claude-opus-5-5"),
			swatch("gpt-6-luna"),
			legend("claude-opus-5-5"),
			legend("No model recorded"),
			Boolean(screen.getByRole("list", { name: "Nov 3 by model" })),
			q("[data-chart-tooltip]"),
		]).toEqual([
			true,
			["gpt-6-luna"],
			null,
			partBg("2026-11-03", "claude-opus-5-5"),
			partBg("2026-11-01", "gpt-6-luna"),
			expect.stringContaining("300"),
			expect.stringContaining("80"),
			true,
			null,
		]);

		const last = btn("2026-11-03: 380 tokens");
		for (const [label, rows] of [
			[
				"2026-11-03: 380 tokens",
				[
					["No model recorded", "No model recorded8021.1%"],
					["claude-opus-5-5", "claude-opus-5-530078.9%"],
				],
			],
			["2026-11-01: 80 tokens", [["gpt-6-luna", "gpt-6-luna80100.0%"]]],
			["2026-11-02: 0 tokens", null],
		] as const) {
			fireEvent.mouseEnter(btn(label));
			expect(rows ? tooltipRows() : q("[data-chart-tooltip]")).toEqual(rows);
			if (label.startsWith("2026-11-03")) expect(last.getAttribute("aria-describedby")).toBe(q("[data-chart-tooltip]")!.id);
		}
		fireEvent.mouseLeave(screen.getByRole("group", { name: "Tokens by UTC date" }));
		expect(q("[data-chart-tooltip]")).toBeNull();
		act(() => last.focus());
		expect(tooltipRows().map(([n]) => n)).toEqual(["No model recorded", "claude-opus-5-5"]);
		fireEvent.keyDown(last, { key: "ArrowLeft" });
		fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
		expect(legend("gpt-6-luna")).toContain("80");
		clickGroup("Chart metric", "Requests");
		expect(legend("gpt-6-luna")).toContain("2");
		clickGroup("Chart metric", "Tokens");
		clickGroup("Split", "By project");
		await waitFor(() => expect(parts("2026-11-03")).toEqual(["pika", "Unpublished & hidden"]));
		expect([String(api.usageCalls().at(-1)![0]), hasH("Breakdown by project"), swatch("pika"), swatch("Unpublished & hidden")]).toEqual([
			"/api/public/usage?days=7&by=project&excludeUnpublished=false",
			true,
			partBg("2026-11-03", "pika"),
			partBg("2026-11-03", "Unpublished & hidden"),
		]);
		clickGroup("Split", "Total");
		expect([parts("2026-11-03"), q("[data-usage-swatch]")]).toEqual([["Output", "Input", "Cache read"], null]);
	});
	it("keeps the split in the URL and leaves the bars whole when the server has no usage endpoint", async () => {
		const api = server();
		api.state.breakdowns = true;
		renderApp("/public/statistics?days=7&by=model", api.fetch);
		await screen.findByRole("heading", { name: "Breakdown by model" }, firstRender);
		await waitFor(() => expect(api.usageCalls()).toHaveLength(2));
		expect([
			groupBtn("Split", "By model").getAttribute("aria-pressed"),
			Boolean(btn("2026-11-03: 380 tokens")),
			q("[data-usage-stack]"),
			q("[data-chart-legend]"),
		]).toEqual(["true", true, null, null]);
	});
	it("layers ten models, each in its maker's colour by first use, or six projects in ink, then the rest and the unnamed", () => {
		const names =
			"claude-opus-5-5 gpt-6-luna claude-haiku-5-5 gemini-3-pro llama-5 gpt-6-mini claude-sonnet-5-5 grok-5 qwen3-coder k3.1-pro gpt-6.1-sol glm-5".split(
				" ",
			);
		const order = ["gpt-6-luna", "claude-opus-5-5", "gpt-6.1-sol", "claude-haiku-5-5", "gpt-6-mini", "claude-sonnet-5-5"];
		const series = splitSeries(
			[...names.map((n, i) => group(n, (12 - i) * 100)), group(null, 50), group("idle", 0)],
			"model",
			false,
			order,
		);
		const fill = (layers: Series[], id: string) => layers.find((s) => s.id === id)?.fill;
		const mix = (color: string, pct: number, target: string) =>
			`color-mix(in oklab, var(--color-${color}) ${pct}%, var(--color-${target}))`;
		const week = splitSeries([group("gpt-6-mini", 9), group("claude-sonnet-5-5", 5), group("gpt-6.1-sol", 3)], "model", false, order);
		const projects = splitSeries(
			Array.from({ length: 7 }, (_, i) => group(i ? `p${i}` : "claude-app", 10 - i)),
			"project",
		);
		const p = (start: string, grps: UsageGroup[]) => ({ ...zero, start, end: start, groups: grps });
		const report = usageFixture("model");
		const { buckets } = usageBuckets(fixture().daily, "tokens");
		const layers = splitSeries(report.groups!, "model");
		const crowded = splitSeries([group("claude-opus-5-5", 300), ...Array.from({ length: 10 }, (_, i) => group(`m${i}`, 200 - i))], "model");
		expect([series.map((s) => s.id), series.slice(0, 10).map((s) => s.fill), new Set(series.map((s) => s.fill)).size]).toEqual([
			[
				"claude-opus-5-5",
				"claude-haiku-5-5",
				"claude-sonnet-5-5",
				"gpt-6-luna",
				"gpt-6-mini",
				"gemini-3-pro",
				"llama-5",
				"grok-5",
				"qwen3-coder",
				"k3.1-pro",
				OTHER,
				UNNAMED,
			],
			[
				"var(--color-model-claude)",
				mix("model-claude", 66, "page"),
				mix("model-claude", 70, "ink"),
				"var(--color-model-openai)",
				mix("model-openai", 70, "ink"),
				"var(--color-model-gemini)",
				"var(--color-ink)",
				"var(--color-model-grok)",
				"var(--color-model-qwen)",
				"var(--color-model-kimi)",
			],
			series.length,
		]);
		expect([
			fill(week, "gpt-6-mini"),
			fill(week, "claude-sonnet-5-5"),
			fill(week, "gpt-6.1-sol"),
			splitSeries([group("gpt-6-mini", 9), group("gpt-6-luna", 5)], "model").map((s) => s.fill),
			["qwen3-coder", "devstral-small", "glm-5", "abab-7", "llama-5"].map(modelFamily),
			projects.slice(0, 2).map((s) => s.fill),
			projects.at(-1)!.id,
			projects.at(-1)!.label,
			series[10].label,
			series[11].label,
			layerOf(series, "gpt-6.1-sol")?.id,
			layerOf(series, null)?.id,
			splitSeries([group("pika", 10), group(null, 5)], "project", true).map((s) => s.label),
			splitSeries([group("pika", 10), group(null, 5)], "project").map((s) => s.label),
		]).toEqual([
			fill(series, "gpt-6-mini"),
			fill(series, "claude-sonnet-5-5"),
			mix("model-openai", 66, "page"),
			[mix("model-openai", 66, "page"), "var(--color-model-openai)"],
			["qwen", "mistral", "zai", "minimax", undefined],
			["var(--color-ink)", "color-mix(in srgb, var(--color-ink) 72%, var(--color-page))"],
			OTHER,
			"1 other project",
			"2 other models",
			"No model recorded",
			OTHER,
			UNNAMED,
			["pika", "Unpublished & hidden"],
			["pika", "No project"],
		]);
		expect([
			modelOrder({
				...report,
				interval: "month",
				periods: [
					p("2026-09-01", [group("zeta", 10), group("alpha", 5)]),
					p("2026-10-01", [group("alpha", 3), group("idle", 0), group("beta", 0, { requests: 2 })]),
					p("2026-11-01", [group("beta", 2), group("idle", 1), group(null, 4)]),
				],
			}),
			layers.map((s) => s.id),
			bucketParts(buckets, report.periods, layers, "tokens"),
			bucketParts(buckets, report.periods, layers, "cost"),
			bucketParts(buckets, report.periods.slice(1), layers, "tokens")[0],
			tokenParts(buckets, fixture().daily),
			bucketParts(buckets, report.periods, crowded, "tokens")[0],
		]).toEqual([
			["alpha", "zeta", "beta", "idle"],
			["claude-opus-5-5", "gpt-6-luna", UNNAMED],
			[
				[0, 80, 0],
				[0, 0, 0],
				[300, 0, 80],
			],
			[
				[0, 0.2, 0],
				[0, 0, 0],
				[0.25, 0, 0.05],
			],
			undefined,
			[
				[40, 40, 0, 0],
				[0, 0, 0, 0],
				[20, 60, 0, 300],
			],
			[...Array(10).fill(0), 80],
		]);
	});
	it("shows an empty state and lets a failed request retry", async () => {
		const api = server();
		api.state.fail = true;
		renderApp("/public/statistics", api.fetch);
		await screen.findByRole("button", { name: "Try again" }, firstRender);
		Object.assign(api.state, { fail: false, empty: true });
		fireEvent.click(btn("Try again"));
		await screen.findByText("No activity in this range");
		expect([totals().querySelector('[data-kpi="tokens"] [data-kpi-value]')?.textContent, q("[data-usage-chart]")]).toEqual(["0", null]);
	});
	it("links the owner's tab and retains the page and filters when viewing as guest", async () => {
		const api = server();
		renderApp("/statistics?days=90&excludeUnpublished=true", api.fetch);
		await waitFor(() => expect(totals()).toBeTruthy(), firstRender);
		expect([
			api.calls()[0][0],
			within(screen.getByRole("navigation", { name: "Main" }))
				.getByRole("link", { name: "Statistics" })
				.getAttribute("aria-current"),
			screen.getByRole("link", { name: "View as guest" }).getAttribute("href"),
			guestPath("/statistics", "?days=7"),
		]).toEqual([
			"/api/v1/statistics?days=90&excludeUnpublished=true",
			"page",
			"/public/statistics?days=90&excludeUnpublished=true",
			"/public/statistics?days=7",
		]);
	});
	it("opens the public statistics page for a signed-out owner URL without probing private data", async () => {
		const api = server({ signedOut: true });
		renderApp("/statistics?days=7", api.fetch);
		await waitFor(() => expect(totals()).toBeTruthy(), firstRender);
		expect(api.calls()[0][0]).toBe("/api/public/statistics?days=7&excludeUnpublished=false");
	});
	it("integrates project/model breakdowns and request metrics into the statistics page", async () => {
		const data = fixture();
		const metrics = { completed: 2, failed: 1, aborted: 0, unknown: 0, ttftMs: 300, tokensPerSecond: 62.5, ttftCalls: 2, rateCalls: 2 };
		Object.assign(data, {
			requestMetrics: metrics,
			projects: [{ ...data.totals, kind: "unpublished", name: null, metrics }],
			models: [{ ...data.totals, kind: "model", name: "gpt-6-luna", metrics }],
		});
		renderApp("/public/statistics", server({ stats: () => data }).fetch);
		await screen.findByRole("heading", { name: "Breakdown by project" }, firstRender);
		const figures = totals().textContent;
		expect([
			...["75% cache reads", "1 failed", "66.7% completed"].map((t) => figures?.includes(t)),
			q('[data-kpi="ttft"], [data-kpi="rate"]'),
			figures?.includes("tok/s"),
			btn("Unpublished & hidden").getAttribute("aria-expanded"),
		]).toEqual([true, true, true, null, false, "false"]);
		clickGroup("Split", "By model");
		expect(await screen.findByRole("button", { name: "gpt-6-luna" })).toBeTruthy();
	});
	it("says how much of the cost pika estimated for calls that recorded none", async () => {
		const data = fixture();
		let fetched = data;
		const cost = () => totals().querySelector<HTMLElement>('[data-kpi="cost"]')!;
		renderApp("/public/statistics", server({ stats: () => fetched }).fetch);
		await waitFor(() => expect(totals()?.textContent).toContain("460"), firstRender);
		expect([cost().textContent, cost().textContent, cost().title]).toEqual([
			expect.stringContaining("Recorded cost"),
			expect.stringContaining("$0.25 / active day"),
			"USD, as recorded with each call's usage",
		]);
		fetched = { ...data, totals: { ...data.totals, estimatedCost: 0.3, unpricedRequests: 2 } };
		fireEvent.click(btn("Refresh"));
		await waitFor(() => expect(cost().textContent).toContain("incl. $0.30 estimated"));
		expect([cost().querySelector("dt")?.textContent, cost().title]).toEqual([
			"Cost",
			"USD, as recorded with each call's usage, except $0.30 pika estimated from models.dev prices for calls that recorded no cost. No price is known for 2 calls that recorded no cost",
		]);
	});
	it("keeps a long chart bounded without dropping usage", () => {
		const daily = Array.from({ length: 366 }, (_, i) => ({
			...fixture().daily[0],
			date: new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10),
		}));
		const { buckets, size } = usageBuckets(daily, "tokens");
		expect([size, buckets.length <= 90, buckets.reduce((n, b) => n + b.value, 0), buckets.at(-1)?.to]).toEqual([
			5,
			true,
			daily.reduce((n, d) => n + totalTokens(d.tokens), 0),
			daily.at(-1)?.date,
		]);
	});
	it("puts gridlines on round values and names each year once in the range", () => {
		expect([
			axisTicks(111_000_000),
			axisTicks(2),
			axisTicks(1),
			axisTicks(0.3, false),
			axisTicks(0),
			formatDateRange("2026-08-06", "2026-11-03"),
			formatDateRange("2025-10-27", "2026-11-03"),
			formatDateRange("2026-11-03", "2026-11-03"),
		]).toEqual([
			[0, 50_000_000, 100_000_000, 150_000_000],
			[0, 1, 2],
			[0, 1],
			[0, 0.1, 0.2, 0.3],
			[0],
			"Aug 6 – Nov 3, 2026",
			"Oct 27, 2025 – Nov 3, 2026",
			"Nov 3, 2026",
		]);
	});
	it("keeps public statistics anonymous at the API boundary", async () => {
		const fetchImpl = vi.fn(async () => Response.json(fixture()));
		await new PikaApi("/nested/pika", fetchImpl).forPublic().statistics("all", true);
		expect(fetchImpl).toHaveBeenCalledWith(
			"/nested/pika/api/public/statistics?days=all&excludeUnpublished=true",
			expect.objectContaining({ credentials: "omit", cache: "no-store" }),
		);
	});
});
