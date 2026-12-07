import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeChannel } from "../src/nodes/channel";
import { menuItems, type MenuEntry } from "../src/nodes/chrome/Menu";
import type { NodeEvent, TerminalInfo } from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import type { TerminalCommand, TerminalHandle, TerminalSlots } from "../src/nodes/panes/slot-contract";
import { SIZE_HINT_MS, TerminalView } from "../src/nodes/TerminalView";
import { activate, addTab, createWorkspace, fileTab, terminalTab, type Workspace } from "../src/nodes/workspace/model";
import { SlotRegistry } from "../src/nodes/workspace/slots";
import { tabMenuItems, WorkspaceView, type WorkspaceActions } from "../src/nodes/workspace/WorkspaceView";
import { DEFAULT_HOME, makeTerminal } from "./support/workspace";

const info = (id: string, extra: Partial<TerminalInfo> = {}) =>
	makeTerminal(id, { title: "", cwd: "/p", pid: 1, createdAt: 1, argv: ["bash"], ...extra });

beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); });
afterEach(() => { vi.restoreAllMocks(); });

describe("the terminal view's chrome", () => {
	async function mount(fit = { cols: 80, rows: 24 }, extra: Partial<TerminalInfo> = {}) {
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(480);
		vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue(fit);
		const listeners = new Set<(event: NodeEvent) => void>();
		const notices: Record<string, unknown>[] = [];
		const channel = {
			request: vi.fn((type: string, p: { terminalId: string }) =>
				Promise.resolve(type === "term.attach" ? { terminal: info(p.terminalId), snapshot: { data: "", cols: 80, rows: 24, outputSequence: 0 } } : {})),
			notify: vi.fn((msg: Record<string, unknown>) => { notices.push(msg); return Promise.resolve(); }),
			onEvent: (fn: (event: NodeEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
		} as unknown as NodeChannel;
		const [handle, onKill] = [createRef<TerminalHandle>(), vi.fn()];
		const view = render(<TerminalView ref={handle} channel={channel} terminal={info("t1", extra)} theme="dark" home={DEFAULT_HOME} onKill={onKill} onOpenFile={() => {}} />);
		const q = <T extends Element = HTMLElement>(sel: string) => view.container.querySelector<T>(sel);
		if (!extra.exited) await waitFor(() => expect(q("[data-terminal-attaching]")).toBeNull());
		const resize = (cols: number, rows: number, owned: boolean) => act(() => listeners.forEach((fn) => fn({ type: "term.resized", terminalId: "t1", cols, rows, owned })));
		return { notices, handle, onKill, q, resize };
	}

	it("has no toolbar: the whole box is the terminal, with no buttons while nothing needs one", async () => {
		const { q } = await mount();
		const root = q("[data-terminal-view]")!;
		expect(root.querySelectorAll("button")).toHaveLength(0);
		for (const gone of ["[data-find-open]", "[data-upload-pick]", "[data-kill-terminal]", "[data-renderer]", "[data-size-owner]", "[data-terminal-size]"]) expect(root.querySelector(gone), gone).toBeNull();
		expect([...root.children].filter((c) => !(c instanceof HTMLInputElement))).toEqual([root.querySelector("[data-terminal-host]")!.parentElement]);
	});
	it("opens a find widget floating over the grid, which finds next and previous and closes with Escape", async () => {
		const [next, prev, clear] = [vi.spyOn(SearchAddon.prototype, "findNext").mockReturnValue(true), vi.spyOn(SearchAddon.prototype, "findPrevious").mockReturnValue(true), vi.spyOn(SearchAddon.prototype, "clearDecorations")];
		const { handle, q } = await mount();
		act(() => handle.current!.find());
		const widget = q("[data-terminal-search]")!;
		expect(widget.parentElement).toBe(q("[data-terminal-host]")!.parentElement);
		for (const cls of [/\babsolute\b/, /\btop-2\b/, /\bright-4\b/]) expect(widget.className).toMatch(cls);
		const input = within(widget).getByRole("textbox", { name: "Find in the terminal" });
		expect([document.activeElement, widget.querySelector<HTMLButtonElement>("[data-find-next]")!.disabled]).toEqual([input, true]);
		fireEvent.change(input, { target: { value: "error" } });
		expect(next).toHaveBeenLastCalledWith("error", expect.objectContaining({ incremental: true }));
		fireEvent.keyDown(input, { key: "Enter" });
		expect(next).toHaveBeenLastCalledWith("error", expect.objectContaining({ incremental: false }));
		fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
		fireEvent.click(within(widget).getByRole("button", { name: "Next match" }));
		fireEvent.click(within(widget).getByRole("button", { name: "Previous match" }));
		expect([next.mock.calls.length, prev.mock.calls.length]).toEqual([3, 2]);
		fireEvent.keyDown(input, { key: "Escape" });
		expect([q("[data-terminal-search]"), clear.mock.calls.length > 0]).toEqual([null, true]);
		act(() => handle.current!.find()); fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(q("[data-terminal-search]")).toBeNull();
	});
	it("offers Fit here only to a window that does not own the size, and only while its fit differs", async () => {
		const { q, resize, notices } = await mount({ cols: 100, rows: 30 });
		expect(q("[data-size-owner]")).toBeNull();
		await resize(80, 24, false);
		expect(q("[data-size-owner]")!.textContent).toContain("Sized by another window · 80×24");
		fireEvent.click(q("[data-fit-here]")!);
		expect(notices.at(-1)).toMatchObject({ type: "term.resize", terminalId: "t1", cols: 100, rows: 30, claim: true });
		for (const [c, r, owned] of [[100, 30, true], [90, 28, true], [100, 30, false]] as const) { await resize(c, r, owned); expect(q("[data-size-owner]")).toBeNull(); }
	});
	it("tells the tab menu it offers Fit here exactly while the chip shows, and fits as the chip does", async () => {
		const { q, resize, notices, handle } = await mount({ cols: 100, rows: 30 });
		expect(handle.current!.offersFit()).toBe(false);
		await resize(80, 24, false);
		expect([q("[data-fit-here]") !== null, handle.current!.offersFit()]).toEqual([true, true]);
		act(() => handle.current!.fit());
		expect(notices.filter((n) => n.claim === true)).toEqual([{ type: "term.resize", terminalId: "t1", cols: 100, rows: 30, claim: true }]);
		for (const [c, r] of [[100, 30], [90, 28]] as const) { await resize(c, r, true); expect(handle.current!.offersFit()).toBe(false); }
	});
	it("offers no Fit here for an exited terminal, whoever owns the size", async () => {
		const { handle, resize } = await mount({ cols: 100, rows: 30 }, { exited: { code: 0, signal: null } });
		await resize(80, 24, false);
		expect(handle.current!.offersFit()).toBe(false);
	});
	it("shows the grid's new size for a moment when this window resizes it", async () => {
		const { q, resize } = await mount();
		await resize(80, 24, true);
		expect(q("[data-terminal-size]")).toBeNull();
		await resize(120, 40, true);
		expect(q("[data-terminal-size]")!.textContent).toBe("120×40");
		await waitFor(() => expect(q("[data-terminal-size]")).toBeNull(), { timeout: SIZE_HINT_MS + 1_000 });
	});
	it("runs the tab strip's commands: find, upload (opens the file picker), and kill", async () => {
		const { q, handle, onKill } = await mount();
		const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
		act(() => handle.current!.upload());
		act(() => handle.current!.kill());
		expect([picker.mock.calls.length, picker.mock.contexts[0], onKill.mock.calls.length]).toEqual([1, q("[data-upload-input]"), 1]);
	});
	it("offers Remove in an exited terminal's notice, and no upload", async () => {
		const { q, onKill } = await mount({ cols: 80, rows: 24 }, { exited: { code: 1, signal: null } });
		expect(q("[data-terminal-exited]")!.textContent).toContain("Exited with code 1");
		fireEvent.click(q("[data-kill-terminal]")!);
		expect([onKill.mock.calls.length, q("[data-upload-input]")]).toEqual([1, null]);
	});
});

describe("the registry between terminals and chrome", () => {
	it("passes commands to the drawn terminal, and keeps a newer drawing's when an older one leaves", () => {
		const registry = new SlotRegistry();
		const slots = registry.forNode("n1");
		const mk = (fit: boolean) => ({ find: vi.fn(), upload: vi.fn(), kill: vi.fn(), fit: vi.fn(), offersFit: () => fit });
		const [first, second] = [mk(true), mk(false)];
		expect([slots.command("t1", "find"), slots.offersFit("t1")]).toEqual([false, false]);
		registry.setHandle("n1", "t1", first);
		expect([slots.offersFit("t1"), slots.command("t1", "find"), first.find.mock.calls.length]).toEqual([true, true, 1]);
		registry.setHandle("n1", "t1", second);
		registry.dropHandle("n1", "t1", first);
		slots.command("t1", "upload");
		expect([second.upload.mock.calls.length, slots.offersFit("t1"), registry.forNode("n2").command("t1", "find")]).toEqual([1, false, false]);
		registry.dropHandle("n1", "t1", second);
		expect(slots.command("t1", "kill")).toBe(false);
	});
	it("says why a shown terminal draws with the DOM renderer, page-wide reasons first", () => {
		const registry = new SlotRegistry();
		const heard = vi.fn();
		registry.subscribeRenderers(heard);
		registry.setRenderer("n1", "a", "webgl");
		expect([registry.fallback(), heard.mock.calls.length]).toEqual([undefined, 0]);
		for (const [id, reason, want] of [
			["b", "context-lost", "context-lost"], ["c", "no-webgl", "no-webgl"], ["c", undefined, "context-lost"], ["b", undefined, undefined],
		] as const) { registry.setRenderer("n1", id, reason); expect(registry.fallback()).toBe(want); }
		registry.setRenderer("n1", "a", "webgl");
		expect(heard).toHaveBeenCalledTimes(4);
	});
});

describe("the tab strip's terminal actions", () => {
	const actions = (): WorkspaceActions => ({
		activate: vi.fn(), focusGroup: vi.fn(), close: vi.fn(), closeOthers: vi.fn(), setPinned: vi.fn(), move: vi.fn(), split: vi.fn(),
		setRatio: vi.fn(), setPanes: vi.fn(), focusPane: vi.fn(), splitPane: vi.fn(), closePane: vi.fn(), newTerminal: vi.fn(), promote: vi.fn(), resizeEnd: vi.fn(),
	});
	const menuIds = (entries: MenuEntry[]) => entries.map((e) => (e === "separator" ? "|" : "id" in e ? e.id : "?"));
	const menuItem = (entries: MenuEntry[], id: string) => menuItems(entries).find((i) => i.id === id)!;
	const base = () => addTab(addTab(createWorkspace("g1"), fileTab("/p/a.ts")), terminalTab("t1", "term:1"));
	const strip = () => document.querySelector<HTMLElement>("[data-tab-strip='g1']")!;
	const action = (id: string) => strip().querySelector<HTMLElement>(`[data-terminal-action='${id}']`);
	const view = (ws: Workspace, terminals: TerminalInfo[], slots: TerminalSlots, run: WorkspaceActions) => (
		<WorkspaceView
			node="n1" nodeName="node01" home={DEFAULT_HOME} ws={ws} terminals={new Map(terminals.map((t) => [t.terminalId, t]))}
			editors={new EditorStore()} editorSnapshot={{ tabs: [] }} editorKeys={[]}
			slots={slots} theme="light" diffInline={false} onDiffInline={() => {}} actions={run} onLayout={() => {}}
		/>
	);
	const mountStrip = (extra: Partial<TerminalInfo> = {}, fits = new Set<string>()) => {
		const commands: [string, TerminalCommand][] = [];
		const slots: TerminalSlots = { attach: () => {}, resizeEnd: () => {}, offersFit: (id) => fits.has(id), command: (id, cmd) => { commands.push([id, cmd]); return true; } };
		const [run, ws] = [actions(), base()];
		return { page: render(view(ws, [info("t1", extra)], slots, run)), slots, commands, run, ws };
	};

	it("shows Find, Upload, and the splits for an active terminal tab, and nothing for a file tab", () => {
		const { page, slots, commands, run, ws } = mountStrip();
		expect(strip().querySelector("[data-terminal-actions='term:1']")).not.toBeNull();
		expect([...strip().querySelectorAll("[data-terminal-action]")].map((el) => el.getAttribute("data-terminal-action"))).toEqual(["find", "upload", "split-right", "split-down"]);
		expect([action("find")!.getAttribute("aria-label"), !!action("find")!.getAttribute("data-tip-keys"), !!action("split-right")!.getAttribute("data-tip-keys"), action("upload")!.getAttribute("data-tip")]).toEqual([
			"Find", true, true, "Upload files",
		]);
		for (const id of ["find", "upload", "split-right", "split-down"]) fireEvent.click(action(id)!);
		expect([commands, (run.splitPane as ReturnType<typeof vi.fn>).mock.calls]).toEqual([[["t1", "find"], ["t1", "upload"]], [["term:1", "row"], ["term:1", "column"]]]);
		page.rerender(view(activate(ws, "file:/p/a.ts"), [info("t1")], slots, run));
		expect([strip().querySelector("[data-terminal-actions]"), strip().querySelector("[data-group-new-terminal='g1']") !== null]).toEqual([null, true]);
	});
	it("leaves Upload out for an exited terminal", () => {
		mountStrip({ exited: { code: 0, signal: null } });
		expect([action("find") !== null, action("upload")]).toEqual([true, null]);
	});
	it("puts the terminal's actions and Kill in a terminal tab's menu, and none of them in a file tab's", () => {
		const [ws, commands, run] = [base(), [] as TerminalCommand[], actions()];
		const live = tabMenuItems(ws, "term:1", run, { exited: false, run: (cmd) => commands.push(cmd) });
		expect(menuIds(live)).toEqual([
			"find", "upload", "split-pane-right", "split-pane-down", "|", "split-right", "split-left", "split-down", "split-up", "|", "pin", "|", "close", "close-others", "|", "kill",
		]);
		expect(menuItem(live, "kill")).toMatchObject({ label: "Kill Terminal…", danger: true });
		for (const id of ["find", "upload", "kill", "split-pane-down"]) menuItem(live, id).run!();
		expect([commands, (run.splitPane as ReturnType<typeof vi.fn>).mock.calls]).toEqual([["find", "upload", "kill"], [["term:1", "column"]]]);
		const exited = tabMenuItems(ws, "term:1", run, { exited: true, run: () => {} });
		expect(menuIds(exited)).not.toContain("upload");
		expect(menuItem(exited, "kill")).toMatchObject({ label: "Remove Terminal…", danger: true });
		const file = menuIds(tabMenuItems(ws, "file:/p/a.ts", run));
		for (const id of ["find", "upload", "split-pane-right", "split-pane-down", "kill"]) expect(file).not.toContain(id);
	});
	it("puts Fit Here in a terminal tab's menu only while its terminal offers it, after Upload", () => {
		const [ws, commands, run] = [base(), [] as TerminalCommand[], actions()];
		const offered = tabMenuItems(ws, "term:1", run, { exited: false, offersFit: true, run: (cmd) => commands.push(cmd) });
		expect(menuIds(offered).slice(0, 4)).toEqual(["find", "upload", "fit", "split-pane-right"]);
		menuItem(offered, "fit").run!();
		expect(commands).toEqual(["fit"]);
		expect(menuIds(tabMenuItems(ws, "term:1", run, { exited: false, offersFit: false, run: () => {} }))).not.toContain("fit");
		expect(menuIds(tabMenuItems(ws, "file:/p/a.ts", run))).not.toContain("fit");
	});
	it("asks the drawn terminal whether it offers Fit here when the tab menu opens, and runs it once", () => {
		const menuOf = (tabId: string) => document.querySelector<HTMLElement>(`[data-tab-menu='${tabId}']`)!;
		const open = (tabId: string) => fireEvent.contextMenu(strip().querySelector(`[data-tab-id='${tabId}']`)!);
		for (const [fits, extra, tabId] of [[new Set<string>(), {}, "term:1"], [new Set(["t1"]), { exited: { code: 0, signal: null } }, "term:1"], [new Set(["t1"]), {}, "file:/p/a.ts"]] as const) {
			const { page } = mountStrip(extra, fits); open(tabId);
			expect(within(menuOf(tabId)).queryByRole("menuitem", { name: /Fit Here/ })).toBeNull();
			fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); page.unmount();
		}
		const { commands } = mountStrip({}, new Set(["t1"])); open("term:1");
		fireEvent.click(within(menuOf("term:1")).getByRole("menuitem", { name: /Fit Here/ }));
		expect(commands).toEqual([["t1", "fit"]]);
	});
	it("opens the menu with the terminal's actions from the tab itself", () => {
		const { commands } = mountStrip();
		fireEvent.contextMenu(strip().querySelector("[data-tab-id='term:1']")!);
		fireEvent.click(within(document.querySelector<HTMLElement>("[data-tab-menu='term:1']")!).getByRole("menuitem", { name: /Find/ }));
		expect(commands).toEqual([["t1", "find"]]);
	});
});
