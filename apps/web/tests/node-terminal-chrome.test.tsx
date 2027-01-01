import { Terminal } from "@gkoreli/ghostty-vt-js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeChannel } from "../src/nodes/channel";
import { type MenuEntry, menuItems } from "../src/nodes/chrome/Menu";
import type { NodeEvent, TerminalInfo } from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import type { TerminalCommand, TerminalHandle, TerminalSlots } from "../src/nodes/panes/slot-contract";
import { SIZE_HINT_MS, TerminalView } from "../src/nodes/TerminalView";
import { activate, addTab, createWorkspace, fileTab, terminalTab, type Workspace } from "../src/nodes/workspace/model";
import { CodeTerminalDrawer } from "../src/nodes/workspace/StudioBars";
import { SlotRegistry } from "../src/nodes/workspace/slots";
import { isTabStripHidden, tabMenuItems, type WorkspaceActions, WorkspaceView } from "../src/nodes/workspace/WorkspaceView";
import { DEFAULT_HOME, makeTerminal } from "./support/workspace";

const info = (id: string, extra: Partial<TerminalInfo> = {}) =>
	makeTerminal(id, { title: "", cwd: "/p", pid: 1, createdAt: 1, argv: ["bash"], ...extra });

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the terminal view's chrome", () => {
	async function mount(fit = { cols: 80, rows: 24 }, extra: Partial<TerminalInfo> = {}) {
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(480);
		vi.spyOn(Terminal.prototype, "proposal", "get").mockReturnValue(fit);
		const listeners = new Set<(event: NodeEvent) => void>();
		const notices: Record<string, unknown>[] = [];
		const channel = {
			request: vi.fn((type: string, p: { terminalId: string }) =>
				Promise.resolve(
					type === "term.attach" ? { terminal: info(p.terminalId), snapshot: { data: "", cols: 80, rows: 24, outputSequence: 0 } } : {},
				),
			),
			notify: vi.fn((msg: Record<string, unknown>) => {
				notices.push(msg);
				return Promise.resolve();
			}),
			onEvent: (fn: (event: NodeEvent) => void) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		} as unknown as NodeChannel;
		const [handle, onKill] = [createRef<TerminalHandle>(), vi.fn()];
		const view = render(
			<TerminalView
				ref={handle}
				channel={channel}
				terminal={info("t1", extra)}
				theme="dark"
				home={DEFAULT_HOME}
				onKill={onKill}
				onOpenFile={() => {}}
			/>,
		);
		const q = <T extends Element = HTMLElement>(sel: string) => view.container.querySelector<T>(sel);
		if (!extra.exited) await waitFor(() => expect(q("[data-terminal-attaching]")).toBeNull());
		const resize = (cols: number, rows: number, owned: boolean) =>
			act(() => listeners.forEach((fn) => fn({ type: "term.resized", terminalId: "t1", cols, rows, owned })));
		return { notices, handle, onKill, q, resize, request: vi.mocked(channel.request) };
	}

	it("has no toolbar: the whole box is the terminal, with no buttons while nothing needs one", async () => {
		const { q } = await mount();
		const root = q("[data-terminal-view]")!;
		expect(root.querySelectorAll("button")).toHaveLength(0);
		for (const gone of [
			"[data-find-open]",
			"[data-upload-pick]",
			"[data-kill-terminal]",
			"[data-renderer]",
			"[data-size-owner]",
			"[data-terminal-size]",
		])
			expect(root.querySelector(gone), gone).toBeNull();
		expect([...root.children].filter((c) => !(c instanceof HTMLInputElement))).toEqual([
			root.querySelector("[data-terminal-host]")!.parentElement,
		]);
	});
	it("opens a find widget floating over the grid, which finds next and previous and closes with Escape", async () => {
		const [next, prev, clear] = [
			vi.spyOn(Terminal.prototype, "findNext").mockReturnValue(true),
			vi.spyOn(Terminal.prototype, "findPrevious").mockReturnValue(true),
			vi.spyOn(Terminal.prototype, "clearSearch"),
		];
		const { handle, q } = await mount();
		act(() => handle.current!.find());
		const widget = q("[data-terminal-search]")!;
		expect(widget.parentElement).toBe(q("[data-terminal-host]")!.parentElement);
		for (const cls of [/\babsolute\b/, /\btop-2\b/, /\bright-4\b/]) expect(widget.className).toMatch(cls);
		const input = within(widget).getByRole("textbox", { name: "Find in the terminal" });
		expect([document.activeElement, widget.querySelector<HTMLButtonElement>("[data-find-next]")!.disabled]).toEqual([input, true]);
		fireEvent.change(input, { target: { value: "error" } });
		expect(next).toHaveBeenLastCalledWith("error");
		fireEvent.keyDown(input, { key: "Enter" });
		expect(next).toHaveBeenLastCalledWith("error");
		fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
		fireEvent.click(within(widget).getByRole("button", { name: "Next match" }));
		fireEvent.click(within(widget).getByRole("button", { name: "Previous match" }));
		expect([next.mock.calls.length, prev.mock.calls.length]).toEqual([3, 2]);
		fireEvent.keyDown(input, { key: "Escape" });
		expect([q("[data-terminal-search]"), clear.mock.calls.length > 0]).toEqual([null, true]);
		act(() => handle.current!.find());
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(q("[data-terminal-search]")).toBeNull();
	});
	it("forwards identical arrow bytes from the wheel and keyboard, claiming the size only for the key", async () => {
		// jsdom leaves percentage sizes unresolved. Give the inner terminal surface a layout so it accepts wheel input.
		const computed = window.getComputedStyle.bind(window);
		vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
			const style = computed(element, pseudo);
			if (element.parentElement?.hasAttribute("data-terminal-host")) {
				style.width = "800px";
				style.height = "480px";
			}
			return style;
		});
		const open = vi.spyOn(Terminal.prototype, "open");
		const { q, resize, notices } = await mount({ cols: 100, rows: 30 });
		const term = open.mock.contexts[0] as Terminal;
		await new Promise<void>((done) => term.write("\x1b[?1049h\x1b[?1007h", done));
		const host = q("[data-terminal-host]")!;
		await resize(80, 24, false);
		notices.length = 0;
		fireEvent.wheel(host, { deltaY: -1, deltaMode: 1 });
		const wheel = notices.splice(0);
		await resize(80, 24, false);
		notices.length = 0;
		fireEvent.keyDown(host, { key: "ArrowUp", code: "ArrowUp" });
		expect(wheel).toMatchObject([{ type: "term.input", data: "\x1b[A" }]);
		expect(notices).toMatchObject([
			{ type: "term.resize", cols: 100, rows: 30, claim: true },
			{ type: "term.input", data: "\x1b[A" },
		]);
	});
	it("pastes a quoted upload path once using the current bracketed paste mode", async () => {
		const open = vi.spyOn(Terminal.prototype, "open");
		const { q, request, notices } = await mount();
		const term = open.mock.contexts[0] as Terminal;
		const paste = vi.spyOn(term, "paste");
		const path = "/u/a b.png",
			text = "'/u/a b.png' ";
		for (const bracketed of [true, false]) {
			await new Promise<void>((done) => term.write(bracketed ? "\x1b[?2004h" : "\x1b[?2004l", done));
			notices.length = 0;
			paste.mockClear();
			request.mockResolvedValueOnce({ upload: "u1", path }).mockResolvedValueOnce({ path });
			fireEvent.change(q("[data-upload-input]")!, { target: { files: [new File([], "a b.png")] } });
			await waitFor(() => expect(paste.mock.calls).toEqual([[text]]));
			expect(notices.filter((n) => n.type === "term.input")).toMatchObject([{ data: bracketed ? "\x1b[200~" + text + "\x1b[201~" : text }]);
		}
	});
	it("offers Fit here only to a window that does not own the size, and only while its fit differs", async () => {
		const { q, resize, notices } = await mount({ cols: 100, rows: 30 });
		expect(q("[data-size-owner]")).toBeNull();
		await resize(80, 24, false);
		expect(q("[data-size-owner]")!.textContent).toContain("Sized by another window · 80×24");
		fireEvent.click(q("[data-fit-here]")!);
		expect(notices.at(-1)).toMatchObject({ type: "term.resize", terminalId: "t1", cols: 100, rows: 30, claim: true });
		for (const [c, r, owned] of [
			[100, 30, true],
			[90, 28, true],
			[100, 30, false],
		] as const) {
			await resize(c, r, owned);
			expect(q("[data-size-owner]")).toBeNull();
		}
	});
	it("tells the tab menu it offers Fit here exactly while the chip shows, and fits as the chip does", async () => {
		const { q, resize, notices, handle } = await mount({ cols: 100, rows: 30 });
		expect(handle.current!.offersFit()).toBe(false);
		await resize(80, 24, false);
		expect([q("[data-fit-here]") !== null, handle.current!.offersFit()]).toEqual([true, true]);
		act(() => handle.current!.fit());
		expect(notices.filter((n) => n.claim === true)).toEqual([{ type: "term.resize", terminalId: "t1", cols: 100, rows: 30, claim: true }]);
		for (const [c, r] of [
			[100, 30],
			[90, 28],
		] as const) {
			await resize(c, r, true);
			expect(handle.current!.offersFit()).toBe(false);
		}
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
		expect([second.upload.mock.calls.length, slots.offersFit("t1"), registry.forNode("n2").command("t1", "find")]).toEqual([
			1,
			false,
			false,
		]);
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
			["b", "context-lost", "context-lost"],
			["c", "no-webgl", "no-webgl"],
			["c", undefined, "context-lost"],
			["b", undefined, undefined],
		] as const) {
			registry.setRenderer("n1", id, reason);
			expect(registry.fallback()).toBe(want);
		}
		registry.setRenderer("n1", "a", "webgl");
		expect(heard).toHaveBeenCalledTimes(4);
	});
});

describe("the tab strip's terminal actions", () => {
	const actions = (): WorkspaceActions => ({
		activate: vi.fn(),
		focusGroup: vi.fn(),
		close: vi.fn(),
		closeOthers: vi.fn(),
		setPinned: vi.fn(),
		move: vi.fn(),
		split: vi.fn(),
		setRatio: vi.fn(),
		setPanes: vi.fn(),
		focusPane: vi.fn(),
		splitPane: vi.fn(),
		closePane: vi.fn(),
		newTerminal: vi.fn(),
		promote: vi.fn(),
		resizeEnd: vi.fn(),
		renamePane: vi.fn(),
	});
	const menuIds = (entries: MenuEntry[]) => entries.map((e) => (e === "separator" ? "|" : "id" in e ? e.id : "?"));
	const menuItem = (entries: MenuEntry[], id: string) => menuItems(entries).find((i) => i.id === id)!;
	const base = () => addTab(addTab(createWorkspace("g1"), fileTab("/p/a.ts")), terminalTab("t1", "term:1"));
	const strip = () => document.querySelector<HTMLElement>("[data-tab-strip='g1']")!;
	const action = (id: string) => strip().querySelector<HTMLElement>(`[data-terminal-action='${id}']`);
	const view = (
		ws: Workspace,
		terminals: TerminalInfo[],
		slots: TerminalSlots,
		run: WorkspaceActions,
		majorMode?: "agent" | "code" | "browser" | "desktop",
	) => (
		<WorkspaceView
			node="n1"
			nodeName="node01"
			home={DEFAULT_HOME}
			ws={ws}
			terminals={new Map(terminals.map((t) => [t.terminalId, t]))}
			editors={new EditorStore()}
			editorSnapshot={{ tabs: [] }}
			editorKeys={[]}
			slots={slots}
			theme="light"
			diffInline={false}
			onDiffInline={() => {}}
			actions={run}
			onLayout={() => {}}
			{...(majorMode ? { majorMode } : {})}
		/>
	);
	const mountStrip = (
		extra: Partial<TerminalInfo> = {},
		fits = new Set<string>(),
		majorMode?: "agent" | "code" | "browser" | "desktop",
	) => {
		const commands: [string, TerminalCommand][] = [];
		const slots: TerminalSlots = {
			attach: () => {},
			resizeEnd: () => {},
			offersFit: (id) => fits.has(id),
			command: (id, cmd) => {
				commands.push([id, cmd]);
				return true;
			},
		};
		const [run, ws] = [actions(), base()];
		return { page: render(view(ws, [info("t1", extra)], slots, run, majorMode)), slots, commands, run, ws };
	};

	it("shows Find, Upload, and the splits for an active terminal tab, and nothing for a file tab", () => {
		const { page, slots, commands, run, ws } = mountStrip();
		expect(strip().querySelector("[data-terminal-actions='term:1']")).not.toBeNull();
		expect([...strip().querySelectorAll("[data-terminal-action]")].map((el) => el.getAttribute("data-terminal-action"))).toEqual([
			"find",
			"upload",
			"split-right",
			"split-down",
		]);
		expect([
			action("find")!.getAttribute("aria-label"),
			!!action("find")!.getAttribute("data-tip-keys"),
			!!action("split-right")!.getAttribute("data-tip-keys"),
			action("upload")!.getAttribute("data-tip"),
		]).toEqual(["Find", true, true, "Upload files"]);
		for (const id of ["find", "upload", "split-right", "split-down"]) fireEvent.click(action(id)!);
		expect([commands, (run.splitPane as ReturnType<typeof vi.fn>).mock.calls]).toEqual([
			[
				["t1", "find"],
				["t1", "upload"],
			],
			[
				["term:1", "row"],
				["term:1", "column"],
			],
		]);
		page.rerender(view(activate(ws, "file:/p/a.ts"), [info("t1")], slots, run));
		expect([strip().querySelector("[data-terminal-actions]"), strip().querySelector("[data-group-new-terminal='g1']") !== null]).toEqual([
			null,
			true,
		]);
	});
	it("leaves Upload out for an exited terminal", () => {
		mountStrip({ exited: { code: 0, signal: null } });
		expect([action("find") !== null, action("upload")]).toEqual([true, null]);
	});
	it("puts the terminal's actions and Kill in a terminal tab's menu, and none of them in a file tab's", () => {
		const [ws, commands, run] = [base(), [] as TerminalCommand[], actions()];
		const live = tabMenuItems(ws, "term:1", run, { exited: false, run: (cmd) => commands.push(cmd) });
		expect(menuIds(live)).toEqual([
			"find",
			"upload",
			"split-pane-right",
			"split-pane-down",
			"|",
			"split-right",
			"split-left",
			"split-down",
			"split-up",
			"|",
			"pin",
			"|",
			"close",
			"close-others",
			"|",
			"kill",
		]);
		expect(menuItem(live, "kill")).toMatchObject({ label: "Kill Terminal…", danger: true });
		for (const id of ["find", "upload", "kill", "split-pane-down"]) menuItem(live, id).run!();
		expect([commands, (run.splitPane as ReturnType<typeof vi.fn>).mock.calls]).toEqual([
			["find", "upload", "kill"],
			[["term:1", "column"]],
		]);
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
		for (const [fits, extra, tabId] of [
			[new Set<string>(), {}, "term:1"],
			[new Set(["t1"]), { exited: { code: 0, signal: null } }, "term:1"],
			[new Set(["t1"]), {}, "file:/p/a.ts"],
		] as const) {
			const { page } = mountStrip(extra, fits);
			open(tabId);
			expect(within(menuOf(tabId)).queryByRole("menuitem", { name: /Fit Here/ })).toBeNull();
			fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
			page.unmount();
		}
		const { commands } = mountStrip({}, new Set(["t1"]));
		open("term:1");
		fireEvent.click(within(menuOf("term:1")).getByRole("menuitem", { name: /Fit Here/ }));
		expect(commands).toEqual([["t1", "fit"]]);
	});
	it("opens the menu with the terminal's actions from the tab itself", () => {
		const { commands } = mountStrip();
		fireEvent.contextMenu(strip().querySelector("[data-tab-id='term:1']")!);
		fireEvent.click(within(document.querySelector<HTMLElement>("[data-tab-menu='term:1']")!).getByRole("menuitem", { name: /Find/ }));
		expect(commands).toEqual([["t1", "find"]]);
	});
	it("includes Rename in a terminal tab menu when wired, and omits it without a rename handler or on file tabs", () => {
		const [ws, run] = [base(), actions()];
		const onRename = vi.fn();
		const withRename = tabMenuItems(ws, "term:1", run, { exited: false, rename: onRename, run: () => {} });
		expect(menuIds(withRename)[0]).toBe("rename");
		menuItem(withRename, "rename").run!();
		expect(onRename).toHaveBeenCalledTimes(1);
		expect(menuIds(tabMenuItems(ws, "term:1", run, { exited: false, run: () => {} }))).not.toContain("rename");
		expect(menuIds(tabMenuItems(ws, "file:/p/a.ts", run))).not.toContain("rename");
	});
	it("renames a single-pane terminal inline outside role=tab without drag listeners, restores tab focus on Enter/Escape, and preserves external focus on blur", () => {
		const frames: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
		vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
			frames[id - 1] = () => {};
		});
		const flush = () => {
			for (const f of frames.splice(0)) f(0);
		};

		const { run } = mountStrip({ label: "dev" });
		const tabWrapper = () => strip().querySelector<HTMLElement>("[data-tab-id='term:1']")!;
		const openRename = () => {
			fireEvent.contextMenu(tabWrapper());
			fireEvent.click(within(document.querySelector<HTMLElement>("[data-tab-menu='term:1']")!).getByRole("menuitem", { name: /Rename/ }));
		};

		openRename();
		const input = tabWrapper().querySelector<HTMLInputElement>("[data-inline-rename]")!;
		expect(input).not.toBeNull();
		expect(input.value).toBe("dev");
		// Rendered outside <button role="tab"> with no drag listeners/role=tab nested.
		expect(tabWrapper().querySelector("[role='tab']")).toBeNull();
		expect(input.closest("button")).toBeNull();
		// Keyboard events inside InlineRename do not bubble to TabStrip navigation/delete.
		fireEvent.keyDown(input, { key: "ArrowLeft" });
		fireEvent.keyDown(input, { key: "Delete" });
		expect(run.activate).not.toHaveBeenCalled();
		expect(run.close).not.toHaveBeenCalled();

		// Commit via Enter -> calls renamePane and restores focus to [role="tab"] on RAF.
		fireEvent.change(input, { target: { value: "build" } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(run.renamePane).toHaveBeenCalledWith("t1", "build");
		expect(tabWrapper().querySelector("[data-inline-rename]")).toBeNull();
		act(() => flush());
		expect(document.activeElement).toBe(tabWrapper().querySelector("[role='tab']"));

		// Escape cancels without calling renamePane again and restores tab focus on RAF.
		openRename();
		const escInput = tabWrapper().querySelector<HTMLInputElement>("[data-inline-rename]")!;
		fireEvent.change(escInput, { target: { value: "discarded" } });
		fireEvent.keyDown(escInput, { key: "Escape" });
		expect(run.renamePane).toHaveBeenCalledTimes(1);
		act(() => flush());
		expect(document.activeElement).toBe(tabWrapper().querySelector("[role='tab']"));

		// Click-away blur into an external control (e.g. terminal / editor) commits without stealing focus on RAF.
		const external = document.createElement("textarea");
		document.body.appendChild(external);
		try {
			openRename();
			const blurInput = tabWrapper().querySelector<HTMLInputElement>("[data-inline-rename]")!;
			fireEvent.change(blurInput, { target: { value: "  " } });
			external.focus();
			fireEvent.blur(blurInput);
			expect(run.renamePane).toHaveBeenLastCalledWith("t1", null);
			act(() => flush());
			expect(document.activeElement).toBe(external);
		} finally {
			external.remove();
		}
	});
	it("clears single-pane rename state when the terminal disappears, active tab changes, or tab strip hides", () => {
		const { page, slots, run, ws } = mountStrip({ label: "dev" }, new Set(), "code");
		expect(isTabStripHidden(ws, ws.groups.g1!, "code")).toBe(false);
		expect(isTabStripHidden(activate(ws, "file:/p/a.ts"), activate(ws, "file:/p/a.ts").groups.g1!, "code")).toBe(true);

		fireEvent.contextMenu(strip().querySelector("[data-tab-id='term:1']")!);
		fireEvent.click(within(document.querySelector<HTMLElement>("[data-tab-menu='term:1']")!).getByRole("menuitem", { name: /Rename/ }));
		expect(strip().querySelector("[data-inline-rename]")).not.toBeNull();

		// Switching to file tab in code mode hides TabStrip and clears stale renamingTerminalId.
		const onFile = activate(ws, "file:/p/a.ts");
		page.rerender(view(onFile, [info("t1", { label: "dev" })], slots, run, "code"));
		expect(document.querySelector("[data-tab-strip='g1']")).toBeNull();

		// Returning to terminal tab must NOT reopen stale InlineRename.
		page.rerender(view(ws, [info("t1", { label: "dev" })], slots, run, "code"));
		expect(strip().querySelector("[data-inline-rename]")).toBeNull();

		// Removing the terminal from the map also clears rename state.
		fireEvent.contextMenu(strip().querySelector("[data-tab-id='term:1']")!);
		fireEvent.click(within(document.querySelector<HTMLElement>("[data-tab-menu='term:1']")!).getByRole("menuitem", { name: /Rename/ }));
		expect(strip().querySelector("[data-inline-rename]")).not.toBeNull();
		page.rerender(view(ws, [], slots, run, "code"));
		page.rerender(view(ws, [info("t1", { label: "dev" })], slots, run, "code"));
		expect(strip().querySelector("[data-inline-rename]")).toBeNull();
	});
});

describe("CodeTerminalDrawer inline rename", () => {
	it("renames the drawer terminal and clears edit state on terminal switch, new terminal, and drawer close", () => {
		const onRename = vi.fn();
		const onNewTerminal = vi.fn();
		const onClose = vi.fn();
		const t1 = info("t1", { label: "api" });
		const t2 = info("t2", { label: "worker" });

		const page = render(
			<CodeTerminalDrawer open terminal={t1} onNewTerminal={onNewTerminal} onClose={onClose} onLayout={() => {}} onRename={onRename} />,
		);

		fireEvent.click(page.container.querySelector("[data-code-terminal-rename]")!);
		const input = page.container.querySelector<HTMLInputElement>("[data-inline-rename]")!;
		expect(input.value).toBe("api");
		fireEvent.change(input, { target: { value: "server" } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onRename).toHaveBeenCalledWith("t1", "server");
		expect(page.container.querySelector("[data-inline-rename]")).toBeNull();

		// Switching terminal mid-rename closes edit mode without committing onto t2.
		fireEvent.click(page.container.querySelector("[data-code-terminal-rename]")!);
		const switchInput = page.container.querySelector<HTMLInputElement>("[data-inline-rename]")!;
		fireEvent.change(switchInput, { target: { value: "stale" } });
		page.rerender(
			<CodeTerminalDrawer open terminal={t2} onNewTerminal={onNewTerminal} onClose={onClose} onLayout={() => {}} onRename={onRename} />,
		);
		expect(page.container.querySelector("[data-inline-rename]")).toBeNull();
		expect(onRename).toHaveBeenCalledTimes(1);

		// Closing and reopening the drawer does not reopen stale edit mode.
		fireEvent.click(page.container.querySelector("[data-code-terminal-rename]")!);
		expect(page.container.querySelector("[data-inline-rename]")).not.toBeNull();
		page.rerender(
			<CodeTerminalDrawer
				open={false}
				terminal={t2}
				onNewTerminal={onNewTerminal}
				onClose={onClose}
				onLayout={() => {}}
				onRename={onRename}
			/>,
		);
		page.rerender(
			<CodeTerminalDrawer open terminal={t2} onNewTerminal={onNewTerminal} onClose={onClose} onLayout={() => {}} onRename={onRename} />,
		);
		expect(page.container.querySelector("[data-inline-rename]")).toBeNull();

		// Clicking + clears edit mode and calls onNewTerminal.
		fireEvent.click(page.container.querySelector("[data-code-terminal-rename]")!);
		expect(page.container.querySelector("[data-inline-rename]")).not.toBeNull();
		fireEvent.click(page.container.querySelector("[data-code-terminal-new]")!);
		expect(onNewTerminal).toHaveBeenCalledTimes(1);
		expect(page.container.querySelector("[data-inline-rename]")).toBeNull();
	});
});
