import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { cacheReadShare, completionShare, UsageBreakdowns, usageGroupName } from "../src/components/UsageBreakdowns";
import type { UsageBreakdown, UsageRequestMetrics } from "../src/lib/types";

const metrics: UsageRequestMetrics = {
	completed: 8,
	failed: 1,
	aborted: 1,
	unknown: 2,
	ttftMs: 300,
	tokensPerSecond: 62.5,
	ttftCalls: 2,
	rateCalls: 2,
};
const row = (name: string | null, input: number, extras: Partial<UsageBreakdown> = {}): UsageBreakdown => ({
	name,
	kind: "project",
	sessions: 1,
	requests: 12,
	tokens: { input, output: 10, cacheRead: 70, cacheWrite: 10 },
	cost: 0.25,
	metrics,
	...extras,
});
const projects = [row("pika", 110), row(null, 10, { kind: "unpublished" })];
const models = [
	row("gpt-6-luna", 110, { kind: "model", cost: 0.1 }),
	row("claude-opus-5-5", 10, {
		kind: "model",
		cost: 0.4,
		metrics: { ...metrics, ttftMs: null, tokensPerSecond: null, ttftCalls: 0, rateCalls: 0 },
	}),
];
const btn = (name: string) => screen.getByRole("button", { name });
const renderBd = (dimension: "projects" | "models", extra?: Partial<Parameters<typeof UsageBreakdowns>[0]>) =>
	render(<UsageBreakdowns projects={projects} models={models} total={300} dimension={dimension} {...extra} />);

it("calculates cache-token share with cache writes in the prompt and excludes unknown outcomes from completion", () => {
	expect([
		cacheReadShare({ input: 20, cacheRead: 60, cacheWrite: 20, output: 9000 }),
		cacheReadShare({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }),
		completionShare(metrics),
		completionShare({ ...metrics, completed: 0, failed: 0, aborted: 0 }),
	]).toEqual([0.6, undefined, 0.8, undefined]);
});
it("labels missing attribution without inventing model names", () => {
	expect([
		usageGroupName(row(null, 0)),
		usageGroupName(row(null, 0, { kind: "model" })),
		usageGroupName(row(null, 0, { kind: "other-usage" })),
	]).toEqual(["No project", "Unknown model", "Compaction & other usage"]);
});
it("shows projects or models as asked and expands the exact token and outcome details", () => {
	const { rerender } = renderBd("projects");
	expect([Boolean(screen.getByRole("heading", { name: "Breakdown by project" })), Boolean(btn("Unpublished & hidden"))]).toEqual([
		true,
		true,
	]);
	const pika = btn("pika");
	fireEvent.click(pika);
	const detail = document.getElementById(pika.getAttribute("aria-controls")!)!;
	expect([
		pika.getAttribute("aria-expanded"),
		...["Input110", "Cache write10", "Outcome unknown2", "TTFT timing coverage2 / 12"].map((t) => detail.textContent?.includes(t)),
	]).toEqual(["true", true, true, true, true]);
	rerender(<UsageBreakdowns projects={projects} models={models} total={300} dimension="models" />);
	expect([
		Boolean(screen.getByRole("heading", { name: "Breakdown by model" })),
		screen.queryByRole("button", { name: "pika" }),
		Boolean(btn("gpt-6-luna")),
		document.querySelector('[data-usage-group="claude-opus-5-5"]')!.textContent?.includes("—"),
	]).toEqual([true, null, true, true]);
});
it("filters locally and sorts by column header with unavailable timing last in both directions", () => {
	renderBd("models");
	const groups = () => [...document.querySelectorAll("[data-usage-group]")].map((el) => el.getAttribute("data-usage-group"));
	const order = (name: string) => screen.getByRole("columnheader", { name }).getAttribute("aria-sort");
	expect(order("Tokens")).toBe("descending");
	fireEvent.click(btn("Cost"));
	expect([groups(), order("Cost"), order("Tokens")]).toEqual([["claude-opus-5-5", "gpt-6-luna"], "descending", null]);
	fireEvent.click(btn("Avg TTFT"));
	expect([groups(), order("Avg TTFT")]).toEqual([["gpt-6-luna", "claude-opus-5-5"], "ascending"]);
	fireEvent.click(btn("Avg TTFT"));
	expect([groups(), order("Avg TTFT")]).toEqual([["gpt-6-luna", "claude-opus-5-5"], "descending"]);
	const search = screen.getByRole("searchbox", { name: "Search models" });
	fireEvent.change(search, { target: { value: "CLAUDE" } });
	expect(groups()).toEqual(["claude-opus-5-5"]);
	fireEvent.change(search, { target: { value: "absent" } });
	expect(screen.getByText("No models match this search.")).toBeTruthy();
});
it("paginates long breakdowns and distinguishes other usage from model requests", () => {
	const long = Array.from({ length: 23 }, (_, i) => row(`p${i}`, 100 - i));
	const other = [row(null, 0, { kind: "other-usage", requests: 0 })];
	const { rerender } = render(<UsageBreakdowns projects={long} models={other} total={1000} dimension="projects" />);
	expect(document.querySelectorAll("[data-usage-group]")).toHaveLength(10);
	fireEvent.click(btn("Next"));
	fireEvent.click(btn("Next"));
	expect(document.querySelectorAll("[data-usage-group]")).toHaveLength(3);
	rerender(<UsageBreakdowns projects={long} models={other} total={1000} dimension="models" />);
	fireEvent.click(btn("Compaction & other usage"));
	expect([
		Boolean(screen.getByText(/without adding model requests/)),
		Boolean(within(screen.getByRole("table")).getByText("Compaction & other usage")),
	]).toEqual([true, true]);
});
it("marks each row with its chart layer when the chart is split the same way", () => {
	const fills: Record<string, string> = { pika: "black", "\u0000": "red" };
	renderBd("projects", { swatch: (r) => fills[r.name ?? "\u0000"] });
	const swatch = (name: string) =>
		document.querySelector<HTMLElement>(`[data-usage-group="${name}"] [data-usage-swatch]`)?.style.background;
	expect([swatch("pika"), swatch("Unpublished & hidden")]).toEqual(["black", "red"]);
});
