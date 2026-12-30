import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { arenaDisagreement, arenaModelLabel, readArenaPage } from "../src/lib/arena";
import type { ArenaMatch, ArenaPhase } from "../src/lib/types";
import { PikaArchiveCanvas } from "../src/nodes/chrome/PikaArchiveView";
import { arenaMatch } from "./support/fixtures";
import { installMatchMedia } from "./support/media";
import { firstRender, renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

/** Minutes before now, as the server's timestamps are. */
function ago(minutes: number): string {
	return new Date(Date.now() - minutes * 60_000).toISOString();
}

const ADOPTED = arenaMatch("m-adopted", {
	sessionId: "s-coordinator",
	project: "pika",
	startedAt: ago(5),
	description: "Make the session ledger own the first viewport",
	category: "refactor",
	phase: "adoption",
	judge: { provider: "anthropic", modelId: "claude-opus-4-1", thinking: "high" },
	workers: {
		A: {
			provider: "anthropic",
			modelId: "claude-sonnet-4-5",
			thinking: "medium",
			durationMs: 180_000,
			tokens: 120_000,
			sessionId: "s-worker-a",
			commit: "aaaaaaaabbbbbbbbccccccccdddddddd",
		},
		B: {
			provider: "openai",
			modelId: "gpt-5",
			thinking: "medium",
			durationMs: 240_000,
			tokens: 180_000,
			sessionId: "s-worker-b",
			commit: "11111111222222223333333344444444",
		},
	},
	verdict: "A",
	reason: "A kept the keyboard navigation; B dropped the focus ring.",
	adopted: "B",
	repaired: true,
});

const VOTED = arenaMatch("m-voted", {
	sessionId: "s-coordinator",
	project: "pi-extensions",
	startedAt: ago(40),
	description: "Fix the relay reconnect test that times out on wake",
	category: "bugfix",
	phase: "verdict",
	judge: { provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "high" },
	workers: {
		A: { provider: "openai", modelId: "gpt-5-mini", thinking: "medium", durationMs: 244_000, tokens: 96_200, sessionId: "s-worker-c" },
		B: {
			provider: "anthropic",
			modelId: "claude-haiku-4-5",
			thinking: "medium",
			durationMs: 198_000,
			tokens: 71_800,
			sessionId: "s-worker-d",
		},
	},
	verdict: "tie",
	reason: "Both passed the same checks; neither was faster by more than one run's noise.",
});

const READY = arenaMatch("m-ready", {
	sessionId: "s-herder",
	project: "pi-extensions",
	startedAt: ago(90),
	description: "Run Herder verification gates in isolated worktrees",
	category: "refactor",
	phase: "ready",
});

const RUNNING = arenaMatch("m-running", {
	sessionId: "s-coordinator",
	project: null,
	startedAt: ago(120),
	description: "Document the Arena adoption rules",
	category: "docs",
	phase: "dispatch",
});

const FAILED = arenaMatch("m-failed", {
	sessionId: "s-node",
	project: "pika-node",
	startedAt: ago(300),
	description: "Align Nerd Font grapheme widths",
	category: "bugfix",
	phase: "failed",
	failure: "quota",
});

const CLOSED = arenaMatch("m-closed", {
	sessionId: "s-rust",
	project: "pika",
	startedAt: ago(1500),
	description: "Backfill model names for old sessions",
	category: "migration",
	phase: "adoption",
	judge: { provider: "anthropic", modelId: "claude-opus-4-1", thinking: "high" },
	workers: {
		A: { provider: "anthropic", modelId: "claude-sonnet-4-5", durationMs: 610_000, tokens: 310_500, sessionId: "s-worker-e" },
		B: { provider: "openai", modelId: "gpt-5", durationMs: 590_000, tokens: 287_100, sessionId: "s-worker-f" },
	},
	verdict: "inconclusive",
	reason: "Neither kept the old ids readable in exports.",
	adopted: "neither",
	repaired: false,
});

/** Newest first, as the server lists them. */
const MATCHES = [ADOPTED, VOTED, READY, RUNNING, FAILED, CLOSED];

const MORE_MENU = ["Chatrooms", "Memory", "Extensions", "Arena", "Documentation", "Settings"];

/** The list's rows, in page order. */
function rows(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[data-arena-match]")];
}

function rowIds(): (string | undefined)[] {
	return rows().map((row) => row.dataset.arenaMatch);
}

function currentIds(): (string | undefined)[] {
	return rows()
		.filter((row) => row.getAttribute("aria-current") === "true")
		.map((row) => row.dataset.arenaMatch);
}

function openMatch(): string | undefined {
	return document.querySelector<HTMLElement>("[data-arena-detail]")?.dataset.arenaDetail;
}

function searchField(): HTMLElement {
	return screen.getByLabelText("Filter matches by task, project, or model");
}

/** Renders the page on a wide screen, where the list and the selected match sit side by side. */
function renderWide(path: string, fetchImpl: typeof fetch) {
	const restore = installMatchMedia((query) => query.includes("min-width: 1024px"));
	const view = renderApp(path, fetchImpl);
	return { ...view, restore };
}

describe("Arena helpers", () => {
	it("normalizes model labels to lowercase bare names and validates server pages strictly", () => {
		expect(arenaModelLabel("vertex/anthropic/Claude-Opus-4-1@500k")).toBe("claude-opus-4-1");
		expect(arenaModelLabel("minimax-cn/DeepSeek-Flash")).toBe("deepseek-flash");
		expect(() => readArenaPage(null)).toThrow(/not a page of Arena matches/);
		expect(() =>
			readArenaPage({ items: [], rankings: [{ provider: "a", modelId: "b", elo: 1500.5, wins: 0, draws: 0, losses: 0 }] }),
		).toThrow(/invalid Arena rankings/);
		expect(
			arenaDisagreement({
				matchId: "1",
				project: null,
				description: "",
				category: "",
				phase: "adoption",
				verdict: "neither",
				adopted: "A",
			}),
		).toBe("The judge picked neither candidate. A was adopted.");
		expect(
			arenaDisagreement({
				matchId: "2",
				project: null,
				description: "",
				category: "",
				phase: "adoption",
				verdict: "A",
				adopted: "neither",
			}),
		).toBe("The judge picked A, but neither side was adopted.");
		expect(
			arenaDisagreement({ matchId: "3", project: null, description: "", category: "", phase: "adoption", verdict: "A", adopted: "both" }),
		).toBeUndefined();
	});
});

describe("Arena page", () => {
	it("keeps overall Elo and tied ranks above the history when filtering or paging", async () => {
		const rankings = [
			{ provider: "one", modelId: "alpha", elo: 1516, wins: 1, draws: 0, losses: 0 },
			{ provider: "two", modelId: "alpha", elo: 1516, wins: 1, draws: 0, losses: 0 },
			{ provider: "three", modelId: "bravo", elo: 1500, wins: 0, draws: 1, losses: 0 },
			{ provider: "three", modelId: "charlie", elo: 1500, wins: 0, draws: 1, losses: 0 },
			{ provider: "three", modelId: "delta", elo: 1484, wins: 0, draws: 0, losses: 1 },
			{ provider: "three", modelId: "echo", elo: 1484, wins: 0, draws: 0, losses: 1 },
		];
		const matches = Array.from({ length: 51 }, (_, i) => arenaMatch(`entry-${i}`));
		const server = createFakeServer({ arenaMatches: matches, arenaRankings: rankings });
		const view = renderWide("/arena", server.fetch);
		try {
			const table = await screen.findByRole("table", { name: "Overall rankings" }, firstRender);
			const records = () => within(table).getAllByRole("row").slice(1);
			expect(screen.getByText("3 rated matches")).toBeTruthy();
			expect(records()).toHaveLength(5);
			expect(records().map((row) => row.children[0].textContent)).toEqual(["1", "1", "3", "3", "5"]);
			expect(within(records()[0]).getByRole("rowheader").title).toBe("one/alpha");
			expect(within(records()[1]).getByRole("rowheader").title).toBe("two/alpha");
			expect([...records()[0].children].slice(2, 7).map((cell) => cell.textContent)).toEqual(["1516", "1", "1", "0", "0"]);
			fireEvent.click(screen.getByRole("button", { name: "How Elo works" }));
			expect(screen.getByText(/1500 Elo per provider/).hidden).toBe(false);
			fireEvent.click(screen.getByRole("button", { name: "Show all 6 models" }));
			expect(records()).toHaveLength(6);
			const overall = table.textContent;
			fireEvent.change(searchField(), { target: { value: "entry-50" } });
			await waitFor(() => expect(rows()).toHaveLength(0));
			fireEvent.click(screen.getByRole("button", { name: "Load more" }));
			await waitFor(() => expect(rowIds()).toEqual(["entry-50"]));
			expect(screen.getByRole("table", { name: "Overall rankings" }).textContent).toBe(overall);
			fireEvent.click(screen.getByRole("button", { name: "Show top 5" }));
			expect(records()).toHaveLength(5);
		} finally {
			view.restore();
		}
	});

	it("shows a model by its lower-case bare name and its mark, without the provider or the maker", async () => {
		const models = [
			["minimax-cn/DeepSeek-Flash", "deepseek-flash", "deepseek"],
			["codex/gpt-6.2-sol", "gpt-6.2-sol", "openai"],
			["magpie/codex/gpt-6-luna", "gpt-6-luna", "openai"],
			["deepseek-v3@128k", "deepseek-v3", "deepseek"],
			["router/Qwen3-Coder@128k", "qwen3-coder", "qwen"],
		] as const;
		renderApp(
			"/arena",
			createFakeServer({
				arenaMatches: [ADOPTED],
				arenaRankings: models.map(([modelId]) => ({ provider: "magpie", modelId, elo: 1500, wins: 0, draws: 1, losses: 0 })),
			}).fetch,
		);
		const table = await screen.findByRole("table", { name: "Overall rankings" }, firstRender);
		for (const [modelId, label, mark] of models) {
			const header = within(table).getByRole("rowheader", { name: label });
			expect(header.title).toBe(`magpie/${modelId}`);
			expect(header.textContent).toBe(label);
			const icon = header.querySelector(`[data-model-mark="${mark}"]`)!;
			expect(icon).toBeTruthy();
			expect(within(header).getByText(label).compareDocumentPosition(icon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		}
	});

	it("keeps separate ratings when different providers and model ids share a label", async () => {
		const rankings = [
			{ provider: "anthropic", modelId: "claude-sonnet", elo: 1532, wins: 2, draws: 0, losses: 0 },
			{ provider: "magpie", modelId: "claude-sonnet", elo: 1516, wins: 1, draws: 0, losses: 1 },
			{ provider: "magpie", modelId: "claude-sonnet@500k", elo: 1500, wins: 0, draws: 2, losses: 0 },
		];
		renderApp("/arena", createFakeServer({ arenaMatches: [ADOPTED], arenaRankings: rankings }).fetch);
		const table = await screen.findByRole("table", { name: "Overall rankings" }, firstRender);
		const records = within(table).getAllByRole("row").slice(1);
		expect(
			within(table)
				.getAllByRole("rowheader", { name: "claude-sonnet" })
				.map((header) => header.title),
		).toEqual(["anthropic/claude-sonnet", "magpie/claude-sonnet", "magpie/claude-sonnet@500k"]);
		expect(records.map((row) => row.children[2].textContent)).toEqual(["1532", "1516", "1500"]);
		expect(records.map((row) => row.children[3].textContent)).toEqual(["2", "2", "2"]);
		expect(screen.getByText("3 rated matches")).toBeTruthy();
	});

	it("shows a revealed candidate and judge by their bare model, with the whole id in the title", async () => {
		const revealed = arenaMatch("m-routed", {
			description: "Route a worker through a gateway",
			phase: "verdict",
			verdict: "A",
			reason: "A kept the focus ring.",
			judge: { provider: "minimax-cn", modelId: "DeepSeek-Flash", thinking: "high" },
			workers: {
				A: { provider: "openai", modelId: "codex/gpt-6.2-sol", thinking: "medium", durationMs: 60_000, tokens: 1_000 },
				B: { provider: "magpie", modelId: "vertex/anthropic/Claude-Opus-4-1@500k", sessionId: "s-worker-b" },
			},
		});
		const view = renderWide("/arena", createFakeServer({ arenaMatches: [revealed, READY] }).fetch);
		try {
			const open = await screen.findByRole("region", { name: "Route a worker through a gateway" }, firstRender);
			const table = within(open).getByRole("table", { name: "Candidates" });
			const headA = table.querySelector<HTMLElement>('[data-arena-side="A"]')!;
			const headB = table.querySelector<HTMLElement>('[data-arena-side="B"]')!;

			const verdict = within(open).getByRole("region", { name: "Blind verdict" });
			for (const [area, title, label, mark, thinking] of [
				[headA, "openai/codex/gpt-6.2-sol", "gpt-6.2-sol", "openai", "medium"],
				[headB, "magpie/vertex/anthropic/Claude-Opus-4-1@500k", "claude-opus-4-1", "claude", undefined],
				[verdict, "minimax-cn/DeepSeek-Flash", "deepseek-flash", "deepseek", "high"],
			] as const) {
				const model = within(area).getByTitle(title);
				expect(model.textContent).toBe(label);
				expect(model.querySelector("[title]")).toBeNull();
				expect(model.querySelector(`[data-model-mark="${mark}"]`)).toBeTruthy();
				expect(within(area).queryByTitle("Thinking level")?.textContent).toBe(thinking);
			}
			expect(open.textContent).not.toMatch(/openai|magpie|minimax-cn|vertex|codex/);

			for (const term of ["vertex/anthropic/Claude-Opus-4-1@500k", "deepseek-flash", "gpt-6.2-sol"]) {
				fireEvent.change(searchField(), { target: { value: term } });
				await waitFor(() => expect(rowIds()).toEqual(["m-routed"]));
			}
		} finally {
			view.restore();
		}
	});

	it("keeps the rankings on the mobile list and out of the selected detail", async () => {
		renderApp(
			"/arena",
			createFakeServer({
				arenaMatches: [ADOPTED],
				arenaRankings: [
					{ provider: "anthropic", modelId: "claude-sonnet-4-5", elo: 1516, wins: 1, draws: 0, losses: 0 },
					{ provider: "openai", modelId: "gpt-5", elo: 1484, wins: 0, draws: 0, losses: 1 },
				],
			}).fetch,
		);
		expect(await screen.findByText("1 rated match", {}, firstRender)).toBeTruthy();
		fireEvent.click(rows()[0]);
		await screen.findByRole("table", { name: "Candidates" });
		expect(screen.queryByRole("table", { name: "Overall rankings" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "All matches" }));
		expect(await screen.findByRole("table", { name: "Overall rankings" })).toBeTruthy();
	});

	it("shows an unrated state without inferring scores from pending workers", async () => {
		renderApp("/arena", createFakeServer({ arenaMatches: [READY, RUNNING, FAILED] }).fetch);
		expect(await screen.findByText(/Rankings appear after the first blind win or draw/, {}, firstRender)).toBeTruthy();
		expect(screen.queryByRole("table", { name: "Overall rankings" })).toBeNull();
	});

	it("loads the newest matches, counts their stages, and opens the newest one", async () => {
		const server = createFakeServer({ arenaMatches: MATCHES });
		const view = renderWide("/arena", server.fetch);
		try {
			expect(await screen.findByRole("heading", { name: "Arena", level: 1 }, firstRender)).toBeTruthy();
			await waitFor(() => expect(rows()).toHaveLength(6));
			expect(rowIds()).toEqual(["m-adopted", "m-voted", "m-ready", "m-running", "m-failed", "m-closed"]);
			expect(server.calls.filter((call) => call.startsWith("/api/v1/arena/matches"))).toEqual(["/api/v1/arena/matches"]);

			// The overview counts the stages of the loaded matches, and doubles as the status filter.
			const overview = screen.getByRole("group", { name: "Filter by status" });
			expect([...overview.querySelectorAll("button")].map((tile) => tile.getAttribute("aria-label"))).toEqual([
				"All: 6",
				"Running: 1",
				"Awaiting verdict: 1",
				"Voted: 1",
				"Closed: 2",
				"Failed: 1",
			]);
			expect(within(overview).getByRole("button", { name: "All: 6" }).getAttribute("aria-pressed")).toBe("true");
			expect(screen.getByText("6 matches loaded, newest first")).toBeTruthy();

			// The newest match is open beside the list, and its row alone is current.
			expect(currentIds()).toEqual(["m-adopted"]);
			const open = screen.getByRole("region", { name: "Make the session ledger own the first viewport" });
			expect(within(open).getByRole("link", { name: "Parent session" }).getAttribute("href")).toBe("/s/s-coordinator");
			expect(within(open).getByTitle("Match m-adopted").textContent).toBe("m-adopted");
			// Each row carries its task, project, category, time, and stage.
			expect(within(rows()[0]).getByText("Make the session ledger own the first viewport")).toBeTruthy();
			expect(within(rows()[0]).getByText("pika")).toBeTruthy();
			expect(within(rows()[0]).getByText("refactor")).toBeTruthy();
			expect(within(rows()[0]).getByText("Closed")).toBeTruthy();
			expect(within(rows()[0]).getByText("Judge: A")).toBeTruthy();
			expect(within(rows()[0]).getByText("Adopted: B")).toBeTruthy();
			expect(within(rows()[1]).getByText("Voted")).toBeTruthy();
			expect(within(rows()[2]).getByText("Awaiting verdict")).toBeTruthy();
			expect(within(rows()[3]).getByText("No project")).toBeTruthy();
			expect(within(rows()[3]).getByText("Running")).toBeTruthy();
			expect(within(rows()[4]).getByText("Failed: quota")).toBeTruthy();
		} finally {
			view.restore();
		}
	});

	it("opens the match that is picked, moves with the arrow keys, and filters by stage and by text", async () => {
		const view = renderWide("/arena", createFakeServer({ arenaMatches: MATCHES }).fetch);
		try {
			await waitFor(() => expect(rows()).toHaveLength(6), firstRender);
			fireEvent.click(rows()[2]);
			expect(await screen.findByRole("region", { name: "Run Herder verification gates in isolated worktrees" })).toBeTruthy();
			expect(currentIds()).toEqual(["m-ready"]);

			// Arrow keys walk the rows.
			rows()[2].focus();
			fireEvent.keyDown(rows()[2], { key: "ArrowDown" });
			expect(document.activeElement).toBe(rows()[3]);
			fireEvent.keyDown(rows()[3], { key: "ArrowUp" });
			expect(document.activeElement).toBe(rows()[2]);

			// A search of the task, project, or model, then a stage filter on top of it.
			fireEvent.change(searchField(), { target: { value: "gpt-5" } });
			await waitFor(() => expect(rowIds()).toEqual(["m-adopted", "m-voted", "m-closed"]));
			// The overview follows the search: only a revealed match names a model.
			expect(screen.getByRole("button", { name: "All: 3" })).toBeTruthy();
			expect(screen.getByRole("button", { name: "Running: 0" })).toBeTruthy();
			fireEvent.click(screen.getByRole("button", { name: "Voted: 1" }));
			await waitFor(() => expect(rowIds()).toEqual(["m-voted"]));
			expect(screen.getByText("6 matches loaded, newest first · 1 shown")).toBeTruthy();
			fireEvent.change(searchField(), { target: { value: "herder verification" } });
			await waitFor(() => expect(rowIds()).toEqual([]));
			expect(screen.getByText("No matches match these filters")).toBeTruthy();
			expect(openMatch()).toBeUndefined();
			fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
			await waitFor(() => expect(rowIds()).toEqual(["m-adopted", "m-voted", "m-ready", "m-running", "m-failed", "m-closed"]));
			fireEvent.change(searchField(), { target: { value: "pika-node" } });
			await waitFor(() => expect(rowIds()).toEqual(["m-failed"]));
			expect(screen.getByRole("button", { name: "Failed: 1" })).toBeTruthy();
		} finally {
			view.restore();
		}
	});

	it("keeps the blind verdict and the adoption apart, and shows where they differ", async () => {
		const view = renderWide("/arena", createFakeServer({ arenaMatches: MATCHES }).fetch);
		try {
			const open = await screen.findByRole("region", { name: "Make the session ledger own the first viewport" }, firstRender);

			const verdict = within(open).getByRole("region", { name: "Blind verdict" });
			expect(within(verdict).getByText("The judge picked A.")).toBeTruthy();
			expect(within(verdict).getByText("A kept the keyboard navigation; B dropped the focus ring.")).toBeTruthy();
			expect(within(verdict).getByText("claude-opus-4-1")).toBeTruthy();
			expect(within(verdict).getByText("high")).toBeTruthy();

			const adoption = within(open).getByRole("region", { name: "Adoption" });
			expect(within(adoption).getByText("B was adopted.")).toBeTruthy();
			expect(within(adoption).getByText("Repaired")).toBeTruthy();
			expect(within(adoption).getByText("Adoption differs from the blind verdict")).toBeTruthy();
			expect(within(adoption).getByText("The judge picked A, but B was adopted.")).toBeTruthy();

			// The two candidates in aligned columns: who ran, what the judge picked, what was adopted.
			const table = within(open).getByRole("table", { name: "Candidates" });
			const headA = table.querySelector<HTMLElement>('[data-arena-side="A"]')!;
			const headB = table.querySelector<HTMLElement>('[data-arena-side="B"]')!;
			expect(headA.textContent).toContain("claude-sonnet-4-5");
			expect(headA.textContent).toContain("Judge’s pick");
			expect(headA.textContent).not.toContain("Adopted");
			expect(headB.textContent).toContain("gpt-5");
			expect(headB.textContent).toContain("Adopted");
			expect(headB.textContent).not.toContain("Judge’s pick");
			expect(within(table).getAllByRole("columnheader")).toHaveLength(3);
			// Durations and tokens, each with a bar as long as its share of the larger value.
			expect(within(table).getByText("3m")).toBeTruthy();
			expect(within(table).getByText("4m")).toBeTruthy();
			expect(within(table).getByText("120k")).toBeTruthy();
			expect(within(table).getByText("180k")).toBeTruthy();
			const durationRow = within(table).getByRole("rowheader", { name: "Duration" }).closest("tr")!;
			expect([...durationRow.querySelectorAll<HTMLElement>('span[aria-hidden="true"] > span')].map((bar) => bar.style.width)).toEqual([
				"75%",
				"100%",
			]);
			const tokenRow = within(table).getByRole("rowheader", { name: "Tokens" }).closest("tr")!;
			expect([...tokenRow.querySelectorAll<HTMLElement>('span[aria-hidden="true"] > span')].map((bar) => bar.style.width)).toEqual([
				"67%",
				"100%",
			]);
			// Worker sessions link into the app; a commit shows its first characters.
			expect(within(table).getByRole("link", { name: "Worker A session" }).getAttribute("href")).toBe("/s/s-worker-a");
			expect(within(table).getByRole("link", { name: "Worker B session" }).getAttribute("href")).toBe("/s/s-worker-b");
			expect(within(table).getByTitle("aaaaaaaabbbbbbbbccccccccdddddddd").textContent).toBe("aaaaaaaa…");

			// A tie picks no side, and nothing is adopted until it is reported.
			fireEvent.click(rows()[1]);
			const voted = await screen.findByRole("region", { name: "Fix the relay reconnect test that times out on wake" });
			expect(within(voted).getByText("The judge called a tie.")).toBeTruthy();
			expect(within(voted).getByText("Both passed the same checks; neither was faster by more than one run's noise.")).toBeTruthy();
			expect(
				within(voted).getByText("Not reported yet. The coordinator records what it integrated after reviewing the revealed candidates."),
			).toBeTruthy();
			expect(voted.textContent).not.toContain("Judge’s pick");
			expect(voted.querySelector("[data-arena-disagreement]")).toBeNull();

			// An inconclusive vote with nothing adopted says so, and is no disagreement.
			fireEvent.click(rows()[5]);
			const closed = await screen.findByRole("region", { name: "Backfill model names for old sessions" });
			expect(within(closed).getByText("The judge was inconclusive.")).toBeTruthy();
			expect(within(closed).getByText("Neither was adopted.")).toBeTruthy();
			expect(within(closed).getByText("No repairs")).toBeTruthy();
			expect(closed.querySelector("[data-arena-disagreement]")).toBeNull();
			for (const head of closed.querySelectorAll("[data-arena-side]")) {
				expect(head.textContent).not.toContain("Judge’s pick");
				expect(head.textContent).not.toContain("Adopted");
			}

			// A match that failed has no verdict and no winner.
			fireEvent.click(rows()[4]);
			const failed = await screen.findByRole("region", { name: "Align Nerd Font grapheme widths" });
			expect(within(failed).getByRole("alert").textContent).toContain("Failed: quota");
			expect(within(failed).getByText("A worker ran out of quota. No verdict was recorded, and there is no winner.")).toBeTruthy();
			expect(failed.querySelector("[data-arena-verdict]")).toBeNull();
			expect(failed.querySelector("[data-arena-adoption]")).toBeNull();
		} finally {
			view.restore();
		}
	});

	it("shows nothing about the candidates of a match that has not reached its verdict, whatever the server sends", async () => {
		const leaky = [
			arenaMatch("m-running", {
				description: "Running task",
				phase: "dispatch",
				judge: { provider: "leak-provider", modelId: "leak-judge" },
				workers: {
					A: {
						provider: "leak-provider",
						modelId: "leak-model-a",
						durationMs: 1,
						tokens: 1,
						sessionId: "leak-session-a",
						commit: "leak-commit",
					},
					B: { provider: "leak-provider", modelId: "leak-model-b", sessionId: "leak-session-b" },
				},
				verdict: "A",
				reason: "leak-reason",
				adopted: "A",
				repaired: true,
			}),
			arenaMatch("m-ready", {
				description: "Ready task",
				phase: "ready",
				judge: { provider: "leak-provider", modelId: "leak-judge" },
				workers: {
					A: { provider: "leak-provider", modelId: "leak-model-a", sessionId: "leak-session-a" },
					B: { provider: "leak-provider", modelId: "leak-model-b", sessionId: "leak-session-b" },
				},
			}),
			arenaMatch("m-failed", {
				description: "Failed task",
				phase: "failed",
				failure: "timeout",
				judge: { provider: "leak-provider", modelId: "leak-judge" },
				workers: {
					A: { provider: "leak-provider", modelId: "leak-model-a", sessionId: "leak-session-a" },
					B: { provider: "leak-provider", modelId: "leak-model-b", sessionId: "leak-session-b" },
				},
				verdict: "B",
				reason: "leak-reason",
			}),
			{
				...arenaMatch("m-unknown", {
					description: "Task from a newer server",
					judge: { provider: "leak-provider", modelId: "leak-judge" },
					workers: {
						A: { provider: "leak-provider", modelId: "leak-model-a", sessionId: "leak-session-a" },
						B: { provider: "leak-provider", modelId: "leak-model-b", sessionId: "leak-session-b" },
					},
				}),
				phase: "queued" as unknown as ArenaPhase,
			},
			// The vote is in, so the candidates show; the adoption it also sent is not due yet and stays out.
			arenaMatch("m-voted", {
				description: "Voted task",
				phase: "verdict",
				verdict: "A",
				reason: "A kept the focus ring.",
				judge: { provider: "anthropic", modelId: "claude-opus-4-1" },
				workers: {
					A: { provider: "anthropic", modelId: "claude-sonnet-4-5", sessionId: "s-worker-a" },
					B: { provider: "openai", modelId: "gpt-5", sessionId: "s-worker-b" },
				},
				adopted: "A",
				repaired: true,
			}),
			arenaMatch("m-incomplete", {
				description: "Incomplete record",
				phase: "verdict",
				judge: { provider: "leak-provider", modelId: "leak-judge" },
				reason: "leak-reason",
			}),
			// Entries the page cannot key are counted, not listed.
			{} as ArenaMatch,
			null as unknown as ArenaMatch,
		];
		const view = renderWide("/arena", createFakeServer({ arenaMatches: leaky }).fetch);
		try {
			await waitFor(
				() => expect(rowIds()).toEqual(["m-running", "m-ready", "m-failed", "m-unknown", "m-voted", "m-incomplete"]),
				firstRender,
			);
			expect(screen.getByText("2 entries in the server’s answer carried no match id and are not listed.")).toBeTruthy();
			for (const id of rowIds()) {
				fireEvent.click(document.querySelector<HTMLElement>(`[data-arena-match="${id}"]`)!);
				await waitFor(() => expect(openMatch()).toBe(id));
				// The whole document, attributes included: nothing hidden may reach the page in any form.
				expect(document.body.innerHTML).not.toContain("leak");
			}
			// Pending matches say only that the sides are hidden; a failed one says nothing was compared.
			fireEvent.click(document.querySelector<HTMLElement>('[data-arena-match="m-running"]')!);
			expect(await screen.findAllByText("Hidden until the verdict")).toHaveLength(2);
			expect(screen.getByText("No verdict yet. The judge votes once, blind, after testing both candidates itself.")).toBeTruthy();
			expect(screen.getByText("Nothing can be adopted before the verdict.")).toBeTruthy();
			fireEvent.click(document.querySelector<HTMLElement>('[data-arena-match="m-failed"]')!);
			expect(await screen.findByText("The match timed out. No verdict was recorded, and there is no winner.")).toBeTruthy();
			fireEvent.click(document.querySelector<HTMLElement>('[data-arena-match="m-unknown"]')!);
			expect(await screen.findByText("This record has an unknown or incomplete status. Candidate details are hidden.")).toBeTruthy();
			expect(document.querySelector("[data-arena-comparison]")).toBeNull();
			fireEvent.click(document.querySelector<HTMLElement>('[data-arena-match="m-voted"]')!);
			const voted = await screen.findByRole("region", { name: "Voted task" });
			expect(within(voted).getByText("The judge picked A.")).toBeTruthy();
			expect(within(voted).getByRole("table", { name: "Candidates" })).toBeTruthy();
			expect(voted.textContent).not.toContain("was adopted");
			expect(voted.textContent).not.toContain("Repaired");
			// A hidden model answers to no search.
			fireEvent.change(searchField(), { target: { value: "leak-model-a" } });
			expect(await screen.findByText("No matches match these filters")).toBeTruthy();
		} finally {
			view.restore();
		}
	});

	it("is in the owner More menu beside Extensions, hidden in public views, and needs a sign-in", async () => {
		const server = createFakeServer({ arenaMatches: MATCHES });
		const narrow = renderApp("/", server.fetch);
		const nav = await screen.findByRole("navigation", { name: "Main" }, firstRender);
		await within(nav).findByRole("link", { name: "Active sessions" });
		fireEvent.click(within(nav).getByRole("button", { name: "More" }));
		expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(MORE_MENU);
		fireEvent.click(screen.getByRole("menuitem", { name: "Arena" }));
		expect(await screen.findByRole("heading", { name: "Arena", level: 1 }, firstRender)).toBeTruthy();
		expect(within(nav).getByRole("button", { name: "More" }).getAttribute("aria-current")).toBe("true");
		narrow.unmount();

		const wide = renderWide("/", server.fetch);
		try {
			const wideNav = await screen.findByRole("navigation", { name: "Main" }, firstRender);
			await within(wideNav).findByRole("link", { name: "Active sessions" });
			fireEvent.click(within(wideNav).getByRole("button", { name: "More" }));
			expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(MORE_MENU);
			fireEvent.click(screen.getByRole("menuitem", { name: "Arena" }));
			expect(await screen.findByRole("heading", { name: "Arena", level: 1 })).toBeTruthy();
		} finally {
			wide.restore();
			wide.unmount();
		}

		// Public views never expose Arena navigation or routes.
		const pub = renderApp("/public", server.fetch);
		const pubNav = await screen.findByRole("navigation", { name: "Public" }, firstRender);
		expect(within(pubNav).queryByRole("link", { name: "Arena" })).toBeNull();
		expect(screen.queryByRole("link", { name: "Arena" })).toBeNull();
		pub.unmount();

		const pubArena = renderApp("/public/arena", server.fetch);
		expect(await screen.findByText("This page doesn’t exist", {}, firstRender)).toBeTruthy();
		expect(document.querySelector('[data-state="not-found"]')).not.toBeNull();
		pubArena.unmount();

		// Signed out, the page asks for a sign-in, and nothing asks for matches.
		const locked = createFakeServer({ password: "hunter2", arenaMatches: MATCHES });
		renderApp("/arena", locked.fetch);
		expect(await screen.findByRole("heading", { name: "Sign in to pika", level: 1 }, firstRender)).toBeTruthy();
		expect(locked.calls.filter((call) => call.includes("arena"))).toEqual([]);
	});

	it("renders a clean upgrade state on an N-1 server that answers 404 for Arena", async () => {
		let supported = false;
		const modern = createFakeServer({ arenaMatches: MATCHES });
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (!supported && String(input).includes("/arena/matches")) {
				return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "Content-Type": "application/json" } });
			}
			return modern.fetch(input, init);
		}) as typeof fetch;

		renderApp("/arena", fetchImpl);
		expect(await screen.findByText("Arena is not available on this server", {}, firstRender)).toBeTruthy();
		expect(document.querySelector('[data-state="unsupported"]')).not.toBeNull();
		expect(screen.queryByText("Something went wrong")).toBeNull();

		// Once the server is upgraded, re-checking loads matches cleanly.
		supported = true;
		fireEvent.click(screen.getByRole("button", { name: "Check again" }));
		await waitFor(() => expect(rows()).toHaveLength(6));
	});

	it("embeds cleanly inside PikaArchiveCanvas with rankings and match history", async () => {
		const server = createFakeServer({
			arenaMatches: [ADOPTED, VOTED],
			arenaRankings: [
				{ provider: "anthropic", modelId: "claude-sonnet-4-5", elo: 1516, wins: 1, draws: 0, losses: 0 },
				{ provider: "openai", modelId: "gpt-5", elo: 1484, wins: 0, draws: 0, losses: 1 },
			],
		});
		renderWithApi(<PikaArchiveCanvas section="arena" />, server.fetch, "/workspace");
		expect(await screen.findByRole("heading", { name: "Arena", level: 1 }, firstRender)).toBeTruthy();
		expect(await screen.findByRole("table", { name: "Overall rankings" })).toBeTruthy();
		await waitFor(() => expect(rowIds()).toEqual(["m-adopted", "m-voted"]));
	});

	it("on a narrow screen opens a match in place of the list and goes back to the list", async () => {
		renderApp("/arena", createFakeServer({ arenaMatches: MATCHES }).fetch);
		await waitFor(() => expect(rows()).toHaveLength(6), firstRender);
		// The list is all there is until a match is picked: no scrolling past it to reach one.
		expect(document.querySelector("[data-arena-detail]")).toBeNull();
		fireEvent.click(rows()[1]);
		const open = await screen.findByRole("region", { name: "Fix the relay reconnect test that times out on wake" });
		expect(rows()).toHaveLength(0);
		expect(screen.queryByRole("group", { name: "Filter by status" })).toBeNull();
		expect(document.activeElement).toBe(within(open).getByRole("heading", { level: 2 }));
		fireEvent.click(within(open).getByRole("button", { name: "All matches" }));
		await waitFor(() => expect(rows()).toHaveLength(6));
		expect(screen.queryByRole("button", { name: "All matches" })).toBeNull();
		// The row of the match that was open stays marked, so the list says where the detail came from.
		expect(currentIds()).toEqual(["m-voted"]);
	});

	it("waits for the first page with a loading state and then lists the matches", async () => {
		const server = createFakeServer({ arenaMatches: MATCHES });
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = () => resolve();
		});
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes("/arena/matches")) await gate;
			return server.fetch(input, init);
		}) as typeof fetch;
		renderApp("/arena", fetchImpl);
		expect(await screen.findByLabelText("Loading matches", {}, firstRender)).toBeTruthy();
		await act(async () => {
			release();
		});
		await waitFor(() => expect(rows()).toHaveLength(6));
		expect(screen.queryByLabelText("Loading matches")).toBeNull();
	});

	it("explains how matches appear when there are none", async () => {
		renderApp("/arena", createFakeServer({}).fetch);
		expect(await screen.findByText("No Arena matches yet", {}, firstRender)).toBeTruthy();
		expect(screen.getByText("/foreman")).toBeTruthy();
		expect(screen.queryByRole("group", { name: "Filter by status" })).toBeNull();
		expect(document.querySelector("[data-arena-list]")).toBeNull();
	});

	it("offers to try again when the matches fail to load", async () => {
		const server = createFakeServer({ arenaMatches: MATCHES });
		const state = { fail: true };
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (state.fail && String(input).includes("/arena/matches")) {
				return new Response(JSON.stringify({ error: "arena_unavailable" }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				});
			}
			return server.fetch(input, init);
		}) as typeof fetch;
		renderApp("/arena", fetchImpl);
		expect(await screen.findByText("Something went wrong", {}, firstRender)).toBeTruthy();
		expect(screen.getByText("arena_unavailable")).toBeTruthy();
		state.fail = false;
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(rows()).toHaveLength(6));
	});

	it("can search earlier pages with no results on the first page", async () => {
		const matches = Array.from({ length: 51 }, (_, index) => arenaMatch(`entry-${index}`));
		renderApp("/arena", createFakeServer({ arenaMatches: matches }).fetch);
		fireEvent.change(await screen.findByRole("searchbox", { name: /Filter matches/ }, firstRender), { target: { value: "entry-50" } });
		await waitFor(() => expect(rows()).toHaveLength(0));
		fireEvent.click(screen.getByRole("button", { name: "Load more" }));
		await waitFor(() => expect(rowIds()).toEqual(["entry-50"]));
	});

	it("loads the next page when the server has more matches", async () => {
		const many = Array.from({ length: 60 }, (_, index) =>
			arenaMatch(`m-${String(index).padStart(2, "0")}`, { startedAt: ago(index), description: `Task ${index}` }),
		);
		const server = createFakeServer({ arenaMatches: many });
		renderApp("/arena", server.fetch);
		await waitFor(() => expect(rows()).toHaveLength(50), firstRender);
		expect(screen.getByText("50 matches loaded, newest first · more available")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Load more" }));
		await waitFor(() => expect(rows()).toHaveLength(60));
		expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
		expect(screen.getByText("60 matches loaded, newest first")).toBeTruthy();
		expect(server.calls.filter((call) => call.startsWith("/api/v1/arena/matches"))).toEqual([
			"/api/v1/arena/matches",
			"/api/v1/arena/matches?cursor=50",
		]);
	});
});
