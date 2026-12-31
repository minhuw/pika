import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../src/lib/types";
import { type DraftThreadSubmitParams, DraftThreadView } from "../src/nodes/workspace/DraftThreadView";
import { folderCheckout, gitCheckout, worktree } from "./support/checkouts";
import { DEFAULT_HOME as HOME } from "./support/workspace";

const q = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => root.querySelector<T>(selector);
const waitForEl = async <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) =>
	waitFor(() => {
		const el = q<T>(selector, root);
		if (!el) throw new Error(`${selector} missing`);
		return el;
	});

const WORKSPACES: readonly WorkspaceSummary[] = [
	{
		id: "ws-launch",
		slug: "launch",
		name: "v0.4 Launch",
		roomName: "pika-012-release",
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		memberCount: 1,
		unreadCount: 0,
	},
	{
		id: "ws-docs",
		slug: "docs",
		name: "Docs Sprint",
		roomName: "ws-docs",
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		memberCount: 0,
		unreadCount: 0,
	},
];

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.restoreAllMocks();
});

describe("DraftThreadView split target pickers", () => {
	it("renders separate quiet Machine, Folder, and Room pickers whose bounded popovers stay mutually exclusive", async () => {
		const repo = gitCheckout("a", `${HOME}/pika`, { linked: [worktree(`${HOME}/pika-feat`, "feat/calm-picker")] });
		const onSelectNode = vi.fn();
		const onCreateWorkspace = vi.fn();

		render(
			<DraftThreadView
				nodeId="node-mac"
				nodeName="MacBook Pro M4 Max"
				availableNodes={[
					{ id: "node-mac", name: "MacBook Pro M4 Max" },
					{ id: "node-linux", name: "Linux Builder" },
				]}
				onSelectNode={onSelectNode}
				workspaces={WORKSPACES}
				onCreateWorkspace={onCreateWorkspace}
				home={HOME}
				checkouts={[repo]}
				onSubmitDraft={async () => {}}
				compact
			/>,
		);

		// Target rail sits directly above the composer, so every popover opens upward into open space.
		const rail = q("[data-draft-target-rail]")!;
		const composer = q("[data-composer-dock]")!;
		expect(rail.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		// At rest: calm inline chips only, with no mega-popover or path box.
		expect(q("[data-draft-machine-trigger]")?.textContent).toContain("MacBook Pro M4 Max");
		expect(q("[data-draft-target-trigger]")?.textContent).toContain("pika · main");
		expect(q("[data-draft-workspace-trigger]")?.textContent).toContain("Room");
		expect(q("[data-draft-workspace-trigger]")?.textContent).not.toContain("#");
		expect(q("[data-draft-target-popover]")).toBeNull();
		expect(q("[data-draft-machine-popover]")).toBeNull();
		expect(q("[data-draft-custom-path-row]")).toBeNull();
		expect(q("[data-draft-custom-path-input]")).toBeNull();

		// Machine picker lists only machines, each with an online status indicator.
		fireEvent.click(q<HTMLButtonElement>("[data-draft-machine-trigger]")!);
		const machinePopover = await waitForEl("[data-draft-machine-popover]");
		expect(machinePopover.className).toContain("surface-popover");
		expect(machinePopover.className).toContain("max-h-[min(320px,var(--available-height,320px))]");
		expect(machinePopover.className).toContain("max-w-[calc(100vw-24px)]");
		expect(machinePopover.getAttribute("data-side")).toBe("top");
		expect(machinePopover.getAttribute("data-align")).toBe("start");
		expect(machinePopover.getAttribute("aria-label")).toBe("Select machine");
		expect(q("[data-draft-node-option='node-mac']", machinePopover)).not.toBeNull();
		expect(q("[data-draft-node-option='node-linux']", machinePopover)).not.toBeNull();
		expect(q("[data-draft-node-option='node-mac']", machinePopover)?.getAttribute("aria-current")).toBe("true");
		expect(q("[data-draft-node-option='node-linux']", machinePopover)?.getAttribute("aria-current")).toBeNull();
		expect(q("[data-draft-node-option='node-mac'] [role='img'][aria-label='Online']", machinePopover)).not.toBeNull();
		expect(q("[data-draft-worktree-option]", machinePopover)).toBeNull();
		expect(q("[data-draft-workspace-option]", machinePopover)).toBeNull();
		fireEvent.click(await waitForEl("[data-draft-node-option='node-linux']"));
		expect(onSelectNode).toHaveBeenCalledWith("node-linux", undefined);
		await waitFor(() => expect(q("[data-draft-machine-popover]")).toBeNull());

		// Folder picker shows grouped worktrees with readable branch + path rows, and opening it closes others.
		fireEvent.click(q<HTMLButtonElement>("[data-draft-target-trigger]")!);
		const folderPopover = await waitForEl("[data-draft-target-popover]");
		expect(folderPopover.className).toContain("surface-popover");
		expect(folderPopover.className).toContain("max-h-[min(340px,var(--available-height,340px))]");
		expect(folderPopover.className).toContain("max-w-[calc(100vw-24px)]");
		expect(folderPopover.getAttribute("data-side")).toBe("top");
		expect(folderPopover.getAttribute("data-align")).toBe("start");
		expect(folderPopover.getAttribute("aria-label")).toBe("Select folder");
		expect(folderPopover.textContent).toContain("pika");
		const mainOption = q(`[data-draft-worktree-option="${HOME}/pika"]`, folderPopover);
		const worktreeOption = q(`[data-draft-worktree-option="${HOME}/pika-feat"]`, folderPopover);
		expect(mainOption?.getAttribute("aria-current")).toBe("true");
		expect(worktreeOption?.getAttribute("aria-current")).toBeNull();
		expect(mainOption?.textContent).toContain("main");
		expect(mainOption?.textContent).toContain("~/pika");
		expect(worktreeOption?.textContent).toContain("feat/calm-picker");
		expect(worktreeOption?.textContent).toContain("~/pika-feat");
		expect(q("[data-draft-node-option]", folderPopover)).toBeNull();
		expect(q("[data-draft-workspace-option]", folderPopover)).toBeNull();
		expect(q("[data-draft-custom-path-input]", folderPopover)).toBeNull();

		// Opening the machine picker while Folder is open closes Folder.
		fireEvent.click(q<HTMLButtonElement>("[data-draft-machine-trigger]")!);
		await waitForEl("[data-draft-machine-popover]");
		await waitFor(() => expect(q("[data-draft-target-popover]")).toBeNull());
		fireEvent.click(q<HTMLButtonElement>("[data-draft-machine-trigger]")!);

		// Room picker lists only rooms/workspaces with single-# labels plus New Workspace….
		fireEvent.click(q<HTMLButtonElement>("[data-draft-workspace-trigger]")!);
		const roomPopover = await waitForEl("[data-draft-workspace-popover]");
		expect(roomPopover.className).toContain("max-h-[min(320px,var(--available-height,320px))]");
		expect(roomPopover.getAttribute("data-side")).toBe("top");
		expect(roomPopover.getAttribute("data-align")).toBe("start");
		expect(roomPopover.getAttribute("aria-label")).toBe("Select workspace");
		expect(q("[data-draft-workspace-option='']", roomPopover)?.getAttribute("aria-current")).toBe("true");
		expect(q("[data-draft-workspace-option='ws-launch']", roomPopover)?.getAttribute("aria-current")).toBeNull();
		expect(roomPopover.textContent).toContain("v0.4 Launch");
		expect(roomPopover.textContent).toContain("#pika-012-release");
		expect(roomPopover.textContent).toContain("Docs Sprint");
		expect(roomPopover.textContent).toContain("#ws-docs");
		expect(roomPopover.textContent).not.toContain("##");
		expect(q("[data-draft-worktree-option]", roomPopover)).toBeNull();
		expect(q("[data-draft-node-option]", roomPopover)).toBeNull();

		fireEvent.click(q("[data-draft-workspace-option='ws-launch']", roomPopover)!);
		await waitFor(() => expect(q("[data-draft-workspace-popover]")).toBeNull());
		expect(q("[data-draft-workspace-trigger]")?.textContent).toContain("#pika-012-release");

		fireEvent.click(q<HTMLButtonElement>("[data-draft-workspace-trigger]")!);
		const reopenedRoomPopover = await waitForEl("[data-draft-workspace-popover]");
		expect(q("[data-draft-workspace-option='ws-launch']", reopenedRoomPopover)?.getAttribute("aria-current")).toBe("true");
		fireEvent.click(await waitForEl("[data-draft-create-workspace]"));
		expect(onCreateWorkspace).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(q("[data-draft-workspace-popover]")).toBeNull());
	});

	it("keeps custom path hidden behind Enter path…, keeps worktree isolation inside the folder picker, and submits cleanly", async () => {
		const repo = gitCheckout("a", `${HOME}/pika`);
		const submitted: DraftThreadSubmitParams[] = [];

		render(
			<DraftThreadView
				nodeId="node-mac"
				nodeName="MacBook"
				home={HOME}
				checkouts={[repo, folderCheckout("b", `${HOME}/notes`)]}
				workspaces={WORKSPACES}
				onSubmitDraft={async (params) => {
					submitted.push(params);
				}}
				compact
			/>,
		);

		// Single-machine rail keeps a static calm machine chip (no dropdown chevron/trigger).
		expect(q("[data-draft-machine-trigger]")).toBeNull();
		expect(q("[data-draft-node]")?.textContent).toContain("MacBook");

		// Worktree toggle lives inside the Folder picker; branch input + preview appear only when enabled.
		fireEvent.click(q<HTMLButtonElement>("[data-draft-target-trigger]")!);
		await waitForEl("[data-draft-target-popover]");
		expect(q("[data-draft-worktree-toggle]")).not.toBeNull();
		expect(q("[data-draft-branch-input]")).toBeNull();
		fireEvent.click(q("[data-draft-worktree-toggle]")!);
		const branchInput = await waitForEl<HTMLInputElement>("[data-draft-branch-input]");
		fireEvent.change(branchInput, { target: { value: "feat/calm-worktree" } });
		fireEvent.keyDown(branchInput, { key: "Enter", keyCode: 229 });
		expect(q("[data-draft-target-popover]")).not.toBeNull();
		expect(q("[data-draft-worktree-preview]")?.textContent).toContain("~/pika/.git/pika/worktrees/user/feat-calm-worktree");

		// Custom path text box is not permanent clutter: it appears only after Enter path… is clicked.
		expect(q("[data-draft-custom-path-input]")).toBeNull();
		fireEvent.click(await waitForEl("[data-draft-custom-path-toggle]"));
		const pathInput = await waitForEl<HTMLInputElement>("[data-draft-custom-path-input]");
		expect(pathInput.value).toBe("~/pika");

		fireEvent.change(pathInput, { target: { value: "relative/path" } });
		fireEvent.keyDown(pathInput, { key: "Enter" });
		expect(q("[data-draft-path-error]")?.textContent).toContain("absolute path");
		expect(q("[data-draft-target-popover]")).not.toBeNull();

		// IME candidate confirmation (Enter with keyCode 229) must not submit or close the picker.
		fireEvent.change(pathInput, { target: { value: "~/scratch/ime-path" } });
		fireEvent.keyDown(pathInput, { key: "Enter", keyCode: 229 });
		expect(q("[data-draft-target-popover]")).not.toBeNull();
		expect(q("[data-draft-target-trigger]")?.textContent).not.toContain("ime-path");

		// Escape closes the popover and keeps the committed worktree branch.
		fireEvent.keyDown(q("[data-draft-target-popover]")!, { key: "Escape" });
		await waitFor(() => expect(q("[data-draft-target-popover]")).toBeNull());
		expect(q("[data-draft-target-trigger]")?.textContent).toContain("+feat/calm-worktree");

		// Reopening resets the provisional path and hides the path box again.
		fireEvent.click(q<HTMLButtonElement>("[data-draft-target-trigger]")!);
		await waitForEl("[data-draft-target-popover]");
		expect(q("[data-draft-custom-path-input]")).toBeNull();
		expect(q("[data-draft-worktree-toggle]")).not.toBeNull();

		// A confirmed custom folder disables worktree isolation and updates the trigger.
		fireEvent.click(q("[data-draft-custom-path-toggle]")!);
		const pathInput2 = await waitForEl<HTMLInputElement>("[data-draft-custom-path-input]");
		fireEvent.change(pathInput2, { target: { value: "~/scratch/calm-dir" } });
		fireEvent.click(q("[data-draft-custom-path-apply]")!);
		await waitFor(() => expect(q("[data-draft-target-popover]")).toBeNull());
		expect(q("[data-draft-target-trigger]")?.textContent).toContain("~/scratch/calm-dir");
		fireEvent.click(q<HTMLButtonElement>("[data-draft-target-trigger]")!);
		await waitForEl("[data-draft-target-popover]");
		expect(q("[data-draft-worktree-toggle]")).toBeNull();
		expect(q("[data-draft-custom-path-input]")).toBeNull();
		fireEvent.keyDown(q("[data-draft-target-popover]")!, { key: "Escape" });

		// Room selection is reflected in the #room chip and submitted as workspaceId.
		fireEvent.click(q<HTMLButtonElement>("[data-draft-workspace-trigger]")!);
		fireEvent.click(await waitForEl("[data-draft-workspace-option='ws-docs']"));
		expect(q("[data-draft-workspace-trigger]")?.textContent).toContain("#ws-docs");

		const textarea = await waitForEl<HTMLTextAreaElement>("[data-composer-textarea]");
		fireEvent.change(textarea, { target: { value: "Build from custom folder" } });
		fireEvent.click(q("[data-composer-send]")!);
		await waitFor(() => expect(submitted).toHaveLength(1));
		expect(submitted[0]).toMatchObject({
			cwd: `${HOME}/scratch/calm-dir`,
			workspaceId: "ws-docs",
			message: "Build from custom folder",
		});
	});
});
