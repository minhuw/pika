import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { KeysHelp } from "../src/nodes/KeysHelp";
import { NodeRequestError } from "../src/nodes/channel";
import { AddCheckoutDialog, CheckoutSettingsDialog, ConfirmDialog, NewWorktreeDialog, RemoveWorktreeDialog, settingsFrom, type UndoNotice, UndoToast } from "../src/nodes/chrome/RailDialogs";
import { gitCheckout } from "./support/checkouts";
import { DEFAULT_HOME } from "./support/workspace";

const ATLAS = gitCheckout("a", `${DEFAULT_HOME}/code/atlas`);
const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const txt = (sel: string) => q(sel)?.textContent;
const click = (sel: string) => fireEvent.click(q(sel)!);
const typeIn = (sel: string, value: string) => fireEvent.change(q(sel)!, { target: { value } });
const press = (el: Element, key: string) => fireEvent.keyDown(el, { key });
const role = (r: string, name?: string) => screen.getByRole(r, name ? { name } : undefined);
const clickBtn = (name: string) => fireEvent.click(role("button", name));
const expectFocus = (el: Element) => waitFor(() => expect(document.activeElement).toBe(el));
const waitErr = (text: string, exact = false) => waitFor(() => (exact ? expect(txt("[data-dialog-error]")).toBe(text) : expect(txt("[data-dialog-error]")).toContain(text)));
const refuse = (code: string, message: string) => new NodeRequestError({ code, message });
const renderNewWt = (overrides?: Partial<Parameters<typeof NewWorktreeDialog>[0]>) =>
	render(<NewWorktreeDialog projectName="atlas" checkout={ATLAS} home={DEFAULT_HOME} onCreate={async () => {}} onCancel={() => {}} {...overrides} />);
const renderRemoveWt = (overrides?: Partial<Parameters<typeof RemoveWorktreeDialog>[0]>) =>
	render(<RemoveWorktreeDialog nodeName="mac" path={`${DEFAULT_HOME}/code/atlas-fix`} home={DEFAULT_HOME} prunable={false} liveTerminals={0} onRemove={async () => {}} onCancel={() => {}} {...overrides} />);

function UndoOwner({ done, onShow }: { done: (id: number) => void; onShow: (fn: (notice: UndoNotice) => void) => void }) {
	const [notice, setNotice] = useState<UndoNotice | null>({ id: 1, message: "Removed alpha from Workspace", undo: () => {} });
	onShow(setNotice);
	return notice && <UndoToast key={notice.id} notice={notice} onDone={() => (done(notice.id), setNotice(null))} />;
}

describe("Workspace's confirmations", () => {
	it("are alert dialogs named by their title, with Cancel focused first; Escape cancels and a press beside does not", async () => {
		const [onCancel, onConfirm] = [vi.fn(), vi.fn()];
		render(<ConfirmDialog title="Kill this terminal?" confirmLabel="Kill" onCancel={onCancel} onConfirm={onConfirm} label="kill">Sends SIGTERM to pi.</ConfirmDialog>);
		const dialog = role("alertdialog", "Kill this terminal?");
		expect([dialog.getAttribute("data-dialog"), dialog.getAttribute("aria-modal"), document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent]).toEqual(["kill", "true", "Sends SIGTERM to pi."]);
		await expectFocus(role("button", "Cancel"));
		fireEvent.pointerDown(q("[data-slot='alert-dialog-overlay']")!);
		click("[data-slot='alert-dialog-overlay']");
		expect(onCancel).not.toHaveBeenCalled();
		clickBtn("Kill");
		expect(onConfirm).toHaveBeenCalledTimes(1);
		press(dialog, "Escape");
		expect(onCancel).toHaveBeenCalledTimes(1);
	});

	it("hold still while locked: no Escape, no Cancel, no confirmation", () => {
		const onCancel = vi.fn();
		render(<ConfirmDialog title="Remove the worktree x?" confirmLabel="Remove Worktree" busy locked onCancel={onCancel} onConfirm={() => {}}>Deletes it.</ConfirmDialog>);
		press(role("alertdialog"), "Escape");
		expect(onCancel).not.toHaveBeenCalled();
		for (const name of ["Cancel", "Remove Worktree"]) expect(role("button", name).hasAttribute("disabled")).toBe(true);
	});
});

describe("New Worktree", () => {
	it("asks for a branch, shows the branch and folder it makes, creates with Enter, can leave pi out, and shows git's refusal in place", async () => {
		const requests: unknown[] = [];
		const [onCreate, onCancel] = [vi.fn(async (req: unknown) => { requests.push(req); if (requests.length === 1) throw new Error("exists: a branch named 'feature/a' already exists"); }), vi.fn()];
		renderNewWt({ onCreate, onCancel });
		expect(role("dialog", "New worktree of atlas").getAttribute("aria-modal")).toBe("true");
		const name = q<HTMLInputElement>("[data-worktree-name]")!;
		await expectFocus(name);
		press(name, "Enter");
		expect([txt("[data-dialog-error]"), q("[data-worktree-setup]")]).toEqual(["Name the new branch", null]);
		expect(onCreate).not.toHaveBeenCalled();

		typeIn("[data-worktree-name]", "feature/a");
		expect([txt("[data-worktree-branch-preview]"), txt("[data-worktree-path-preview]")]).toEqual(["feature/a", "~/code/atlas-feature-a"]);
		const start = role("checkbox", "Start pi in it");
		expect(start.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(start);
		expect(start.getAttribute("aria-checked")).toBe("false");
		typeIn("[data-worktree-base]", "main");
		press(name, "Enter");
		await waitErr("already exists");

		typeIn("[data-worktree-name]", "feature/b");
		click("[data-worktree-submit]");
		await waitFor(() => expect(requests).toEqual([{ name: "feature/a", base: "main", startAgent: false }, { name: "feature/b", base: "main", startAgent: false }]));
		expect([q("[data-dialog-error]"), txt("[data-worktree-submit]")]).toEqual([null, "Creating…"]);
		press(role("dialog"), "Escape");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("starts from the checkout's settings: its base, its folder, and says the setup script runs", async () => {
		const requests: unknown[] = [];
		renderNewWt({ checkout: { ...ATLAS, settings: { worktreeLocation: "/srv/trees", worktreeBase: "origin/main", setupScript: "npm ci" } }, onCreate: async (r) => void requests.push(r) });
		expect([q<HTMLInputElement>("[data-worktree-base]")!.value, Boolean(q("[data-worktree-setup]"))]).toEqual(["origin/main", true]);
		const name = q<HTMLInputElement>("[data-worktree-name]")!;
		typeIn("[data-worktree-name]", "...");
		expect(txt("[data-worktree-path-preview]")).toBe("—");
		press(name, "Enter");
		expect(txt("[data-dialog-error]")).toContain("letter or a digit");
		typeIn("[data-worktree-name]", "Fix #12: login");
		expect(txt("[data-worktree-path-preview]")).toBe("/srv/trees/atlas-Fix-12-login");
		typeIn("[data-worktree-base]", "");
		press(name, "Enter");
		await waitFor(() => expect(requests).toEqual([{ name: "Fix #12: login", base: "HEAD", startAgent: true }]));
	});

	it("cancels with Escape", () => {
		const onCancel = vi.fn();
		renderNewWt({ onCancel });
		press(role("dialog"), "Escape");
		expect(onCancel).toHaveBeenCalledTimes(1);
	});
});

describe("Remove Worktree", () => {
	it("keeps the branch unless asked, offers to stop the terminals the node says use it, and shows git's refusal", async () => {
		const requests: unknown[] = [];
		const answers: (Error | undefined)[] = [refuse("busy", `2 terminals use ${DEFAULT_HOME}/code/atlas-fix`), refuse("conflict", `fatal: '${DEFAULT_HOME}/code/atlas-fix' contains modified or untracked files, use --force to delete it`), undefined];
		const onRemove = vi.fn(async (req: unknown) => { requests.push(req); const next = answers.shift(); if (next) throw next; });
		renderRemoveWt({ branch: "fix", onRemove });
		expect(role("alertdialog", "Remove the worktree fix?").textContent).toContain("~/code/atlas-fix");
		const deleteBranch = role("checkbox", "Also delete branch fix");
		expect(deleteBranch.getAttribute("aria-checked")).toBe("false");
		clickBtn("Remove Worktree");
		await screen.findByRole("button", { name: "Stop 2 terminals and Remove" });
		expect(txt("[data-dialog-error]")).toContain("2 terminals");
		fireEvent.click(deleteBranch);
		clickBtn("Stop 2 terminals and Remove");
		await waitErr("modified or untracked files");
		clickBtn("Remove Worktree");
		await waitFor(() => expect(onRemove).toHaveBeenCalledTimes(3));
		expect(requests).toEqual([{ deleteBranch: false, force: false }, { deleteBranch: true, force: true }, { deleteBranch: true, force: false }]);
	});

	it("counts the terminals it knows of, and says a prunable worktree's folder is gone; a detached one has no branch to delete", async () => {
		renderRemoveWt({ path: `${DEFAULT_HOME}/code/atlas-old`, prunable: true, liveTerminals: 1, onRemove: vi.fn(async () => { throw refuse("busy", "terminals use it"); }) });
		expect(role("alertdialog").textContent).toContain("is gone");
		expect(screen.queryByRole("checkbox")).toBeNull();
		clickBtn("Remove Worktree");
		await screen.findByRole("button", { name: "Stop 1 terminal and Remove" });
	});
});

describe("Worktree settings", () => {
	it("reads the fields: empty is the default, ~ is the home, and each is checked", () => {
		expect(settingsFrom({ location: "", base: "", script: "  " }, DEFAULT_HOME)).toEqual({});
		expect(settingsFrom({ location: "~/trees/", base: " origin/main ", script: "npm ci\nnpm run build" }, DEFAULT_HOME)).toEqual({ worktreeLocation: `${DEFAULT_HOME}/trees`, worktreeBase: "origin/main", setupScript: "npm ci\nnpm run build" });
		for (const [input, re] of [[{ location: "trees", base: "", script: "" }, /absolute path/], [{ location: "", base: "a\tb", script: "" }, /one line/], [{ location: "", base: "", script: "echo \u0007" }, /control character/]] as const) expect(settingsFrom(input, DEFAULT_HOME)).toMatch(re);
	});

	it("saves the settings whole and shows the node's refusal", async () => {
		const saved: unknown[] = [];
		const onSave = vi.fn(async (s: unknown) => { saved.push(s); if (saved.length === 1) throw refuse("not_found", `no directory ${DEFAULT_HOME}/missing`); });
		render(<CheckoutSettingsDialog checkoutName="atlas" checkout={{ ...ATLAS, settings: { worktreeBase: "origin/main" } }} home={DEFAULT_HOME} onSave={onSave} onCancel={() => {}} />);
		expect(role("dialog", "Worktree settings of atlas")).toBeTruthy();
		expect([q<HTMLInputElement>("[data-settings-location]")!.placeholder, q<HTMLInputElement>("[data-settings-base]")!.value]).toEqual(["~/code", "origin/main"]);
		typeIn("[data-settings-location]", "~/missing");
		typeIn("[data-settings-script]", "npm ci");
		click("[data-settings-save]");
		await waitErr(`not_found: no directory ${DEFAULT_HOME}/missing`, true);
		typeIn("[data-settings-location]", "");
		click("[data-settings-save]");
		await waitFor(() => expect(saved).toEqual([{ worktreeLocation: `${DEFAULT_HOME}/missing`, worktreeBase: "origin/main", setupScript: "npm ci" }, { worktreeBase: "origin/main", setupScript: "npm ci" }]));
	});
});

describe("Add Repository", () => {
	it("completes a folder on a click, and cancels with Escape", async () => {
		const onCancel = vi.fn();
		const listFolders = async (dir: string) => (dir === DEFAULT_HOME ? ["Code"] : dir === `${DEFAULT_HOME}/Code` ? ["pika"] : []);
		render(<AddCheckoutDialog nodeName="mac" home={DEFAULT_HOME} listFolders={listFolders} onAdd={async () => {}} onCancel={onCancel} />);
		expect(role("dialog", "Add a repository on mac")).toBeTruthy();
		const field = q<HTMLInputElement>("[data-add-checkout-path]")!;
		await expectFocus(field);
		expect(field.getAttribute("role")).toBe("combobox");
		fireEvent.click(await screen.findByRole("option", { name: "Code/" }));
		expect(field.value).toBe("~/Code/");
		await screen.findByRole("option", { name: "pika/" });
		press(role("dialog"), "Escape");
		expect(onCancel).toHaveBeenCalledTimes(1);
	});
});

describe("the undo notice", () => {
	it("says so in place when the undo fails, and offers no second Undo", async () => {
		const done = vi.fn();
		render(<UndoToast notice={{ id: 3, message: "Removed repo from Workspace", undo: () => Promise.reject(new Error("node is offline")) }} onDone={done} />);
		const toast = q("[data-undo-notice]")!;
		click("[data-undo]");
		await waitFor(() => expect(txt("[data-undo-notice]")).toBe("Undo failed: node is offline"));
		expect([q("[data-undo]"), toast.isConnected]).toEqual([null, true]);
		expect(done).not.toHaveBeenCalled();
	});

	it("is replaced by a newer notice without that one being dismissed, under StrictMode too", async () => {
		const done = vi.fn();
		let show: (notice: UndoNotice) => void = () => {};
		render(<StrictMode><UndoOwner done={done} onShow={(fn) => { show = fn; }} /></StrictMode>);
		await waitFor(() => expect(txt("[data-undo-notice]")).toContain("Removed alpha"));
		act(() => show({ id: 2, message: "Removed beta from Workspace", undo: () => {} }));
		await waitFor(() => expect(txt("[data-undo-notice]")).toContain("Removed beta"));
		expect(done).not.toHaveBeenCalled();
	});

	it("only says what happened when there is nothing to undo", () => {
		render(<UndoToast notice={{ id: 5, message: "Removed the worktree and the branch fix" }} onDone={() => {}} />);
		expect([txt("[data-undo-notice]"), q("[data-undo]")]).toEqual(["Removed the worktree and the branch fix", null]);
	});

	it("closes on its own after five seconds", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		try {
			const done = vi.fn();
			render(<UndoToast notice={{ id: 4, message: "Removed", undo: () => {} }} onDone={done} />);
			act(() => vi.advanceTimersByTime(4_900));
			expect(done).not.toHaveBeenCalled();
			act(() => vi.advanceTimersByTime(200));
			expect(done).toHaveBeenCalledTimes(1);
		} finally { vi.useRealTimers(); }
	});
});

describe("the shortcuts dialog", () => {
	it("is named by its title, focuses Close, and closes on Escape", async () => {
		const onClose = vi.fn();
		render(<KeysHelp onClose={onClose} />);
		const dialog = role("dialog", "Keyboard shortcuts");
		await expectFocus(role("button", "Close"));
		press(dialog, "Escape");
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
