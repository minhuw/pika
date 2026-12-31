import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ActivityRail, type ActivityRailProps } from "../src/nodes/chrome/ActivityRail";
import { WorkspaceTopStrip } from "../src/nodes/chrome/Chrome";
import { LAYOUT_DEFAULTS, LAYOUT_KEY, loadLayout, saveLayout } from "../src/nodes/layout";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceFrame } from "../src/pages/workspace/WorkspaceCanvas";
import { useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { installMatchMedia } from "./support/media";
import { firstRender, preloadWorkspace, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const column = () => q("[data-activity-rail]");
const toggle = () => q<HTMLButtonElement>("[data-toggle-rail]")!;
const stored = () => JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}") as Record<string, unknown>;

function Frame({
	waiting,
	content = true,
	darwin = false,
	rail = {},
}: {
	waiting?: string;
	content?: boolean;
	darwin?: boolean;
	rail?: Partial<ActivityRailProps>;
}) {
	return (
		<WorkspaceFrame
			darwinDesktop={darwin}
			column={useSidebarColumn(waiting)}
			activityRail={<ActivityRail domain="agents" onSelectDomain={() => {}} showDocuments socket="open" online={1} nodes={2} {...rail} />}
			sidebar={
				content ? (
					<button type="button" data-entry="" aria-current="true">
						Entry
					</button>
				) : undefined
			}
			topStrip={<WorkspaceTopStrip domain="agents" majorMode="agent" title="Thread" />}
		>
			<p>Canvas</p>
		</WorkspaceFrame>
	);
}
function Host(props: Parameters<typeof Frame>[0]) {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "workspace", hasNodeTarget: false }));
	return (
		<WorkspaceShellProvider store={store}>
			<Frame {...props} />
		</WorkspaceShellProvider>
	);
}

afterEach(cleanup);

describe("The one sidebar", () => {
	it("holds the bar, the places, what the view lists, and the fleet in this order, for the eye and for Tab", () => {
		render(<Host />);
		const tabbable = [...document.querySelectorAll<HTMLElement>("[data-activity-rail] button, [data-splitter]")];
		expect(
			tabbable.map(
				(el) =>
					el.dataset.railDomain ?? Object.keys(el.dataset).find((key) => ["toggleRail", "entry", "appMenuOpen", "splitter"].includes(key)),
			),
		).toEqual(["toggleRail", "agents", "conversations", "bots", "documents", "pika", "entry", "fleet", "appMenuOpen", "splitter"]);
		expect(tabbable.every((el) => el.tabIndex === 0)).toBe(true);
		const words = [...document.querySelectorAll("[data-activity-rail] nav [data-rail-domain]")].map((el) => el.textContent);
		expect(words).toEqual(["Agents", "Conversations", "Bots", "Documents", "Pika Archive"]);
	});

	it("scrolls only what the view lists, and shows only the places where a view lists nothing", () => {
		const { rerender } = render(<Host />);
		const content = q("[data-sidebar-content]")!;
		expect(content.contains(q("[data-entry]"))).toBe(true);
		expect(content.contains(q("[data-rail-domain='agents']"))).toBe(false);
		expect(content.contains(q("[data-fleet-trigger]"))).toBe(false);
		rerender(<Host content={false} />);
		expect(q("[data-sidebar-content]")).toBeNull();
		expect(q("[data-rail-domain='agents']")).not.toBeNull();
	});

	it("goes away as a whole, comes back from the bar of the canvas, and takes the focus along both ways", () => {
		render(<Host />);
		toggle().focus();
		fireEvent.click(toggle());
		expect([column(), q("[data-splitter='rail']"), q("[data-rail-domain]")]).toEqual([null, null, null]);
		expect(stored().railOpen).toBe(false);
		expect(toggle().closest("[data-workspace-identity]")?.firstElementChild).toBe(toggle());
		expect(toggle().getAttribute("aria-label")).toBe("Show sidebar");
		expect(document.activeElement).toBe(toggle());

		fireEvent.click(toggle());
		expect(column()).not.toBeNull();
		expect(stored().railOpen).toBe(true);
		expect(document.activeElement).toBe(toggle());
		expect(toggle().getAttribute("aria-label")).toBe("Hide sidebar");
	});

	it("leaves the focus where it is when it was not in the sidebar", () => {
		render(<Host />);
		q("[data-workspace-bar]")!.setAttribute("tabindex", "-1");
		q("[data-workspace-bar]")!.focus();
		fireEvent.click(toggle());
		expect(document.activeElement).toBe(q("[data-workspace-bar]"));
	});

	it("carries an amber dot and the words on the button only while something waits", () => {
		saveLayout({ ...LAYOUT_DEFAULTS, railOpen: false });
		const { rerender } = render(<Host waiting="2 need you" />);
		expect(q("[data-toggle-rail] [data-sidebar-waiting]")?.className).toContain("bg-yellow-glyph");
		expect([toggle().getAttribute("aria-label"), toggle().dataset.tip]).toEqual(["Show sidebar (2 need you)", "Show sidebar · 2 need you"]);
		rerender(<Host />);
		expect(q("[data-sidebar-waiting]")).toBeNull();
	});

	it("leaves room for the window buttons in whichever bar is under them, and keeps it a drag region", () => {
		render(<Host darwin />);
		const bar = q("[data-rail-drag]")!;
		expect([bar.hasAttribute("data-electron-drag"), bar.className.includes("pl-[84px]")]).toEqual([true, true]);
		expect([q("[data-workspace-bar]")!.dataset.shellTitlebar, q("[data-workspace-bar]")!.className.includes("pl-[84px]")]).toEqual([
			undefined,
			false,
		]);
		fireEvent.click(toggle());
		const strip = q("[data-workspace-bar]")!;
		expect([strip.dataset.shellTitlebar, strip.hasAttribute("data-electron-drag"), strip.className.includes("pl-[84px]")]).toEqual([
			"true",
			true,
			true,
		]);
	});
});

describe("The width of the sidebar", () => {
	/** Answers the width queries as a window of `px` does. */
	const windowOf = (px: number) =>
		installMatchMedia((query) => {
			const [, bound, value] = /\((min|max)-width: (\d+)px\)/.exec(query) ?? [];
			return bound === "min" ? px >= Number(value) : bound === "max" ? px <= Number(value) : false;
		});

	it.each([
		[1512, 240],
		[1400, 240],
		[1399, 208],
		[1281, 208],
		[1280, 184],
		[1180, 184],
	])("is by default, in a window of %i px, %i px", (px, want) => {
		windowOf(px);
		render(<Host />);
		expect(column()!.style.width).toBe(`${want}px`);
	});

	it("stays as it was dragged in every window, also after a reload", () => {
		windowOf(1512);
		const wide = render(<Host />);
		fireEvent.keyDown(q("[data-splitter='rail']")!, { key: "ArrowRight" });
		expect(column()!.style.width).toBe("256px");
		wide.unmount();
		for (const px of [1512, 1399, 1280]) {
			windowOf(px);
			const view = render(<Host />);
			expect(column()!.style.width).toBe("256px");
			view.unmount();
		}
	});

	it("keeps a stored width, but not the default that every older version stored", () => {
		localStorage.setItem(LAYOUT_KEY, JSON.stringify({ rail: 340, railOpen: false }));
		expect(loadLayout()).toMatchObject({ rail: 340, railOpen: false });
		localStorage.setItem(LAYOUT_KEY, JSON.stringify({ rail: 272, railOpen: true }));
		expect(loadLayout().rail).toBeNull();
		saveLayout({ ...LAYOUT_DEFAULTS, rail: 272 });
		expect(loadLayout().rail).toBe(272);
		saveLayout(LAYOUT_DEFAULTS);
		expect(loadLayout().rail).toBeNull();
	});
});

describe("The states of the fixed rows", () => {
	const rail = (props: Partial<ActivityRailProps> = {}) => (
		<ActivityRail domain="agents" onSelectDomain={() => {}} socket="open" online={2} nodes={2} {...props} />
	);
	it("keeps the Fleet row quiet when healthy and names only offline machines, never agent attention", () => {
		const { rerender } = render(rail({ online: 4, nodes: 4 }));
		const trigger = q("[data-fleet-trigger]")!;
		expect(trigger.textContent).toBe("Fleet");
		expect(q("[data-fleet-state]")).toBeNull();
		expect(q("[data-health-dot]")).toBeNull();
		expect(trigger.getAttribute("aria-label")).toBe("Active fleet: Connected · 4 nodes online");
		expect(trigger.dataset.tip).toBe("Active fleet · Connected · 4 nodes online");

		rerender(rail({ online: 3, nodes: 4 }));
		expect([q("[data-fleet-trigger]")!.dataset.healthTone, q("[data-fleet-state]")?.textContent]).toEqual(["connected", "1 offline"]);
		expect(q("[data-health-dot]")!.className).toContain("bg-subtle");
		expect(q("[data-fleet-trigger]")!.textContent).toBe("Fleet1 offline");

		rerender(rail({ online: 0, nodes: 4 }));
		expect(q("[data-fleet-state]")?.textContent).toBe("All offline");
		rerender(rail({ online: 0, nodes: 1 }));
		expect(q("[data-fleet-state]")?.textContent).toBe("Offline");

		rerender(rail({ online: 1, nodes: 2, attentionCount: 3, botNeeds: 2 }));
		const partial = q("[data-fleet-trigger]")!;
		expect(partial.getAttribute("aria-label")).toBe("Active fleet: Connected · 1 of 2 nodes online");
		expect([partial.getAttribute("aria-label"), partial.dataset.tip, partial.textContent].join(" ")).not.toMatch(/needs? you/i);

		for (const [socket, words] of [
			["closed", "Reconnecting…"],
			["loading", "Connecting…"],
			["insecure", "Disconnected"],
		] as const) {
			rerender(rail({ socket }));
			expect([q("[data-fleet-trigger]")!.dataset.healthTone, q("[data-fleet-state]")?.textContent]).toEqual(["reconnecting", words]);
			expect(q("[data-health-dot]")!.className).toContain("border-dashed");
		}
	});

	it("shows how many bots wait with words for screen readers, and omits Chatrooms from the rail", () => {
		const { rerender } = render(rail({ botNeeds: 3 }));
		const bots = q("[data-rail-domain='bots']")!;
		expect([bots.textContent, bots.getAttribute("aria-label"), q("[data-rail-dot='bots']")!.className.includes("bg-yellow-glyph")]).toEqual(
			["Bots3", "Bots (3 need you)", true],
		);
		expect(q("[data-rail-domain='chatrooms']")).toBeNull();
		rerender(rail());
		expect(q("[data-rail-dot]")).toBeNull();
	});

	it("marks one current place, and lists a place only where the server has it", () => {
		render(rail({ domain: "pika", showConversations: false, showDocuments: false }));
		expect([...document.querySelectorAll("[data-active='true']")].map((el) => (el as HTMLElement).dataset.railDomain)).toEqual(["pika"]);
		expect([...document.querySelectorAll<HTMLElement>("[data-rail-domain]")].map((el) => el.dataset.railDomain)).toEqual([
			"agents",
			"bots",
			"pika",
			"fleet",
		]);
	});
});

describe("Before the server has answered", () => {
	beforeAll(preloadWorkspace, 60_000);

	it("does not show a sidebar the owner has hidden, and the key brings it back for good", async () => {
		saveLayout({ ...LAYOUT_DEFAULTS, railOpen: false });
		renderApp("/workspace", createFakeServer({ features: [] }).fetch);
		await waitFor(() => expect(q("[data-workspace-bar]")).not.toBeNull(), firstRender);
		expect(column()).toBeNull();
		act(() => toggle().click());
		expect(column()).not.toBeNull();
		expect(loadLayout().railOpen).toBe(true);
	});
});

vi.setConfig({ testTimeout: 30_000 });
