import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo } from "../src/nodes/contract";
import { RAIL_KEY } from "../src/nodes/workspace/AgentRail";
import { shortNeeds } from "../src/nodes/workspace/inbox";
import { gitCheckout, rail } from "./support/checkouts";
import { DEFAULT_REPO, makeAgent, makeNodeView } from "./support/workspace";
import { mountWorkspacePage, RailHarness } from "./support/workspaceMount";

const REPO = gitCheckout("a", DEFAULT_REPO);
const RAIL = rail("mac", [REPO]);
const HOUR = 3_600_000;
const agent = (id: string, extra: Partial<AgentInfo> = {}) =>
	makeAgent(id, { checkoutId: REPO.id, worktreePath: DEFAULT_REPO, createdAt: 1, ...extra });
const waiting = (id: string, hours: number, extra: Partial<AgentInfo> = {}) =>
	agent(id, {
		runState: "waiting_approval",
		pendingRequests: [{ id: `req-${id}`, method: "confirm", title: "Run it?", message: "", createdAt: Date.now() - hours * HOUR }],
		...extra,
	});
/** w1 has waited longest; listed the other way round, with the last activity in the opposite order. */
const waitingSet = (count: number) =>
	Array.from({ length: count }, (_, i) => waiting(`w${i + 1}`, count - i, { updatedAt: Date.now() - i * HOUR })).reverse();

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const group = () => q("[data-pinned-needs-you], [data-rail-section='needs']")!;
const rows = () =>
	[...group().querySelectorAll<HTMLElement>("li [data-sidebar-row]")].map((row) => row.dataset.sidebarRow!.split("agent:")[1]);
const more = () => q<HTMLButtonElement>("[data-needs-more]", group());
const w = (...numbers: number[]) => numbers.map((n) => `w${n}`);
const mount = (agents: AgentInfo[], props: Partial<Parameters<typeof RailHarness>[0]> = {}) => {
	const element = (next: Partial<Parameters<typeof RailHarness>[0]>) => (
		<RailHarness nodes={[makeNodeView("mac", agents)]} railNodeOf={() => RAIL} {...props} {...next} />
	);
	const view = render(element({}));
	const stored = JSON.parse(localStorage.getItem(RAIL_KEY) ?? "{}") as { view?: string };
	const bell = q<HTMLButtonElement>("[data-rail-needs-filter]", view.container);
	if (stored.view !== "recents" && bell?.getAttribute("aria-pressed") === "false") fireEvent.click(bell);
	return { ...view, update: (next: Partial<Parameters<typeof RailHarness>[0]>) => view.rerender(element(next)) };
};

let scrolled: string[] = [];
beforeEach(() => {
	localStorage.clear();
	scrolled = [];
	Element.prototype.scrollIntoView = function (this: Element) {
		scrolled.push((this as HTMLElement).dataset.sidebarRow ?? "");
	};
});
afterEach(() => localStorage.clear());

describe.each(["project", "recents"])("What needs you, grouped by %s", (view) => {
	beforeEach(() => localStorage.setItem(RAIL_KEY, JSON.stringify({ view })));

	it("shows the five that have waited longest, and how many more there are", () => {
		mount(waitingSet(10));
		expect(rows()).toEqual(w(1, 2, 3, 4, 5));
		expect([more()!.tagName, more()!.type, more()!.textContent, more()!.getAttribute("aria-expanded")]).toEqual([
			"BUTTON",
			"button",
			"5 more",
			"false",
		]);
		expect(more()!.getAttribute("aria-label")).toBe("5 more agents that need you");
		expect(group().contains(document.getElementById(more()!.getAttribute("aria-controls")!))).toBe(true);
	});

	it("stands on one amber ground with its heading and the rest, and only while something waits", () => {
		const { unmount } = mount(waitingSet(7));
		const grounds = () => [...document.querySelectorAll("[data-rail-list] .bg-yellow-soft")];
		expect(grounds()).toEqual([group()]);
		expect([group().contains(q("[data-needs-count]")), group().contains(more())]).toEqual([true, true]);
		fireEvent.click(more()!);
		expect([rows().length, group().contains(more()), grounds().length]).toEqual([7, true, 1]);
		unmount();
		mount([agent("idle")]);
		expect([grounds(), q("[data-pinned-needs-you], [data-rail-section='needs']")]).toEqual([[], null]);
	});

	it("has no such row at five or fewer", () => {
		const { unmount } = mount(waitingSet(5));
		expect([rows(), more()]).toEqual([w(1, 2, 3, 4, 5), null]);
		unmount();
		mount(waitingSet(6));
		expect([rows().length, more()!.textContent]).toEqual([5, "1 more"]);
	});

	it("opens the rest in place with the focus on the first of them, and closes with the focus on the button", () => {
		mount(waitingSet(8));
		const button = more()!;
		button.focus();
		fireEvent.click(button);
		expect(rows()).toEqual(w(1, 2, 3, 4, 5, 6, 7, 8));
		expect([button.isConnected, button.getAttribute("aria-expanded"), button.textContent]).toEqual([true, "true", "Fewer"]);
		expect(document.activeElement).toBe(group().querySelectorAll("li [data-sidebar-row]")[5]);
		button.focus();
		scrolled = [];
		fireEvent.click(button);
		expect([rows(), button.getAttribute("aria-expanded")]).toEqual([w(1, 2, 3, 4, 5), "false"]);
		expect([document.activeElement === button, scrolled]).toEqual([true, [button.dataset.sidebarRow]]);
	});

	it("is a row of the list for the arrow keys", () => {
		mount(waitingSet(7));
		q("li:last-child [data-sidebar-row]", group())!.focus();
		const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
		press("ArrowDown");
		expect(document.activeElement).toBe(more());
		press("ArrowRight");
		expect([rows().length, (document.activeElement as HTMLElement).dataset.sidebarRow]).toEqual([7, expect.stringContaining("agent:w6")]);
	});

	it("keeps the open one among at most five when it would be hidden, also in its place when all are shown", () => {
		const { update } = mount(waitingSet(9), { selected: "mac\nagent:w8" });
		expect([rows(), more()!.textContent]).toEqual([w(1, 2, 3, 4, 8), "4 more"]);
		expect(group().querySelector("[aria-current='true']")!.closest("li")).toBe(group().querySelectorAll("li")[4]);
		fireEvent.click(more()!);
		expect(rows()).toEqual(w(1, 2, 3, 4, 5, 6, 7, 8, 9));
		fireEvent.click(more()!);
		update({ selected: "mac\nagent:w2" });
		expect(rows()).toEqual(w(1, 2, 3, 4, 5));
	});

	it("has no border and no box inside its amber ground, with the dot and the number as the row of the bots has them", () => {
		mount(waitingSet(3));
		expect(group().className.replace("bg-yellow-soft", "")).not.toMatch(/bg-|border|p-1/);
		const count = q("[data-needs-count]", group())!;
		expect([count.textContent, count.className.includes("text-yellow"), q(".bg-yellow-glyph", count) !== null]).toEqual(["3", true, true]);
	});
});

describe("The rows of what needs you", () => {
	it("keep their click and their menu when they were hidden", () => {
		const onAgent = vi.fn();
		mount(waitingSet(7), { onAgent });
		fireEvent.click(more()!);
		const row = q("[data-sidebar-row='needs:mac\\a agent:w7']")!;
		fireEvent.click(row);
		expect(onAgent).toHaveBeenCalledWith("mac\nagent:w7");
		fireEvent.contextMenu(row);
		expect(q("[data-agent-menu]")).not.toBeNull();
	});

	it("are picked by the pure rule without the group", () => {
		expect(shortNeeds(["a", "b", "c", "d", "e"], "e")).toEqual(["a", "b", "c", "d", "e"]);
		expect(shortNeeds(["a", "b", "c", "d", "e", "f", "g"], "g")).toEqual(["a", "b", "c", "d", "g"]);
		expect(shortNeeds(["a", "b", "c", "d", "e", "f"], "elsewhere")).toEqual(["a", "b", "c", "d", "e"]);
	});

	it("reaches the hidden ones with the shortcut, one after the other, and shows each", async () => {
		const { view } = await mountWorkspacePage({ nodeId: "mac", agents: waitingSet(7), initialPath: "/workspace/mac" });
		const bell = q<HTMLButtonElement>("[data-rail-needs-filter]", view.container);
		if (bell?.getAttribute("aria-pressed") === "false") fireEvent.click(bell);
		await waitFor(() => expect(rows().length).toBe(5));
		const seen: string[] = [];
		for (let i = 0; i < 7; i++) {
			const before = q("[data-pinned-needs-you] [aria-current='true']")?.dataset.sidebarRow;
			act(() => void fireEvent.keyDown(document.body, { key: "Enter", code: "Enter", ctrlKey: true, shiftKey: true }));
			await waitFor(() => {
				const now = q("[data-pinned-needs-you] [aria-current='true']")?.dataset.sidebarRow;
				expect(now).toBeDefined();
				expect(now).not.toBe(before);
			});
			seen.push(q("[data-pinned-needs-you] [aria-current='true']")!.dataset.sidebarRow!.split("agent:")[1]!);
			expect(rows().length).toBe(5);
		}
		expect([...seen].sort()).toEqual(w(1, 2, 3, 4, 5, 6, 7));
		view.unmount();
	});
});

describe("The time of a row", () => {
	const slot = (id: string) => q(`[data-agent-row='agent:${id}'] [data-status-slot]`)!;

	it("takes only its own width, and the buttons lie over the end of the row, so that the name keeps its width", () => {
		mount([agent("idle", { updatedAt: Date.now() - 3 * HOUR })]);
		const classes = slot("idle").className.split(" ");
		expect(classes).toEqual(expect.arrayContaining(["shrink-0", "group-hover:opacity-0", "group-has-[:focus-visible]:opacity-0"]));
		expect(slot("idle").className).not.toMatch(/\b(min-)?w-/);
		expect(q("[data-agent-row='agent:idle']")!.parentElement!.querySelector("[data-row-actions]")!.classList.contains("absolute")).toBe(
			true,
		);
		const row = q("[data-agent-row='agent:idle']")!;
		expect(row.className).not.toMatch(/group-hover:|group-has-/);
		expect(row.parentElement!.querySelectorAll("[data-row-actions] button").length).toBe(2);
		expect(classes.some((name) => name === "hidden" || name.endsWith(":hidden"))).toBe(false);
		expect(slot("idle").closest("[aria-hidden]")).toBeNull();
		expect([
			q("[data-agent-row='agent:idle'] [data-agent-label]")!.textContent,
			slot("idle").textContent,
			q("[data-agent-row='agent:idle'] [data-agent-project-tag]")?.textContent,
		]).toEqual(["idle", "3h", "repo"]);
	});

	it("is grey on a row that needs the owner, in the group and in the tree: only the dot and the number are amber", () => {
		mount([waiting("ask", 2)]);
		expect([slot("ask").textContent, slot("ask").className.includes("text-yellow")]).toEqual(["2h", false]);
		const pinned = q("[data-pinned-needs-row='agent:ask'] [data-status-slot]")!;
		expect([pinned.textContent, pinned.className.includes("text-yellow")]).toEqual(["2h", false]);
	});

	it("leaves the full name to the tooltip", () => {
		const name = "Investigate why the relay reconnects every 30 seconds on flaky hotel Wi-Fi";
		mount([waiting("ask", 2, { name })]);
		expect(q("[data-agent-row='agent:ask']")!.dataset.tip).toContain(name);
		expect(q("[data-pinned-needs-row='agent:ask']")!.dataset.tip).toContain(name);
	});

	it("says name, branch, and path on lines of their own, the path once, beside the sidebar", () => {
		mount([waiting("ask", 2)]);
		for (const row of [q("[data-agent-row='agent:ask']")!, q("[data-pinned-needs-row='agent:ask']")!]) {
			const lines = row.dataset.tip!.split("\n");
			expect([lines[0], new Set(lines).size, lines.filter((line) => line.includes("/")).length]).toEqual(["ask", lines.length, 1]);
			expect(row.closest("[data-tip-side='right']")).not.toBeNull();
		}
	});
});

vi.setConfig({ testTimeout: 30_000 });
