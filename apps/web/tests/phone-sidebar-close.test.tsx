import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyLayout } from "../src/nodes/workspace/inbox";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { WorkspaceSidebar } from "../src/pages/workspace/WorkspaceSidebars";
import { installMatchMedia } from "./support/media";

let restoreMedia: () => void;

beforeEach(() => {
	restoreMedia = installMatchMedia((q) => {
		const max = /max-width:\s*(\d+)px/.exec(q);
		if (max) return 390 <= Number(max[1]);
		return false;
	});
});

afterEach(() => {
	cleanup();
	restoreMedia();
});

function makeSidebarProps(overrides: Record<string, unknown> = {}) {
	return {
		snapshot: {
			status: "open",
			nodes: [
				{
					info: { id: "n1", name: "dev-box", online: true, hostname: "dev-box" },
					link: { kind: "ready" },
					terminals: [],
					agents: [],
					checkouts: [],
				},
			],
		},
		agentMap: new Map(),
		inbox: { placements: new Map(), layout: emptyLayout(), now: Date.now() },
		railNodes: new Map(),
		homeOf: () => "/home/dev",
		roots: [],
		home: "/home/dev",
		changesView: { status: "not_repo" },
		ready: {
			info: { id: "n1", name: "dev-box", online: true, hostname: "dev-box" },
			link: { kind: "ready" },
			terminals: [],
			agents: [],
			checkouts: [],
		},
		canAgent: true,
		readyFiles: undefined,
		editors: undefined,
		root: "/home/dev",
		onRoot: vi.fn(),
		onOpenChange: vi.fn(),
		onRefreshChanges: vi.fn(),
		onOpenFile: vi.fn(),
		onOpenSearchMatch: vi.fn(),
		onSelectPikaSection: vi.fn(),
		onHoverInbox: vi.fn(),
		onSelectAgent: vi.fn(),
		onSelectNode: vi.fn(),
		onSelectPlace: vi.fn(),
		onClosePane: vi.fn(),
		onKillAgentOrTerminal: vi.fn(),
		onOpenWorkspaceChatroom: vi.fn(),
		onSelectDesktopNode: vi.fn(),
		desktopSidebarNodes: [],
		unreadBotChats: 0,
		cloudCtrl: {
			enabled: true,
			drainMode: false,
			acceptNew: true,
			conversations: [],
			loadingList: false,
			listError: null,
			refreshList: vi.fn(),
			showArchived: false,
			setShowArchived: vi.fn(),
			hasMoreConversations: false,
			loadingMoreConversations: false,
			loadMoreConversations: vi.fn(),
			hasVerifiedExport: false,
			verifiedExports: new Set(),
			draftMode: false,
			selectConversation: vi.fn(),
			startNewDraft: vi.fn(),
			patchConversation: vi.fn(),
			deleteConversation: vi.fn(),
			repairArchive: vi.fn(),
			exportConversation: vi.fn(),
		},
		botsCtrl: {
			bots: [],
			loadingList: false,
			setSelectedBotId: vi.fn(),
			handleCreateBot: vi.fn(),
		},
		agentCtrl: {
			openDraftThread: vi.fn(),
			handlePrefetchAgent: vi.fn(),
		},
		terminalCtrl: {
			paneTabOf: () => undefined,
			ops: { can: () => true, connected: () => true },
		},
		surfaces: {
			browserLiveState: { url: "", title: "" },
			browserRecentPages: [],
			browserPinnedElements: [],
			browserConsoleErrors: [],
			browserControllerRef: { current: { navigate: vi.fn() } },
			handleSelectBrowserPin: vi.fn(),
			handleRemoveBrowserPin: vi.fn(),
			handleBrowserAskError: vi.fn(),
			activeDesktopNodeId: undefined,
			desktopDisplayId: "0",
			setDesktopDisplayId: vi.fn(),
			desktopLiveState: { desktopMode: "view" },
			desktopSnapshots: [],
			handleSelectDesktopSnapshot: vi.fn(),
			handleRemoveDesktopSnapshot: vi.fn(),
		},
		serverWorkspaces: {
			workspaces: [],
			agentWorkspaceOverrides: {},
			handleAssignAgentWorkspace: vi.fn(),
		},
		...overrides,
	} as unknown as Parameters<typeof WorkspaceSidebar>[0];
}

describe("Phone sidebar closes whenever a sidebar action leads somewhere", () => {
	it("closes phoneSheet when tapping New Agent in the full-screen sidebar", () => {
		const store = new WorkspaceShellStore({ routeView: "workspace", hasNodeTarget: true });
		store.setPhoneSheet("sidebar");
		const props = makeSidebarProps();

		render(
			<WorkspaceShellProvider store={store}>
				<WorkspaceSidebar {...props} />
			</WorkspaceShellProvider>,
		);

		const newAgent = document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]");
		expect(newAgent).not.toBeNull();
		fireEvent.click(newAgent!);

		expect(props.agentCtrl.openDraftThread).toHaveBeenCalledTimes(1);
		expect(store.getState().phoneSheet).toBeNull();
	});

	it("closes phoneSheet when opening Settings, Pika Archive sections, or Add Node from the sidebar", () => {
		const store = new WorkspaceShellStore({ routeView: "workspace", hasNodeTarget: true });

		store.setPhoneSheet("sidebar");
		store.openClientSettings("nodes");
		expect(store.getState().phoneSheet).toBeNull();

		store.setPhoneSheet("sidebar");
		store.toggleClientSettings("general");
		expect(store.getState().phoneSheet).toBeNull();

		store.setPhoneSheet("sidebar");
		store.setPikaSection("sessions");
		expect(store.getState().phoneSheet).toBeNull();

		store.setPhoneSheet("sidebar");
		store.setAddNodeOpen(true);
		expect(store.getState().phoneSheet).toBeNull();
	});
});
