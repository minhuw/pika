import type { MutableRefObject } from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { WorkspaceSummary } from "../../lib/types";
import { NodeRequestError } from "../../nodes/channel";
import type { ClientSettingsSection } from "../../nodes/chrome/ClientSettingsView";
import type { PikaArchiveSection } from "../../nodes/chrome/PikaArchiveView";
import type { UndoNotice } from "../../nodes/chrome/RailDialogs";
import type { NodesClient } from "../../nodes/client";
import type { AgentImage, AgentInfo, Checkout, ServiceTier, TerminalInfo } from "../../nodes/contract";
import type { PageCommands } from "../../nodes/keys";
import { loadLayout, type NodesLayout, saveLayout } from "../../nodes/layout";
import type { ShellDomain } from "../../nodes/workspace/majorMode";
import { type AgentTab, closeTab, tabOfAgent } from "../../nodes/workspace/model";
import type { RailWorktree } from "../../nodes/workspace/places";
import { type NodeWorkspaces, OTHER } from "../../nodes/workspace/store";

export type WorkspaceRouteView = "workspace" | "active" | "chatrooms" | "cloud" | "documents";

export interface KillingTarget {
	node: string;
	terminal?: TerminalInfo;
	agent?: AgentInfo;
}

export interface ClosingTarget {
	node: string;
	place: string;
	tabId: string;
	name: string;
}

export interface RemovingWorktreeTarget {
	node: string;
	checkout: Checkout;
	worktree: RailWorktree;
}

export interface RemovingProjectTarget {
	label: string;
	checkouts: ReadonlyArray<{ node: string; checkout: Checkout }>;
	agents: ReadonlyArray<{ node: string; agent: AgentInfo }>;
}

export interface SpawningAgentTarget {
	node: string;
	place: string;
	/** Optional working directory carried over from the draft target picker. */
	cwd?: string;
	/** Selected M:N logical Project ID (`proj_...`) or explicit `null` (Unscoped); `undefined` when unlinked. */
	projectId?: string | null;
	/** Human-readable display label for the carried Project context. */
	projectLabel?: string;
	/** Effective canonical physical repo key carried from the draft target, if known. */
	repoKey?: string | null;
}

export type PhoneSheet = "sidebar" | "agent" | null;

export interface WorkspaceShellSnapshot {
	readonly layout: NodesLayout;
	/** Ephemeral full-screen overlay open below 640 px; never persisted to desktop layout. */
	readonly phoneSheet: PhoneSheet;
	readonly domain: ShellDomain;
	readonly pikaSection: PikaArchiveSection;
	readonly machineOverviewNodeId: string | null;
	/** True while the shown machine page was opened from Fleet (sidebar Fleet stays highlighted; domain stays agents). */
	readonly machineOverviewFromFleet: boolean;
	readonly quickOpen: boolean;
	readonly modeSwitcherOpen: boolean;
	readonly codeTermOpen: boolean;
	readonly killing: KillingTarget | null;
	readonly closing: ClosingTarget | null;
	readonly addingCheckout: string | null;
	readonly cloningCheckout: string | null;
	readonly addNodeOpen: boolean;
	readonly creatingWorktree: { node: string; checkoutId: string } | null;
	readonly removingWorktree: RemovingWorktreeTarget | null;
	readonly removingProject: RemovingProjectTarget | null;
	readonly editingSettings: { node: string; checkoutId: string } | null;
	readonly spawningAgent: SpawningAgentTarget | null;
	readonly clientSettingsSection: ClientSettingsSection | null;
	readonly settingsDirectNodeId: string | undefined;
	readonly deletingAgent: { node: string; agent: AgentInfo } | null;
	readonly repairing: string | null;
	readonly creatingWorkspace: boolean;
	readonly renamingWorkspace: WorkspaceSummary | null;
	readonly deletingWorkspace: WorkspaceSummary | null;
	readonly notice: UndoNotice | null;
	readonly busy: boolean;
	readonly actionError: string | null;
	readonly actionErrorRequestId: string | null;
}

/**
 * Per-mount workspace shell UI state backed by a vanilla Zustand 5 store (`createStore`): layout & inspector open
 * state, active domain / Pika archive section, modals/dialogs, and transient busy/error/undo notice state. Each
 * `<NodesWorkspace>` mount owns one instance (handed down through `WorkspaceShellProvider`), so two mounted
 * workspaces never share state. Components subscribe with primitive selectors or `useShallow`
 * (`useWorkspaceShellSelector`); event handlers read the latest value lazily via `getState()`.
 *
 * Every overlay field (`clientSettingsSection`, `settingsDirectNodeId`, `addNodeOpen`, `notice`, the dialogs) is
 * independent, so nested stacks such as `AgentSpawnDialog → Settings → Nodes → Add node` keep their underlying state.
 *
 * `commands` (the keyboard command registry, mutated in place by its owners) is deliberately kept outside the
 * reactive Zustand state: writing to it never re-renders a subscriber.
 */
export class WorkspaceShellStore {
	readonly store: StoreApi<WorkspaceShellSnapshot>;
	readonly commands: MutableRefObject<PageCommands> = { current: {} };

	constructor(initial: { routeView: WorkspaceRouteView; hasNodeTarget: boolean; defaultDomain?: ShellDomain; layout?: NodesLayout }) {
		const layout = initial.layout ?? loadLayout();
		const domain: ShellDomain =
			initial.routeView === "chatrooms"
				? "chatrooms"
				: initial.routeView === "active"
					? "fleet"
					: initial.routeView === "cloud"
						? "conversations"
						: initial.routeView === "documents"
							? "documents"
							: initial.hasNodeTarget
								? "agents"
								: (initial.defaultDomain ?? layout.domain);
		const pikaSection: PikaArchiveSection = "sessions";

		this.store = createStore<WorkspaceShellSnapshot>()(() => ({
			layout,
			phoneSheet: null,
			domain,
			pikaSection,
			machineOverviewNodeId: null,
			machineOverviewFromFleet: false,
			quickOpen: false,
			modeSwitcherOpen: false,
			codeTermOpen: false,
			killing: null,
			closing: null,
			addingCheckout: null,
			cloningCheckout: null,
			addNodeOpen: false,
			creatingWorktree: null,
			removingWorktree: null,
			removingProject: null,
			editingSettings: null,
			spawningAgent: null,
			clientSettingsSection: null,
			settingsDirectNodeId: undefined,
			deletingAgent: null,
			repairing: null,
			creatingWorkspace: false,
			renamingWorkspace: null,
			deletingWorkspace: null,
			notice: null,
			busy: false,
			actionError: null,
			actionErrorRequestId: null,
		}));
	}

	subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

	/** The latest state, read lazily (event handlers, effects); never subscribes. */
	getState = (): WorkspaceShellSnapshot => this.store.getState();
	getSnapshot = (): WorkspaceShellSnapshot => this.store.getState();

	patch = (change: Partial<WorkspaceShellSnapshot>): void => {
		const prev = this.store.getState();
		let changed = false;
		for (const key of Object.keys(change) as Array<keyof WorkspaceShellSnapshot>) {
			if (!Object.is(prev[key], change[key])) {
				changed = true;
				break;
			}
		}
		if (!changed) return;
		this.store.setState(change);
	};

	setLayout = (change: Partial<NodesLayout>, commit = true): void => {
		const current = this.store.getState().layout;
		let changed = false;
		for (const key of Object.keys(change) as Array<keyof NodesLayout>) {
			if (!Object.is(current[key], change[key])) {
				changed = true;
				break;
			}
		}
		const next = changed ? { ...current, ...change } : current;
		const clearMachine = change.majorMode !== undefined && change.majorMode !== "agent";
		if (commit) saveLayout(next);
		if (!changed && !clearMachine) return;
		this.patch({ ...(changed ? { layout: next } : {}), ...(clearMachine ? { machineOverviewNodeId: null } : {}) });
	};

	setPhoneSheet = (phoneSheet: PhoneSheet): void => this.patch({ phoneSheet });

	setDomain = (domain: ShellDomain): void =>
		this.patch({
			domain,
			phoneSheet: null,
			...(domain !== "agents" ? { machineOverviewNodeId: null, machineOverviewFromFleet: false } : {}),
		});
	setPikaSection = (pikaSection: PikaArchiveSection): void => this.patch({ pikaSection, phoneSheet: null });
	setMachineOverview = (machineOverviewNodeId: string | null, fromFleet = false): void =>
		this.patch({ machineOverviewNodeId, machineOverviewFromFleet: machineOverviewNodeId !== null && fromFleet });
	setMachineOverviewNodeId = (machineOverviewNodeId: string | null): void =>
		this.patch({ machineOverviewNodeId, machineOverviewFromFleet: false });

	setQuickOpen = (quickOpen: boolean): void => this.patch({ quickOpen });
	setModeSwitcherOpen = (next: boolean | ((open: boolean) => boolean)): void =>
		this.patch({ modeSwitcherOpen: typeof next === "function" ? next(this.store.getState().modeSwitcherOpen) : next });
	setCodeTermOpen = (next: boolean | ((open: boolean) => boolean)): void =>
		this.patch({ codeTermOpen: typeof next === "function" ? next(this.store.getState().codeTermOpen) : next });

	setKilling = (killing: KillingTarget | null): void => this.patch({ killing });
	setClosing = (closing: ClosingTarget | null): void => this.patch({ closing });
	setAddingCheckout = (addingCheckout: string | null): void => this.patch({ addingCheckout });
	setCloningCheckout = (cloningCheckout: string | null): void => this.patch({ cloningCheckout });
	setAddNodeOpen = (addNodeOpen: boolean): void => this.patch({ addNodeOpen, ...(addNodeOpen ? { phoneSheet: null } : {}) });
	setCreatingWorktree = (creatingWorktree: { node: string; checkoutId: string } | null): void => this.patch({ creatingWorktree });
	setRemovingWorktree = (removingWorktree: RemovingWorktreeTarget | null): void => this.patch({ removingWorktree });
	setRemovingProject = (removingProject: RemovingProjectTarget | null): void => this.patch({ removingProject });
	setEditingSettings = (editingSettings: { node: string; checkoutId: string } | null): void => this.patch({ editingSettings });
	setSpawningAgent = (spawningAgent: SpawningAgentTarget | null): void => this.patch({ spawningAgent });
	setDeletingAgent = (deletingAgent: { node: string; agent: AgentInfo } | null): void => this.patch({ deletingAgent });
	setRepairing = (repairing: string | null): void => this.patch({ repairing });
	setCreatingWorkspace = (creatingWorkspace: boolean): void =>
		this.patch({ creatingWorkspace, ...(creatingWorkspace ? { phoneSheet: null } : {}) });
	setRenamingWorkspace = (renamingWorkspace: WorkspaceSummary | null): void => this.patch({ renamingWorkspace });
	setDeletingWorkspace = (deletingWorkspace: WorkspaceSummary | null): void => this.patch({ deletingWorkspace });
	setNotice = (notice: UndoNotice | null): void => this.patch({ notice });

	openClientSettings = (section: ClientSettingsSection = "general", directNodeId?: string): void => {
		this.patch({ settingsDirectNodeId: directNodeId, clientSettingsSection: section, phoneSheet: null });
	};

	closeClientSettings = (): void => {
		this.patch({ clientSettingsSection: null, settingsDirectNodeId: undefined, phoneSheet: null });
	};

	toggleClientSettings = (section: ClientSettingsSection = "general"): void => {
		if (this.store.getState().clientSettingsSection) this.closeClientSettings();
		else this.openClientSettings(section);
	};

	clearActionError = (): void => {
		this.patch({ actionError: null, actionErrorRequestId: null });
	};

	reportActionError = (error: unknown): void => {
		this.patch({
			actionError: errorMessage(error),
			actionErrorRequestId: error instanceof NodeRequestError && error.requestId ? error.requestId : null,
		});
	};

	setActionError = (message: string | null, requestId: string | null = null): void => {
		this.patch({ actionError: message, actionErrorRequestId: requestId });
	};

	runAction = async (action: () => Promise<unknown>, trackBusy: boolean): Promise<void> => {
		if (trackBusy) this.patch({ busy: true, actionError: null, actionErrorRequestId: null });
		else this.clearActionError();
		try {
			await action();
		} catch (error) {
			this.reportActionError(error);
		} finally {
			if (trackBusy) this.patch({ busy: false });
		}
	};

	run = (action: () => Promise<unknown>): Promise<void> => this.runAction(action, true);
	runOptimistic = (action: () => Promise<unknown>): Promise<void> => this.runAction(action, false);
}

// --- Shared pure workspace helpers -----------------------------------------------------------------------

/** The command that moves this browser's pending entry into the node's allowlist (NODE.md, "Enrolment"). */
export const enrolCommand = (clientFingerprint: string): string => `pika-node clients add ${clientFingerprint.slice(0, 32)}`;

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const workspaceUrl = (node: string, target?: string): string =>
	target ? `/workspace/${encodeURIComponent(node)}/${target}` : `/workspace/${encodeURIComponent(node)}`;

export const cloudConversationWorkspaceUrl = (conversationId?: string): string =>
	conversationId ? `/workspace/cloud/${encodeURIComponent(conversationId)}` : "/workspace/cloud";

export const documentWorkspaceUrl = (documentId?: string): string =>
	documentId ? `/workspace/documents/${encodeURIComponent(documentId)}` : "/workspace/documents";

/** The page of the machine, which lists its agents. */
export const machineWorkspaceUrl = (node: string): string => `${workspaceUrl(node)}?machine=1`;

export const agentWorkspaceUrl = (node: string, agentId: string): string => workspaceUrl(node, `agent:${encodeURIComponent(agentId)}`);

/** The thread of an agent as an alert opens it (`useAlertLinks`): from every place of the app, or with word that it is gone. */
export const agentAlertUrl = (node: string, agentId: string): string => `${agentWorkspaceUrl(node, agentId)}?alert=1`;

export const isAgentRunning = (runState: AgentInfo["runState"] | undefined): boolean =>
	runState === "running" || runState === "waiting_approval" || runState === "queued";

/** Whether an agent is actively running, awaiting input, or owns live background subtasks. */
export const isAgentActiveForRemoval = (agent: AgentInfo): boolean =>
	isAgentRunning(agent.runState) || agent.pendingRequests.length > 0 || (agent.activeDescendants ?? 0) > 0;

export const resolvePromotedPlace = (createWorktreeBranch: string | undefined, daemonPlace: string, fallbackPlace: string): string =>
	createWorktreeBranch ? fallbackPlace : daemonPlace !== OTHER ? daemonPlace : fallbackPlace;

export function closeAgentTabInWorkspace(ws: NodeWorkspaces, agentId: string): { owner: string; tab: AgentTab } | undefined {
	const owner = ws.placeOfAgent(agentId);
	const tab = owner ? tabOfAgent(ws.layout(owner), agentId) : undefined;
	if (!owner || !tab) return undefined;
	ws.update(owner, (current) => closeTab(current, tab.id, { forget: true }));
	return { owner, tab };
}

export function optionalModelFields(params: {
	provider?: string;
	model?: string;
	thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	serviceTier?: ServiceTier;
	language?: string;
}) {
	return {
		...(params.provider ? { provider: params.provider } : {}),
		...(params.model ? { model: params.model } : {}),
		...(params.thinking ? { thinking: params.thinking } : {}),
		...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
		...(params.language ? { language: params.language } : {}),
	};
}

export function buildFastSpawnFields(message: string, options?: { images?: AgentImage[]; messageId?: string }) {
	return {
		autoAttach: true,
		deferHydration: true,
		initialPrompt: {
			message,
			...(options?.images && options.images.length > 0 ? { images: options.images } : {}),
			...(options?.messageId ? { messageId: options.messageId } : {}),
		},
	};
}

export async function runPostSpawnBootstrap(
	client: NodesClient,
	node: string,
	agentId: string,
	spawnRes: { attached: boolean; promptAccepted: boolean },
	options: {
		message: string;
		images?: AgentImage[];
		messageId?: string;
		initialPromptId: string | undefined;
		attach: boolean;
		onError?: (error: unknown) => void;
	},
): Promise<void> {
	let clearPhase = !spawnRes.promptAccepted;
	try {
		if (options.attach && !spawnRes.attached) {
			await client.attachAgent(node, agentId).catch(() => {});
		}
		if (!spawnRes.promptAccepted) {
			await client.commandAgent(
				node,
				agentId,
				{
					type: "prompt",
					message: options.message,
					...(options.images && options.images.length > 0 ? { images: options.images } : {}),
					...(options.messageId ? { messageId: options.messageId } : {}),
				},
				{ ...(options.initialPromptId ? { optimisticPromptId: options.initialPromptId } : {}), bypassBootstrapQueue: true },
			);
		}
	} catch (error) {
		clearPhase = true;
		if (options.onError) options.onError(error);
		else throw error;
	} finally {
		if (clearPhase) client.clearSpawnPhase(node, agentId);
		client.releaseSpawnQueue(node, agentId);
	}
}
