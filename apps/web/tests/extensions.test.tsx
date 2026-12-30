import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionUsage } from "../src/lib/types";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const fixture = (days: number, empty = false): ExtensionUsage => ({
	days,
	since: Date.now() - days * 86_400_000,
	tools: empty
		? []
		: [
				{ name: "bash", calls: days + 3, sessions: 4, errors: 5, lastAt: Date.now() - 3_600_000 },
				{ name: "read", calls: 7, sessions: 2, errors: 0, lastAt: null },
			],
	commands: empty
		? []
		: [
				{ command: "herder", kind: "extension", extension: "herder", uses: 3, sessions: 2, lastAt: Date.now() - 60_000 },
				{ command: "review", kind: "template", extension: null, uses: 1, sessions: 1, lastAt: null },
			],
});

function server(empty = false) {
	const fallback = createFakeServer({});
	const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input), "http://localhost");
		return url.pathname.endsWith("/extension-usage")
			? Response.json(fixture(Number(url.searchParams.get("days")), empty))
			: fallback.fetch(input, init);
	});
	return { fetch: fetchImpl, calls: () => fetchImpl.mock.calls.map(([p]) => String(p)).filter((p) => p.includes("/extension-usage")) };
}

const tableRows = (region: HTMLElement) =>
	within(region)
		.getAllByRole<HTMLTableRowElement>("row")
		.map((r) => [...r.cells].map((c) => c.textContent));

describe("Extensions", () => {
	it("is linked from the band and shows tools and commands for the last 90 days by default", async () => {
		const api = server();
		renderApp("/", api.fetch);
		fireEvent.click(within(await screen.findByRole("navigation", { name: "Main" }, firstRender)).getByRole("button", { name: "More" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Extensions" }));
		expect(await screen.findByRole("heading", { name: "Extensions", level: 1 }, firstRender)).toBeTruthy();
		expect(tableRows(await screen.findByRole("region", { name: "Tools" }))).toEqual([
			["Tool", "Calls", "Sessions", "Error rate", "Last used"],
			["bash", "93", "4", "5.4%", "1 hour ago"],
			["read", "7", "2", "0.0%", "—"],
		]);
		expect(tableRows(screen.getByRole("region", { name: "Commands" }))).toEqual([
			["Command", "Kind", "Extension", "Uses", "Sessions", "Last used"],
			["/herder", "extension", "herder", "3", "2", "1 minute ago"],
			["/review", "template", "—", "1", "1", "—"],
		]);
		expect([api.calls(), screen.getByRole("button", { name: "90 days" }).getAttribute("aria-pressed")]).toEqual([
			["/api/v1/extension-usage?days=90"],
			"true",
		]);
	});

	it("refetches with the chosen range and holds it in the URL", async () => {
		const api = server();
		renderApp("/extensions?days=7", api.fetch);
		const calls = () => document.querySelector<HTMLTableRowElement>("[data-tool=bash]")?.cells[1].textContent;
		await waitFor(() => expect(calls()).toBe("10"), firstRender);
		expect(api.calls()).toEqual(["/api/v1/extension-usage?days=7"]);
		fireEvent.click(screen.getByRole("button", { name: "365 days" }));
		await waitFor(() => expect(calls()).toBe("368"));
		expect([api.calls(), screen.getByRole("button", { name: "365 days" }).getAttribute("aria-pressed")]).toEqual([
			["/api/v1/extension-usage?days=7", "/api/v1/extension-usage?days=365"],
			"true",
		]);
	});

	it("shows an empty state for each table", async () => {
		renderApp("/extensions", server(true).fetch);
		expect([
			(await screen.findByText("No tool calls in this range", {}, firstRender)) !== null,
			screen.getByText("No commands in this range") !== null,
			document.querySelector("[data-extension-tools]"),
			document.querySelector("[data-extension-commands]"),
		]).toEqual([true, true, null, null]);
	});
});
