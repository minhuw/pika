import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { Link, MemoryRouter, useLocation } from "react-router";
import { describe, expect, it } from "vitest";
import { useVisitorView } from "../src/components/useVisitorView";
import { VisitorOriginsSection } from "../src/components/VisitorOrigins";
import { PikaApi, type VisitorOrigins } from "../src/lib/api";
import { firstRender, renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse } from "./support/workspace";

const data: VisitorOrigins = {
	mode: "direct",
	days: 30,
	views: 9,
	dailyVisitors: 6,
	daily: [],
	countries: [
		{ country: "US", views: 5, dailyVisitors: 3 },
		{ country: null, views: 4, dailyVisitors: 3 },
	],
	projects: [{ project: "pika", views: 4, dailyVisitors: 2 }],
};
const paths = [
	"/public?project=pika",
	"/public?project=pika&view=grid",
	"/public?project=other",
	"/public/s/a%2Eb",
	"/public/s/a%2Eb?view=transcript",
	"/public/search?q=foo",
	"/public",
	"/public/s/%ZZ",
	"/public/s/%00",
	"/public/s/a%2Fb",
];
function Tracker({ api, guest = false }: { api: PikaApi; guest?: boolean }) {
	useVisitorView(api, useLocation(), guest);
	return (
		<nav>
			{paths.map((p) => (
				<Link key={p} to={p}>
					{p}
				</Link>
			))}
		</nav>
	);
}
const publicFetch =
	(source: ReturnType<typeof createFakeServer>, calls?: { url: string; init?: RequestInit }[]): typeof fetch =>
	async (input, init) => {
		const url = String(input);
		calls?.push({ url, init });
		return url === "/api/public/visitor-view"
			? new Response(null, { status: 204 })
			: source.fetch(url.replace("/api/public/", "/api/v1/"), init);
	};
const renderOrigins = (body: unknown, status = 200) => renderWithApi(<VisitorOriginsSection />, async () => jsonResponse(body, status));

describe("public visitor tracking", () => {
	it("sends a gallery view from the real public layout without fetching owner analytics", async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		renderApp("/public?project=pika", publicFetch(createFakeServer({}), calls));
		await waitFor(() => expect(calls.some((c) => c.url === "/api/public/visitor-view")).toBe(true), firstRender);
		expect([
			JSON.parse(String(calls.find((c) => c.url.endsWith("visitor-view"))?.init?.body)),
			calls.some((c) => c.url.includes("visitor-origins")),
		]).toEqual([{ page: "gallery", project: "pika" }, false]);
	});
	it("tracks meaningful navigation once under strict effects, with anonymous base-aware requests and harmless failures", async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		const api = new PikaApi("/pika", async (input, init) => {
			calls.push({ url: String(input), init });
			throw new Error("offline");
		}).forPublic();
		render(
			<StrictMode>
				<MemoryRouter initialEntries={["/public"]}>
					<Tracker api={api} />
				</MemoryRouter>
			</StrictMode>,
		);
		for (const p of paths) fireEvent.click(screen.getByRole("link", { name: p }));
		await waitFor(() => expect(calls).toHaveLength(6));
		expect([
			calls.map((c) => JSON.parse(String(c.init?.body))),
			calls.every((c) => c.url === "/pika/api/public/visitor-view" && c.init?.credentials === "omit" && c.init?.method === "POST"),
		]).toEqual([
			[
				{ page: "gallery" },
				{ page: "gallery", project: "pika" },
				{ page: "gallery", project: "other" },
				{ page: "session", sessionId: "a.b" },
				{ page: "gallery" },
				{ page: "session", sessionId: "a/b" },
			],
			true,
		]);
	});
	it("excludes the marked owner guest view", () => {
		const calls: string[] = [];
		const api = new PikaApi("/", async (input) => {
			calls.push(String(input));
			return new Response(null, { status: 204 });
		}).forPublic();
		render(
			<MemoryRouter initialEntries={["/public"]}>
				<Tracker api={api} guest />
			</MemoryRouter>,
		);
		fireEvent.click(screen.getByRole("link", { name: "/public?project=pika" }));
		expect(calls).toEqual([]);
	});
});

describe("visitor origins dashboard", () => {
	it("shows accurate totals, country and project breakdowns, and 30 UTC dates using the owner API", async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		const daily = Array.from({ length: 30 }, (_, i) => ({
			date: `2024-01-${String(i + 1).padStart(2, "0")}`,
			views: i === 29 ? 7 : 0,
			dailyVisitors: 0,
		}));
		renderWithApi(<VisitorOriginsSection />, async (input, init) => {
			calls.push({ url: String(input), init });
			return jsonResponse({ ...data, daily });
		});
		expect(await screen.findByText("United States")).toBeTruthy();
		fireEvent.click(screen.getByText(/Daily views ·/));
		const rows = within(screen.getAllByRole("table")[2]!).getAllByRole("row");
		expect([
			...["Unknown", "pika", /not unique people over 30 days/].map((t) => Boolean(screen.getByText(t))),
			screen.getByText("Total views").nextElementSibling?.textContent,
			screen.getByText("Sum of daily estimated visitors", { selector: "dt" }).nextElementSibling?.textContent,
			rows.length,
			Boolean(within(rows[30]!).getByText("2024-01-30")),
			Boolean(within(rows[30]!).getByText("7")),
			calls[0]?.url,
			calls[0]?.init?.credentials,
		]).toEqual([true, true, true, "9", "6", 31, true, true, "/api/v1/visitor-origins", "same-origin"]);
	});
	it("explains disabled analytics without showing results", async () => {
		renderOrigins({ ...data, mode: "off" });
		expect([
			Boolean(await screen.findByText(/Visitor analytics is off/)),
			Boolean(screen.getByText("PIKA_TRUST_PROXY=1")),
			Boolean(screen.getByText(/Remove the server option or environment variable/)),
			screen.queryByText("Total views"),
		]).toEqual([true, true, true, null]);
	});
	it("shows empty and error states", async () => {
		const result = renderOrigins({ ...data, views: 0, dailyVisitors: 0, countries: [], projects: [] });
		expect([Boolean(await screen.findByText("No views yet")), screen.getAllByText("No data yet.").length]).toEqual([true, 2]);
		result.unmount();
		renderOrigins({ error: "unavailable" }, 500);
		expect([Boolean(await screen.findByText("unavailable")), Boolean(screen.getByRole("button", { name: "Try again" }))]).toEqual([
			true,
			true,
		]);
	});
	it("mounts as the owner-only Visitors tab inside Statistics and stays hidden in public view", async () => {
		const source = createFakeServer({ password: "secret", authenticated: true });
		const ownerView = renderApp("/statistics?view=visitors", (input, init) =>
			String(input) === "/api/v1/visitor-origins" ? Promise.resolve(jsonResponse(data)) : source.fetch(input, init),
		);
		expect([
			Boolean(await screen.findByRole("button", { name: "Visitors" }, firstRender)),
			Boolean(await screen.findByText("United States")),
		]).toEqual([true, true]);
		ownerView.unmount();
		renderApp("/public/statistics", publicFetch(source));
		await waitFor(() => expect(screen.getByRole("heading", { name: "Statistics", level: 1 })).toBeTruthy(), firstRender);
		expect(screen.queryByRole("button", { name: "Visitors" })).toBeNull();
	});
});
