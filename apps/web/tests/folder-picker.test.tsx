import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "../src/components/ui-shadcn/dialog";
import { type PikaDesktopBridge, pickDesktopDirectory } from "../src/lib/desktop";
import { FolderPathField, type FolderPathFieldProps, formatDisplayPath } from "../src/nodes/chrome/FolderPathField";
import { FolderPickerDialog, type FolderQuickRoot } from "../src/nodes/chrome/FolderPickerDialog";

const HOME = "/home/me";

function makeFakeFs(tree: Record<string, string[] | Error>) {
	return vi.fn(async (dir: string) => {
		const entry = tree[dir];
		if (entry instanceof Error) throw entry;
		if (!entry) throw new Error(`ENOENT: no such directory ${dir}`);
		return entry;
	});
}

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
		expect(pickDirectory).toHaveBeenNthCalledWith(1, {
			defaultPath: "/Users/me",
			title: "Pick repo",
			buttonLabel: "Choose",
		});
		expect(await pickDesktopDirectory()).toBeNull();
		expect(await pickDesktopDirectory()).toBeNull();
	});

	it("propagates bridge errors instead of swallowing them", async () => {
		const pickDirectory = vi.fn().mockRejectedValue(new Error("IPC channel unavailable"));
		window.electronAPI = { platform: "darwin", pickDirectory } as unknown as PikaDesktopBridge;
		await expect(pickDesktopDirectory()).rejects.toThrow("IPC channel unavailable");
	});
});

describe("formatDisplayPath", () => {
	it("formats home paths with ~ shorthand and strips trailing slashes", () => {
		expect(formatDisplayPath("/home/me", HOME)).toBe("~");
		expect(formatDisplayPath("/home/me/", HOME)).toBe("~");
		expect(formatDisplayPath("/home/me/Code/pika/", HOME)).toBe("~/Code/pika");
		expect(formatDisplayPath("/var/log/", HOME)).toBe("/var/log");
		expect(formatDisplayPath("/", HOME)).toBe("/");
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
		const listFolders = makeFakeFs(baseTree);
		const onSelect = vi.fn();
		const onCancel = vi.fn();

		render(
			<FolderPickerDialog
				open
				nodeName="mac-studio"
				home={HOME}
				initialPath="/home/me/Code/pika"
				listFolders={listFolders}
				onSelect={onSelect}
				onCancel={onCancel}
			/>,
		);

		await screen.findByRole("option", { name: "apps" });
		const breadcrumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
		expect(within(breadcrumbs).getByRole("button", { name: "~" })).toBeTruthy();
		expect(within(breadcrumbs).getByRole("button", { name: "Code" })).toBeTruthy();
		expect(within(breadcrumbs).getByRole("button", { name: "pika" }).getAttribute("aria-current")).toBe("location");

		// Click ancestor breadcrumb "Code"
		fireEvent.click(within(breadcrumbs).getByRole("button", { name: "Code" }));
		await screen.findByRole("option", { name: "atlas" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code");

		// Navigate up to ~ -> /home -> /
		const upBtn = screen.getByRole("button", { name: "Parent folder" });
		fireEvent.click(upBtn);
		await screen.findByRole("option", { name: "Documents" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~");

		fireEvent.click(upBtn);
		await screen.findByRole("option", { name: "me" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("/home");

		fireEvent.click(upBtn);
		await screen.findByRole("option", { name: "var" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("/");
		expect(upBtn.hasAttribute("disabled")).toBe(true);
		expect(within(breadcrumbs).getByRole("button", { name: "/" })).toBeTruthy();
	});

	it("renders deduplicated quick roots and jumps on click", async () => {
		const listFolders = makeFakeFs(baseTree);
		const quickRoots: FolderQuickRoot[] = [
			{ label: "Home dup", path: "/home/me/", kind: "home" },
			{ label: "pika", path: "/home/me/Code/pika", kind: "git" },
			{ label: "pika dup", path: "~/Code/pika/", kind: "git" },
			{ label: "logs", path: "/var/log", kind: "folder" },
		];

		render(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="~"
				listFolders={listFolders}
				quickRoots={quickRoots}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);

		await screen.findByRole("option", { name: "Code" });
		const strip = document.querySelector<HTMLElement>("[data-folder-picker-quick-roots]")!;
		const quickButtons = within(strip).getAllByRole("button");
		// Home (~), pika, logs (deduped Home dup and pika dup)
		expect(quickButtons.map((btn) => btn.textContent)).toEqual(["~", "pika", "logs"]);

		fireEvent.click(within(strip).getByRole("button", { name: "logs" }));
		await screen.findByRole("option", { name: "nginx" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("/var/log");
	});

	it("filters live and hides dotfiles unless toggled or filter starts with a dot", async () => {
		const listFolders = makeFakeFs(baseTree);

		render(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="~/Code"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);

		await screen.findByRole("option", { name: "pika" });
		// .git hidden by default
		expect(screen.queryByRole("option", { name: ".git" })).toBeNull();

		// Live filter ranks prefix match ("pika") ahead of substring match ("my-pika")
		const filterInput = screen.getByRole("textbox", { name: "Filter folders" });
		fireEvent.change(filterInput, { target: { value: "pika" } });
		const matches = screen.getAllByRole("option").map((el) => el.getAttribute("data-folder-option"));
		expect(matches).toEqual(["pika", "my-pika"]);

		// Typing leading "." automatically reveals dotfiles
		fireEvent.change(filterInput, { target: { value: ".g" } });
		expect(screen.getByRole("option", { name: ".git" })).toBeTruthy();

		// Clearing filter hides dotfiles again while toggle is off
		fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
		expect(screen.queryByRole("option", { name: ".git" })).toBeNull();

		// Toggle Hidden button reveals dotfiles
		const hiddenBtn = screen.getByRole("button", { name: "Hidden" });
		expect(hiddenBtn.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(hiddenBtn);
		expect(hiddenBtn.getAttribute("aria-pressed")).toBe("true");
		expect(screen.getByRole("option", { name: ".git" })).toBeTruthy();
	});

	it("distinguishes highlighting a subfolder vs selecting current directory, and supports double-click and keyboard navigation", async () => {
		const listFolders = makeFakeFs(baseTree);
		const onSelect = vi.fn();
		const onCancel = vi.fn();

		render(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="~/Code"
				listFolders={listFolders}
				onSelect={onSelect}
				onCancel={onCancel}
			/>,
		);

		await screen.findByRole("option", { name: "pika" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code");

		// Single-click highlights subfolder without navigating into it
		const pikaOption = screen.getByRole("option", { name: "pika" });
		fireEvent.click(pikaOption);
		expect(pikaOption.getAttribute("aria-selected")).toBe("true");
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code/pika");

		// Clicking "Select Folder" selects the highlighted subfolder
		fireEvent.click(screen.getByRole("button", { name: "Select Folder" }));
		expect(onSelect).toHaveBeenNthCalledWith(1, "/home/me/Code/pika");

		// Clear selection reverts target back to current folder
		fireEvent.click(document.querySelector("[data-folder-picker-clear-selection]")!);
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code");
		fireEvent.click(screen.getByRole("button", { name: "Select Folder" }));
		expect(onSelect).toHaveBeenNthCalledWith(2, "/home/me/Code");

		// Double-click enters the folder
		fireEvent.doubleClick(pikaOption);
		await screen.findByRole("option", { name: "apps" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code/pika");

		// Backspace with empty filter goes up a directory
		const filterInput = screen.getByRole("textbox", { name: "Filter folders" });
		fireEvent.keyDown(filterInput, { key: "Backspace" });
		await screen.findByRole("option", { name: "atlas" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code");

		// ArrowDown highlights first alphabetical visible folder ("atlas"), ArrowDown moves to "empty-dir"
		fireEvent.keyDown(filterInput, { key: "ArrowDown" });
		expect(screen.getByRole("option", { name: "atlas" }).getAttribute("aria-selected")).toBe("true");
		fireEvent.keyDown(filterInput, { key: "ArrowDown" });
		expect(screen.getByRole("option", { name: "empty-dir" }).getAttribute("aria-selected")).toBe("true");

		// Enter on highlighted item navigates into it
		fireEvent.keyDown(filterInput, { key: "Enter" });
		await waitFor(() => expect(document.querySelector("[data-folder-picker-empty]")).not.toBeNull());
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code/empty-dir");

		// Enter with nothing highlighted confirms current directory
		fireEvent.keyDown(filterInput, { key: "Enter" });
		expect(onSelect).toHaveBeenNthCalledWith(3, "/home/me/Code/empty-dir");

		// Escape cancels once
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		expect(onCancel).toHaveBeenCalledTimes(1);
	});

	it("supports ArrowRight to enter highlighted folder and ArrowUp to clear highlight", async () => {
		const listFolders = makeFakeFs(baseTree);
		render(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="~/Code"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);

		await screen.findByRole("option", { name: "pika" });
		const filterInput = screen.getByRole("textbox", { name: "Filter folders" });

		// ArrowDown highlights first folder ("atlas"), ArrowUp clears highlight
		fireEvent.keyDown(filterInput, { key: "ArrowDown" });
		expect(screen.getByRole("option", { name: "atlas" }).getAttribute("aria-selected")).toBe("true");
		fireEvent.keyDown(filterInput, { key: "ArrowUp" });
		expect(screen.getByRole("option", { name: "atlas" }).getAttribute("aria-selected")).toBe("false");
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code");

		// Click "pika" then press ArrowRight to enter it
		fireEvent.click(screen.getByRole("option", { name: "pika" }));
		fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowRight" });
		await screen.findByRole("option", { name: "packages" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code/pika");
	});

	it("renders loading, hidden-only empty, and unreadable-directory error states with recovery", async () => {
		let resolveInitial: ((names: string[]) => void) | undefined;
		let attempts = 0;
		const listFolders = vi.fn((dir: string) => {
			if (dir === "/restricted") {
				attempts += 1;
				if (attempts === 1) return Promise.reject(new Error("EACCES: permission denied"));
				return Promise.resolve(["recovered"]);
			}
			if (dir === "/home/me/pending") {
				return new Promise<string[]>((resolve) => {
					resolveInitial = resolve;
				});
			}
			if (dir === "/home/me/Code/only-hidden") {
				return Promise.resolve([".secret"]);
			}
			return Promise.resolve(["Code"]);
		});

		const { rerender } = render(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="/home/me/pending"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);

		// Loading state while pending
		expect(document.querySelector("[data-folder-picker-loading]")).not.toBeNull();
		resolveInitial?.([".only-dot"]);
		await waitFor(() => expect(document.querySelector("[data-folder-picker-empty]")).not.toBeNull());
		expect(screen.getByText(/1 hidden folder is hidden/i)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Show hidden folders" }));
		expect(screen.getByRole("option", { name: ".only-dot" })).toBeTruthy();

		// Re-open on an unreadable directory
		rerender(
			<FolderPickerDialog
				open={false}
				nodeName="devbox"
				home={HOME}
				initialPath="/restricted"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		rerender(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="/restricted"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);

		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("EACCES: permission denied");
		expect(screen.getByRole("button", { name: "Select Folder" }).hasAttribute("disabled")).toBe(true);

		// Retry succeeds
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		await screen.findByRole("option", { name: "recovered" });
		expect(screen.getByRole("button", { name: "Select Folder" }).hasAttribute("disabled")).toBe(false);
	});

	it("walks up to nearest readable parent on missing initialPath while keeping errors for EACCES and post-navigation misses", async () => {
		const notFoundErr = Object.assign(new Error("no directory"), { code: "not_found" });
		const notDirErr = Object.assign(new Error("is a file"), { code: "not_a_directory" });
		const listFolders = vi.fn(async (dir: string) => {
			if (dir === "/home/me/Code/planned-repo") throw notFoundErr;
			if (dir === "/home/me/Code/file.txt") throw notDirErr;
			if (dir === "/home/me/Code") return ["pika", "vanished"];
			if (dir === "/home/me/Code/vanished") throw notFoundErr;
			if (dir === "/totally/missing/deep" || dir === "/totally/missing") throw new Error("ENOENT: no such directory");
			if (dir === "/home/me") return ["Code", "Documents"];
			if (dir === "/restricted") throw new Error("EACCES: permission denied");
			throw new Error(`ENOENT: ${dir}`);
		});

		const { rerender } = render(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="~/Code/planned-repo"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);

		// Walks up to ~/Code once without redundantly re-fetching ~/Code
		await screen.findByRole("option", { name: "pika" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code");
		expect(listFolders.mock.calls.map(([dir]) => dir)).toEqual(["/home/me/Code/planned-repo", "/home/me/Code"]);
		expect(screen.getByRole("dialog").className).toContain("overflow-hidden");

		// Post-navigation ENOENT must show the error screen instead of walking back up
		fireEvent.doubleClick(screen.getByRole("option", { name: "vanished" }));
		const postNavAlert = await screen.findByRole("alert");
		expect(postNavAlert.textContent).toContain("no directory");

		// Missing multi-level path outside home falls back to ~ (home)
		listFolders.mockClear();
		rerender(
			<FolderPickerDialog
				open={false}
				nodeName="devbox"
				home={HOME}
				initialPath="/totally/missing/deep"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		rerender(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="/totally/missing/deep"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		await screen.findByRole("option", { name: "Documents" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~");

		// not_a_directory also walks up to parent ~/Code
		rerender(
			<FolderPickerDialog
				open={false}
				nodeName="devbox"
				home={HOME}
				initialPath="~/Code/file.txt"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		rerender(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="~/Code/file.txt"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		await screen.findByRole("option", { name: "pika" });
		expect(document.querySelector("[data-folder-picker-selection]")?.textContent).toBe("~/Code");
	});

	it("copies the current path to clipboard when Copy is clicked", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText },
			configurable: true,
		});
		const listFolders = makeFakeFs(baseTree);

		render(
			<FolderPickerDialog
				open
				nodeName="devbox"
				home={HOME}
				initialPath="~/Code"
				listFolders={listFolders}
				onSelect={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);

		await screen.findByRole("option", { name: "pika" });
		fireEvent.click(screen.getByRole("button", { name: "Copy current path" }));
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

		render(
			<ControlledFolderPathField
				initialValue="~/Code/"
				home={HOME}
				nodeName="My Mac"
				onPickNative={onPickNative}
				onChangeSpy={onChangeSpy}
				inputTestAttr="data-spawn-cwd"
			/>,
		);

		const input = document.querySelector<HTMLInputElement>("[data-spawn-cwd]")!;
		const browseBtn = screen.getByRole("button", { name: "Browse…" });

		// 1st browse: inside home -> ~ shorthand
		fireEvent.click(browseBtn);
		await waitFor(() => expect(onPickNative).toHaveBeenNthCalledWith(1, "/home/me/Code"));
		await waitFor(() => expect(input.value).toBe("~/Code/pika"));
		expect(onChangeSpy).toHaveBeenLastCalledWith("~/Code/pika");

		// 2nd browse: outside home -> absolute path preserved
		fireEvent.click(browseBtn);
		await waitFor(() => expect(onPickNative).toHaveBeenNthCalledWith(2, "/home/me/Code/pika"));
		await waitFor(() => expect(input.value).toBe("/var/www/site"));

		// 3rd browse: canceled -> value unchanged
		fireEvent.click(browseBtn);
		await waitFor(() => expect(onPickNative).toHaveBeenNthCalledWith(3, "/var/www/site"));
		expect(input.value).toBe("/var/www/site");
		expect(onChangeSpy).toHaveBeenCalledTimes(2);
	});

	it("opens remote FolderPickerDialog when onPickNative is omitted and updates input on select", async () => {
		const listFolders = makeFakeFs(tree);
		const onChangeSpy = vi.fn();

		render(
			<ControlledFolderPathField
				initialValue="~/"
				home={HOME}
				nodeName="linux-box"
				listFolders={listFolders}
				onChangeSpy={onChangeSpy}
				browseTitle="Choose project folder"
				browseConfirmLabel="Use Folder"
				inputProps={{ "data-clone-target-path": "" }}
			/>,
		);

		const input = document.querySelector<HTMLInputElement>("[data-clone-target-path]")!;
		fireEvent.click(screen.getByRole("button", { name: "Browse…" }));

		const dialog = await screen.findByRole("dialog", { name: "Choose project folder" });
		fireEvent.doubleClick(await within(dialog).findByRole("option", { name: "Code" }));
		fireEvent.click(await within(dialog).findByRole("option", { name: "pika" }));
		fireEvent.click(within(dialog).getByRole("button", { name: "Use Folder" }));

		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose project folder" })).toBeNull());
		expect(input.value).toBe("~/Code/pika");
		expect(onChangeSpy).toHaveBeenLastCalledWith("~/Code/pika");
	});

	it("falls back to FolderPickerDialog without swallowing errors when onPickNative throws", async () => {
		const listFolders = makeFakeFs(tree);
		const onPickNative = vi.fn().mockRejectedValue(new Error("Finder unavailable"));

		render(
			<ControlledFolderPathField
				initialValue="~/"
				home={HOME}
				nodeName="mac-local"
				listFolders={listFolders}
				onPickNative={onPickNative}
				inputTestAttr="target-path"
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Browse…" }));

		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("Finder unavailable");
		const dialog = await screen.findByRole("dialog", { name: "Browse folders on mac-local" });
		fireEvent.click(await within(dialog).findByRole("option", { name: "Code" }));
		fireEvent.click(within(dialog).getByRole("button", { name: "Select Folder" }));

		await waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-target-path]")?.value).toBe("~/Code"));
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("surfaces native picker errors inline when listFolders is unavailable and associates with external labels", async () => {
		const onPickNative = vi.fn().mockRejectedValue(new Error("dialog blocked"));

		render(
			<div>
				<label htmlFor="target-folder-input">Target path</label>
				<ControlledFolderPathField
					id="target-folder-input"
					initialValue="~/"
					home={HOME}
					nodeName="mac-local"
					onPickNative={onPickNative}
				/>
			</div>,
		);

		expect(screen.getByLabelText("Target path")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("dialog blocked");
	});

	it("caches listFolders reads per directory and supports Tab/Enter autocomplete in inline and floating modes", async () => {
		const listFolders = makeFakeFs(tree);
		const onEnterSubmit = vi.fn();

		render(
			<ControlledFolderPathField
				initialValue="~/"
				home={HOME}
				nodeName="mac"
				listFolders={listFolders}
				inlineSuggestions
				autoFocus
				onEnterSubmit={onEnterSubmit}
				inputTestAttr="data-add-checkout-path"
			/>,
		);

		const input = document.querySelector<HTMLInputElement>("[data-add-checkout-path]")!;
		expect(input.getAttribute("role")).toBe("combobox");
		await screen.findByRole("option", { name: "Code/" });
		expect(listFolders).toHaveBeenCalledTimes(1);

		// Typing prefix within same directory reuses cached directory listing
		fireEvent.change(input, { target: { value: "~/Co" } });
		expect(screen.getByRole("option", { name: "Code/" })).toBeTruthy();
		expect(screen.queryByRole("option", { name: "Desktop/" })).toBeNull();
		expect(listFolders).toHaveBeenCalledTimes(1);

		// Tab completes first matching folder
		fireEvent.keyDown(input, { key: "Tab" });
		expect(input.value).toBe("~/Code/");
		await screen.findByRole("option", { name: "pika/" });
		expect(listFolders).toHaveBeenCalledTimes(2);

		// ArrowDown highlights first option ("pika/") and Enter completes it instead of submitting
		fireEvent.keyDown(input, { key: "ArrowDown" });
		fireEvent.keyDown(input, { key: "Enter" });
		await waitFor(() => expect(input.value).toBe("~/Code/pika/"));
		expect(onEnterSubmit).not.toHaveBeenCalled();

		// Enter with no highlighted suggestion submits
		fireEvent.keyDown(input, { key: "Enter" });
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
		// Before focus in non-inline mode, floating dropdown is hidden AND no eager listFolders RPC fires
		expect(screen.queryByRole("option", { name: "Code/" })).toBeNull();
		expect(listFolders).not.toHaveBeenCalled();

		// Focus triggers listFolders and shows floating suggestions
		fireEvent.focus(input);
		await screen.findByRole("option", { name: "Code/" });
		expect(listFolders).toHaveBeenCalledTimes(1);

		// Escape dismisses floating suggestions without closing parent dialog
		fireEvent.keyDown(input, { key: "Escape" });
		expect(screen.queryByRole("option", { name: "Code/" })).toBeNull();
		expect(onParentCancel).not.toHaveBeenCalled();

		// Opening nested FolderPickerDialog renders its own backdrop layer so clicking outside dismisses only FolderPickerDialog
		fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
		await screen.findByRole("dialog", { name: "Browse folders on remote-box" });
		const overlays = document.querySelectorAll<HTMLElement>("[data-slot='dialog-overlay']");
		expect(overlays.length).toBeGreaterThanOrEqual(2);
		fireEvent.mouseDown(overlays[overlays.length - 1]!);
		fireEvent.click(overlays[overlays.length - 1]!);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Browse folders on remote-box" })).toBeNull());
		expect(screen.getByRole("dialog", { name: "Parent Dialog" })).toBeTruthy();
		expect(onParentCancel).not.toHaveBeenCalled();

		// Opening nested FolderPickerDialog again and pressing Escape closes only FolderPickerDialog
		fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
		const picker = await screen.findByRole("dialog", { name: "Browse folders on remote-box" });
		fireEvent.keyDown(picker, { key: "Escape" });
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Browse folders on remote-box" })).toBeNull());
		expect(screen.getByRole("dialog", { name: "Parent Dialog" })).toBeTruthy();
		expect(onParentCancel).not.toHaveBeenCalled();
	});
});
