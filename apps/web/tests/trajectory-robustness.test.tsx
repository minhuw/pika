import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildSession, Entry } from "../src/lib/types";
import { foldGaps, layoutOverview, makeScale, overviewLanes, traceIntervals } from "../src/trace/axis";
import { assistantMessage, entry, header, summary, toolCall, turn, userMessage } from "./support/fixtures";
import { installMatchMedia } from "./support/media";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer, type FakeSession, traceOf } from "./support/server";
import { entryCalls, inspector, key, manyTurns, row, rows, selected, session, slideOver } from "./support/trajectory";

const q = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const pane = () => q("[data-ledger] [data-scroll-pane]")!;
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (el: Element) => fireEvent.click(el);
const clickBtn = (name: string | RegExp, root?: HTMLElement) => click((root ? within(root) : screen).getByRole("button", { name }));
const waitEl = (sel: string, opts = firstRender) =>
	waitFor(() => {
		const el = q(sel);
		expect(el).not.toBeNull();
		return el!;
	}, opts);
const open = (path: string, opts: Parameters<typeof createFakeServer>[0] = { sessions: [session()] }) => {
	const server = createFakeServer(opts);
	return { server, ...renderApp(path, server.fetch) };
};
const scrollPane = (top: number) => {
	const node = pane();
	act(() => {
		node.scrollTop = Math.max(0, Math.min(top, node.scrollHeight - node.clientHeight));
		node.dispatchEvent(new Event("scroll"));
	});
};
async function traceFetches(server: { calls: string[] }, id: string, count: number) {
	const fetched = () => server.calls.filter((c) => c === `/api/v1/sessions/${id}/trace`).length;
	for (let waited = 0; fetched() < count && waited <= 15_000; waited += 500) await advance(500);
	await waitFor(() => expect(fetched()).toBe(count));
}
async function withFakeTimers(fn: () => Promise<void>, reducedMotion = false) {
	const restoreMedia = reducedMotion ? installMatchMedia((query) => query.includes("reduce")) : undefined;
	vi.useFakeTimers({ shouldAdvanceTime: true });
	try {
		await fn();
	} finally {
		vi.useRealTimers();
		restoreMedia?.();
	}
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("a trace with missing times", () => {
	function spawning(): FakeSession[] {
		const now = Date.now();
		const iso = (ms: number) => new Date(now - 30_000 + ms).toISOString();
		const child = (id: string, callId: string, entryCount: number): ChildSession => ({
			...summary(id, {
				parentSessionId: "p",
				entryCount,
				startedAt: iso(2000),
				lastAt: iso(entryCount ? 9000 : 2000),
				title: `Child ${id}`,
			}),
			parentToolCallId: callId,
			link: { kind: "subagent", parentSessionId: "p", parentToolCallId: callId, agentType: "worker", description: `Work ${id}` },
		});
		const children = [child("fresh", "call_new", 0), child("wf_a", "call_wf", 0), child("wf_b", "call_wf", 3)];
		const entries: Entry[] = [
			entry(0, header("p")),
			entry(1, userMessage("Delegate", now - 30_000)),
			entry(
				2,
				assistantMessage(
					[
						toolCall("call_new", "Agent", { subagent_type: "worker", description: "Fix tests" }),
						toolCall("call_wf", "SubagentWorkflow", { name: "fanout" }),
					],
					now - 28_000,
				),
			),
		];
		const empty = (id: string, entryCount = 0): FakeSession => ({
			detail: summary(id, { entryCount, parentSessionId: "p" }),
			entries: [],
			turns: [],
		});
		return [
			{
				detail: summary("p", { title: "Delegating", entryCount: entries.length, lastAt: iso(2000), childCount: children.length, children }),
				entries,
				turns: [turn(0, 1, 2, { userText: "Delegate", at: iso(0), durationMs: 2000, modelCalls: 1, toolCalls: 2 })],
			},
			empty("fresh"),
			empty("wf_a"),
			empty("wf_b", 3),
		];
	}

	it("renders a subagent that just started in the trajectory, the inspector, and the transcript's overview", async () => {
		const errors = vi.spyOn(console, "error");
		const sessions = spawning();
		const trace = traceOf(sessions[0]);
		expect(trace.children.map((c) => [c.sessionId, c.startedAt === undefined])).toEqual([
			["fresh", true],
			["wf_a", true],
			["wf_b", false],
		]);
		open("/s/p", { sessions });
		const workflow = await waitFor(() => row("[data-kind='agent'][data-seq='2'][data-running]:not([data-depth])"), firstRender);
		expect([
			q("[data-overview]") !== null,
			layoutOverview(trace, makeScale(foldGaps(traceIntervals(trace)), 800), overviewLanes())
				.filter((i) => i.lane === "agents")
				.map((i) => i.childId)
				.sort(),
		]).toEqual([true, ["fresh", "wf_a", "wf_b"]]);
		clickBtn("Expand subagent", rows().find((n) => n.textContent?.includes("fanout"))!);
		const fresh = await waitFor(() => row("[data-record='child'][data-child='wf_a']"));
		expect(fresh.textContent).toContain("—");
		click(fresh);
		await waitFor(() => expect(inspector().textContent).toContain("Work wf_a"));
		expect(inspector().textContent).toContain("—");
		clickBtn("Expand subagent", workflow);
		await waitEl("[data-ledger-status='empty']", undefined);
		for (const bad of ["NaN", "Invalid Date", "1970"]) expect(document.body.textContent).not.toContain(bad);
		click(screen.getByRole("radio", { name: "Transcript" }));
		await waitEl("[data-transcript-overview] [data-overview]", undefined);
		expect([
			q("[data-trajectory-error], [data-overview-error]"),
			errors.mock.calls.some((c) => String(c[0]).includes("failed to render")),
		]).toEqual([null, false]);
	});

	it("shows a calm error with a link to the transcript when the trajectory cannot render, and logs it", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const fixture = session();
		open("/s/t1", { sessions: [fixture], traces: { t1: { ...traceOf(fixture), children: [null] } } });
		expect(await screen.findByText("The trajectory view could not be shown", {}, firstRender)).toBeTruthy();
		expect(errors.mock.calls.some((c) => String(c[0]).includes("pika: the trajectory view failed to render"))).toBe(true);
		expect(screen.getByRole("heading", { name: "Fix the flaky test", level: 1 })).toBeTruthy();
		click(screen.getByRole("link", { name: "Open the transcript" }));
		await waitEl("[data-turn-list]", undefined);
		await waitEl("[data-transcript-overview] [data-overview-error]", undefined);
		expect(errors.mock.calls.some((c) => String(c[0]).includes("pika: the transcript's timeline failed to render"))).toBe(true);
		expect(await screen.findByText("Thanks", { selector: "[data-turn] p" })).toBeTruthy();
	});
});

describe("keyboard scope", () => {
	it("moves through the ledger only from the ledger or the page, never from controls or the inspector", async () => {
		open("/s/t1");
		await waitFor(() => expect(rows()).toHaveLength(9), firstRender);
		const replay = q("[data-replay]")!;
		const speed = within(replay).getByRole("button", { name: "60×" });
		// Base UI roving-focus widgets (the replay-speed SegmentedControl and the View RadioGroup) own the
		// arrow keys (and Enter/Space activation on the radio) themselves, so those keys are
		// default-prevented by the control, never by the ledger; the remaining ledger keys must pass
		// through untouched on every control target, and the ledger selection must not move either way.
		for (const target of [
			speed,
			screen.getByRole("radio", { name: "Trajectory" }),
			within(q("[data-session-header]")!).getByRole("link", { name: "pika" }),
		]) {
			const roving = target === speed || target.getAttribute("role") === "radio";
			for (const name of ["j", "k", "[", "]"])
				expect(fireEvent.keyDown(target, { key: name }), `${name} on ${target.textContent}`).toBe(true);
			// Arrow/Enter keys are not fired at roving controls: Base UI would move real focus/selection
			// in jsdom as a side effect, perturbing the ledger assertions below.
			if (!roving) {
				for (const name of ["ArrowDown", "ArrowUp", "ArrowRight", "Enter"])
					expect(fireEvent.keyDown(target, { key: name }), `${name} on ${target.textContent}`).toBe(true);
			}
			if (!roving) expect(fireEvent.keyDown(target, { key: "ArrowLeft" }), `ArrowLeft on ${target.textContent}`).toBe(true);
		}
		expect(selected()).toBeNull();
		const listbox = screen.getByRole("listbox", { name: "Session records" });
		expect(fireEvent.keyDown(listbox, { key: "j" })).toBe(false);
		await waitFor(() => expect(selected()?.dataset.seq).toBe("2"));
		fireEvent.keyDown(listbox, { key: "j" });
		await waitFor(() => expect(selected()?.dataset.kind).toBe("shell"));
		for (const target of [within(inspector()).getByRole("tab", { name: "Input" }), q("[data-scroll-pane]", inspector())!]) {
			for (const name of ["ArrowDown", "ArrowUp", "Enter", "j"]) expect(fireEvent.keyDown(target, { key: name })).toBe(true);
		}
		expect([selected()?.dataset.kind, fireEvent.keyDown(speed, { key: "/" }), document.activeElement]).toEqual([
			"shell",
			false,
			screen.getByRole("searchbox", { name: "Filter records" }),
		]);
		expect(screen.getByRole("heading", { name: "Fix the flaky test", level: 1 })).toBeTruthy();
		clickBtn("Replay the session", replay);
		await waitFor(() => expect(replay.dataset.status).toBe("playing"));
		fireEvent.keyDown(within(replay).getByRole("button", { name: "Pause replay" }), { key: "Escape" });
		await waitFor(() => expect(replay.dataset.status).toBe("stopped"));
	});

	it("leaves j, k, and / to the transcript and the site search there", async () => {
		localStorage.setItem("pika-session-view", "transcript");
		open("/s/t1");
		await waitEl("[data-turn='1']");
		for (const [k, expected] of [
			["j", "0"],
			["j", "1"],
			["k", "0"],
		] as const) {
			key(k);
			await waitFor(() => expect(q("[data-turn][data-active]")?.dataset.turn).toBe(expected));
		}
		key("/");
		expect(await screen.findByRole("searchbox", { name: /Search/ })).toBeTruthy();
	});
});

describe("a selected record in a live session", () => {
	it("shows a running tool's result in the inspector once it arrives", () =>
		withFakeTimers(async () => {
			const now = Date.now();
			const at = (ms: number) => new Date(now - 60_000 + ms).toISOString();
			const raw = (seq: number, id: string, message: Record<string, unknown>, ms: number) =>
				entry(seq, { type: "message", id, message, timestamp: at(ms) } as never);
			const fixture: FakeSession = {
				detail: summary("live", { title: "Live session", lastAt: at(5000), entryCount: 3, startedAt: at(0) }),
				entries: [
					entry(0, header("live")),
					raw(1, "u", { role: "user", content: "Go", timestamp: now - 60_000 }, 0),
					raw(
						2,
						"a",
						{
							role: "assistant",
							content: [toolCall("run", "bash", { command: "make check" })],
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
							timestamp: now - 59_000,
						},
						1000,
					),
				],
				turns: [turn(0, 1, 2, { userText: "Go", at: at(0), durationMs: 1000 })],
			};
			const { server } = open("/s/live", { sessions: [fixture] });
			click(await waitFor(() => row("[data-kind='shell'][data-running]"), firstRender));
			click(within(inspector()).getByRole("tab", { name: "Output" }));
			await waitFor(() => expect(inspector().textContent).toContain("No result recorded."));
			fixture.entries.push(
				raw(
					3,
					"r",
					{
						role: "toolResult",
						toolCallId: "run",
						toolName: "bash",
						content: [{ type: "text", text: "all checks passed" }],
						isError: false,
						timestamp: now - 2000,
					},
					58_000,
				),
			);
			fixture.turns[0] = { ...fixture.turns[0], endSeq: 3 };
			fixture.detail = { ...fixture.detail, entryCount: 4, lastAt: new Date().toISOString() };
			await traceFetches(server, "live", 2);
			await waitFor(() => expect(inspector().textContent).toContain("all checks passed"));
			expect([
				entryCalls(server.calls).includes("/api/v1/sessions/live/entries?from=3&to=3&limit=1"),
				row("[data-kind='shell']").dataset.running,
				selected()?.dataset.kind,
			]).toEqual([true, undefined, "shell"]);
		}));
});

describe("replay", () => {
	it("follows the playhead into collapsed turns for the replay only, without selecting or sliding the inspector over", () =>
		withFakeTimers(async () => {
			open("/s/many", { sessions: [manyTurns("many")] });
			await waitFor(() => expect(rows().map((n) => n.dataset.turnIndex)).toEqual(["42", "43", "44"]), firstRender);
			clickBtn("Replay the session");
			await advance(700);
			const current = await waitEl("[data-replay-current]", undefined);
			expect([
				current.dataset.turnIndex,
				current.getAttribute("aria-selected"),
				selected(),
				slideOver()?.dataset.slideOver,
				slideOver()?.hasAttribute("inert"),
			]).toEqual(["0", "false", null, "closed", true]);
			key("Escape");
			await waitFor(() => expect(rows().map((n) => n.dataset.turnIndex)).toEqual(["42", "43", "44"]));
			expect(selected()).toBeNull();
		}, true));

	it("drops a reveal whose record a filter hides, instead of revealing it when the filter clears", async () => {
		const fixture = session();
		open("/s/t1", { sessions: [fixture] });
		await waitFor(() => expect(rows()).toHaveLength(9), firstRender);
		const filter = screen.getByRole("searchbox", { name: "Filter records" });
		fireEvent.change(filter, { target: { value: "grep" } });
		await waitFor(() => expect(rows().map((n) => n.dataset.kind)).toEqual(["read"]));
		const trace = traceOf(fixture);
		const edit = layoutOverview(trace, makeScale(foldGaps(traceIntervals(trace)), 800), overviewLanes()).find(
			(i) => i.key === "t:t1:c_edit",
		)!;
		const at = { clientX: (edit.x0 + edit.x1) / 2, clientY: (edit.y0 + edit.y1) / 2, button: 0 };
		fireEvent.pointerDown(q("[data-overview-plot]")!, at);
		fireEvent.pointerUp(q("[data-overview-plot]")!, at);
		await act(async () => {});
		expect(selected()).toBeNull();
		fireEvent.change(filter, { target: { value: "" } });
		await waitFor(() => expect(rows()).toHaveLength(9));
		await act(async () => {});
		expect([selected(), q("[data-highlighted]")]).toEqual([null, null]);
	});
});

describe("the live tail", () => {
	beforeEach(() => {
		restore();
		restore = mockLayout({ viewport: 400, rowHeight: 34 });
	});

	it("opens a finished session at the top and a live one at its tail", async () => {
		const done = open("/s/done", { sessions: [manyTurns("done")] });
		await waitEl("[data-turn='0'][data-turn-head]");
		expect(pane().scrollTop).toBe(0);
		done.unmount();
		open("/s/live", { sessions: [manyTurns("live", 45, { lastAt: new Date().toISOString() })] });
		await waitFor(() => expect(pane().scrollTop).toBeGreaterThan(0), firstRender);
		expect([pane().scrollTop, row("[data-seq='90']").textContent]).toEqual([
			pane().scrollHeight - pane().clientHeight,
			expect.stringContaining("Answer 44"),
		]);
	});

	it("follows arriving records only from the tail, and neither scrolls nor fades in rows that expanding reveals", () =>
		withFakeTimers(async () => {
			const fixture = manyTurns("live", 45, { lastAt: new Date().toISOString() });
			const { server } = open("/s/live", { sessions: [fixture] });
			await waitFor(() => expect(pane().scrollTop).toBeGreaterThan(0), firstRender);
			const bottom = () => pane().scrollHeight - pane().clientHeight;
			const top = pane().scrollTop;
			expect(top).toBe(bottom());
			clickBtn("Collapse all");
			click(await screen.findByRole("button", { name: "Expand all" }));
			await waitFor(() => expect(bottom()).toBeGreaterThan(top + 400));
			expect([pane().scrollTop, q(".row-in")]).toEqual([top, null]);
			const append = (n: number) => {
				const seq = fixture.entries.length;
				fixture.entries.push(
					entry(seq, userMessage(`Question ${n}`, n * 10_000)),
					entry(seq + 1, assistantMessage([{ type: "text", text: `Answer ${n}` }], n * 10_000 + 2000)),
				);
				fixture.turns.push(turn(n, seq, seq + 1, { userText: `Question ${n}`, at: new Date(n * 10_000).toISOString(), durationMs: 2000 }));
				fixture.detail = { ...fixture.detail, entryCount: fixture.entries.length, lastAt: new Date().toISOString() };
			};
			const beforeAppend = bottom();
			append(45);
			await traceFetches(server, "live", 2);
			await waitFor(() => expect(bottom()).toBeGreaterThan(beforeAppend));
			expect(pane().scrollTop).toBe(top);
			scrollPane(bottom());
			append(46);
			await traceFetches(server, "live", 3);
			await waitFor(() => expect(pane().scrollTop).toBe(bottom()));
			expect((await waitFor(() => row("[data-seq='94']"))).classList).toContain("row-in");
		}));
});

describe("accessibility", () => {
	it("gives turn headers an option role and an id, and points aria-activedescendant only at a rendered row", async () => {
		restore();
		restore = mockLayout({ viewport: 400, rowHeight: 34 });
		open("/s/many", { sessions: [manyTurns("many")] });
		const listbox = await screen.findByRole("listbox", { name: "Session records" }, firstRender);
		click(await screen.findByRole("button", { name: "Collapse all" }));
		click(await screen.findByRole("button", { name: "Expand all" }));
		await waitFor(() => expect(rows().length).toBeGreaterThan(5));
		const options = within(listbox).getAllByRole("option");
		const heads = options.filter((o) => o.hasAttribute("data-turn-head"));
		expect([
			heads.length > 0,
			heads[0].getAttribute("aria-label"),
			options.every((o) => o.id && document.getElementById(o.id) === o),
		]).toEqual([true, expect.stringMatching(/^Turn \d+: Question \d+$/), true]);
		fireEvent.keyDown(listbox, { key: "j" });
		await waitFor(() => expect(selected()).not.toBeNull());
		const id = listbox.getAttribute("aria-activedescendant");
		expect([id, document.getElementById(id!)]).toEqual([selected()!.id, selected()]);
		scrollPane(pane().scrollHeight);
		await waitFor(() => expect(selected()).toBeNull());
		expect(listbox.hasAttribute("aria-activedescendant")).toBe(false);
	});

	it("keeps the closed slide-over inert and returns focus to the ledger when it closes", async () => {
		open("/s/t1");
		await waitFor(() => expect(rows()).toHaveLength(9), firstRender);
		const aside = slideOver()!;
		expect([aside.hasAttribute("inert"), aside.getAttribute("aria-hidden")]).toEqual([true, "true"]);
		click(row("[data-kind='shell']"));
		await waitFor(() => expect(aside.dataset.slideOver).toBe("open"));
		expect([aside.hasAttribute("inert"), aside.hasAttribute("aria-hidden")]).toEqual([false, false]);
		key("Enter");
		await waitFor(() => expect(document.activeElement).toBe(inspector()));
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		await waitFor(() => expect(aside.dataset.slideOver).toBe("closed"));
		expect([aside.hasAttribute("inert"), document.activeElement, selected()?.dataset.kind]).toEqual([
			true,
			screen.getByRole("listbox", { name: "Session records" }),
			"shell",
		]);
	});
});

describe("transcript deep links", () => {
	it("opens the tool call whose result `?seq=` names, and only that one", async () => {
		open("/s/t1?view=transcript&seq=5");
		const target = await waitEl("[data-entry-seq='4'][data-highlighted]");
		await waitFor(() => expect(q("[data-tool='read'] > button", target)!.getAttribute("aria-expanded")).toBe("true"));
		expect([
			target.textContent,
			q("[data-tool-name='grep'] > button")!.getAttribute("aria-expanded"),
			document.querySelectorAll("[data-highlighted]").length,
		]).toEqual([expect.stringContaining("export const base"), "false", 1]);
	});
});
