import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "../src/components/ui/dialog";
import { type MenuEntry, menuBelow, useMenu } from "../src/nodes/chrome/Menu";
import { tip, WorkspaceTooltips } from "../src/nodes/chrome/Tooltips";
import { WORKSPACE_ROOT } from "../src/nodes/chrome/tokens";
import { firstRender, preloadWorkspace, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const key = (el: Element | null, k: string) => fireEvent.keyDown(el!, { key: k });
const activeKey = (k: string) => key(document.activeElement, k);
const ranList = () => q("[data-ran]")?.getAttribute("data-ran");
const expectMenuClosed = (name?: string) => waitFor(() => expect(screen.queryByRole("menu", name ? { name } : undefined)).toBeNull());
const expectFocus = (el: Element | null) => waitFor(() => expect(document.activeElement).toBe(el));
const expectFocusedText = (text: string) => waitFor(() => expect(document.activeElement?.textContent).toBe(text));
const waitEl = <T extends Element = HTMLElement>(sel: string) =>
	waitFor(() => {
		const el = q<T>(sel);
		if (!el) throw new Error(`${sel} missing`);
		return el;
	});

function openAt(by: "keyboard" | "pointer") {
	const button = screen.getByRole("button", { name: "Open" });
	button.focus();
	if (by === "keyboard") key(button, "Enter");
	else fireEvent.pointerDown(button);
	fireEvent.click(button);
	return { button, menu: screen.getByRole("menu", { name: "Things" }) };
}

function MenuHost({ items }: { items?: (ran: (id: string) => void) => MenuEntry[] }) {
	const { menu, open, close, openFor } = useMenu();
	const [ran, setRan] = useState<string[]>([]);
	const record = (id: string) => setRan((l) => [...l, id]);
	const entries = items?.(record) ?? [
		{ id: "a", label: "Alpha", icon: "copy", run: () => record("a") },
		{ id: "b", label: "Bravo", disabled: true, reason: "Update pika-node on mac to use this", run: () => record("b") },
		"separator",
		{ id: "c", label: "Charlie", shortcut: "⌘C", danger: true, run: () => record("c") },
	];
	return (
		<div {...WORKSPACE_ROOT}>
			<button type="button" onClick={(e) => (openFor ? close() : open({ ...menuBelow(e.currentTarget), label: "Things", items: entries }))}>
				Open
			</button>
			<output data-ran={ran.join(",")} />
			{menu}
		</div>
	);
}

function TooltipHost({
	label,
	command,
	withRoot,
	ariaLabel,
	text,
}: {
	label: string | undefined;
	command?: "help";
	withRoot?: boolean;
	ariaLabel?: string;
	text: string;
}) {
	const [root, setRoot] = useState<HTMLDivElement | null>(null);
	return (
		<div ref={setRoot} {...(withRoot ? WORKSPACE_ROOT : {})}>
			<button type="button" aria-label={ariaLabel} {...tip(label, command)}>
				{text}
			</button>
			<WorkspaceTooltips root={root} />
		</div>
	);
}

function DialogMenuHost() {
	const [asking, setAsking] = useState(false);
	return (
		<>
			<MenuHost items={() => [{ id: "add", label: "Add Project…", run: () => setAsking(true) }]} />
			{asking && (
				<Dialog open onOpenChange={(o) => !o && setAsking(false)}>
					<DialogContent>
						<DialogTitle>Add</DialogTitle>
						<input autoFocus aria-label="Folder" />
					</DialogContent>
				</Dialog>
			)}
		</>
	);
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("Workspace's frame", () => {
	beforeAll(preloadWorkspace, 60_000);

	it("fills the window with its own v2 recessed shell, embedded Pika Archive, and app menu", async () => {
		renderApp("/workspace", createFakeServer({ features: [] }).fetch);
		await screen.findByText("Nodes are off on this server", {}, firstRender);
		expect([q("[data-workspace] [data-workspace-bar]"), q("[data-activity-rail]")]).not.toContain(null);
		for (const absent of ["[data-sign-band]", "[data-workspace-header]", "[data-workspace-status]", "[data-rail-domain='chatrooms']"])
			expect(q(absent)).toBeNull();

		fireEvent.click(q("[data-rail-domain='pika']")!);
		const archiveSidebar = q("[data-pika-archive-sidebar]")!;
		expect(archiveSidebar).not.toBeNull();
		const labels = [...archiveSidebar.querySelectorAll("[data-pika-section]")].map((el) => el.textContent);
		expect(labels).toEqual(expect.arrayContaining(["Sessions", "Statistics", "Search"]));
		for (const hidden of ["Devices", "Publishing", "Settings", "Active fleet"]) expect(labels).not.toContain(hidden);

		fireEvent.click(archiveSidebar.querySelector("[data-pika-section='statistics']")!);
		await waitEl("[data-pika-archive-canvas='statistics']");
		expect(q("[data-workspace-bar]")).not.toBeNull();

		fireEvent.click(q("[data-app-menu-open]")!);
		fireEvent.click(await waitEl("[data-settings-docs]"));
		await waitFor(() => expect(screen.getByRole("navigation", { name: "Documentation sections" })).toBeTruthy(), firstRender);
		expect(q("[data-workspace-bar]")).toBeNull();
	});

	it("is the band's Workspace tab while nodes are on", async () => {
		renderApp("/", createFakeServer({ features: ["nodes"] }).fetch);
		expect((await screen.findByRole("link", { name: "Workspace" }, firstRender)).getAttribute("href")).toBe("/workspace");
	});
});

describe("Workspace's menu", () => {
	it("starts on the first item from the keyboard, highlights a disabled one with its reason, jumps by letter, and gives focus back on Escape", async () => {
		render(<MenuHost />);
		const { button } = openAt("keyboard");
		await expectFocusedText("Alpha");
		expect([q("[data-highlighted]"), Boolean(document.activeElement?.querySelector("[data-slot='dropdown-menu-icon'] svg"))]).toEqual([
			document.activeElement,
			true,
		]);

		activeKey("ArrowDown");
		const bravo = document.activeElement!;
		expect([
			bravo.textContent,
			bravo.getAttribute("aria-disabled"),
			document.getElementById(bravo.getAttribute("aria-describedby")!)?.textContent,
		]).toEqual(["Bravo", "true", "Update pika-node on mac to use this"]);
		await waitFor(() => expect(q("[data-menu-reason]")?.textContent).toBe("Update pika-node on mac to use this"));
		fireEvent.click(bravo);
		expect([ranList(), Boolean(screen.getByRole("menu"))]).toEqual(["", true]);

		activeKey("ArrowDown");
		expect(document.activeElement?.textContent).toContain("Charlie");
		await waitFor(() => expect(q("[data-menu-reason]")).toBeNull());
		expect([document.activeElement?.querySelector("kbd")?.textContent, document.activeElement?.getAttribute("data-variant")]).toEqual([
			"⌘C",
			"destructive",
		]);

		activeKey("a");
		await expectFocusedText("Alpha");
		activeKey("Escape");
		await expectMenuClosed();
		expect(document.activeElement).toBe(button);
	});

	it("opens from the pointer with nothing highlighted; runs an item and closes; its button toggles it; a press outside closes it", async () => {
		render(<MenuHost />);
		const { button, menu } = openAt("pointer");
		await expectFocus(menu);
		expect(q("[data-highlighted]")).toBeNull();
		key(menu, "ArrowDown");
		await expectFocusedText("Alpha");
		fireEvent.click(screen.getByRole("menuitem", { name: /Charlie/ }));
		await expectMenuClosed();
		expect([ranList(), document.activeElement]).toEqual(["c", button]);

		for (const target of [button, document.body]) {
			openAt("pointer");
			fireEvent.pointerDown(target);
			fireEvent.click(target);
			await expectMenuClosed();
		}
	});

	it("names groups by their headers and opens submenus from the keyboard and the pointer", async () => {
		render(
			<MenuHost
				items={(ran) => [
					{ kind: "header", label: "atlas · mac" },
					{ id: "t", label: "New Terminal", run: () => ran("t") },
					"separator",
					{ kind: "header", label: "Other nodes" },
					{
						id: "node01",
						label: "node01",
						icon: "node",
						submenu: [
							{ id: "t", label: "New Terminal", run: () => ran("node01:t") },
							{ id: "p", label: "Add Project…", run: () => ran("node01:p") },
						],
					},
				]}
			/>,
		);
		const { button } = openAt("keyboard");
		expect(
			within(screen.getByRole("group", { name: "atlas · mac" }))
				.getAllByRole("menuitem")
				.map((i) => i.textContent),
		).toEqual(["New Terminal"]);
		const parent = screen.getByRole("menuitem", { name: "node01" });
		expect([
			within(screen.getByRole("group", { name: "Other nodes" })).getByRole("menuitem"),
			parent.getAttribute("aria-haspopup"),
		]).toEqual([parent, "menu"]);

		await expectFocusedText("New Terminal");
		activeKey("ArrowDown");
		expect(document.activeElement).toBe(parent);
		for (const closeKey of ["ArrowLeft", "Escape"] as const) {
			key(parent, "ArrowRight");
			const sub = await screen.findByRole("menu", { name: "node01" });
			expect(parent.getAttribute("aria-expanded")).toBe("true");
			await waitFor(() => expect(sub.contains(document.activeElement)).toBe(true));
			activeKey(closeKey);
			await expectMenuClosed("node01");
			if (closeKey === "Escape") expect(screen.getByRole("menu", { name: "Things" })).toBeTruthy();
			await expectFocus(parent);
		}

		fireEvent.click(parent);
		fireEvent.click(within(await screen.findByRole("menu", { name: "node01" })).getByRole("menuitem", { name: "Add Project…" }));
		await expectMenuClosed();
		expect([ranList(), document.activeElement]).toEqual(["node01:p", button]);

		openAt("pointer");
		fireEvent.click(screen.getByRole("menuitem", { name: "node01" }));
		fireEvent.pointerDown(await screen.findByRole("menu", { name: "node01" }));
		expect(screen.getByRole("menu", { name: "Things" })).toBeTruthy();
	});

	it("leaves focus in a dialog an item opens: the menu closing late does not pull it back", async () => {
		render(<DialogMenuHost />);
		const { button } = openAt("keyboard");
		await expectFocusedText("Add Project…");
		activeKey("Enter");
		fireEvent.click(document.activeElement!);
		const field = await screen.findByRole("textbox", { name: "Folder" });
		await expectFocus(field);
		await act(() => new Promise((r) => setTimeout(r, 100)));
		expect(document.activeElement).toBe(field);
		key(field, "Escape");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await expectFocus(button);
	});

	it("takes focus with nothing to choose, so Escape still closes a menu that only explains", async () => {
		render(<MenuHost items={() => [{ kind: "note", text: "No node is connected" }]} />);
		const { button, menu } = openAt("keyboard");
		await expectFocus(menu);
		expect(menu.querySelector("[data-menu-note]")?.textContent).toBe("No node is connected");
		key(menu, "Escape");
		await expectMenuClosed();
		expect(document.activeElement).toBe(button);
	});
});

describe("Workspace's tooltips", () => {
	it.each([
		{ name: "show a control's name and shortcut after a pause, and hide on a press", pointerType: "mouse" as const },
		{ name: "never show for touch", pointerType: "touch" as const },
	])("$name", ({ pointerType }) => {
		vi.useFakeTimers();
		if (pointerType === "mouse") {
			render(<TooltipHost label="Keyboard shortcuts" command="help" withRoot ariaLabel="Keyboard shortcuts" text="?" />);
			const button = screen.getByRole("button", { name: "Keyboard shortcuts" });
			fireEvent.pointerOver(button, { pointerType });
			act(() => vi.advanceTimersByTime(300));
			expect(q("[data-tooltip]")).toBeNull();
			act(() => vi.advanceTimersByTime(400));
			const bubble = q("[data-tooltip]");
			// Nothing of it takes a press that is meant for what lies below.
			expect(bubble!.parentElement!.className).toContain("pointer-events-none");
			expect([
				bubble?.textContent?.startsWith("Keyboard shortcuts"),
				Boolean(bubble?.querySelector("kbd")?.textContent),
				bubble?.getAttribute("aria-hidden"),
			]).toEqual([true, true, "true"]);
			fireEvent.pointerDown(button);
		} else {
			render(<TooltipHost label="Kill" text="x" />);
			fireEvent.pointerOver(screen.getByRole("button"), { pointerType });
			act(() => vi.advanceTimersByTime(1000));
		}
		expect(q("[data-tooltip]")).toBeNull();
	});

	it("updates when data-tip changes and hides when data-tip is removed or the control unmounts", async () => {
		vi.useFakeTimers();
		try {
			const view = render(<TooltipHost label="Offline: 3 edits" text="Offline" />);
			const button = screen.getByRole("button");
			fireEvent.pointerOver(button, { pointerType: "mouse" });
			act(() => vi.advanceTimersByTime(700));
			expect(q("[data-tooltip]")?.textContent).toBe("Offline: 3 edits");

			await act(async () => {
				view.rerender(<TooltipHost label="Saving: 1 edit" text="Saving" />);
			});
			expect(q("[data-tooltip]")?.textContent).toBe("Saving: 1 edit");

			await act(async () => {
				view.rerender(<TooltipHost label={undefined} text="Saved" />);
			});
			expect(q("[data-tooltip]")).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});
