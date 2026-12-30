import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PikaApi } from "../src/lib/api";
import { parseSnippet } from "../src/lib/snippet";
import type { SearchHit, SessionMatches } from "../src/lib/types";
import { ENTRY_LIMIT, SEARCH_DEBOUNCE_MS, SESSION_LIMIT, SearchPage, Snippet } from "../src/pages/Search";
import { assistantMessage, entry, header, iso, summary, toolCall, toolResultMessage, turn, userMessage } from "./support/fixtures";
import { firstRender, mockLayout, renderApp, renderWithApi } from "./support/render";
import { createFakeServer, type FakeSession } from "./support/server";
import { manyTurns } from "./support/trajectory";
import { jsonResponse } from "./support/workspace";

const LocationSearch = () => <output data-location-search="">{useLocation().search}</output>;
const hit = (
	sessionId: string,
	seq: number,
	kind: SearchHit["kind"],
	snippet: string,
	sessionTitle = `Session ${sessionId}`,
): SearchHit => ({ sessionId, sessionTitle, seq, entryId: `e${seq}`, kind, snippet, at: iso(seq * 1000) });
const sessions = (): FakeSession[] => [
	{
		detail: summary("s1", { title: "Fix the base path" }),
		entries: [
			entry(0, header("s1")),
			entry(1, userMessage("Fix the base path")),
			entry(2, assistantMessage([toolCall("call_a", "bash", { command: "grep -rn base src" })])),
			entry(3, toolResultMessage("call_a", "bash", "src/api.ts: base = '/'")),
			entry(4, assistantMessage([{ type: "text", text: "The base path now ends without a slash." }], 5000)),
		],
		turns: [turn(0, 1, 4, { userText: "Fix the base path", modelCalls: 2, toolCalls: 1 })],
	},
	{
		detail: summary("s2", { title: "Rename the base div", device: "laptop", project: "site", cwd: "/home/me/site" }),
		entries: [entry(0, header("s2")), entry(1, userMessage("rename the base <div>"))],
		turns: [turn(0, 1, 1, { userText: "rename the base <div>" })],
	},
];
const HITS = [
	hit("s1", 4, "assistant", "The <mark>base</mark> path now ends without a slash.", "Fix the base path"),
	hit("s2", 1, "user", "rename the <mark>base</mark> &lt;div&gt;", "Rename the base div"),
	hit("s1", 3, "tool-result", "src/api.ts: <mark>base</mark> = &#39;/&#39;", "Fix the base path"),
];

const fakeServer = (list = sessions(), hits = HITS) => createFakeServer({ sessions: list, hits });
const renderWithLoc = (f: typeof fetch, path = "/search?q=base") =>
	renderWithApi(
		<>
			<SearchPage />
			<LocationSearch />
		</>,
		f,
		path,
	);
const groups = () => [...document.querySelectorAll<HTMLElement>("[data-result-group]")];
const groupIds = () => groups().map((g) => g.getAttribute("data-result-group"));
const searchCalls = (calls: string[]) => calls.filter((c) => c.includes("/search?"));
const waitMarks = (opts?: Parameters<typeof screen.findAllByText>[2]) => screen.findAllByText("base", { selector: "mark" }, opts);
const searchInput = (opts?: Parameters<typeof screen.findByRole>[2]) => screen.findByRole("searchbox", { name: "Search" }, opts);
const loadMoreBtn = () => screen.queryByRole("button", { name: "Load more" });
const waitLoc = (q: string) => waitFor(() => expect(document.querySelector("[data-location-search]")?.textContent).toBe(q));
const waitEntries = (n: number) => waitFor(() => expect(document.querySelectorAll("[data-result-entry]")).toHaveLength(n));
const waitGroups = (ids: string[]) => waitFor(() => expect(groupIds()).toEqual(ids));
const waitCall = (calls: string[], url: string) => waitFor(() => expect(calls).toContain(url));
const sleep = (ms = SEARCH_DEBOUNCE_MS * 2) => new Promise((r) => setTimeout(r, ms));
const sUrl = (q: string, { extra = "", group = "session", tail = "", limit = 20, pub = false } = {}) =>
	`/api/${pub ? "public" : "v1"}/search?q=${q}${extra}&group=${group}&prefix=true${tail}&limit=${limit}`;
const sortBtns = () => {
	const g = screen.getByRole("group", { name: "Sort" });
	return [within(g).getByRole("button", { name: "Newest" }), within(g).getByRole("button", { name: "Relevance" })] as const;
};
const expectSort = (newest: string, relevance: string) =>
	expect(sortBtns().map((b) => b.getAttribute("aria-pressed"))).toEqual([newest, relevance]);
const submitInput = (input: HTMLElement, value: string) => {
	fireEvent.change(input, { target: { value } });
	fireEvent.submit(input.closest("form")!);
};
async function pickFilter(button: RegExp, option: string) {
	fireEvent.click(screen.getByRole("button", { name: button }));
	fireEvent.click(await screen.findByRole("menuitemradio", { name: option }));
}
async function openSearch(path = "/search?q=base", list = sessions(), hits = HITS) {
	const server = fakeServer(list, hits);
	renderApp(path, server.fetch);
	await waitMarks(firstRender);
	return server;
}
function interceptSearch(base: ReturnType<typeof fakeServer>, onSearch: (params: URLSearchParams) => Response | undefined) {
	const calls: string[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = String(input);
		calls.push(url);
		return (
			(url.startsWith("/api/v1/search?") ? onSearch(new URL(url, "http://localhost").searchParams) : undefined) ?? base.fetch(input, init)
		);
	};
	return { fetch: fetchImpl, calls };
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("search snippets", () => {
	it.each([
		[
			"parses marks and entities into text segments",
			"a &lt;b&gt; &amp; <mark>c&#39;s</mark> d",
			[
				{ text: "a <b> & ", mark: false },
				{ text: "c's", mark: true },
				{ text: " d", mark: false },
			],
			false,
		],
		[
			"never turns snippet markup other than <mark> into elements",
			'<img src=x onerror="alert(1)"><mark>hit</mark> &lt;script&gt;alert(2)&lt;/script&gt;<b>bold</b>',
			[
				{ text: '<img src=x onerror="alert(1)">', mark: false },
				{ text: "hit", mark: true },
				{ text: " <script>alert(2)</script><b>bold</b>", mark: false },
			],
			true,
		],
	])("%s", (_name, snippet, segments, checkDom) => {
		expect(parseSnippet(snippet)).toEqual(segments);
		if (!checkDom) return;
		const { container } = render(<Snippet text={snippet} />);
		expect(container.querySelector("img, script, b")).toBeNull();
		expect(container.querySelectorAll("mark")).toHaveLength(1);
		expect(container.textContent).toBe('<img src=x onerror="alert(1)">hit <script>alert(2)</script><b>bold</b>');
	});
});

describe("search page", () => {
	it("shows results grouped by session with kind icons and safe snippets", async () => {
		await openSearch();
		const [g0, g1] = groups();
		expect(groupIds()).toEqual(["s1", "s2"]);
		expect(within(g0).getByText("Fix the base path", { selector: "span" })).toBeTruthy();
		expect(within(g0).getByText("Tool result")).toBeTruthy();
		expect([...g0.querySelectorAll("[data-hit]")].map((n) => [n.getAttribute("data-kind"), n.getAttribute("href")])).toEqual([
			["assistant", "/s/s1?seq=4"],
			["tool-result", "/s/s1?seq=3"],
		]);
		const s2 = g1.querySelector("[data-snippet]")!;
		expect(s2.textContent).toBe("rename the base <div>");
		expect(s2.querySelector("div")).toBeNull();
	});
	it("shows each session's match count, keeps a trailing space, and says when sessions were left out", async () => {
		const many = Array.from({ length: SESSION_LIMIT + 1 }, (_, i) => hit(`m${i}`, 1, "user", `<mark>base</mark> ${i}`));
		const server = await openSearch("/search?q=base+", sessions(), [...HITS, ...many]);
		expect(server.calls).toContain(sUrl("base+"));
		expect(groups()).toHaveLength(SESSION_LIMIT);
		expect(
			groups()
				.slice(0, 2)
				.map((g) => g.querySelector("[data-matches]")?.textContent),
		).toEqual(["2 matches", "1 match"]);
		expect(screen.getByText(/Showing the 20 most recent sessions/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "More results" })).toBeNull();
	});
	it("labels the device filter by name and searches by id", async () => {
		const list = sessions();
		list[1].detail = { ...list[1].detail, device: "4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a", deviceName: "Studio Mac" };
		const server = await openSearch("/search?q=base", list);
		fireEvent.click(screen.getByRole("button", { name: /^Device/ }));
		expect((await screen.findAllByRole("menuitemradio")).map((o) => o.textContent)).toEqual(["✓Any device", "mini", "Studio Mac"]);
		fireEvent.click(screen.getByRole("menuitemradio", { name: "Studio Mac" }));
		expect(await screen.findByRole("button", { name: "Device: Studio Mac" })).toBeTruthy();
		await waitCall(server.calls, sUrl("base", { extra: "&device=4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a" }));
		await waitGroups(["s2"]);
	});
	it("debounces typing into the query and focuses the input with /", async () => {
		const server = fakeServer();
		renderApp("/search", server.fetch);
		const input = await searchInput(firstRender);
		fireEvent.change(input, { target: { value: "sla" } });
		fireEvent.change(input, { target: { value: "slash" } });
		expect(searchCalls(server.calls)).toHaveLength(0);
		await waitFor(() => expect(searchCalls(server.calls)).toEqual([sUrl("slash")]));
		expect(await screen.findByText("slash.", { exact: false, selector: "[data-snippet] span" })).toBeTruthy();
		input.blur();
		expect(document.activeElement).not.toBe(input);
		fireEvent.keyDown(window, { key: "/" });
		expect(document.activeElement).toBe(input);
	});
	it("focuses the input with / after opening search from the band, keeping the filters", async () => {
		const server = fakeServer();
		renderApp("/", server.fetch);
		await screen.findByText("Fix the base path", {}, firstRender);
		fireEvent.click(screen.getByRole("link", { name: "Search" }));
		const input = await searchInput();
		fireEvent.change(input, { target: { value: "base" } });
		await waitCall(server.calls, sUrl("base"));
		await pickFilter(/Device/, "laptop");
		await waitCall(server.calls, sUrl("base", { extra: "&device=laptop" }));
		const before = searchCalls(server.calls).length;
		input.blur();
		fireEvent.keyDown(window, { key: "/" });
		expect(document.activeElement).toBe(input);
		await sleep();
		expect(searchCalls(server.calls)).toHaveLength(before);
		expect(screen.getByRole("button", { name: /Device/ }).textContent).toContain("laptop");
		expect(input).toHaveProperty("value", "base");
		fireEvent.click(screen.getByRole("link", { name: "Search" }));
		await waitFor(() => expect(input).toHaveProperty("value", ""));
		await sleep();
		expect(searchCalls(server.calls)).toHaveLength(before);
		expect(await screen.findByText("Search every session")).toBeTruthy();
	});
	it("filters by device and project", async () => {
		const server = await openSearch();
		await pickFilter(/Device/, "laptop");
		await waitCall(server.calls, sUrl("base", { extra: "&device=laptop" }));
		await waitGroups(["s2"]);
		await pickFilter(/Project/, "pika");
		await waitCall(server.calls, sUrl("base", { extra: "&device=laptop&project=pika" }));
		expect(await screen.findByText("No results")).toBeTruthy();
	});
	it.each([
		["at its record: selects, highlights, and inspects the tool call", false],
		["at its entry in the transcript: expands the turn and highlights the entry", true],
	])("opens a result %s", async (_label, transcript) => {
		if (transcript) localStorage.setItem("pika-session-view", "transcript");
		await openSearch();
		fireEvent.click(document.querySelector<HTMLElement>("[data-hit='3']")!);
		expect(await screen.findByRole("heading", { name: "Fix the base path" }, firstRender)).toBeTruthy();
		if (transcript) {
			await waitFor(() => expect(document.querySelector("[data-entry-seq='2'][data-highlighted]")).toBeTruthy(), firstRender);
			expect(screen.getByRole("button", { name: /2 model calls/ }).getAttribute("aria-expanded")).toBe("true");
		} else {
			await waitFor(
				() => expect(document.querySelector("[data-ledger-row][data-seq='2'][data-kind='shell'][data-highlighted]")).toBeTruthy(),
				firstRender,
			);
			const row = document.querySelector<HTMLElement>("[data-ledger-row][data-highlighted]")!;
			expect(row.getAttribute("aria-selected")).toBe("true");
			// What was found is blue; amber waits for somebody.
			expect(row.className).toContain("bg-blue-soft");
			expect(row.textContent).toContain("grep -rn base src");
			expect(document.querySelector("[data-inspector]")?.textContent).toContain("grep -rn base src");
		}
		expect(document.querySelectorAll("[data-highlighted]")).toHaveLength(1);
	});
	it("loads more turns to reach a deep-linked entry", async () => {
		restore();
		restore = mockLayout({ viewport: 800, rowHeight: 80 });
		const server = createFakeServer({ sessions: [manyTurns("long", 150)] });
		const target = 1 + 120 * 2 + 1;
		renderApp(`/s/long?view=transcript&seq=${target}`, server.fetch);
		await waitFor(() => expect(document.querySelector(`[data-entry-seq='${target}'][data-highlighted]`)).toBeTruthy(), firstRender);
		expect(server.calls).toEqual(
			expect.arrayContaining([
				"/api/v1/sessions/long/turns?cursor=100&limit=100",
				`/api/v1/sessions/long/entries?from=${target - 1}&to=${target}&limit=200`,
			]),
		);
		expect(screen.getByText("Answer 120")).toBeTruthy();
		expect(screen.queryByText("Question 0")).toBeNull();
	});
	it("syncs sort with URL search params and requests sort=relevance when selected", async () => {
		const server = fakeServer();
		renderWithLoc(server.fetch);
		await waitMarks();
		const [newest, relevance] = sortBtns();
		expectSort("true", "false");
		expect(server.calls).toContain(sUrl("base"));
		fireEvent.click(relevance);
		await waitLoc("?q=base&sort=relevance");
		expectSort("false", "true");
		await waitCall(server.calls, sUrl("base", { tail: "&sort=relevance" }));
		fireEvent.click(newest);
		await waitLoc("?q=base");
		expectSort("true", "false");
	});
	it("initializes sort=relevance from the URL and requests relevance immediately", async () => {
		const server = await openSearch("/search?q=base&sort=relevance");
		expectSort("false", "true");
		expect(searchCalls(server.calls)).toEqual([sUrl("base", { tail: "&sort=relevance" })]);
	});
	it("loads more session results using nextCursor and hides the button when exhausted", async () => {
		const s1: SessionMatches = { sessionId: "s1", sessionTitle: "Fix the base path", matches: 2, hits: [HITS[0], HITS[2]] };
		const s2: SessionMatches = { sessionId: "s2", sessionTitle: "Rename the base div", matches: 1, hits: [HITS[1]] };
		const { fetch: fetchImpl, calls } = interceptSearch(fakeServer(), (p) =>
			p.get("group") !== "session"
				? undefined
				: !p.get("cursor")
					? jsonResponse({ items: [s1], nextCursor: "c-page-2" })
					: p.get("cursor") === "c-page-2"
						? jsonResponse({ items: [s1, s2], nextCursor: null })
						: undefined,
		);
		renderApp("/search?q=base", fetchImpl);
		await waitMarks(firstRender);
		expect(groupIds()).toEqual(["s1"]);
		fireEvent.click(loadMoreBtn()!);
		await waitGroups(["s1", "s2"]);
		expect(calls).toEqual(expect.arrayContaining([sUrl("base"), sUrl("base", { tail: "&cursor=c-page-2" })]));
		expect(loadMoreBtn()).toBeNull();
	});
	it("paginates flat entry results with nextCursor and works cleanly with sort=relevance", async () => {
		const manyHits = Array.from({ length: ENTRY_LIMIT + 3 }, (_, i) =>
			hit(`e${i}`, i + 1, "user", `Entry <mark>base</mark> #${i}`, `Session e${i}`),
		);
		const { fetch: fetchImpl, calls } = interceptSearch(fakeServer(sessions(), manyHits), (p) =>
			p.get("sort") !== "relevance"
				? undefined
				: p.get("cursor")
					? jsonResponse({ error: "sort=relevance returns one page" }, 400)
					: jsonResponse({ items: manyHits.slice(0, Number(p.get("limit") ?? ENTRY_LIMIT)), nextCursor: null }),
		);
		renderWithLoc(fetchImpl);
		await waitMarks();
		const groupControl = screen.getByRole("group", { name: "Group" });
		fireEvent.click(within(groupControl).getByRole("button", { name: "Matches" }));
		await waitLoc("?q=base&group=entry");
		await waitEntries(ENTRY_LIMIT);
		expect(calls).toContain(sUrl("base", { group: "entry", limit: 50 }));
		const firstEntry = document.querySelector<HTMLElement>("[data-result-entry]")!;
		expect(firstEntry.getAttribute("href")).toBe("/s/e0?seq=1");
		expect(within(firstEntry).getByText("Session e0")).toBeTruthy();
		fireEvent.click(loadMoreBtn()!);
		await waitEntries(ENTRY_LIMIT + 3);
		expect(calls).toContain(sUrl("base", { group: "entry", tail: "&cursor=50", limit: 50 }));
		expect(loadMoreBtn()).toBeNull();
		fireEvent.click(sortBtns()[1]);
		await waitLoc("?q=base&group=entry&sort=relevance");
		await waitCall(calls, sUrl("base", { group: "entry", tail: "&sort=relevance", limit: 50 }));
		await waitEntries(ENTRY_LIMIT);
		expect(loadMoreBtn()).toBeNull();
		expect(screen.getByText(/Showing the 50 most relevant matches/)).toBeTruthy();
		fireEvent.click(within(groupControl).getByRole("button", { name: "Sessions" }));
		await waitLoc("?q=base&sort=relevance");
	});
	it("builds searchSessions and searchEntries URLs omitting undefined sort and cursor", async () => {
		const calls: string[] = [];
		const api = new PikaApi("/", (async (input) => {
			calls.push(String(input));
			return jsonResponse({ items: [], nextCursor: null });
		}) as typeof fetch);
		await Promise.all([
			api.searchSessions({ q: "foo", limit: 20 }),
			api.searchSessions({ q: "foo", sort: "relevance", cursor: "c1", limit: 20 }),
			api.searchEntries({ q: "foo", device: "mini", limit: 50 }),
			api.searchEntries({ q: "foo", project: "pika", sort: "relevance", cursor: "50", limit: 50 }),
		]);
		expect(calls).toEqual([
			sUrl("foo"),
			sUrl("foo", { tail: "&sort=relevance&cursor=c1" }),
			sUrl("foo", { extra: "&device=mini", group: "entry", limit: 50 }),
			sUrl("foo", { extra: "&project=pika", group: "entry", tail: "&sort=relevance&cursor=50", limit: 50 }),
		]);
	});
});

describe("band search", () => {
	const field = (name = "Search every session", opts?: Parameters<typeof screen.findByRole>[2]) =>
		screen.findByRole("searchbox", { name }, opts);
	it("opens the search page with what was typed, where its tab then stands in for the field", async () => {
		const server = fakeServer();
		renderApp("/", server.fetch);
		await screen.findByText("Fix the base path", {}, firstRender);
		const input = await field();
		expect(input.closest("[role='search']")?.getAttribute("aria-label")).toBe("Search every session");
		submitInput(input, "base");
		expect(await searchInput()).toHaveProperty("value", "base");
		await waitCall(server.calls, sUrl("base"));
		expect(document.querySelector("[data-band-search]")).toBeNull();
		const nav = screen.getByRole("navigation", { name: "Main" });
		expect(within(nav).getByRole("link", { name: "Search" }).getAttribute("aria-current")).toBe("page");
		expect(
			within(nav)
				.getAllByRole("link")
				.map((l) => l.getAttribute("href"))
				.at(-1),
		).toBe("/search");
		expect(within(nav).getByRole("button", { name: "More" })).toBeTruthy();
	});
	it("opens the search page itself for an empty query", async () => {
		renderApp("/", fakeServer().fetch);
		submitInput(await field("Search every session", firstRender), "   ");
		expect(await screen.findByText("Search every session")).toBeTruthy();
		expect(await searchInput()).toHaveProperty("value", "");
	});
	it("is focused by / where it shows, and Escape clears and leaves it", async () => {
		renderApp("/", fakeServer().fetch);
		await screen.findByText("Fix the base path", {}, firstRender);
		const input = await field();
		vi.spyOn(input, "getClientRects").mockReturnValue([new DOMRect(0, 0, 300, 32)] as unknown as DOMRectList);
		fireEvent.keyDown(window, { key: "/" });
		expect(document.activeElement).toBe(input);
		expect(screen.getByText("Fix the base path")).toBeTruthy();
		fireEvent.change(input, { target: { value: "base" } });
		fireEvent.keyDown(input, { key: "Escape" });
		expect(input).toHaveProperty("value", "");
		expect(document.activeElement).not.toBe(input);
	});
});

describe("public search", () => {
	function publicServer() {
		const [source, calls] = [fakeServer(), [] as string[]];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			calls.push(url);
			if (url.startsWith("/api/public/")) return source.fetch(url.replace("/api/public/", "/api/v1/"), init);
			return url === "/api/health" ? source.fetch(input, init) : jsonResponse({ error: "unauthorized" }, 401);
		};
		return { fetch: fetchImpl, calls };
	}
	it("searches published trajectories anonymously and keeps their links public", async () => {
		const server = publicServer();
		renderApp("/public/search?q=base", server.fetch);
		await waitMarks(firstRender);
		const [g0] = groups();
		expect(groupIds()).toEqual(["s1", "s2"]);
		expect(within(g0).getAllByRole("link")[0].getAttribute("href")).toBe("/public/s/s1");
		expect([...g0.querySelectorAll("[data-hit]")].map((n) => n.getAttribute("href"))).toEqual(["/public/s/s1?seq=4", "/public/s/s1?seq=3"]);
		expect(server.calls).toContain(sUrl("base", { pub: true }));
		expect(server.calls.some((c) => c.startsWith("/api/v1/"))).toBe(false);
		expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
	});
	it("is in the public band, with its shortcut, and says what it searches", async () => {
		renderApp("/public", publicServer().fetch);
		expect(
			within(await screen.findByRole("navigation", { name: "Public" }, firstRender))
				.getByRole("link", { name: /Search/ })
				.getAttribute("href"),
		).toBe("/public/search");
		await screen.findByRole("heading", { name: "Published trajectories" }, firstRender);
		fireEvent.keyDown(window, { key: "/" });
		expect(await screen.findByText("Search published trajectories")).toBeTruthy();
		expect(screen.getByRole("searchbox", { name: "Search" })).toBeTruthy();
	});
	it("searches published trajectories from the public band", async () => {
		const server = publicServer();
		renderApp("/public", server.fetch);
		submitInput(await screen.findByRole("searchbox", { name: "Search published trajectories" }, firstRender), "base");
		await waitMarks();
		expect(server.calls).toContain(sUrl("base", { pub: true }));
		expect(
			within(screen.getByRole("navigation", { name: "Public" }))
				.getByRole("link", { name: "Search" })
				.getAttribute("aria-current"),
		).toBe("page");
	});
	it("is where the owner's guest view of search goes, with the query", async () => {
		renderApp("/search?q=base", fakeServer().fetch);
		expect((await screen.findByRole("link", { name: "View as guest" }, firstRender)).getAttribute("href")).toBe("/public/search?q=base");
	});
});
