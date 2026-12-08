import type { MutableRefObject } from "react";
import { storageKey } from "../../lib/storage";
import type { WorkspaceSummary } from "../../lib/types";
import { NodeRequestError } from "../../nodes/channel";
import type { ClientSettingsSection } from "../../nodes/chrome/ClientSettingsView";
import type { PikaArchiveSection } from "../../nodes/chrome/PikaArchiveView";
import type { UndoNotice } from "../../nodes/chrome/RailDialogs";
import type { NodesClient } from "../../nodes/client";
import type { AgentImage, AgentInfo, Checkout, ServiceTier, TerminalInfo } from "../../nodes/contract";
import type { PageCommands } from "../../nodes/keys";
import { LAYOUT_KEY, loadLayout, type NodesLayout, saveLayout } from "../../nodes/layout";
import type { ShellDomain } from "../../nodes/workspace/majorMode";
import { type AgentTab, closeTab, tabOfAgent } from "../../nodes/workspace/model";
import type { RailWorktree } from "../../nodes/workspace/places";
import { type NodeWorkspaces, OTHER } from "../../nodes/workspace/store";

export type WorkspaceRouteView = "workspace" | "active" | "chatrooms";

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

export interface WorkspaceShellSnapshot {
	readonly layout: NodesLayout;
	readonly domain: ShellDomain;
	readonly pikaSection: PikaArchiveSection;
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
	readonly editingSettings: { node: string; checkoutId: string } | null;
	readonly spawningAgent: { node: string; place: string } | null;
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

const V2_DEFAULT_RAIL = 272;

export function loadInitialWorkspaceLayout(): NodesLayout {
	const loaded = loadLayout();
	try {
		const raw = globalThis.localStorage?.getItem(storageKey(LAYOUT_KEY));
		if (raw) {
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			if (parsed && typeof parsed === "object" && typeof parsed.rail === "number") return loaded;
		}
	} catch {
		// Fall through to v2 slim sidebar default.
	}
	return { ...loaded, rail: V2_DEFAULT_RAIL };
}

/**
 * Zero-dependency React 19 `useSyncExternalStore`-compatible store for workspace shell UI state:
 * layout & inspector open state, active domain / Pika archive section, modals/dialogs, transient
 * busy/error/undo notice state, and the shared keyboard command registry.
 */
export class WorkspaceShellStore {
	#snapshot: WorkspaceShellSnapshot;
	#listeners = new Set<() => void>();
	readonly commands: MutableRefObject<PageCommands> = { current: {} };

	constructor(initial: { routeView: WorkspaceRouteView; hasNodeTarget: boolean; layout?: NodesLayout }) {
		const layout = initial.layout ?? loadInitialWorkspaceLayout();
		const domain: ShellDomain =
			initial.routeView === "chatrooms"
				? "chatrooms"
				: initial.routeView === "active"
					? "pika"
					: initial.hasNodeTarget
						? "agents"
						: layout.domain;
		const pikaSection: PikaArchiveSection = initial.routeView === "active" ? "active" : "sessions";

		this.#snapshot = {
			layout,
			domain,
			pikaSection,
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
		};
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): WorkspaceShellSnapshot => this.#snapshot;

	patch = (change: Partial<WorkspaceShellSnapshot>): void => {
		const prev = this.#snapshot;
		let changed = false;
		for (const key of Object.keys(change) as Array<keyof WorkspaceShellSnapshot>) {
			if (!Object.is(prev[key], change[key])) {
				changed = true;
				break;
			}
		}
		if (!changed) return;
		this.#snapshot = { ...prev, ...change };
		for (const listener of [...this.#listeners]) listener();
	};

	setLayout = (change: Partial<NodesLayout>, commit = true): void => {
		const current = this.#snapshot.layout;
		let changed = false;
		for (const key of Object.keys(change) as Array<keyof NodesLayout>) {
			if (!Object.is(current[key], change[key])) {
				changed = true;
				break;
			}
		}
		const next = changed ? { ...current, ...change } : current;
		if (commit) saveLayout(next);
		if (!changed) return;
		this.patch({ layout: next });
	};

	setDomain = (domain: ShellDomain): void => this.patch({ domain });
	setPikaSection = (pikaSection: PikaArchiveSection): void => this.patch({ pikaSection });

	setQuickOpen = (quickOpen: boolean): void => this.patch({ quickOpen });
	setModeSwitcherOpen = (next: boolean | ((open: boolean) => boolean)): void =>
		this.patch({ modeSwitcherOpen: typeof next === "function" ? next(this.#snapshot.modeSwitcherOpen) : next });
	setCodeTermOpen = (next: boolean | ((open: boolean) => boolean)): void =>
		this.patch({ codeTermOpen: typeof next === "function" ? next(this.#snapshot.codeTermOpen) : next });

	setKilling = (killing: KillingTarget | null): void => this.patch({ killing });
	setClosing = (closing: ClosingTarget | null): void => this.patch({ closing });
	setAddingCheckout = (addingCheckout: string | null): void => this.patch({ addingCheckout });
	setCloningCheckout = (cloningCheckout: string | null): void => this.patch({ cloningCheckout });
	setAddNodeOpen = (addNodeOpen: boolean): void => this.patch({ addNodeOpen });
	setCreatingWorktree = (creatingWorktree: { node: string; checkoutId: string } | null): void => this.patch({ creatingWorktree });
	setRemovingWorktree = (removingWorktree: RemovingWorktreeTarget | null): void => this.patch({ removingWorktree });
	setEditingSettings = (editingSettings: { node: string; checkoutId: string } | null): void => this.patch({ editingSettings });
	setSpawningAgent = (spawningAgent: { node: string; place: string } | null): void => this.patch({ spawningAgent });
	setDeletingAgent = (deletingAgent: { node: string; agent: AgentInfo } | null): void => this.patch({ deletingAgent });
	setRepairing = (repairing: string | null): void => this.patch({ repairing });
	setCreatingWorkspace = (creatingWorkspace: boolean): void => this.patch({ creatingWorkspace });
	setRenamingWorkspace = (renamingWorkspace: WorkspaceSummary | null): void => this.patch({ renamingWorkspace });
	setDeletingWorkspace = (deletingWorkspace: WorkspaceSummary | null): void => this.patch({ deletingWorkspace });
	setNotice = (notice: UndoNotice | null): void => this.patch({ notice });

	openClientSettings = (section: ClientSettingsSection = "general", directNodeId?: string): void => {
		this.patch({ settingsDirectNodeId: directNodeId, clientSettingsSection: section });
	};

	closeClientSettings = (): void => {
		this.patch({ clientSettingsSection: null, settingsDirectNodeId: undefined });
	};

	toggleClientSettings = (section: ClientSettingsSection = "general"): void => {
		if (this.#snapshot.clientSettingsSection) this.closeClientSettings();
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

export const agentWorkspaceUrl = (node: string, agentId: string): string => workspaceUrl(node, `agent:${encodeURIComponent(agentId)}`);

export const isAgentRunning = (runState: AgentInfo["runState"] | undefined): boolean =>
	runState === "running" || runState === "waiting_approval" || runState === "queued";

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
}) {
	return {
		...(params.provider ? { provider: params.provider } : {}),
		...(params.model ? { model: params.model } : {}),
		...(params.thinking ? { thinking: params.thinking } : {}),
		...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
	};
}

export function buildFastSpawnFields(
	enabled: boolean,
	nonce: string,
	message: string,
	options?: { images?: AgentImage[]; selfdrive?: boolean },
) {
	if (!enabled) return {};
	return {
		clientNonce: nonce,
		autoAttach: true,
		deferHydration: true,
		...(options?.selfdrive ? { selfdrive: true } : {}),
		initialPrompt: {
			message,
			...(options?.images && options.images.length > 0 ? { images: options.images } : {}),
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
		selfdrive?: boolean;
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
			if (options.selfdrive) {
				await client.commandAgent(
					node,
					agentId,
					{ type: "prompt", message: "/selfdrive" },
					{ skipOptimistic: true, bypassBootstrapQueue: true },
				);
			}
			await client.commandAgent(
				node,
				agentId,
				{
					type: "prompt",
					message: options.message,
					...(options.images && options.images.length > 0 ? { images: options.images } : {}),
				},
				{ ...(options.initialPromptId ? { optimisticPromptId: options.initialPromptId } : {}), bypassBootstrapQueue: true },
			);
		}
	} catch (error) {
		clearPhase = true;
		if (options.onError) options.onError(error);
		else throw error;
	} finally {
		if (clearPhase) client.clearSpeculativePhase(node, agentId);
		client.releaseSpeculativeQueue(node, agentId);
	}
}
