import { act, render, screen } from "@testing-library/react";
import { type ReactElement, useEffect, useState } from "react";
import { describe, expect, it } from "vitest";
import { AppToastProvider } from "../src/components/ui/toast";
import { onDemand } from "../src/lib/onDemand";
import {
	AddCheckoutDialog,
	CheckoutSettingsDialog,
	ConfirmDialog,
	NewWorktreeDialog,
	preloadOverlays,
	QuickOpen,
	RemoveWorktreeDialog,
	UndoToast,
} from "../src/nodes/chrome/OnDemand";
import type { NodeFiles } from "../src/nodes/files";
import { gitCheckout } from "./support/checkouts";
import { firstRender } from "./support/render";
import { createDeferred, DEFAULT_HOME } from "./support/workspace";

const ATLAS = gitCheckout("a", `${DEFAULT_HOME}/code/atlas`);
const noop = () => {};
const asyncNoop = async () => {};
const files = { request: () => new Promise(noop) } as unknown as NodeFiles;
const role = (r: "dialog" | "alertdialog", name: string) => () => screen.findByRole(r, { name }, firstRender);

const OVERLAYS: [string, () => ReactElement, () => HTMLElement | Promise<HTMLElement>][] = [
	[
		"confirmation",
		() => (
			<ConfirmDialog title="Kill this terminal?" confirmLabel="Kill" onCancel={noop} onConfirm={noop}>
				Sends SIGTERM to pi.
			</ConfirmDialog>
		),
		role("alertdialog", "Kill this terminal?"),
	],
	[
		"Add a repository",
		() => <AddCheckoutDialog nodeName="mac" home={DEFAULT_HOME} listFolders={async () => []} onAdd={asyncNoop} onCancel={noop} />,
		role("dialog", "Add a repository on mac"),
	],
	[
		"New worktree",
		() => <NewWorktreeDialog projectName="atlas" checkout={ATLAS} home={DEFAULT_HOME} onCreate={asyncNoop} onCancel={noop} />,
		role("dialog", "New worktree of atlas"),
	],
	[
		"Remove worktree",
		() => (
			<RemoveWorktreeDialog
				nodeName="mac"
				path={`${DEFAULT_HOME}/code/atlas-fix`}
				home={DEFAULT_HOME}
				branch="fix"
				prunable={false}
				liveTerminals={0}
				onRemove={asyncNoop}
				onCancel={noop}
			/>
		),
		role("alertdialog", "Remove the worktree fix?"),
	],
	[
		"worktree settings",
		() => <CheckoutSettingsDialog checkoutName="atlas" checkout={ATLAS} home={DEFAULT_HOME} onSave={asyncNoop} onCancel={noop} />,
		role("dialog", "Worktree settings of atlas"),
	],
	["quick open", () => <QuickOpen files={files} home={DEFAULT_HOME} onPick={noop} onClose={noop} />, role("dialog", "Quick search")],
	[
		"undo notice",
		() => (
			<AppToastProvider>
				<UndoToast notice={{ id: 1, message: "Removed repo from Workspace", undo: noop }} onDone={noop} />
			</AppToastProvider>
		),
		() => screen.findByText("Removed repo from Workspace", {}, firstRender),
	],
];

describe("Workspace's overlays, loaded on demand", () => {
	it.each(OVERLAYS)("open the %s before their chunk has loaded", async (_name, element, shown) => {
		const { unmount } = render(element());
		expect(document.body.textContent).toBe("");
		expect(await shown()).toBeTruthy();
		unmount();
	});

	it("open at once, without suspending, once preloaded", async () => {
		await preloadOverlays();
		for (const [, element] of OVERLAYS.slice(0, 5)) {
			const { unmount } = render(element());
			expect(document.querySelector("[role=dialog], [role=alertdialog]")).not.toBeNull();
			unmount();
		}
	});
});

describe("onDemand", () => {
	it("draws the fallback while loading, then mounts the component once and keeps its state", async () => {
		const deferred = createDeferred<(props: { label: string }) => ReactElement>();
		const Counter = ({ label }: { label: string }) => {
			const [count, setCount] = useState(0);
			useEffect(() => setCount((c) => c + 1), []);
			return (
				<span data-loaded="">
					{label} {count}
				</span>
			);
		};
		const Late = onDemand(() => deferred.promise, <span data-fallback="" />);
		const { rerender } = render(<Late label="a" />);
		expect(document.querySelector("[data-fallback]")).not.toBeNull();
		await act(async () => deferred.resolve(Counter));
		expect(document.querySelector("[data-loaded]")!.textContent).toBe("a 1");
		rerender(<Late label="b" />);
		expect(document.querySelector("[data-loaded]")!.textContent).toBe("b 1");
		expect(document.querySelector("[data-fallback]")).toBeNull();
	});

	it("loads again after a failed load", async () => {
		let calls = 0;
		const Flaky = onDemand(async () => {
			if (++calls === 1) throw new Error("chunk gone");
			return () => <span />;
		});
		await expect(Flaky.preload()).rejects.toMatchObject({ reason: "failed", cause: { message: "chunk gone" } });
		await Flaky.preload();
		expect(calls).toBe(2);
		render(<Flaky />);
		expect(calls).toBe(2);
	});
});
