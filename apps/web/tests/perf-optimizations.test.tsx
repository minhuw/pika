import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadDocsData } from "../docs/content";
import { CodeDiffViewer, FALLBACK_VIRTUALIZE_THRESHOLD } from "../src/components/CodeDiffViewer";
import { CODE_DISPLAY_LIMIT, CodeBlock, STREAM_HIGHLIGHT_MAX_CHARS } from "../src/components/code";
import { TABLE_VIRTUALIZE_THRESHOLD } from "../src/components/InteractiveMarkdownTable";
import { BandNav } from "../src/components/Layout";
import { Markdown } from "../src/components/Markdown";
import { StreamingMarkdown, splitMarkdownBlocks } from "../src/components/StreamingMarkdown";
import { searchDocs } from "../src/docs/search";
import { diffLines, summarizeDiffLines, unifiedDiff } from "../src/lib/diff";
import {
	getHighlightCacheBytes,
	HIGHLIGHT_CACHE_MAX_BYTES,
	HIGHLIGHT_CACHE_MAX_ENTRY_BYTES,
	highlightCache,
	highlightCodeSync,
	loadHighlighter,
} from "../src/lib/highlight";
import { useAppliedTheme } from "../src/lib/theme";
import type { ChildSession, SessionDetail, SessionTrace, TraceRecord, TraceTurn } from "../src/lib/types";
import { EVENT_VIRTUALIZE_THRESHOLD } from "../src/pages/ActiveSessions";
import { betweenCalls, buildBreakdown } from "../src/trace/breakdown";
import { createViewportChannel } from "../src/trace/Overview";
import { entry, header, iso, relayEvent, summary, turn, userMessage } from "./support/fixtures";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer, type FakeSession } from "./support/server";

afterEach(() => {
	cleanup();
	highlightCache.clear();
});

/** Exact DP LCS edit distance oracle for verifying Myers diff optimality on arbitrary inputs. */
function lcsEditDistance(a: readonly string[], b: readonly string[]): number {
	const n = a.length;
	const m = b.length;
	const dp = new Uint32Array((n + 1) * (m + 1));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i * (m + 1) + j] =
				a[i] === b[j] ? dp[(i + 1) * (m + 1) + (j + 1)]! + 1 : Math.max(dp[(i + 1) * (m + 1) + j]!, dp[i * (m + 1) + (j + 1)]!);
		}
	}
	return n + m - 2 * dp[0]!;
}

describe("Area 1: byte-budgeted highlightCache & streaming-safe CodeBlock", () => {
	it("enforces entry & total byte budgets on highlightCache and respects cache:false", async () => {
		const highlight = await loadHighlighter();
		highlightCache.clear();
		expect(getHighlightCacheBytes()).toBe(0);

		// Oversized block (>128 KiB UTF-16) highlights without polluting the long-lived LRU.
		const huge = `const x = "${"a".repeat(HIGHLIGHT_CACHE_MAX_ENTRY_BYTES / 2 + 1024)}";\n`;
		expect(highlight(huge, "ts")).not.toBeNull();
		expect(highlightCache.size).toBe(0);
		expect(getHighlightCacheBytes()).toBe(0);

		// Explicit `cache: false` never writes to the LRU.
		expect(highlightCodeSync("const uncached = 1;", "ts", { cache: false })).not.toBeNull();
		expect(highlightCache.size).toBe(0);

		// Filling many medium entries stays strictly under the 8 MiB byte cap.
		for (let i = 0; i < 200; i++) {
			const block = `export const v${i} = "${"k".repeat(4_000)}";\n`;
			highlightCodeSync(block, "ts");
			expect(getHighlightCacheBytes()).toBeLessThanOrEqual(HIGHLIGHT_CACHE_MAX_BYTES);
		}
		expect(highlightCache.size).toBeGreaterThan(0);
	});

	it("never writes streaming CodeBlock prefixes to highlightCache, skips highlighting huge streaming blocks, and truncates >50k chars progressively", async () => {
		await loadHighlighter();
		highlightCache.clear();

		const smallView = render(<CodeBlock code="const streamingVal = 1;" language="ts" streaming />);
		expect(highlightCache.size).toBe(0);
		smallView.rerender(<CodeBlock code="const streamingVal = 1;" language="ts" streaming={false} />);
		await waitFor(() => expect(highlightCache.size).toBe(1));
		smallView.unmount();

		highlightCache.clear();
		const largeStreamingCode = `const big = "${"x".repeat(STREAM_HIGHLIGHT_MAX_CHARS + 512)}";`;
		const largeStreamView = render(<CodeBlock code={largeStreamingCode} language="ts" streaming />);
		expect(largeStreamView.container.querySelector(".hljs-keyword")).toBeNull();
		expect(highlightCache.size).toBe(0);
		largeStreamView.unmount();

		const hugeCode = "const line = 1;\n".repeat(Math.ceil((CODE_DISPLAY_LIMIT + 5_000) / 16));
		const capView = render(<CodeBlock code={hugeCode} language="ts" />);
		const toggleBtn = capView.container.querySelector<HTMLButtonElement>("[data-code-toggle-full]")!;
		expect(toggleBtn).not.toBeNull();
		expect(capView.container.querySelector("code")!.textContent!.length).toBeLessThan(hugeCode.length);

		fireEvent.click(toggleBtn);
		expect(capView.container.querySelector("code")!.textContent).toBe(hugeCode);
		expect(capView.container.querySelector("[data-code-toggle-full]")?.textContent).toBe("Show less");
	});
});

describe("Area 2: Myers diff, virtualized fallback diff, and singleton useAppliedTheme", () => {
	it("matches exact LCS edit distance and reconstructs before/after on edge cases & pseudo-random inputs", () => {
		const cases: [string, string][] = [
			["", ""],
			["a\nb", "a\nb"],
			["", "a\nb\nc"],
			["a\nb\nc", ""],
			["a\nb\nc\nd", "d\nc\nb\na"],
			["x\nx\ny\nx\nz", "x\ny\ny\nx\nw\nz"],
			["1\n2\n3\n4\n5\n6", "1\n2\n30\n40\n5\n6"],
		];
		// Deterministic PRNG for 25 small random pairs.
		let seed = 42;
		const rand = () => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed / 0xffffffff;
		};
		const alphabet = ["a", "b", "c", "d", "e"];
		for (let c = 0; c < 25; c++) {
			const lenA = Math.floor(rand() * 25);
			const lenB = Math.floor(rand() * 25);
			const a = Array.from({ length: lenA }, () => alphabet[Math.floor(rand() * alphabet.length)]!).join("\n");
			const b = Array.from({ length: lenB }, () => alphabet[Math.floor(rand() * alphabet.length)]!).join("\n");
			cases.push([a, b]);
		}

		for (const [before, after] of cases) {
			const lines = diffLines(before, after);
			const reconstructedBefore = lines.filter((l) => l.kind !== "add").map((l) => l.text);
			const reconstructedAfter = lines.filter((l) => l.kind !== "del").map((l) => l.text);
			const expectedBefore = before ? before.split("\n") : [];
			const expectedAfter = after ? after.split("\n") : [];
			expect(reconstructedBefore).toEqual(expectedBefore);
			expect(reconstructedAfter).toEqual(expectedAfter);

			const stats = summarizeDiffLines(lines);
			expect(stats.added + stats.removed).toBe(lcsEditDistance(expectedBefore, expectedAfter));
		}
	});

	it("handles 4,000-line files with scattered edits quickly without O(N*M) allocation", () => {
		const beforeArr = Array.from({ length: 4_000 }, (_, i) => `const row_${i} = ${i};`);
		const afterArr = [...beforeArr];
		for (let i = 100; i < 4_000; i += 200) {
			afterArr[i] = `const row_${i} = ${i + 1}; // edited`;
		}
		const t0 = performance.now();
		const lines = diffLines(beforeArr.join("\n"), afterArr.join("\n"));
		const elapsed = performance.now() - t0;
		const stats = summarizeDiffLines(lines);
		expect(stats).toEqual({ added: 20, removed: 20 });
		expect(unifiedDiff(beforeArr.join("\n"), afterArr.join("\n")).length).toBeLessThan(300);
		expect(elapsed).toBeLessThan(1_000);
	});

	it("virtualizes large FallbackDiffView diffs (>200 rows) to keep DOM bounded", () => {
		const count = FALLBACK_VIRTUALIZE_THRESHOLD + 250;
		const before = Array.from({ length: count }, (_, i) => `old line ${i}`).join("\n");
		const after = Array.from({ length: count }, (_, i) => `new line ${i}`).join("\n");
		const { container } = render(<CodeDiffViewer path="src/large.ts" before={before} after={after} />);
		const renderedLines = container.querySelectorAll("[data-diff-line]");
		expect(renderedLines.length).toBeGreaterThan(0);
		expect(renderedLines.length).toBeLessThan(count);
	});

	it("shares a single MutationObserver across many useAppliedTheme() subscribers", () => {
		const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
		const probes: string[] = [];
		function Probe({ idx }: { idx: number }) {
			const theme = useAppliedTheme();
			probes[idx] = theme;
			return <span data-theme-probe={theme} />;
		}
		const { unmount } = render(
			<div>
				{Array.from({ length: 24 }, (_, idx) => (
					<Probe key={idx} idx={idx} />
				))}
			</div>,
		);
		expect(observeSpy.mock.calls.length).toBeLessThanOrEqual(1);
		unmount();
		observeSpy.mockRestore();
	});
});

describe("Area 4: Trace two-pointer breakdown and ViewportChannel", () => {
	it("computes betweenCalls identically to an O(T*R) reference across overlapping and unsorted turns", () => {
		const T0 = 1_800_000_000_000;
		const turns: TraceTurn[] = [
			{
				index: 2,
				startSeq: 20,
				endSeq: 29,
				at: T0 + 2_000,
				durationMs: 1_000,
				userText: "t2",
				modelCalls: 1,
				toolCalls: 0,
				toolErrors: 0,
				cost: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			{
				index: 0,
				startSeq: 1,
				endSeq: 9,
				at: T0,
				durationMs: 1_500,
				userText: "t0",
				modelCalls: 1,
				toolCalls: 1,
				toolErrors: 0,
				cost: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			{
				index: 1,
				startSeq: 10,
				endSeq: 19,
				at: T0 + 1_200,
				durationMs: 1_000,
				userText: "t1",
				modelCalls: 1,
				toolCalls: 0,
				toolErrors: 0,
				cost: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		];
		const records: TraceRecord[] = [
			{ kind: "llm", seq: 2, turn: 0, start: T0 + 100, end: T0 + 600, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
			{ kind: "tool", seq: 3, turn: 0, callId: "c1", name: "read", isError: false, start: T0 + 700, end: T0 + 1_100 },
			{ kind: "llm", seq: 11, turn: 1, start: T0 + 1_300, end: T0 + 1_800, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
			{ kind: "llm", seq: 21, turn: 2, start: T0 + 2_400, end: T0 + 2_800, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
		];
		const trace: SessionTrace = { sessionId: "s", startedAt: T0, lastAt: T0 + 3_000, turns, records, children: [] };
		// Per-turn uncovered time (matching original O(T*R) loop semantics):
		// turn 0 [0,1500]: 1500 - (500+400+200) = 400
		// turn 1 [1200,2200]: 1000 - 500 = 500
		// turn 2 [2000,3000]: 1000 - 400 = 600 -> total 1500
		expect(betweenCalls(trace)).toBe(1_500);
		expect(buildBreakdown({ trace, mode: "one" }).between).toBe(1_500);
		// Window clipping [500, 2500]:
		// turn 0 [500,1500]: 1000 - (100+400+200) = 300
		// turn 1 [1200,2200]: 1000 - 500 = 500
		// turn 2 [2000,2500]: 500 - 100 = 400 -> total 1200
		expect(betweenCalls(trace, undefined, { start: T0 + 500, end: T0 + 2_500 })).toBe(1_200);
	});

	it("notifies ViewportChannel subscribers only when values actually change", () => {
		const channel = createViewportChannel();
		const spy = vi.fn();
		const unsub = channel.subscribe(spy);
		channel.set({ start: 10, end: 20 });
		channel.set({ start: 10, end: 20 });
		expect(spy).toHaveBeenCalledTimes(1);
		channel.set({ start: 10, end: 25 });
		expect(spy).toHaveBeenCalledTimes(2);
		expect(channel.get()).toEqual({ start: 10, end: 25 });
		unsub();
		channel.set(undefined);
		expect(spy).toHaveBeenCalledTimes(2);
	});
});

describe("Area 5: StreamingMarkdown freezing, plain large fences, and virtualized InteractiveMarkdownTable", () => {
	it("freezes Heading+List and List+Paragraph identically to cold full parses across every prefix", () => {
		const docs = [
			"# Heading\n- bullet 1\n- bullet 2\n\nParagraph after list\n\n## Second\n1. one\n2. two\n\nFinal text",
			"- item A\n\n  indented para\n\n- item B\n\nUnindented paragraph\n\n```ts\nconst ok = 1;\n```\n\nTail",
		];
		for (const doc of docs) {
			for (let len = 1; len <= doc.length; len++) {
				const slice = doc.slice(0, len);
				const inc = splitMarkdownBlocks(slice);
				for (let slot = 0; slot < 5; slot++) splitMarkdownBlocks(`__bust_${len}_${slot}__`);
				const cold = splitMarkdownBlocks(slice);
				expect(inc).toEqual(cold);
			}
		}
	});

	it("renders large unclosed streaming code fences (>4 KiB) plain until closed and short-circuits !streaming to settled Markdown", () => {
		const bigOpenFence = `\`\`\`ts\n${"const a = 1;\n".repeat(400)}`;
		const { container, rerender } = render(<StreamingMarkdown text={bigOpenFence} streaming reducedMotion />);
		expect(container.querySelector("[data-streaming-large-fence='true']")).not.toBeNull();

		rerender(<StreamingMarkdown text={`${bigOpenFence}\`\`\``} streaming={false} reducedMotion />);
		expect(container.querySelector("[data-streaming-large-fence='true']")).toBeNull();
		expect(container.querySelector("[data-code-block]")).not.toBeNull();

		// Mounting with streaming=false short-circuits directly to settled Markdown.
		const settled = render(<StreamingMarkdown text={"# Hello\n\nWorld"} streaming={false} />);
		expect(settled.container.querySelector("[data-streaming-markdown='settled']")).not.toBeNull();
	});

	it("virtualizes InteractiveMarkdownTable tbody when rows > 100 and sorts ISO dates cleanly", () => {
		const rowCount = TABLE_VIRTUALIZE_THRESHOLD + 80;
		const lines = ["| Name | Updated | Score |", "| --- | --- | ---: |"];
		for (let i = 0; i < rowCount; i++) {
			const day = String((i % 28) + 1).padStart(2, "0");
			const month = String((i % 12) + 1).padStart(2, "0");
			lines.push(`| Row ${i} | 2026-${month}-${day} | ${rowCount - i} |`);
		}
		const { container } = render(<Markdown text={lines.join("\n")} />);
		const wrap = container.querySelector<HTMLElement>("[data-markdown-table-interactive='true']")!;
		expect(wrap).not.toBeNull();
		expect(wrap.dataset.markdownTableVirtualized).toBe("true");
		const dataRows = wrap.querySelectorAll("tbody tr:not([aria-hidden='true'])");
		expect(dataRows.length).toBeGreaterThan(0);
		expect(dataRows.length).toBeLessThan(rowCount);

		// ISO date column sort ascending places earliest date first.
		fireEvent.click(wrap.querySelector("[data-md-table-sort='1']")!);
		const firstDateCell = wrap.querySelector("tbody tr:not([aria-hidden='true']) td:nth-child(2)");
		expect(firstDateCell?.textContent).toBe("2026-01-01");
	});
});

describe("Area 6: AgentTree & ActiveSessions virtualization, BandNav MutationObserver scope, and pre-normalized docs search", () => {
	it("virtualizes large AgentTree families to keep rendered DOM rows bounded", async () => {
		const restore = mockLayout({ viewport: 400, rowHeight: 32 });
		try {
			const children: ChildSession[] = [];
			const sessions: FakeSession[] = [];
			for (let i = 0; i < 200; i++) {
				const id = `w-${i}`;
				const detail = summary(id, {
					parentSessionId: "root",
					link: { kind: "subagent", parentSessionId: "root", agentType: "worker", description: `Worker ${i}` },
					startedAt: iso(i * 1_000),
					lastAt: iso(i * 1_000 + 500),
					durationMs: 500,
				});
				const { children: _c, ...listed } = detail;
				children.push(listed);
				sessions.push({ detail, entries: [entry(0, header(id)), entry(1, userMessage(`Work ${i}`))], turns: [turn(0, 1, 1)] });
			}
			const rootDetail: SessionDetail = summary("root", { title: "Big family", childCount: children.length, children });
			sessions.unshift({
				detail: rootDetail,
				entries: [entry(0, header("root")), entry(1, userMessage("Root"))],
				turns: [turn(0, 1, 1)],
			});

			renderApp("/s/root?view=agents", createFakeServer({ sessions }).fetch);
			await waitFor(() => expect(document.querySelectorAll("[data-tree-node]").length).toBeGreaterThan(0), firstRender);
			const renderedNodes = document.querySelectorAll("[data-tree-node]").length;
			expect(renderedNodes).toBeLessThan(100);
		} finally {
			restore();
		}
	});

	it("virtualizes large ActiveSessions event feeds (>40 items) without reading scrollHeight on event text", async () => {
		const restore = mockLayout({ viewport: 400, rowHeight: 72 });
		try {
			const count = EVENT_VIRTUALIZE_THRESHOLD + 160;
			const relayEvents = Array.from({ length: count }, (_, i) => relayEvent(`ev-${i}`, i * 1_000, { text: `Message body ${i}` }));
			renderApp("/active", createFakeServer({ relayEvents }).fetch);
			await waitFor(() => expect(document.querySelectorAll("[data-relay-event]").length).toBeGreaterThan(0), firstRender);
			const renderedEvents = document.querySelectorAll("[data-relay-event]").length;
			expect(renderedEvents).toBeLessThan(count);
		} finally {
			restore();
		}
	});

	it("observes BandNav mutations without subtree:true", () => {
		const origRO = globalThis.ResizeObserver;
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				disconnect() {}
				unobserve() {}
			},
		);
		const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
		try {
			const { unmount } = render(
				<BandNav label="Main">
					<a href="/">Sessions</a>
					<div data-band-end="">
						<input aria-label="Search" />
					</div>
				</BandNav>,
			);
			expect(observeSpy).toHaveBeenCalled();
			for (const [, options] of observeSpy.mock.calls) {
				expect(options?.subtree).toBeFalsy();
			}
			unmount();
		} finally {
			observeSpy.mockRestore();
			vi.stubGlobal("ResizeObserver", origRO);
		}
	});

	it("precomputes normalizedSearchText in loadDocsData and returns identical searchDocs results", async () => {
		const data = await loadDocsData();
		expect(data.pages.length).toBeGreaterThan(0);
		for (const page of data.pages) {
			expect(typeof page.normalizedSearchText).toBe("string");
			expect(page.normalizedSearchText!.length).toBeGreaterThan(0);
		}
		const stripped = {
			...data,
			pages: data.pages.map(({ normalizedSearchText: _n, ...page }) => page),
		};
		for (const q of ["/commit", "orchestration", "relay", "PIKA_RELAY", "installation"]) {
			expect(searchDocs(data, q)).toEqual(searchDocs(stripped, q));
		}
	});
});
