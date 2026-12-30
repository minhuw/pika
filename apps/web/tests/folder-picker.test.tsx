import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "../src/components/ui/dialog";
import { type PikaDesktopBridge, pickDesktopDirectory } from "../src/lib/desktop";
import { FolderPathField, type FolderPathFieldProps, formatDisplayPath } from "../src/nodes/chrome/FolderPathField";
import { FolderPickerDialog, type FolderQuickRoot } from "../src/nodes/chrome/FolderPickerDialog";
import { createDeferred, DEFAULT_HOME as HOME } from "./support/workspace";

const makeFakeFs = (tree: Record<string, string[] | Error>) =>
	vi.fn(async (dir: string) => {
		const entry = tree[dir];
		if (entry instanceof Error) throw entry;
		if (!entry) throw new Error(`ENOENT: no such directory ${dir}`);
		return entry;
	});

const expectSel = (expected: string) => expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe(expected);
const opt = (name: string) => screen.getByRole("option", { name });
const findOpt = (name: string) => screen.findByRole("option", { name });
const btn = (name: string) => screen.getByRole("button", { name });
const key = (el: Element, k: string) => fireEvent.keyDown(el, { key: k });
const typeIn = (el: Element, value: string) => fireEvent.change(el, { target: { value } });

type PickerProps = ComponentProps<typeof FolderPickerDialog>;
const pickerEl = (props: Partial<PickerProps> & Pick<PickerProps, "listFolders">) => (
	<FolderPickerDialog open nodeName="devbox" home={HOME} initialPath="~/Code" onSelect={vi.fn()} onCancel={vi.fn()} {...props} />
);
const reopenPicker = (rerender: ReturnType<typeof render>["rerender"], props: Partial<PickerProps> & Pick<PickerProps, "listFolders">) => {
	rerender(pickerEl({ ...props, open: false }));
	rerender(pickerEl({ ...props, open: true }));
};

function ControlledFolderPathField(
	props: Omit<FolderPathFieldProps, "value" | "onChange"> & { initialValue?: string; onChangeSpy?: (next: string) => void },
) {
	const { initialValue = "~/", onChangeSpy, ...rest } = props;
	const [value, setValue] = useState(initialValue);
	return (
		<FolderPathField
			{...rest}
			value={value}
			onChange={(next) => {
				setValue(next);
				onChangeSpy?.(next);
			}}
		/>
	);
}
const renderField = (props: Partial<ComponentProps<typeof ControlledFolderPathField>> = {}) =>
	render(<ControlledFolderPathField home={HOME} nodeName="mac" {...props} />);

afterEach(() => {
	delete window.electronAPI;
});

describe("pickDesktopDirectory", () => {
	it("returns null when the desktop bridge or pickDirectory is unavailable", async () => {
		expect(await pickDesktopDirectory()).toBeNull();
		window.electronAPI = { platform: "darwin" } as unknown as PikaDesktopBridge;
		expect(await pickDesktopDirectory({ defaultPath: HOME })).toBeNull();
	});

	it("forwards options and returns the picked path or null when canceled", async () => {
		const pickDirectory = vi
			.fn()
			.mockResolvedValueOnce({ canceled: false, path: "/Users/me/Code/pika" })
			.mockResolvedValueOnce({ canceled: true })
			.mockResolvedValueOnce({ canceled: false, path: "   " });
		window.electronAPI = { platform: "darwin", pickDirectory } as unknown as PikaDesktopBridge;
		expect(await pickDesktopDirectory({ defaultPath: "/Users/me", title: "Pick repo", buttonLabel: "Choose" })).toBe("/Users/me/Code/pika");
		expect(pickDirectory).toHaveBeenNthCalledWith(1, { defaultPath: "/Users/me", title: "Pick repo", buttonLabel: "Choose" });
		expect(await pickDesktopDirectory()).toBeNull();
		expect(await pickDesktopDirectory()).toBeNull();
	});

	it("propagates bridge errors instead of swallowing them", async () => {
		window.electronAPI = {
			platform: "darwin",
			pickDirectory: vi.fn().mockRejectedValue(new Error("IPC channel unavailable")),
		} as unknown as PikaDesktopBridge;
		await expect(pickDesktopDirectory()).rejects.toThrow("IPC channel unavailable");
	});
});

describe("formatDisplayPath", () => {
	it("formats home paths with ~ shorthand and strips trailing slashes", () => {
		for (const [input, expected] of [
			["/home/me", "~"],
			["/home/me/", "~"],
			["/home/me/Code/pika/", "~/Code/pika"],
			["/var/log/", "/var/log"],
			["/", "/"],
		] as const)
			expect(formatDisplayPath(input, HOME)).toBe(expected);
	});
});

describe("FolderPickerDialog", () => {
	const baseTree: Record<string, string[] | Error> = {
		"/": ["home", "var"],
		"/home": ["me"],
		"/home/me": ["Code", "Documents", ".config", ".ssh"],
		"/home/me/Code": ["pika", "atlas", "my-pika", ".git", "empty-dir"],
		"/home/me/Code/pika": ["apps", "packages"],
		"/home/me/Code/empty-dir": [],
		"/home/me/Code/only-hidden": [".hidden-a", ".hidden-b"],
		"/home/me/Documents": ["notes"],
		"/var": ["log"],
		"/var/log": ["nginx"],
	};

	it("navigates via breadcrumbs, up button, and disables up at filesystem root", async () => {
		render(pickerEl({ nodeName: "mac-studio", initialPath: "/home/me/Code/pika", listFolders: makeFakeFs(baseTree) }));
		await findOpt("apps");
		const breadcrumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
		expect(within(breadcrumbs).getByRole("button", { name: "~" })).toBeTruthy();
		expect(within(breadcrumbs).getByRole("button", { name: "Code" })).toBeTruthy();
		expect(within(breadcrumbs).getByRole("button", { name: "pika" }).getAttribute("aria-current")).toBe("location");

		fireEvent.click(within(breadcrumbs).getByRole("button", { name: "Code" }));
		await findOpt("atlas");
		expectSel("~/Code");

		const upBtn = btn("Parent folder");
		for (const [child, label] of [
			["Documents", "~"],
			["me", "/home"],
			["var", "/"],
		] as const) {
			fireEvent.click(upBtn);
			await findOpt(child);
			expectSel(label);
		}
		expect(upBtn.hasAttribute("disabled")).toBe(true);
		expect(within(breadcrumbs).getByRole("button", { name: "/" })).toBeTruthy();
	});

	it("renders deduplicated quick roots and jumps on click", async () => {
		const quickRoots: FolderQuickRoot[] = [
			{ label: "Home dup", path: "/home/me/", kind: "home" },
			{ label: "pika", path: "/home/me/Code/pika", kind: "git" },
			{ label: "pika dup", path: "~/Code/pika/", kind: "git" },
			{ label: "logs", path: "/var/log", kind: "folder" },
		];
		render(pickerEl({ initialPath: "~", listFolders: makeFakeFs(baseTree), quickRoots }));
		await findOpt("Code");
		const strip = document.querySelector<HTMLElement>("[data-folder-picker-quick-roots]")!;
		expect(
			within(strip)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["~", "pika", "logs"]);
		fireEvent.click(within(strip).getByRole("button", { name: "logs" }));
		await findOpt("nginx");
		expectSel("/var/log");
	});

	it("filters live and hides dotfiles unless toggled or filter starts with a dot", async () => {
		render(pickerEl({ listFolders: makeFakeFs(baseTree) }));
		await findOpt("pika");
		expect(screen.queryByRole("option", { name: ".git" })).toBeNull();

		const filterInput = screen.getByRole("combobox", { name: "Filter folders" });
		typeIn(filterInput, "pika");
		expect(screen.getAllByRole("option").map((el) => el.getAttribute("data-folder-option"))).toEqual(["pika", "my-pika"]);

		typeIn(filterInput, ".g");
		expect(opt(".git")).toBeTruthy();
		fireEvent.click(btn("Clear filter"));
		expect(screen.queryByRole("option", { name: ".git" })).toBeNull();

		const hiddenBtn = btn("Hidden");
		expect(hiddenBtn.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(hiddenBtn);
		expect(hiddenBtn.getAttribute("aria-pressed")).toBe("true");
		expect(opt(".git")).toBeTruthy();
	});

	it("distinguishes highlighting a subfolder vs selecting current directory, and supports double-click and keyboard navigation", async () => {
		const onSelect = vi.fn();
		const onCancel = vi.fn();
		render(pickerEl({ listFolders: makeFakeFs(baseTree), onSelect, onCancel }));
		await findOpt("pika");
		expectSel("~/Code");

		const pikaOption = opt("pika");
		fireEvent.click(pikaOption);
		expect(pikaOption.getAttribute("aria-selected")).toBe("true");
		expectSel("~/Code/pika");
		fireEvent.click(btn("Select Folder"));
		expect(onSelect).toHaveBeenNthCalledWith(1, "/home/me/Code/pika");

		fireEvent.click(document.querySelector("[data-folder-picker-clear-selection]")!);
		expectSel("~/Code");
		fireEvent.click(btn("Select Folder"));
		expect(onSelect).toHaveBeenNthCalledWith(2, "/home/me/Code");

		fireEvent.doubleClick(pikaOption);
		await findOpt("apps");
		expectSel("~/Code/pika");

		const filterInput = screen.getByRole("combobox", { name: "Filter folders" });
		key(filterInput, "Backspace");
		await findOpt("atlas");
		expectSel("~/Code");

		key(filterInput, "ArrowDown");
		expect(opt("atlas").getAttribute("aria-selected")).toBe("true");
		key(filterInput, "ArrowDown");
		expect(opt("empty-dir").getAttribute("aria-selected")).toBe("true");
		key(filterInput, "Enter");
		await waitFor(() => expect(document.querySelector("[data-folder-picker-empty]")).not.toBeNull());
		expectSel("~/Code/empty-dir");

		key(filterInput, "Enter");
		expect(onSelect).toHaveBeenNthCalledWith(3, "/home/me/Code/empty-dir");
		key(screen.getByRole("dialog"), "Escape");
		expect(onCancel).toHaveBeenCalledTimes(1);
	});

	it("supports ArrowRight to enter highlighted folder and ArrowUp to clear highlight", async () => {
		render(pickerEl({ listFolders: makeFakeFs(baseTree) }));
		await findOpt("pika");
		const filterInput = screen.getByRole("combobox", { name: "Filter folders" });
		key(filterInput, "ArrowDown");
		expect(opt("atlas").getAttribute("aria-selected")).toBe("true");
		key(filterInput, "ArrowUp");
		expect(opt("atlas").getAttribute("aria-selected")).toBe("false");
		expectSel("~/Code");

		fireEvent.click(opt("pika"));
		key(screen.getByRole("listbox"), "ArrowRight");
		await findOpt("packages");
		expectSel("~/Code/pika");
	});

	it("renders loading, hidden-only empty, and unreadable-directory error states with recovery", async () => {
		const pending = createDeferred<string[]>();
		let attempts = 0;
		const listFolders = vi.fn((dir: string) => {
			if (dir === "/restricted")
				return ++attempts === 1 ? Promise.reject(new Error("EACCES: permission denied")) : Promise.resolve(["recovered"]);
			if (dir === "/home/me/pending") return pending.promise;
			if (dir === "/home/me/Code/only-hidden") return Promise.resolve([".secret"]);
			return Promise.resolve(["Code"]);
		});

		const { rerender } = render(pickerEl({ initialPath: "/home/me/pending", listFolders }));
		expect(document.querySelector("[data-folder-picker-loading]")).not.toBeNull();
		pending.resolve([".only-dot"]);
		await waitFor(() => expect(document.querySelector("[data-folder-picker-empty]")).not.toBeNull());
		expect(screen.getByText(/1 hidden folder is hidden/i)).toBeTruthy();
		fireEvent.click(btn("Show hidden folders"));
		expect(opt(".only-dot")).toBeTruthy();

		reopenPicker(rerender, { initialPath: "/restricted", listFolders });
		expect((await screen.findByRole("alert")).textContent).toContain("EACCES: permission denied");
		expect(btn("Select Folder").hasAttribute("disabled")).toBe(true);
		fireEvent.click(btn("Retry"));
		await findOpt("recovered");
		expect(btn("Select Folder").hasAttribute("disabled")).toBe(false);
	});

	it("walks up to nearest readable parent on missing initialPath while keeping errors for EACCES and post-navigation misses", async () => {
		const notFoundErr = Object.assign(new Error("no directory"), { code: "not_found" });
		const notDirErr = Object.assign(new Error("is a file"), { code: "not_a_directory" });
		const listFolders = vi.fn(async (dir: string) => {
			if (dir === "/home/me/Code/planned-repo" || dir === "/home/me/Code/vanished") throw notFoundErr;
			if (dir === "/home/me/Code/file.txt") throw notDirErr;
			if (dir === "/home/me/Code") return ["pika", "vanished"];
			if (dir === "/totally/missing/deep" || dir === "/totally/missing") throw new Error("ENOENT: no such directory");
			if (dir === "/home/me") return ["Code", "Documents"];
			if (dir === "/restricted") throw new Error("EACCES: permission denied");
			throw new Error(`ENOENT: ${dir}`);
		});

		const { rerender } = render(pickerEl({ initialPath: "~/Code/planned-repo", listFolders }));
		await findOpt("pika");
		expectSel("~/Code");
		expect(listFolders.mock.calls.map(([dir]) => dir)).toEqual(["/home/me/Code/planned-repo", "/home/me/Code"]);
		expect(screen.getByRole("dialog").className).toContain("overflow-hidden");

		fireEvent.doubleClick(opt("vanished"));
		expect((await screen.findByRole("alert")).textContent).toContain("no directory");

		listFolders.mockClear();
		reopenPicker(rerender, { initialPath: "/totally/missing/deep", listFolders });
		await findOpt("Documents");
		expectSel("~");

		reopenPicker(rerender, { initialPath: "~/Code/file.txt", listFolders });
		await findOpt("pika");
		expectSel("~/Code");
	});

	it("copies the current path to clipboard when Copy is clicked", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		render(pickerEl({ listFolders: makeFakeFs(baseTree) }));
		await findOpt("pika");
		fireEvent.click(btn("Copy current path"));
		expect(writeText).toHaveBeenCalledWith("/home/me/Code");
	});
});

describe("FolderPathField", () => {
	const tree: Record<string, string[] | Error> = {
		"/home/me": ["Code", "Desktop", ".hidden"],
		"/home/me/Code": ["pika", "atlas"],
		"/home/me/Code/pika": ["apps"],
	};

	it("uses native onPickNative with expanded current directory and formats picked path with ~ shorthand", async () => {
		const onPickNative = vi
			.fn()
			.mockResolvedValueOnce("/home/me/Code/pika")
			.mockResolvedValueOnce("/var/www/site")
			.mockResolvedValueOnce(null);
		const onChangeSpy = vi.fn();
		renderField({ initialValue: "~/Code/", nodeName: "My Mac", onPickNative, onChangeSpy, inputTestAttr: "data-spawn-cwd" });

		const input = document.querySelector<HTMLInputElement>("[data-spawn-cwd]")!;
		const browseBtn = btn("Browse…");

		fireEvent.click(browseBtn);
		await waitFor(() => expect(onPickNative).toHaveBeenNthCalledWith(1, "/home/me/Code"));
		await waitFor(() => expect(input.value).toBe("~/Code/pika"));
		expect(onChangeSpy).toHaveBeenLastCalledWith("~/Code/pika");

		fireEvent.click(browseBtn);
		await waitFor(() => expect(onPickNative).toHaveBeenNthCalledWith(2, "/home/me/Code/pika"));
		await waitFor(() => expect(input.value).toBe("/var/www/site"));

		fireEvent.click(browseBtn);
		await waitFor(() => expect(onPickNative).toHaveBeenNthCalledWith(3, "/var/www/site"));
		expect(input.value).toBe("/var/www/site");
		expect(onChangeSpy).toHaveBeenCalledTimes(2);
	});

	it("opens remote FolderPickerDialog when onPickNative is omitted and updates input on select", async () => {
		const onChangeSpy = vi.fn();
		renderField({
			nodeName: "linux-box",
			listFolders: makeFakeFs(tree),
			onChangeSpy,
			browseTitle: "Choose project folder",
			browseConfirmLabel: "Use Folder",
			inputProps: { "data-clone-target-path": "" },
		});
		const input = document.querySelector<HTMLInputElement>("[data-clone-target-path]")!;
		fireEvent.click(btn("Browse…"));

		const dialog = await screen.findByRole("dialog", { name: "Choose project folder" });
		fireEvent.doubleClick(await within(dialog).findByRole("option", { name: "Code" }));
		fireEvent.click(await within(dialog).findByRole("option", { name: "pika" }));
		fireEvent.click(within(dialog).getByRole("button", { name: "Use Folder" }));

		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose project folder" })).toBeNull());
		expect(input.value).toBe("~/Code/pika");
		expect(onChangeSpy).toHaveBeenLastCalledWith("~/Code/pika");
	});

	it("falls back to FolderPickerDialog without swallowing errors when onPickNative throws", async () => {
		renderField({
			nodeName: "mac-local",
			listFolders: makeFakeFs(tree),
			onPickNative: vi.fn().mockRejectedValue(new Error("Finder unavailable")),
			inputTestAttr: "target-path",
		});
		fireEvent.click(btn("Browse…"));
		expect((await screen.findByRole("alert")).textContent).toContain("Finder unavailable");
		const dialog = await screen.findByRole("dialog", { name: "Browse folders on mac-local" });
		fireEvent.click(await within(dialog).findByRole("option", { name: "Code" }));
		fireEvent.click(within(dialog).getByRole("button", { name: "Select Folder" }));
		await waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-target-path]")?.value).toBe("~/Code"));
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("surfaces native picker errors inline when listFolders is unavailable and associates with external labels", async () => {
		render(
			<div>
				<label htmlFor="target-folder-input">Target path</label>
				<ControlledFolderPathField
					id="target-folder-input"
					initialValue="~/"
					home={HOME}
					nodeName="mac-local"
					onPickNative={vi.fn().mockRejectedValue(new Error("dialog blocked"))}
				/>
			</div>,
		);
		expect(screen.getByLabelText("Target path")).toBeTruthy();
		fireEvent.click(btn("Browse…"));
		expect((await screen.findByRole("alert")).textContent).toContain("dialog blocked");
	});

	it("caches listFolders reads per directory and supports Tab/Enter autocomplete in inline and floating modes", async () => {
		const listFolders = makeFakeFs(tree);
		const onEnterSubmit = vi.fn();
		renderField({ listFolders, inlineSuggestions: true, autoFocus: true, onEnterSubmit, inputTestAttr: "data-add-checkout-path" });

		const input = document.querySelector<HTMLInputElement>("[data-add-checkout-path]")!;
		expect(input.getAttribute("role")).toBe("combobox");
		await findOpt("Code/");
		expect(listFolders).toHaveBeenCalledTimes(1);

		typeIn(input, "~/Co");
		expect(opt("Code/")).toBeTruthy();
		expect(screen.queryByRole("option", { name: "Desktop/" })).toBeNull();
		expect(listFolders).toHaveBeenCalledTimes(1);

		key(input, "Tab");
		expect(input.value).toBe("~/Code/");
		await findOpt("pika/");
		expect(listFolders).toHaveBeenCalledTimes(2);

		key(input, "ArrowDown");
		key(input, "Enter");
		await waitFor(() => expect(input.value).toBe("~/Code/pika/"));
		expect(onEnterSubmit).not.toHaveBeenCalled();

		key(input, "Enter");
		expect(onEnterSubmit).toHaveBeenCalledTimes(1);
	});

	it("shows floating suggestions only while focused and closes only the nested picker on Escape", async () => {
		const listFolders = makeFakeFs(tree);
		const onParentCancel = vi.fn();
		render(
			<Dialog open onOpenChange={(open) => !open && onParentCancel()}>
				<DialogContent data-dialog="parent-dialog">
					<DialogTitle>Parent Dialog</DialogTitle>
					<ControlledFolderPathField
						initialValue="~/"
						home={HOME}
						nodeName="remote-box"
						listFolders={listFolders}
						compact
						inputTestAttr="data-nested-path"
					/>
				</DialogContent>
			</Dialog>,
		);

		const input = document.querySelector<HTMLInputElement>("[data-nested-path]")!;
		expect(screen.queryByRole("option", { name: "Code/" })).toBeNull();
		expect(listFolders).not.toHaveBeenCalled();

		fireEvent.focus(input);
		await findOpt("Code/");
		expect(listFolders).toHaveBeenCalledTimes(1);
		key(input, "Escape");
		expect(screen.queryByRole("option", { name: "Code/" })).toBeNull();
		expect(onParentCancel).not.toHaveBeenCalled();

		const expectNestedDismiss = async (dismiss: (picker: HTMLElement) => void) => {
			fireEvent.click(btn("Browse…"));
			const picker = await screen.findByRole("dialog", { name: "Browse folders on remote-box" });
			dismiss(picker);
			await waitFor(() => expect(screen.queryByRole("dialog", { name: "Browse folders on remote-box" })).toBeNull());
			expect(screen.getByRole("dialog", { name: "Parent Dialog" })).toBeTruthy();
			expect(onParentCancel).not.toHaveBeenCalled();
		};
		await expectNestedDismiss(() => {
			const overlays = document.querySelectorAll<HTMLElement>("[data-slot='dialog-overlay']");
			expect(overlays.length).toBeGreaterThanOrEqual(2);
			fireEvent.mouseDown(overlays[overlays.length - 1]!);
			fireEvent.click(overlays[overlays.length - 1]!);
		});
		await expectNestedDismiss((picker) => key(picker, "Escape"));
	});
});
