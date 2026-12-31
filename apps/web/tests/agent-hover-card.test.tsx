import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemo } from "react";
import type { AgentTelemetrySource } from "../src/components/AgentFace";
import { WorkspaceTooltips } from "../src/nodes/chrome/Tooltips";
import type { AgentTelemetrySnapshot } from "../src/nodes/contract";
import { AgentRail, type RailAgent, railAgents, useInbox } from "../src/nodes/workspace/AgentRail";
import { AgentHoverCardBody } from "../src/nodes/workspace/AgentHoverCard";
import { placeKey } from "../src/nodes/workspace/places";
import { gitCheckout, rail } from "./support/checkouts";
import { DEFAULT_HOME, DEFAULT_REPO, makeAgent, makeNodeView } from "./support/workspace";

const REPO = gitCheckout("a", DEFAULT_REPO);
const RAIL = rail("mac", [REPO]);
const PLACE = placeKey(REPO.id, DEFAULT_REPO);

function Harness({
	agents,
	telemetrySource,
	unreadKeys,
}: {
	agents: ReturnType<typeof makeAgent>[];
	telemetrySource?: AgentTelemetrySource;
	unreadKeys?: ReadonlyMap<string, "finished" | "failed">;
}) {
	const nodes = useMemo(() => [makeNodeView("mac", agents)], [agents]);
	const list = useMemo(
		() =>
			railAgents(nodes, () => PLACE, () => "main · repo").map((item) => {
				const unread = unreadKeys?.get(item.agent.agentId);
				return unread ? { ...item, unread } : item;
			}),
		[nodes, unreadKeys],
	);
	const map = useMemo(() => new Map(list.map((item) => [item.key, item as RailAgent])), [list]);
	const inbox = useInbox(list, undefined, false);
	return (
		<div data-workspace="">
			<div data-activity-rail="">
				<AgentRail
					nodes={nodes}
					agents={map}
					inbox={inbox}
					railNodeOf={() => RAIL}
					homeOf={() => DEFAULT_HOME}
					onHover={() => {}}
					onAgent={() => {}}
					onNode={() => {}}
					onPlace={() => {}}
					canClosePane={() => false}
					onClosePane={() => {}}
					onKill={() => {}}
					{...(telemetrySource ? { telemetrySource } : {})}
				/>
			</div>
		</div>
	);
}

const NOW = Date.now();
const baseAgent = (id: string, overrides: Parameters<typeof makeAgent>[1] = {}) =>
	makeAgent(id, {
		checkoutId: REPO.id,
		worktreePath: DEFAULT_REPO,
		createdAt: NOW - 5 * 60_000,
		updatedAt: NOW - 30_000,
		...overrides,
	});
const over = (el: Element) => fireEvent.pointerOver(el, { pointerType: "mouse", buttons: 0 });
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const card = () => document.querySelector<HTMLElement>("[data-agent-hover-card]");

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
});
afterEach(() => {
	vi.useRealTimers();
	cleanup();
	localStorage.clear();
});

describe("K2 AgentHoverCard timing and interaction", () => {
	it("opens cold at 320ms, switches at 70ms while open, closes at 120ms, stays warm 300ms, then goes cold", () => {
		const { container } = render(
			<Harness
				agents={[
					baseAgent("one", { name: "First agent", runState: "running" }),
					baseAgent("two", { name: "Second agent", runState: "running" }),
					baseAgent("three", { name: "Third agent", runState: "running" }),
				]}
			/>,
		);
		const rowOne = container.querySelector("[data-agent-row='agent:one']")!;
		const rowTwo = container.querySelector("[data-agent-row='agent:two']")!;
		over(rowOne);
		advance(290);
		expect(card()).toBeNull();
		advance(60);
		expect(card()).not.toBeNull();
		expect(card()?.textContent).toContain("First agent");

		// Passing over another row for 40ms does not replace the open card; resting 70ms switches it.
		over(rowTwo);
		advance(40);
		expect(card()?.textContent).toContain("First agent");
		advance(50);
		expect(card()?.textContent).toContain("Second agent");

		fireEvent.pointerLeave(container.querySelector("[data-rail-list]")!);
		advance(80);
		expect(card()).not.toBeNull();
		advance(60);
		expect(card()).toBeNull();

		// Warm within 300ms: opens in 70ms.
		over(rowTwo);
		advance(90);
		expect(card()?.textContent).toContain("Second agent");
		fireEvent.pointerLeave(container.querySelector("[data-rail-list]")!);
		advance(500);

		// Cold again later.
		over(rowTwo);
		advance(100);
		expect(card()).toBeNull();
		advance(260);
		expect(card()?.textContent).toContain("Second agent");
	});

	it("closes and mutes instantly on press, wheel, key, blur and the ⋯ button; never opens on touch", () => {
		const { container } = render(<Harness agents={[baseAgent("one", { runState: "running" }), baseAgent("two", { runState: "running" })]} />);
		const rowOne = container.querySelector("[data-agent-row='agent:one']")!;
		const rowTwo = container.querySelector("[data-agent-row='agent:two']")!;
		over(rowOne);
		advance(330);
		expect(card()).not.toBeNull();

		fireEvent.pointerDown(rowOne);
		expect(card()).toBeNull();
		over(rowOne);
		advance(600);
		expect(card()).toBeNull();
		over(rowTwo);
		advance(400);
		expect(card()?.textContent).toContain("two");

		fireEvent.wheel(window);
		expect(card()).toBeNull();
		advance(500);
		expect(card()).toBeNull();
		fireEvent.pointerLeave(container.querySelector("[data-rail-list]")!);
		advance(400);

		over(rowOne);
		advance(400);
		expect(card()).not.toBeNull();
		fireEvent.keyDown(window, { key: "Escape" });
		expect(card()).toBeNull();
		fireEvent.pointerLeave(container.querySelector("[data-rail-list]")!);
		advance(400);

		over(rowOne);
		advance(400);
		fireEvent.pointerOver(rowOne.querySelector("[data-row-actions] button")!, { pointerType: "mouse", buttons: 0 });
		expect(card()).toBeNull();
		advance(500);
		expect(card()).toBeNull();
		fireEvent.pointerLeave(container.querySelector("[data-rail-list]")!);
		advance(400);

		fireEvent.pointerOver(rowOne, { pointerType: "touch" });
		advance(600);
		expect(card()).toBeNull();
	});

	it("opens after 500ms on keyboard focus and closes on any key", () => {
		const { container } = render(<Harness agents={[baseAgent("one", { runState: "running" })]} />);
		const button = container.querySelector<HTMLButtonElement>("[data-agent-row='agent:one'] [data-sidebar-row]")!;
		act(() => button.focus());
		advance(450);
		expect(card()).toBeNull();
		advance(60);
		expect(card()).not.toBeNull();
		fireEvent.keyDown(window, { key: "a" });
		expect(card()).toBeNull();
	});

	it("warm-switches the hover card face immediately with zero ring carryover between agents", () => {
		const { container } = render(
			<Harness
				agents={[
					baseAgent("done", { name: "Finished agent", runState: "idle" }),
					baseAgent("think", { name: "Thinking agent", runState: "running" }),
					baseAgent("edit", {
						name: "Editing agent",
						runState: "running",
						telemetry: { recent: [{ kind: "edit", what: "a.ts", at: NOW, live: true }] },
					}),
					baseAgent("quota", {
						name: "Quota agent",
						runState: "idle",
						failedTurn: { turn: 1, reason: "limit", kind: "quota" },
					}),
				]}
				unreadKeys={new Map([
					["done", "finished"],
					["quota", "failed"],
				])}
			/>,
		);
		const rowDone = container.querySelector("[data-agent-row='agent:done']")!;
		const rowThink = container.querySelector("[data-agent-row='agent:think']")!;
		const rowEdit = container.querySelector("[data-agent-row='agent:edit']")!;
		const rowQuota = container.querySelector("[data-agent-row='agent:quota']")!;
		over(rowDone);
		advance(400);
		expect(card()?.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("done");

		over(rowThink);
		advance(80);
		expect(card()?.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("think");

		// An edit ring carries a 1.8s dwell for the same agent; switching to another agent must drop it immediately.
		fireEvent.pointerLeave(container.querySelector("[data-rail-list]")!);
		advance(500);
		over(rowEdit);
		advance(400);
		expect(card()?.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("edit");
		over(rowQuota);
		advance(80);
		expect(card()?.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("quota");
	});

	it("does not open when less than 304px remains to the right, and is passive with zero focus", () => {
		const original = window.innerWidth;
		Object.defineProperty(window, "innerWidth", { value: 300, configurable: true });
		try {
			const { container } = render(<Harness agents={[baseAgent("one", { runState: "running" })]} />);
			over(container.querySelector("[data-agent-row='agent:one']")!);
			advance(500);
			expect(card()).toBeNull();
		} finally {
			Object.defineProperty(window, "innerWidth", { value: original, configurable: true });
		}

		const view = render(<Harness agents={[baseAgent("one", { runState: "running" })]} />);
		over(view.container.querySelector("[data-agent-row='agent:one']")!);
		advance(400);
		const popup = card()!;
		expect(popup.className).toContain("pointer-events-none");
		expect(popup.getAttribute("data-passive")).toBe("");
		expect(popup.getAttribute("tabindex")).toBeNull();
		expect(popup.closest("[data-slot='preview-card-positioner']")?.className).toContain("pointer-events-none");
	});
});

describe("K2 AgentHoverCard anatomy, footer and live data", () => {
	it("renders the exact K2 identity, callout, recent steps and locked two-row footer without cost or diff", () => {
		const target = baseAgent("rich", {
			name: "整理 ICML rebuttal 实验表格",
			runState: "waiting_approval",
			model: "claude-opus-5-5",
			pendingRequests: [
				{
					id: "req-1",
					method: "diff_review",
					title: "Apply edit to crates/pika-core/src/ingest.rs",
					createdAt: NOW - 18 * 60_000,
					payload: { path: "crates/pika-core/src/ingest.rs", before: "a", after: "b" },
				},
			],
			contextUsage: { tokens: 172_000, contextWindow: 200_000, percent: 86 },
			telemetry: {
				usage: { input: 40_000, output: 46_000, thinking: 0, cacheRead: 2_760_000, cacheWrite: 0, totalTokens: 2_846_000, costUsd: 4.2 },
				compactions: 2,
				models: ["claude-opus-5-5", "gpt-6.2-astra", "gemini-3-pro"],
				recent: [
					{ kind: "edit", what: "rebuttal.tex", at: NOW - 19 * 60_000, n: 3 },
					{ kind: "run", what: "latexmk", at: NOW - 21 * 60_000, bad: true },
					{ kind: "read", what: "inbox.ts", at: NOW - 22 * 60_000, n: 9 },
					{ kind: "agent", at: NOW - 23 * 60_000, n: 2 },
					{ kind: "retry", at: NOW - 24 * 60_000, n: 3 },
				],
			},
		});
		const { container } = render(<Harness agents={[target]} />);
		over(container.querySelector("[data-agent-row='agent:rich']")!);
		advance(400);
		const popup = card()!;
		expect(popup.querySelector("[data-hover-title]")?.textContent).toBe("整理 ICML rebuttal 实验表格");
		expect(popup.querySelector("[data-hover-state]")?.textContent).toBe("Needs approval");
		expect(popup.querySelector("[data-hover-state]")?.className).toContain("text-yellow");
		expect(popup.querySelector("[data-hover-callout]")?.textContent).toBe("Approve edit: ingest.rs");
		expect(popup.querySelector("[data-hover-callout]")?.textContent).not.toContain("crates/");

		const steps = [...popup.querySelectorAll<HTMLElement>("[data-hover-step]")];
		expect(steps).toHaveLength(4);
		expect(steps.map((step) => step.textContent?.trim())).toEqual([
			expect.stringContaining("Edited rebuttal.tex ×3"),
			expect.stringContaining("Ran latexmk · failed"),
			expect.stringContaining("Read inbox.ts and 8 more"),
			expect.stringContaining("Started 2 subagents"),
		]);
		expect(steps[1].className).toContain("text-red");

		// Locked strictly two-row footer.
		const footer = popup.querySelector("[data-hover-footer], [data-hover-footer]")!;
		expect(footer.querySelectorAll("[data-hover-footer-row]")).toHaveLength(2);
		expect(popup.querySelector("[data-hover-model-logo] [data-model-logo='claude']")).not.toBeNull();
		expect(popup.querySelector("[data-hover-model-logo]")?.className).not.toContain("bg-");
		expect(popup.querySelector("[data-hover-model-name]")?.textContent).toBe("Claude Opus 5.5");
		expect(popup.querySelectorAll("[data-hover-prior-models] [data-model-logo]")).toHaveLength(2);
		expect(popup.querySelector("[data-hover-host]")?.textContent).toContain("mac");
		const ring = popup.querySelector("[data-hover-context-ring]")!;
		expect(ring.getAttribute("data-context-percent")).toBe("86");
		expect(ring.getAttribute("class")).toContain("text-yellow-glyph");
		expect(ring.querySelector("text")?.textContent).toBe("2");
		expect(ring.querySelector("circle[pathLength='100']")?.getAttribute("stroke-dasharray")).toBe("86 14");
		expect(popup.querySelector("[data-hover-context-ratio]")?.textContent).toBe("172k/200k");
		expect(popup.querySelector("[data-hover-input-tokens]")?.textContent).toContain("↓2.8M");
		expect(popup.querySelector("[data-hover-cache-hit]")?.textContent).toBe("99%");
		expect(popup.querySelector("[data-hover-cache-hit]")?.className).toContain("bg-green-soft");
		expect(popup.querySelector("[data-hover-output-tokens]")?.textContent).toBe("↑46k");
		expect(popup.textContent).not.toContain("$");
		expect(popup.textContent).not.toContain("+36");
	});

	it("omits the cache badge when the denominator is zero and uses neutral/amber cache tones and red context", () => {
		const noCache = baseAgent("nocache", {
			runState: "running",
			contextUsage: { tokens: 190_000, contextWindow: 200_000, percent: 95 },
			telemetry: { usage: { input: 0, output: 10, thinking: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 } },
		});
		const { container } = render(<Harness agents={[noCache]} />);
		over(container.querySelector("[data-agent-row='agent:nocache']")!);
		advance(400);
		expect(card()?.querySelector("[data-hover-context-ring]")?.getAttribute("class")).toContain("text-red-glyph");
		expect(card()?.querySelector("[data-hover-cache-hit]")).toBeNull();
		cleanup();

		const lowCache = baseAgent("low", {
			runState: "running",
			telemetry: { usage: { input: 9_000, output: 10, thinking: 0, cacheRead: 1_000, cacheWrite: 0, totalTokens: 10_010 } },
		});
		const view = render(<Harness agents={[lowCache]} />);
		over(view.container.querySelector("[data-agent-row='agent:low']")!);
		advance(400);
		expect(card()?.querySelector("[data-hover-cache-hit]")?.textContent).toBe("10%");
		expect(card()?.querySelector("[data-hover-cache-hit]")?.className).toContain("bg-yellow-soft");
	});

	it("drives both the card body and its face from one shared 1-second throttled telemetry snapshot", () => {
		let snapshot: AgentTelemetrySnapshot = {
			compactions: 1,
			recent: [{ kind: "read", what: "a.ts", at: NOW - 5_000 }],
			usage: { input: 1_000, output: 100, thinking: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_100 },
		};
		const listeners = new Set<() => void>();
		const get = vi.fn(() => snapshot);
		const subscribe = vi.fn((_node: string, _agentId: string, listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		});
		const source: AgentTelemetrySource = { get, subscribe };
		const target = baseAgent("live", {
			runState: "running",
			model: "claude-opus-5-5",
			contextUsage: { tokens: 10_000, contextWindow: 200_000, percent: 5 },
			telemetry: snapshot,
		});
		const { container } = render(
			<AgentHoverCardBody
				agent={target}
				placement={{ section: "working", since: NOW, changedAt: NOW, held: false, stale: false }}
				nodeId="mac"
				nodeName="mac"
				now={NOW}
				telemetrySource={source}
			/>,
		);
		// Only the card body subscribes; its face must not open a separate unthrottled subscription.
		expect(subscribe).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-hover-step]")?.textContent).toContain("Read a.ts");
		expect(container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("think");

		snapshot = {
			...snapshot,
			compactions: 2,
			recent: [{ kind: "edit", what: "b.ts", at: NOW, live: true }],
		};
		act(() => {
			for (const listener of listeners) listener();
			for (const listener of listeners) listener();
		});
		// Burst within the same second changes neither the steps nor the face ring.
		expect(container.querySelector("[data-hover-step]")?.textContent).toContain("Read a.ts");
		expect(container.querySelector("[data-hover-context-ring] text")?.textContent).toBe("1");
		expect(container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("think");

		act(() => vi.advanceTimersByTime(1_000));
		expect(container.querySelector("[data-hover-step]")?.textContent).toContain("Editing b.ts");
		expect(container.querySelector("[data-hover-context-ring] text")?.textContent).toBe("2");
		// The face gets the throttled edit snapshot at the same tick, then its 180ms live-phase debounce.
		act(() => vi.advanceTimersByTime(200));
		expect(container.querySelector("[data-agent-face]")?.getAttribute("data-ring")).toBe("edit");
		expect(subscribe).toHaveBeenCalledTimes(1);
	});

	it("keeps footer row 1 bounded for long models/hosts and uses the bare model initial for gateway-prefixed unknowns", () => {
		const target = baseAgent("bounded", {
			runState: "running",
			model: "my-gateway/acme-v1",
			contextUsage: { tokens: 172_000, contextWindow: 200_000, percent: 86 },
			telemetry: {
				models: ["my-gateway/acme-v1", "gpt-6.2-astra", "gemini-3-pro"],
				usage: { input: 1_000, output: 100, thinking: 0, cacheRead: 2_000, cacheWrite: 0, totalTokens: 3_100 },
			},
		});
		const { container } = render(
			<AgentHoverCardBody
				agent={target}
				placement={{ section: "working", since: NOW, changedAt: NOW, held: false, stale: false }}
				nodeId="mac"
				nodeName="mac"
				host="a-very-long-remote-build-host.example.internal"
				now={NOW}
			/>,
		);
		const row = container.querySelector<HTMLElement>("[data-hover-footer-row='model']")!;
		const group = container.querySelector<HTMLElement>("[data-hover-model-group]")!;
		const name = container.querySelector<HTMLElement>("[data-hover-model-name]")!;
		const host = container.querySelector<HTMLElement>("[data-hover-host]")!;
		const hostLabel = host.querySelector<HTMLElement>("span:last-child")!;
		expect(container.querySelector("[data-hover-model-logo]")?.textContent).toBe("A");
		expect(row.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0"]));
		expect(group.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "overflow-hidden"]));
		expect(name.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "truncate"]));
		expect(host.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "max-w-[104px]"]));
		expect(hostLabel.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "max-w-[104px]", "truncate"]));
		expect(container.querySelectorAll("[data-hover-prior-models] [data-model-logo]")).toHaveLength(2);
	});

	it("writes an aria-describedby summary on the trigger and keeps the card out of the tab order", () => {
		const { container } = render(
			<Harness
				agents={[
					baseAgent("sum", {
						name: "Summary target",
						runState: "idle",
						model: "gpt-6.2-astra",
						failedTurn: { turn: 1, reason: "The model provider could not be reached.", kind: "network" },
					}),
				]}
				unreadKeys={new Map([["sum", "failed"]])}
			/>,
		);
		const row = container.querySelector("[data-agent-row='agent:sum']")!;
		over(row);
		advance(400);
		const popup = card()!;
		const describedBy = row.getAttribute("aria-describedby");
		expect(describedBy).toBeTruthy();
		const summary = document.getElementById(describedBy!);
		expect(summary?.textContent).toContain("Provider not answering");
		expect(summary?.textContent).toContain("The model provider could not be reached.");
		expect(summary?.textContent).toContain("GPT 6.2 Astra");
		expect(summary?.textContent).toContain("mac");
		expect(popup.getAttribute("tabindex")).toBeNull();
	});
});

describe("Workspace tooltip suppression inside data-agent-card", () => {
	it("suppresses ordinary tooltip bubbles for any element inside a hover-card trigger", async () => {
		vi.useRealTimers();
		const root = document.createElement("div");
		document.body.appendChild(root);
		root.innerHTML = '<div data-agent-card="mac\\nagent:x"><button data-tip="Old tooltip">Row</button></div>';
		const view = render(<WorkspaceTooltips root={root} />);
		const button = root.querySelector("button")!;
		fireEvent.pointerOver(button, { pointerType: "mouse", buttons: 0 });
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(document.querySelector("[data-tooltip]")).toBeNull();
		view.unmount();
		root.remove();
	});
});
