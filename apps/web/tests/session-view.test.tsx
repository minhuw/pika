import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENTRY_PAGE_SIZE, nextEntryPageFrom } from "../src/session/TurnList";
import { buildTimeline } from "../src/session/timeline";
import { RecallTool, recallSummary } from "../src/session/tools/extensions";
import { repositoryLink } from "../src/trace/Header";
import {
	assistantMessage,
	customMessage,
	entry,
	header,
	iso,
	summary,
	toolCall,
	toolResultMessage,
	turn,
	userMessage,
} from "./support/fixtures";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer, type FakeSession } from "./support/server";
import { jsonResponse } from "./support/workspace";

function sessionFixture(): FakeSession {
	const entries = [
		entry(0, header("s1")),
		entry(1, { type: "model_change", id: "m0", parentId: null, timestamp: iso(500), provider: "anthropic", modelId: "claude-sonnet-4-5" }),
		entry(2, userMessage("Fix the **failing** test in `api.ts`")),
		entry(
			3,
			assistantMessage([
				{ type: "thinking", thinking: "The test probably fails because of the base path." },
				{ type: "text", text: "Let me run the tests first." },
				toolCall("call_a", "bash", { command: "npm test" }),
			]),
		),
		entry(4, toolResultMessage("call_a", "bash", "1 failed\n\nCommand exited with code 1", { isError: true })),
		entry(5, { type: "custom", id: "c1", parentId: null, timestamp: iso(3500), customType: "pika-state", data: { n: 1 } }),
		entry(6, assistantMessage([toolCall("call_b", "read", { path: "src/api.ts" })], 4000)),
		entry(7, toolResultMessage("call_b", "read", "export const base = '/';", { at: 4500 })),
		entry(8, {
			type: "compaction",
			id: "k1",
			parentId: null,
			timestamp: iso(4800),
			summary: "Earlier the user asked about base paths.",
			firstKeptEntryId: "x",
			tokensBefore: 50000,
		}),
		entry(9, assistantMessage([{ type: "text", text: "Fixed: the base path now ends without a slash." }], 5000)),
	];
	return {
		detail: summary("s1", {
			title: "Fix the failing test",
			parentSessionId: "parent-1",
			link: { kind: "subagent", agentType: "worker", description: "Fix tests" },
			children: [{ ...summary("child-9", { parentSessionId: "s1" }), parentToolCallId: "call_x" }],
			childCount: 1,
		}),
		entries,
		turns: [
			turn(0, 2, 9, {
				userText: "Fix the **failing** test in `api.ts`",
				modelCalls: 3,
				toolCalls: 2,
				toolErrors: 1,
				durationMs: 134_000,
				cost: 0.31,
				finalText: "Fixed: the base path now ends without a slash.",
			}),
		],
	};
}

const head = (i: number) => document.querySelector<HTMLElement>(`[data-turn="${i}"]`)!;
const turnLabel = (i: number) => head(i).querySelector<HTMLElement>("[data-turn-start]")!;
const chipsEl = () => document.querySelector<HTMLElement>("[data-session-chips]")!;
const renderSession = (path = "/s/s1", list = [sessionFixture()]) => {
	const server = createFakeServer({ sessions: list });
	return { server, view: renderApp(path, server.fetch) };
};
const expectContains = (el: Element, ...parts: string[]) => parts.forEach((p) => expect(el.textContent).toContain(p));

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("session view", () => {
	it("labels turns started by a relay message or another extension instead of calling them prompts", async () => {
		const relayText = "[relay] Message from Planner on mini: please rebase onto main.";
		renderSession("/s/s1?view=transcript", [
			{
				detail: summary("s1", { title: "Mixed turns" }),
				entries: [
					entry(0, header("s1")),
					entry(1, userMessage("Fix the parser")),
					entry(2, customMessage("relay-message", relayText, 2000)),
					entry(3, customMessage("herder:prompt", "/herder: run started", 3000)),
				],
				turns: [
					turn(0, 1, 1, { userText: "Fix the parser" }),
					turn(1, 2, 2, { userText: relayText, customType: "relay-message" }),
					turn(2, 3, 3, { userText: "/herder: run started", customType: "herder:prompt" }),
				],
			},
		]);
		await screen.findByRole("heading", { name: "Mixed turns" }, firstRender);
		await waitFor(() => expect(head(2)).toBeTruthy());
		expect([0, 1, 2].map((i) => [turnLabel(i).textContent, turnLabel(i).dataset.turnStart])).toEqual([
			["Prompt 1", "prompt"],
			["Relay message", "relay-message"],
			["Extension message", "herder:prompt"],
		]);
		expect(turnLabel(2).getAttribute("title")).toBe("herder:prompt");
		expect(within(head(1)).getByText(relayText)).toBeTruthy();
		expect([0, 1, 2].map((i) => head(i).querySelector("[data-bullet] [data-glyph]")?.getAttribute("data-glyph"))).toEqual([
			"prompt",
			"relay",
			"extension",
		]);
	});
	it("shows the title, chips, and key numbers instead of a property table", async () => {
		renderSession();
		const heading = await screen.findByRole("heading", { name: "Fix the failing test", level: 1 }, firstRender);
		expect([heading.getAttribute("title"), heading.classList.contains("line-clamp-2"), document.querySelector("dl dt")]).toEqual([
			"Fix the failing test",
			true,
			null,
		]);
		const chips = chipsEl();
		expectContains(chips, "mini", "pika", "10m", "claude-sonnet-4-5");
		expect([
			chips.querySelector("[data-cwd]")?.getAttribute("title"),
			chips.querySelector("[data-model-mark]")?.getAttribute("data-model-mark"),
			within(chips)
				.getByRole("link", { name: /Parent session/ })
				.getAttribute("href"),
		]).toEqual(["/home/me/code/pika", "claude", "/s/parent-1"]);
		const kpi = (name: string) => document.querySelector<HTMLElement>(`[data-kpi="${name}"] [data-kpi-value]`)?.textContent;
		await waitFor(() => expect(kpi("turns")).toBe("1"));
		expect(["llm", "tools", "tokens", "cost", "subagents", "context"].map(kpi)).toEqual(["3", "2", "96.4k", "$0.31", "1", "9.2k"]);
		expect(document.querySelector("[data-kpi='tools'] [data-kpi-errors]")?.textContent).toBe("1 error");
		fireEvent.click(screen.getByRole("button", { name: "Session actions" }));
		expect((await screen.findByRole("menuitem", { name: "Export JSONL" })).getAttribute("href")).toBe("/api/v1/sessions/s1/export");
	});
	it("shows a prompt card with its work strip and final answer in the transcript", async () => {
		renderSession("/s/s1?view=transcript");
		expect(await screen.findByText("failing", { selector: "strong" }, firstRender)).toBeTruthy();
		const strip = document.querySelector<HTMLElement>("[data-work-strip='0']")!;
		expect(strip.textContent).toContain("3 model calls · 2 tools · 2m 14s · $0.31");
		expect(within(strip).getByText("1 error")).toBeTruthy();
		expect(screen.getByText("Fixed: the base path now ends without a slash.", { selector: "[data-final-answer] p" })).toBeTruthy();
	});
	it("shows the device's name, else its id", async () => {
		for (const [device, deviceName, expected] of [
			["4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a", "Studio Mac", "Studio Mac"],
			["mini", undefined, "mini"],
		] as const) {
			const f = sessionFixture();
			f.detail = { ...f.detail, device, deviceName };
			const { view } = renderSession("/s/s1", [f]);
			await screen.findByRole("heading", { name: "Fix the failing test" }, firstRender);
			expect(document.querySelector<HTMLElement>("[data-device-chip]")!.textContent).toBe(expected);
			view.unmount();
		}
	});
	it("links to the session's repository, with GitHub's mark on GitHub", async () => {
		const openRepo = (repository: string | undefined) => {
			const s = sessionFixture();
			s.detail = { ...s.detail, repository };
			return renderSession("/s/s1", [s]).view;
		};
		const repoEl = () => chipsEl().querySelector<HTMLAnchorElement>("[data-repository]");
		const gh = openRepo("https://github.com/minhuw/pi-extensions");
		const link = await screen.findByRole("link", { name: "Open minhuw/pi-extensions on GitHub" }, firstRender);
		expect(link).toBe(repoEl());
		expect([
			link.getAttribute("href"),
			link.getAttribute("target"),
			link.getAttribute("rel"),
			link.getAttribute("title"),
			link.textContent,
			link.querySelector("svg")?.getAttribute("data-icon"),
			chipsEl().querySelector("[data-cwd]"),
		]).toEqual([
			"https://github.com/minhuw/pi-extensions",
			"_blank",
			"noopener noreferrer",
			"https://github.com/minhuw/pi-extensions",
			"minhuw/pi-extensions",
			"github",
			null,
		]);
		gh.unmount();
		const other = openRepo("https://gitlab.example.com/team/proj");
		const generic = await screen.findByRole("link", { name: "Open the repository gitlab.example.com/team/proj" }, firstRender);
		expect([generic.textContent, generic.querySelector("svg")?.getAttribute("data-icon")]).toEqual([
			"gitlab.example.com/team/proj",
			"external",
		]);
		other.unmount();
		for (const repository of [undefined, "javascript:alert(1)", "not a url"]) {
			const view = openRepo(repository);
			await screen.findByRole("heading", { name: "Fix the failing test" }, firstRender);
			expect([repoEl(), chipsEl().querySelector("[data-cwd]")?.getAttribute("title")]).toEqual([null, "/home/me/code/pika"]);
			view.unmount();
		}
	});
	it("labels repository links by their path on GitHub and by host and path elsewhere", () => {
		expect(repositoryLink("https://www.github.com/a/b/")).toEqual({ href: "https://www.github.com/a/b/", label: "a/b", github: true });
		expect(repositoryLink("http://10.0.0.2:3000/team/proj")).toEqual({
			href: "http://10.0.0.2:3000/team/proj",
			label: "10.0.0.2:3000/team/proj",
			github: false,
		});
		expect([
			repositoryLink("https://github.com")?.label,
			repositoryLink("https://git.example.com/caf%C3%A9")?.label,
			repositoryLink("https://github.com.evil.example/a/b")?.github,
		]).toEqual(["github.com", "git.example.com/café", false]);
		for (const value of [undefined, "", "ftp://github.com/a/b", "data:text/html,hi", "//github.com/a/b"])
			expect(repositoryLink(value)).toBeUndefined();
	});
	it("expands a turn into a timeline loaded from that turn's entries", async () => {
		const { server } = renderSession("/s/s1?view=transcript");
		const strip = await screen.findByRole("button", { name: /3 model calls/ }, firstRender);
		expect([strip.getAttribute("aria-expanded"), server.calls.some((c) => c.includes("/entries"))]).toEqual(["false", false]);
		fireEvent.click(strip);
		await screen.findByText("Let me run the tests first.");
		expect(server.calls).toContain("/api/v1/sessions/s1/entries?from=2&to=9&limit=200");
		expect(document.querySelector('[data-entry-seq="2"]')).toBeNull();
		const thinking = screen.getByRole("button", { name: /Thinking/ });
		expect([thinking.getAttribute("aria-expanded"), screen.queryByText(/fails because of the base path/)]).toEqual(["false", null]);
		fireEvent.click(thinking);
		expect(screen.getByText(/fails because of the base path/)).toBeTruthy();
		const hasCode = (el: HTMLElement, text: string) => [...el.querySelectorAll("code")].some((c) => c.textContent?.includes(text));
		const bash = document.querySelector<HTMLElement>('[data-tool="bash"]')!;
		expect(within(bash).getByText("BASH")).toBeTruthy();
		expect(hasCode(bash, "npm test")).toBe(true);
		expect(within(bash).getByRole("alert").textContent).toContain("Exited with code 1");
		const read = document.querySelector<HTMLElement>('[data-tool="read"]')!;
		const row = within(read).getByRole("button", { expanded: false });
		expectContains(row, "READ", "src/api.ts");
		expect(hasCode(read, "export const base = '/';")).toBe(false);
		fireEvent.click(row);
		expect([hasCode(read, "export const base = '/';"), document.querySelectorAll('[data-entry-seq="4"]').length]).toEqual([true, 0]);
		expect(screen.getByText("Context compacted")).toBeTruthy();
		expect(screen.getByText("50k tokens summarized")).toBeTruthy();
		expect(screen.queryByText(/pika-state/)).toBeNull();
		fireEvent.click(screen.getByLabelText(/Show hidden entries/));
		expect(await screen.findByText(/custom · pika-state/)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: /3 model calls/ }));
		await waitFor(() => expect(screen.queryByText("Let me run the tests first.")).toBeNull());
	});
	it("moves between prompt cards with j and k", async () => {
		const f = sessionFixture();
		f.turns = [f.turns[0], turn(1, 10, 10), turn(2, 11, 11)];
		renderSession("/s/s1?view=transcript", [f]);
		await screen.findByText("Prompt number 3", {}, firstRender);
		for (const [key, expected] of [
			["j", "0"],
			["j", "1"],
			["k", "0"],
		]) {
			fireEvent.keyDown(window, { key });
			await waitFor(() => expect(document.querySelector("[data-turn][data-active]")?.getAttribute("data-turn")).toBe(expected));
		}
	});
	it.each([
		[
			"shows a 404 page for an unknown session",
			"/s/nope",
			() => createFakeServer({ sessions: [] }).fetch,
			"This session doesn’t exist",
			firstRender,
		],
		[
			"shows an error callout when the session fails to load",
			"/s/s1",
			() => (async () => jsonResponse({ error: "database is locked" }, 500)) as typeof fetch,
			"database is locked",
			{ timeout: 4000 },
		],
		["renders unknown routes as 404", "/nowhere", () => createFakeServer({}).fetch, "This page doesn’t exist", undefined],
	])("%s", async (_label, path, getFetch, text, opts) => {
		renderApp(path, getFetch());
		expect(await screen.findByText(text, {}, opts)).toBeTruthy();
	});
});

describe("buildTimeline", () => {
	it("pairs results with calls, skips the prompt, and marks hidden entries", () => {
		const items = buildTimeline(sessionFixture().entries, 2);
		expect(items.map((i) => `${i.kind}${i.hidden ? "(hidden)" : ""}`)).toEqual([
			"note",
			"model-call",
			"thinking",
			"text",
			"tool",
			"raw(hidden)",
			"model-call",
			"tool",
			"compaction",
			"model-call",
			"text",
		]);
		const bash = items.find((i) => i.kind === "tool");
		expect(bash?.kind === "tool" && bash.result?.isError).toBe(true);
	});
	it("skips a displayed extension message that is the turn's prompt", () => {
		const prompt = {
			type: "custom_message",
			id: "c1",
			parentId: null,
			timestamp: iso(1000),
			customType: "herder:prompt",
			content: "/herder: run started",
			display: true,
		};
		expect(
			buildTimeline([entry(1, prompt), entry(2, { ...prompt, id: "c2", content: "follow-up" })], 1).map((i) => `${i.kind}:${i.seq}`),
		).toEqual(["custom-message:2"]);
	});
});

describe("RFC-009 Step 4A.5 TurnList pagination, truncated trace notice, & recall_read fromSeq card", () => {
	it("computes nextEntryPageFrom across sparse, budget-truncated, empty-truncated, and boundary cases", () => {
		const e = (seq: number) => entry(seq, userMessage(`m${seq}`));
		// Sparse trailing turn (< ENTRY_PAGE_SIZE, not truncated) -> undefined (zero spurious fetch).
		expect(nextEntryPageFrom({ items: [e(10), e(15)] }, 10, 50)).toBeUndefined();
		// Budget-truncated page with < ENTRY_PAGE_SIZE items -> advances via nextFrom.
		expect(nextEntryPageFrom({ items: [e(10), e(11)], truncatedByBudget: true, nextFrom: 12 }, 10, 50)).toBe(12);
		// Budget-truncated page without explicit nextFrom -> falls back to last.seq + 1.
		expect(nextEntryPageFrom({ items: [e(10), e(11)], truncatedByBudget: true }, 10, 50)).toBe(12);
		// Defensive empty truncated page without advancing nextFrom -> undefined (no spinner / duplicate key).
		expect(nextEntryPageFrom({ items: [], truncatedByBudget: true }, 10, 50)).toBeUndefined();
		expect(nextEntryPageFrom({ items: [], truncatedByBudget: true, nextFrom: 10 }, 10, 50)).toBeUndefined();
		// Defensive empty truncated page with advancing nextFrom <= endSeq -> advances cleanly.
		expect(nextEntryPageFrom({ items: [], truncatedByBudget: true, nextFrom: 25 }, 10, 50)).toBe(25);
		// Boundary entry: last.seq === endSeq (even if truncatedByBudget or full page) -> undefined (no bogus Load more).
		expect(nextEntryPageFrom({ items: [e(49), e(50)], truncatedByBudget: true, nextFrom: 51 }, 49, 50)).toBeUndefined();
		const fullPage = Array.from({ length: ENTRY_PAGE_SIZE }, (_, i) => e(i));
		expect(nextEntryPageFrom({ items: fullPage }, 0, ENTRY_PAGE_SIZE - 1)).toBeUndefined();
		expect(nextEntryPageFrom({ items: fullPage }, 0, ENTRY_PAGE_SIZE + 5)).toBe(ENTRY_PAGE_SIZE);
	});

	it("paginates budget-truncated turn entries in TurnList and handles empty-truncated without infinite spinner", async () => {
		const f = sessionFixture();
		const baseServer = createFakeServer({ sessions: [f] });
		const entryCalls: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = new URL(String(input), "http://localhost");
			if (url.pathname.endsWith("/entries")) {
				entryCalls.push(`${url.pathname}${url.search}`);
				const from = Number(url.searchParams.get("from"));
				if (from === 2) {
					return jsonResponse({ items: f.entries.slice(2, 4), nextFrom: 4, truncatedByBudget: true });
				}
				return jsonResponse({ items: f.entries.slice(4, 10) });
			}
			return baseServer.fetch(input, init);
		};
		renderApp("/s/s1?view=transcript", fetchImpl);
		fireEvent.click(await screen.findByRole("button", { name: /3 model calls/ }, firstRender));
		await screen.findByText("Let me run the tests first.");
		// Truncated page 1 auto-advances via nextFrom=4 even though only 2 items were returned, loading page 2.
		await screen.findByText("Context compacted");
		expect(entryCalls).toEqual(["/api/v1/sessions/s1/entries?from=2&to=9&limit=200", "/api/v1/sessions/s1/entries?from=4&to=9&limit=200"]);
		expect(screen.queryByLabelText("Loading entries")).toBeNull();
	});

	it("does not spin indefinitely on a defensive empty truncated entry page", async () => {
		const f = sessionFixture();
		const baseServer = createFakeServer({ sessions: [f] });
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = new URL(String(input), "http://localhost");
			if (url.pathname.endsWith("/entries")) {
				return jsonResponse({ items: [], truncatedByBudget: true });
			}
			return baseServer.fetch(input, init);
		};
		renderApp("/s/s1?view=transcript", fetchImpl);
		fireEvent.click(await screen.findByRole("button", { name: /3 model calls/ }, firstRender));
		expect(await screen.findByText("No entries in this turn")).toBeTruthy();
		expect(screen.queryByLabelText("Loading entries")).toBeNull();
	});

	it("surfaces truncated trace indicators in Header and Trajectory when SessionTrace.truncated is true", async () => {
		const f = sessionFixture();
		const server = createFakeServer({
			sessions: [f],
			traces: {
				s1: {
					sessionId: "s1",
					startedAt: Date.parse(iso(0)),
					lastAt: Date.parse(iso(5000)),
					turns: [
						{
							index: 0,
							startSeq: 2,
							endSeq: 9,
							durationMs: 5000,
							userText: "Fix",
							modelCalls: 1,
							toolCalls: 0,
							toolErrors: 0,
							cost: 0.1,
							tokens: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
						},
					],
					records: [],
					children: [],
					truncated: true,
				},
			},
		});
		renderApp("/s/s1", server.fetch);
		await screen.findByRole("heading", { name: "Fix the failing test" }, firstRender);
		await waitFor(() => expect(document.querySelector("[data-trace-truncated]")).toBeTruthy());
		// It stands in the trajectory, which is loaded late.
		await waitFor(() => expect(document.querySelector("[data-trace-truncated-notice]")?.textContent).toContain("Trace truncated"));
	});

	it("renders recall_read fromSeq in recallSummary and RecallTool", () => {
		const call = { type: "toolCall" as const, id: "c1", name: "recall_read", arguments: { sessionId: "s-42", fromSeq: 120 } };
		expect(recallSummary(call)).toBe("s-42 from seq 120");
		expect(
			recallSummary({ type: "toolCall" as const, id: "c2", name: "recall_read", arguments: { sessionId: "s-42", seq: 0, fromSeq: 120 } }),
		).toBe("s-42 from seq 120");
		const { container } = render(<RecallTool call={call} result={undefined} />);
		expect(container.textContent).toContain("From seq");
		expect(container.textContent).toContain("120");
	});
});
