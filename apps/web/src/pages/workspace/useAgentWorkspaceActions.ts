import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NavigateFunction, SetURLSearchParams } from "react-router";
import type { PikaApi } from "../../lib/api";
import type { WorkspaceSummary } from "../../lib/types";
import { NodeRequestError } from "../../nodes/channel";
import { isConversationAgent, isSpeculativeAgentId, type NodesClient, type NodesSnapshot, type NodeView } from "../../nodes/client";
import type { AgentInfo, ConversationTools, ServiceTier, TerminalInfo } from "../../nodes/contract";
import { collectLiveWorkspaceIds, reconcileWorkspaceOverrides } from "../../nodes/workspace/agent-grouping";
import { conversationKey, listConversations } from "../../nodes/workspace/ConversationsView";
import type { DraftThreadSubmitParams } from "../../nodes/workspace/DraftThreadView";
import { agentInboxKey } from "../../nodes/workspace/inbox";
import { type MajorMode, type ShellDomain, saveSessionMajorMode } from "../../nodes/workspace/majorMode";
import { addTab, agentTab, type DraftTab, draftTab, tabOfAgent, terminalTab } from "../../nodes/workspace/model";
import { placeKey, placePath, type RailNode } from "../../nodes/workspace/places";
import { OTHER, type WorkspaceHub } from "../../nodes/workspace/store";
import type { AgentThreadActions } from "../../nodes/workspace/WorkspaceView";
import {
	agentWorkspaceUrl,
	buildFastSpawnFields,
	closeAgentTabInWorkspace,
	errorMessage,
	optionalModelFields,
	resolvePromotedPlace,
	runPostSpawnBootstrap,
	type WorkspaceShellStore,
	workspaceUrl,
} from "./store";

export interface LatestWorkspaceRefs {
	snapshot: NodesSnapshot;
	railNodes: ReadonlyMap<string, RailNode>;
	nodeId: string | undefined;
	routeTerminal: string | undefined;
	domain: ShellDomain;
}

/**
 * RFC-008 server-authoritative Workspaces list and optimistic `workspaceId` assignment overrides.
 */
export function useServerWorkspaces(params: {
	api: PikaApi;
	client: NodesClient | null;
	snapshot: NodesSnapshot;
	domain: ShellDomain;
	shell: WorkspaceShellStore;
}) {
	const { api, client, snapshot, domain, shell } = params;
	const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
	const [agentWorkspaceOverrides, setAgentWorkspaceOverrides] = useState<Map<string, string | null>>(() => new Map());
	const agentWorkspaceOverridesRef = useRef(agentWorkspaceOverrides);
	agentWorkspaceOverridesRef.current = agentWorkspaceOverrides;
	const assignWorkspaceSeqRef = useRef<Map<string, number>>(new Map());
	const assignWorkspaceConfirmedSeqRef = useRef<Map<string, number>>(new Map());
	const assignWorkspaceInFlightRef = useRef<Map<string, number>>(new Map());
	const assignWorkspaceBaselineRef = useRef<Map<string, { hadPrev: boolean; value: string | null }>>(new Map());
	const prevLiveWorkspaceIdsRef = useRef<Map<string, string | null>>(new Map());
	const workspaceSyncSeqRef = useRef(0);
	const workspaceFetchSeqRef = useRef(0);

	const refreshWorkspaces = useCallback(async () => {
		const fetchSeq = ++workspaceFetchSeqRef.current;
		const seqAtStart = workspaceSyncSeqRef.current;
		try {
			const [wsRes, agentsRes] = await Promise.all([api.workspaces().catch(() => null), api.agents({ kind: "agent" }).catch(() => null)]);
			if (workspaceFetchSeqRef.current !== fetchSeq) return;
			if (wsRes?.items) setWorkspaces(wsRes.items);
			if (agentsRes?.items && workspaceSyncSeqRef.current === seqAtStart) {
				setAgentWorkspaceOverrides((current) => {
					const next = new Map<string, string | null>();
					for (const item of agentsRes.items) {
						next.set(`${item.nodeId}\n${item.agentId}`, item.workspaceId ?? null);
					}
					for (const inFlightKey of assignWorkspaceInFlightRef.current.keys()) {
						if (current.has(inFlightKey)) {
							next.set(inFlightKey, current.get(inFlightKey) ?? null);
						}
					}
					return next;
				});
			}
		} catch {
			// Older server without `/api/v1/workspaces`: stay empty quietly.
		}
	}, [api]);

	const prevDomainForWorkspacesRef = useRef<ShellDomain | null>(null);
	useEffect(() => {
		const prev = prevDomainForWorkspacesRef.current;
		prevDomainForWorkspacesRef.current = domain;
		if (prev === null || (domain === "agents" && prev !== "agents")) {
			void refreshWorkspaces();
		}
	}, [domain, refreshWorkspaces]);

	useEffect(() => {
		const currentLive = collectLiveWorkspaceIds(snapshot.nodes);
		const result = reconcileWorkspaceOverrides(prevLiveWorkspaceIdsRef.current, currentLive, agentWorkspaceOverridesRef.current);
		prevLiveWorkspaceIdsRef.current = currentLive;
		if (result.changedKeys.length > 0) {
			workspaceSyncSeqRef.current += 1;
		}
		if (result.overrideRemoved) {
			setAgentWorkspaceOverrides(result.nextOverrides);
		}
		if (result.externalChangedKeys.length > 0 || result.firstSeenConflicts.length > 0) {
			void refreshWorkspaces();
		}
	}, [snapshot.nodes, refreshWorkspaces]);

	const handleAssignAgentWorkspace = useCallback(
		async (targetNodeId: string, agentId: string, workspaceId: string | null) => {
			const key = `${targetNodeId}\n${agentId}`;
			const seq = (assignWorkspaceSeqRef.current.get(key) ?? 0) + 1;
			assignWorkspaceSeqRef.current.set(key, seq);
			const prevInFlight = assignWorkspaceInFlightRef.current.get(key) ?? 0;
			if (prevInFlight === 0) {
				const hadPrev = agentWorkspaceOverridesRef.current.has(key);
				const prevOverride = hadPrev ? (agentWorkspaceOverridesRef.current.get(key) ?? null) : null;
				assignWorkspaceBaselineRef.current.set(key, { hadPrev, value: prevOverride });
			}
			assignWorkspaceInFlightRef.current.set(key, prevInFlight + 1);

			const ledgerOp = client?.beginOptimisticAgentWorkspace(targetNodeId, agentId, workspaceId);
			setAgentWorkspaceOverrides((current) => {
				const next = new Map(current);
				next.set(key, workspaceId);
				return next;
			});
			try {
				await api.assignAgentWorkspace(targetNodeId, agentId, workspaceId);
				workspaceSyncSeqRef.current += 1;
				ledgerOp?.commit();
				if (seq > (assignWorkspaceConfirmedSeqRef.current.get(key) ?? 0)) {
					assignWorkspaceConfirmedSeqRef.current.set(key, seq);
					assignWorkspaceBaselineRef.current.set(key, { hadPrev: true, value: workspaceId });
				}
				void refreshWorkspaces();
			} catch (error) {
				ledgerOp?.rollback(errorMessage(error));
				if (assignWorkspaceSeqRef.current.get(key) === seq) {
					const baseline = assignWorkspaceBaselineRef.current.get(key);
					setAgentWorkspaceOverrides((current) => {
						const next = new Map(current);
						if (!baseline || !baseline.hadPrev) next.delete(key);
						else next.set(key, baseline.value);
						return next;
					});
				}
				shell.reportActionError(error);
			} finally {
				const remaining = (assignWorkspaceInFlightRef.current.get(key) ?? 1) - 1;
				if (remaining <= 0) {
					assignWorkspaceInFlightRef.current.delete(key);
					assignWorkspaceBaselineRef.current.delete(key);
				} else {
					assignWorkspaceInFlightRef.current.set(key, remaining);
				}
			}
		},
		[api, client, refreshWorkspaces, shell],
	);

	return {
		workspaces,
		agentWorkspaceOverrides,
		setAgentWorkspaceOverrides,
		workspaceSyncSeqRef,
		refreshWorkspaces,
		handleAssignAgentWorkspace,
	};
}

/**
 * Cohesive agent, speculative spawn, companion, and conversation action controller for `NodesWorkspace`.
 */
export function useAgentWorkspaceActions(params: {
	client: NodesClient | null;
	hub: WorkspaceHub;
	snapshot: NodesSnapshot;
	shell: WorkspaceShellStore;
	majorMode: MajorMode;
	ready: NodeView | undefined;
	place: string | undefined;
	resumeSessionId: string | null;
	setSearchParams: SetURLSearchParams;
	navigate: NavigateFunction;
	latest: MutableRefObject<LatestWorkspaceRefs>;
	revealed: MutableRefObject<string | undefined>;
	viewOf: (node: string) => NodeView | undefined;
	agentOf: (node: string, agentId: string) => AgentInfo | undefined;
	placeFor: (node: string, item: Pick<TerminalInfo, "checkoutId" | "worktreePath">) => string;
	placeShown: (node: string) => string;
	newTerminal: (node: string, place: string, groupId?: string, argv?: string[]) => void;
	openBrowserTab: (node: string, agentId: string) => void;
}) {
	const {
		client,
		hub,
		snapshot,
		shell,
		majorMode,
		ready,
		place,
		resumeSessionId,
		setSearchParams,
		navigate,
		latest,
		revealed,
		viewOf,
		agentOf,
		placeFor,
		placeShown,
		newTerminal,
		openBrowserTab,
	} = params;

	// RFC-008 repo-less Conversations domain state.
	const conversations = useMemo(() => listConversations(snapshot.nodes), [snapshot.nodes]);
	const [selectedConversationKey, setSelectedConversationKey] = useState<string | undefined>();
	const [conversationDraft, setConversationDraft] = useState(false);
	const activeConversation = useMemo(() => {
		if (conversationDraft) return undefined;
		if (selectedConversationKey) {
			const matched = conversations.find((item) => item.key === selectedConversationKey);
			if (matched) return matched;
		}
		return conversations[0];
	}, [conversationDraft, conversations, selectedConversationKey]);

	const [unreadAgents, setUnreadAgents] = useState<ReadonlySet<string>>(() => new Set());
	const [companionDraft, setCompanionDraft] = useState(false);
	const [boundAgentByNode, setBoundAgentByNode] = useState<Record<string, string>>({});
	const [companionDraftKeyByNode, setCompanionDraftKeyByNode] = useState<Record<string, string>>({});
	const [companionAgentMountKey, setCompanionAgentMountKey] = useState<Record<string, string>>({});

	const pendingSpawnsRef = useRef(
		new Map<
			string,
			{
				node: string;
				nonce: string;
				pendingId: string;
				draftPlace: string;
				targetPlace: string;
				originalDraftTab: DraftTab;
				createWorktreeBranch?: string;
				promotedAgentId?: string;
				cancelled: boolean;
			}
		>(),
	);
	const pendingCompanionSpawnsRef = useRef(
		new Map<
			string,
			{
				node: string;
				nonce: string;
				pendingId: string;
				surfaceKey: string;
				targetPlace: string;
				createWorktreeBranch?: string;
				majorMode: MajorMode;
			}
		>(),
	);
	const pendingConversationsRef = useRef(new Map<string, { node: string; nonce: string; pendingKey: string }>());
	const selectedConversationKeyRef = useRef<string | undefined>(selectedConversationKey);
	const boundAgentByNodeRef = useRef<Record<string, string>>(boundAgentByNode);
	const attachCountsRef = useRef(new Map<string, number>());

	useEffect(() => {
		selectedConversationKeyRef.current = selectedConversationKey;
	}, [selectedConversationKey]);
	useEffect(() => {
		boundAgentByNodeRef.current = boundAgentByNode;
	}, [boundAgentByNode]);

	const clearAgentUnread = useCallback((node: string, agentId: string) => {
		const key = agentInboxKey(node, agentId);
		setUnreadAgents((current) => {
			if (!current.has(key)) return current;
			const next = new Set(current);
			next.delete(key);
			return next;
		});
	}, []);

	/** Shows a managed RPC agent tab: its place, its tab, and the address; ThreadTabShell owns attach/detach. */
	const showAgent = useCallback(
		(node: string, agentId: string, explicitPlace?: string) => {
			const agent = agentOf(node, agentId);
			if (!agent) return;
			const ws = hub.get(node);
			ws.revealAgent(explicitPlace ?? ws.placeOfAgent(agentId) ?? placeFor(node, agent), agentId);
			clearAgentUnread(node, agentId);
			setCompanionDraft(false);
			setBoundAgentByNode((current) => (current[node] === agentId ? current : { ...current, [node]: agentId }));
			if (!isSpeculativeAgentId(agentId)) {
				revealed.current = `${node}\nagent:${agentId}`;
				navigate(agentWorkspaceUrl(node, agentId));
			} else if (latest.current.nodeId !== node || latest.current.routeTerminal) {
				revealed.current = undefined;
				navigate(workspaceUrl(node));
			}
		},
		[agentOf, clearAgentUnread, hub, latest, navigate, placeFor, revealed],
	);

	// Atomically promote speculative `pending:<nonce>` tabs/panes/conversations in the same commit as `NodesClient`.
	useEffect(() => {
		if (!client) return;
		return client.onSpeculativePromoted((promotedNode, pendingId, realAgent, nonce) => {
			const tracked = pendingSpawnsRef.current.get(nonce);
			if (tracked && tracked.node === promotedNode) {
				if (tracked.cancelled) return;
				tracked.promotedAgentId = realAgent.agentId;
				const resolvedPlace = resolvePromotedPlace(tracked.createWorktreeBranch, placeFor(promotedNode, realAgent), tracked.targetPlace);
				const promo = hub.get(promotedNode).promoteAgentTab(pendingId, realAgent.agentId, resolvedPlace);
				if (promo.found && promo.wasActive && latest.current.nodeId === promotedNode && latest.current.domain === "agents") {
					revealed.current = `${promotedNode}\nagent:${realAgent.agentId}`;
					navigate(agentWorkspaceUrl(promotedNode, realAgent.agentId), { replace: true });
				}
				return;
			}

			const comp = pendingCompanionSpawnsRef.current.get(nonce);
			if (comp && comp.node === promotedNode) {
				const targetWs = hub.get(promotedNode);
				const resolvedPlace = resolvePromotedPlace(comp.createWorktreeBranch, placeFor(promotedNode, realAgent), comp.targetPlace);
				targetWs.knowAgent(realAgent.agentId);
				targetWs.update(resolvedPlace, (current) =>
					tabOfAgent(current, realAgent.agentId) ? current : addTab(current, agentTab(realAgent.agentId), { activate: false }),
				);
				saveSessionMajorMode(`${promotedNode}:${realAgent.agentId}`, comp.majorMode);
				setCompanionAgentMountKey((prev) => ({ ...prev, [`${promotedNode}:${realAgent.agentId}`]: comp.surfaceKey }));
				setBoundAgentByNode((current) =>
					current[promotedNode] === pendingId ? { ...current, [promotedNode]: realAgent.agentId } : current,
				);
				if (boundAgentByNodeRef.current[promotedNode] === pendingId) {
					boundAgentByNodeRef.current = { ...boundAgentByNodeRef.current, [promotedNode]: realAgent.agentId };
				}
				return;
			}

			const conv = pendingConversationsRef.current.get(nonce);
			if (conv && conv.node === promotedNode) {
				const realKey = conversationKey(promotedNode, realAgent.agentId);
				setSelectedConversationKey((current) => (current === conv.pendingKey ? realKey : current));
			}
		});
	}, [client, hub, latest, navigate, placeFor, revealed]);

	const cancelSpeculativeTab = useCallback(
		(node: string, agentId: string) => {
			const nonce = client?.getSpeculativeNonce(node, agentId);
			if (!nonce) return;
			const tracked = pendingSpawnsRef.current.get(nonce);
			if (tracked) tracked.cancelled = true;
			client?.cancelSpeculativeThread(node, nonce);
		},
		[client],
	);

	// Handle ?resume=<sessionId> deep link from Dashboard or SessionView.
	const resumedRef = useRef<string | null>(null);
	useEffect(() => {
		if (!resumeSessionId || !ready || !client) return;
		const key = `${ready.info.id}\n${resumeSessionId}`;
		if (resumedRef.current === key) return;
		resumedRef.current = key;
		const clearResumeParam = () =>
			setSearchParams(
				(prev) => {
					const next = new URLSearchParams(prev);
					next.delete("resume");
					return next;
				},
				{ replace: true },
			);
		void (async () => {
			try {
				const resumed = await client.resumeAgent(ready.info.id, resumeSessionId);
				if (isConversationAgent(resumed)) {
					shell.setDomain("conversations");
					shell.setLayout({ domain: "conversations", railOpen: true });
					setConversationDraft(false);
					setSelectedConversationKey(conversationKey(ready.info.id, resumed.agentId));
					clearResumeParam();
					return;
				}
				const targetWs = hub.get(ready.info.id);
				const targetPlace = placeFor(ready.info.id, resumed);
				targetWs.knowAgent(resumed.agentId);
				targetWs.revealAgent(targetPlace, resumed.agentId);
				clearResumeParam();
				navigate(agentWorkspaceUrl(ready.info.id, resumed.agentId), { replace: true });
			} catch (error) {
				if (error instanceof NodeRequestError && error.code === "origin_unavailable") {
					shell.setActionError(
						`Origin unavailable: the original session JSONL for ${resumeSessionId} is no longer on ${ready.info.name}. Open its transcript in Dashboard instead.`,
						error.requestId ?? null,
					);
				} else {
					shell.reportActionError(error);
				}
				clearResumeParam();
			}
		})();
	}, [resumeSessionId, ready, client, hub, placeFor, navigate, shell, setSearchParams]);

	/** Opens a zero-modal Draft Thread tab immediately in the active workspace pane. */
	const openDraftThread = useCallback(
		(node: string, where?: string) => {
			const listed = where !== undefined && (where === OTHER || latest.current.railNodes.get(node)?.places.has(where));
			const targetPlace = listed ? where : placeShown(node);
			const initialCwd = placePath(targetPlace);
			hub.get(node).openDraft(targetPlace, initialCwd);
			if (latest.current.nodeId !== node || latest.current.routeTerminal) {
				revealed.current = undefined;
				navigate(workspaceUrl(node));
			}
		},
		[hub, latest, navigate, placeShown, revealed],
	);

	const executeSpeculativeAgentSpawn = useCallback(
		async (
			node: string,
			initialPlace: string,
			submitParams: DraftThreadSubmitParams,
			hooks: {
				onBegin: (spec: ReturnType<NodesClient["beginSpeculativeThread"]>) => void;
				onWorktreeCreated: (targetPlace: string) => void;
				onFail: (spec: ReturnType<NodesClient["beginSpeculativeThread"]>) => void;
				onSpawnSettled: (nonce: string) => void;
				isCancelled: (nonce: string) => boolean;
				onCancelledBeforeSpawn: (spec: ReturnType<NodesClient["beginSpeculativeThread"]>) => void;
				onCancelledAfterSpawn?: (spec: ReturnType<NodesClient["beginSpeculativeThread"]>) => void;
				onPromoted: (spec: ReturnType<NodesClient["beginSpeculativeThread"]>, created: AgentInfo, targetPlace: string) => void;
			},
		) => {
			if (!client) throw new Error("Workspace is not connected.");
			const targetWs = hub.get(node);
			let cwd = submitParams.cwd;
			let targetPlace = initialPlace;
			const spec = client.beginSpeculativeThread(node, {
				kind: "agent",
				cwd,
				...(submitParams.checkoutId ? { checkoutId: submitParams.checkoutId } : {}),
				...optionalModelFields(submitParams),
				...(submitParams.selfdrive ? { selfdrive: true } : {}),
				message: submitParams.message,
				images: submitParams.images,
				phase: submitParams.createWorktreeBranch && submitParams.checkoutId ? "creating_worktree" : "spawning",
			});
			hooks.onBegin(spec);

			if (submitParams.createWorktreeBranch && submitParams.checkoutId) {
				const release = targetWs.holdNewTerminals();
				try {
					const result = await client.createWorktree(node, {
						checkoutId: submitParams.checkoutId,
						name: submitParams.createWorktreeBranch,
						cols: 80,
						rows: 24,
					});
					cwd = result.worktree.path;
					targetPlace = placeKey(result.checkout.id, result.worktree.path);
					hooks.onWorktreeCreated(targetPlace);
					if (result.setupTerminal) {
						targetWs.know(result.setupTerminal.terminalId);
						targetWs.update(targetPlace, (current) => addTab(current, terminalTab(result.setupTerminal!.terminalId), { activate: false }));
					}
				} catch (error) {
					hooks.onFail(spec);
					throw error;
				} finally {
					release();
				}
				if (hooks.isCancelled(spec.nonce)) {
					hooks.onCancelledBeforeSpawn(spec);
					return;
				}
				client.updateSpeculativeThread(node, spec.nonce, {
					phase: "spawning",
					cwd,
					checkoutId: submitParams.checkoutId,
					worktreePath: cwd,
				});
			}

			let spawnRes: Awaited<ReturnType<NodesClient["spawnAgentDetailed"]>>;
			try {
				spawnRes = await client.spawnAgentDetailed(
					node,
					{
						cwd,
						...optionalModelFields(submitParams),
						...buildFastSpawnFields(client.hasCapability(node, "agent.fast_spawn"), spec.nonce, submitParams.message, {
							images: submitParams.images,
							...(submitParams.selfdrive ? { selfdrive: true } : {}),
						}),
					},
					{ speculativeNonce: spec.nonce },
				);
			} catch (error) {
				hooks.onFail(spec);
				throw error;
			} finally {
				hooks.onSpawnSettled(spec.nonce);
			}
			const created = spawnRes.agent;
			if (hooks.isCancelled(spec.nonce)) {
				client.releaseSpeculativeQueue(node, created.agentId, { rejectError: new Error("Thread cancelled before start.") });
				targetWs.knowAgent(created.agentId);
				closeAgentTabInWorkspace(targetWs, created.agentId);
				hooks.onCancelledAfterSpawn?.(spec);
				return;
			}
			hooks.onPromoted(spec, created, targetPlace);
			await runPostSpawnBootstrap(client, node, created.agentId, spawnRes, {
				message: submitParams.message,
				images: submitParams.images,
				...(submitParams.selfdrive ? { selfdrive: true } : {}),
				initialPromptId: spec.initialPromptId,
				attach: true,
				onError: shell.reportActionError,
			});
		},
		[client, hub, shell],
	);

	const submitDraftThread = useCallback(
		async (node: string, draftPlace: string, draftTabId: string, submitParams: DraftThreadSubmitParams) => {
			if (!client) throw new Error("Workspace is not connected.");
			const targetWs = hub.get(node);
			let initialPlace = draftPlace;
			if (!submitParams.createWorktreeBranch && submitParams.checkoutId) {
				const candidatePlace = placeKey(submitParams.checkoutId, submitParams.cwd);
				if (latest.current.railNodes.get(node)?.places.has(candidatePlace)) initialPlace = candidatePlace;
			}
			const existingSource = targetWs.layout(draftPlace).tabs[draftTabId];
			const mountKey = (existingSource?.kind === "draft" ? existingSource.mountKey : undefined) ?? draftTabId;
			const originalDraftTab: DraftTab =
				existingSource?.kind === "draft" ? { ...existingSource, mountKey } : draftTab(submitParams.cwd, draftTabId, mountKey);

			let tracked!: {
				node: string;
				nonce: string;
				pendingId: string;
				draftPlace: string;
				targetPlace: string;
				originalDraftTab: DraftTab;
				createWorktreeBranch?: string;
				promotedAgentId?: string;
				cancelled: boolean;
			};

			await executeSpeculativeAgentSpawn(node, initialPlace, submitParams, {
				onBegin: (spec) => {
					tracked = {
						node,
						nonce: spec.nonce,
						pendingId: spec.pendingId,
						draftPlace,
						targetPlace: initialPlace,
						originalDraftTab,
						...(submitParams.createWorktreeBranch ? { createWorktreeBranch: submitParams.createWorktreeBranch } : {}),
						promotedAgentId: undefined,
						cancelled: false,
					};
					pendingSpawnsRef.current.set(spec.nonce, tracked);
					targetWs.replaceDraftWithAgent(draftPlace, draftTabId, initialPlace, spec.pendingId, {
						activate: true,
						mountKey,
						focus: true,
					});
				},
				onWorktreeCreated: (targetPlace) => {
					tracked.targetPlace = targetPlace;
				},
				onFail: (spec) => {
					pendingSpawnsRef.current.delete(spec.nonce);
					client.failSpeculativeThread(node, spec.nonce);
					if (!tracked.cancelled) targetWs.revertPendingAgentToDraft(spec.pendingId, originalDraftTab);
				},
				onSpawnSettled: (nonce) => {
					pendingSpawnsRef.current.delete(nonce);
				},
				isCancelled: (nonce) => tracked.cancelled || client.isSpeculativeCancelled(node, nonce),
				onCancelledBeforeSpawn: (spec) => {
					pendingSpawnsRef.current.delete(spec.nonce);
				},
				onPromoted: (spec, created, targetPlace) => {
					if (tracked.promotedAgentId) return;
					const resolvedPlace = resolvePromotedPlace(submitParams.createWorktreeBranch, placeFor(node, created), targetPlace);
					const promo = targetWs.promoteAgentTab(spec.pendingId, created.agentId, resolvedPlace);
					if (promo.found && promo.wasActive && latest.current.nodeId === node && latest.current.domain === "agents") {
						revealed.current = `${node}\nagent:${created.agentId}`;
						navigate(agentWorkspaceUrl(node, created.agentId), { replace: true });
					}
				},
			});
		},
		[client, executeSpeculativeAgentSpawn, hub, latest, navigate, placeFor, revealed],
	);

	const submitCompanionDraft = useCallback(
		async (submitParams: DraftThreadSubmitParams) => {
			if (!client || !ready) throw new Error("Workspace is not connected.");
			const node = ready.info.id;
			const targetWs = hub.get(node);
			const initialPlace = place ?? OTHER;
			const surfaceKey = companionDraftKeyByNode[node] ?? `companion-draft:${node}`;
			let compTracked!: {
				node: string;
				nonce: string;
				pendingId: string;
				surfaceKey: string;
				targetPlace: string;
				createWorktreeBranch?: string;
				majorMode: MajorMode;
			};

			const cleanupCompanionPending = (spec: ReturnType<NodesClient["beginSpeculativeThread"]>, restoreDraft: boolean) => {
				pendingCompanionSpawnsRef.current.delete(spec.nonce);
				setCompanionAgentMountKey((prev) => {
					if (!(`${node}:${spec.pendingId}` in prev)) return prev;
					const next = { ...prev };
					delete next[`${node}:${spec.pendingId}`];
					return next;
				});
				if (boundAgentByNodeRef.current[node] === spec.pendingId) {
					setBoundAgentByNode((current) => {
						if (current[node] !== spec.pendingId) return current;
						const next = { ...current };
						delete next[node];
						return next;
					});
					const nextRef = { ...boundAgentByNodeRef.current };
					delete nextRef[node];
					boundAgentByNodeRef.current = nextRef;
					if (restoreDraft) setCompanionDraft(true);
				}
			};

			await executeSpeculativeAgentSpawn(node, initialPlace, submitParams, {
				onBegin: (spec) => {
					compTracked = {
						node,
						nonce: spec.nonce,
						pendingId: spec.pendingId,
						surfaceKey,
						targetPlace: initialPlace,
						...(submitParams.createWorktreeBranch ? { createWorktreeBranch: submitParams.createWorktreeBranch } : {}),
						majorMode,
					};
					pendingCompanionSpawnsRef.current.set(spec.nonce, compTracked);
					saveSessionMajorMode(`${node}:${spec.pendingId}`, majorMode);
					setCompanionAgentMountKey((prev) => ({ ...prev, [`${node}:${spec.pendingId}`]: surfaceKey }));
					boundAgentByNodeRef.current = { ...boundAgentByNodeRef.current, [node]: spec.pendingId };
					setBoundAgentByNode((current) => ({ ...current, [node]: spec.pendingId }));
					setCompanionDraft(false);
				},
				onWorktreeCreated: (targetPlace) => {
					compTracked.targetPlace = targetPlace;
				},
				onFail: (spec) => {
					client.failSpeculativeThread(node, spec.nonce);
					cleanupCompanionPending(spec, true);
				},
				onSpawnSettled: (nonce) => {
					pendingCompanionSpawnsRef.current.delete(nonce);
				},
				isCancelled: (nonce) => client.isSpeculativeCancelled(node, nonce),
				onCancelledBeforeSpawn: (spec) => cleanupCompanionPending(spec, true),
				onCancelledAfterSpawn: (spec) => cleanupCompanionPending(spec, true),
				onPromoted: (spec, created, targetPlace) => {
					const resolvedPlace = resolvePromotedPlace(submitParams.createWorktreeBranch, placeFor(node, created), targetPlace);
					targetWs.knowAgent(created.agentId);
					targetWs.update(resolvedPlace, (current) =>
						tabOfAgent(current, created.agentId) ? current : addTab(current, agentTab(created.agentId), { activate: false }),
					);
					saveSessionMajorMode(`${node}:${created.agentId}`, majorMode);
					setCompanionAgentMountKey((prev) => ({ ...prev, [`${node}:${created.agentId}`]: surfaceKey }));
					setBoundAgentByNode((current) => (current[node] === spec.pendingId ? { ...current, [node]: created.agentId } : current));
				},
			});
		},
		[client, companionDraftKeyByNode, executeSpeculativeAgentSpawn, hub, majorMode, place, placeFor, ready],
	);

	const handleSpawnConversation = useCallback(
		async (
			targetNodeId: string,
			input: {
				message: string;
				provider?: string;
				model?: string;
				thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
				serviceTier?: ServiceTier;
				conversationTools: { browser: boolean; mcp: boolean; memory: boolean; web: boolean };
			},
		) => {
			if (!client) throw new Error("Workspace is not connected.");
			const spec = client.beginSpeculativeThread(targetNodeId, {
				kind: "conversation",
				cwd: "",
				conversationTools: input.conversationTools,
				...optionalModelFields(input),
				message: input.message,
				phase: "spawning",
			});
			const pendingKey = conversationKey(targetNodeId, spec.pendingId);
			pendingConversationsRef.current.set(spec.nonce, { node: targetNodeId, nonce: spec.nonce, pendingKey });
			setConversationDraft(false);
			setSelectedConversationKey(pendingKey);

			const restoreDraftIfSelected = () => {
				if (selectedConversationKeyRef.current === pendingKey) {
					setSelectedConversationKey(undefined);
					setConversationDraft(true);
				}
			};
			let spawnRes: Awaited<ReturnType<NodesClient["spawnConversationDetailed"]>>;
			try {
				spawnRes = await client.spawnConversationDetailed(
					targetNodeId,
					{
						...optionalModelFields(input),
						conversationTools: input.conversationTools,
						...buildFastSpawnFields(client.hasCapability(targetNodeId, "agent.fast_spawn"), spec.nonce, input.message),
					},
					{ speculativeNonce: spec.nonce },
				);
			} catch (error) {
				client.failSpeculativeThread(targetNodeId, spec.nonce);
				restoreDraftIfSelected();
				throw error;
			} finally {
				pendingConversationsRef.current.delete(spec.nonce);
			}
			const created = spawnRes.agent;
			if (client.isSpeculativeCancelled(targetNodeId, spec.nonce)) {
				client.releaseSpeculativeQueue(targetNodeId, created.agentId, { rejectError: new Error("Thread cancelled before start.") });
				restoreDraftIfSelected();
				return;
			}
			const realKey = conversationKey(targetNodeId, created.agentId);
			setSelectedConversationKey((current) => (current === pendingKey ? realKey : current));
			await runPostSpawnBootstrap(client, targetNodeId, created.agentId, spawnRes, {
				message: input.message,
				initialPromptId: spec.initialPromptId,
				attach: false,
			});
		},
		[client],
	);

	const archiveAgent = useCallback(
		async (node: string, agentId: string, archived: boolean) => {
			if (!client) return;
			const targetWs = hub.get(node);
			const closed = archived ? closeAgentTabInWorkspace(targetWs, agentId) : undefined;
			try {
				await client.archiveAgent(node, agentId, archived);
			} catch (error) {
				if (closed) targetWs.update(closed.owner, (current) => addTab(current, closed.tab));
				throw error;
			}
		},
		[client, hub],
	);

	const handlePrefetchAgent = useCallback(
		(targetNodeId: string, agentId: string) => {
			if (isSpeculativeAgentId(agentId)) return;
			void client?.prefetchAgent(targetNodeId, agentId, { limit: 80 });
		},
		[client],
	);

	const handleChangeServiceTier = useCallback(
		async (targetNodeId: string, agentId: string, tier: ServiceTier) => {
			if (!client) return;
			await client.setAgentServiceTier(targetNodeId, agentId, tier);
		},
		[client],
	);

	const handleUpdateConversationTools = useCallback(
		async (targetNodeId: string, agentId: string, tools: ConversationTools) => {
			if (!client) throw new Error("Workspace is not connected.");
			await client.updateConversationTools(targetNodeId, agentId, tools);
		},
		[client],
	);

	const handleToggleConversationTool = useCallback(
		async (targetNodeId: string, agentId: string, tool: keyof ConversationTools) => {
			if (!client) throw new Error("Workspace is not connected.");
			await client.toggleConversationTool(targetNodeId, agentId, tool);
		},
		[client],
	);

	const attachAgentRef = useCallback(
		(targetNodeId: string, agentId: string) => {
			if (!client || isSpeculativeAgentId(agentId)) return;
			const refKey = `${targetNodeId}\0${agentId}`;
			const prevCount = attachCountsRef.current.get(refKey) ?? 0;
			attachCountsRef.current.set(refKey, prevCount + 1);
			if (prevCount > 0) return;
			const afterEntryId = viewOf(targetNodeId)?.agentThreads?.get(agentId)?.entries.at(-1)?.id;
			void client.attachAgent(targetNodeId, agentId, { ...(afterEntryId ? { afterEntryId } : {}) }).catch(shell.reportActionError);
		},
		[client, shell, viewOf],
	);

	const detachAgentRef = useCallback(
		(targetNodeId: string, agentId: string) => {
			if (!client || isSpeculativeAgentId(agentId)) return;
			const refKey = `${targetNodeId}\0${agentId}`;
			const nextCount = Math.max(0, (attachCountsRef.current.get(refKey) ?? 1) - 1);
			if (nextCount > 0) {
				attachCountsRef.current.set(refKey, nextCount);
				return;
			}
			attachCountsRef.current.delete(refKey);
			void client.detachAgent(targetNodeId, agentId).catch(() => {});
		},
		[client],
	);

	const readyNodeId = ready?.info.id;
	const agentActions: AgentThreadActions | undefined = useMemo(
		() =>
			readyNodeId && client
				? {
						attach: (agentId) => attachAgentRef(readyNodeId, agentId),
						detach: (agentId) => detachAgentRef(readyNodeId, agentId),
						loadMore: async (agentId, beforeEntryId) => {
							await client.loadAgentEntries(readyNodeId, agentId, beforeEntryId, 100);
						},
						readEntry: async (agentId, entryId) => client.readAgentEntry(readyNodeId, agentId, entryId),
						command: async (agentId, command) => {
							await client.commandAgent(readyNodeId, agentId, command);
						},
						prewarm: (agentId) => {
							void client.prewarmAgent(readyNodeId, agentId);
						},
						respond: async (agentId, requestId, response) => {
							await client.respondAgent(readyNodeId, agentId, requestId, response);
						},
						stop: async (agentId, signal) => {
							await client.stopAgent(readyNodeId, agentId, signal);
						},
						stopTask: async (agentId, target) => client.stopAgentTask(readyNodeId, agentId, target),
						archive: async (agentId, archived) => {
							await archiveAgent(readyNodeId, agentId, archived);
						},
						deleteSession: (agent) => shell.setDeletingAgent({ node: readyNodeId, agent }),
						openBrowser: (agentId) => openBrowserTab(readyNodeId, agentId),
						openShell: () => {
							if (place) newTerminal(readyNodeId, place);
						},
						onError: shell.reportActionError,
					}
				: undefined,
		[client, readyNodeId, attachAgentRef, detachAgentRef, shell, archiveAgent, openBrowserTab, newTerminal, place],
	);

	const toggleConversationPin = useCallback(
		(targetNodeId: string, agent: AgentInfo) => void shell.runOptimistic(() => client!.toggleAgentPin(targetNodeId, agent.agentId)),
		[client, shell],
	);
	const archiveConversation = useCallback(
		(targetNodeId: string, agent: AgentInfo) => void shell.runOptimistic(() => client!.archiveAgent(targetNodeId, agent.agentId, true)),
		[client, shell],
	);
	const deleteConversation = useCallback(
		(targetNodeId: string, agent: AgentInfo) => shell.setDeletingAgent({ node: targetNodeId, agent }),
		[shell],
	);

	return {
		conversations,
		selectedConversationKey,
		setSelectedConversationKey,
		conversationDraft,
		setConversationDraft,
		activeConversation,
		unreadAgents,
		setUnreadAgents,
		clearAgentUnread,
		companionDraft,
		setCompanionDraft,
		boundAgentByNode,
		setBoundAgentByNode,
		companionDraftKeyByNode,
		setCompanionDraftKeyByNode,
		companionAgentMountKey,
		showAgent,
		cancelSpeculativeTab,
		openDraftThread,
		submitDraftThread,
		submitCompanionDraft,
		handleSpawnConversation,
		archiveAgent,
		handlePrefetchAgent,
		handleChangeServiceTier,
		handleUpdateConversationTools,
		handleToggleConversationTool,
		attachAgentRef,
		detachAgentRef,
		agentActions,
		toggleConversationPin,
		archiveConversation,
		deleteConversation,
	};
}

/** Tracks RFC-004 agents transitioning from `running` -> `waiting_approval` / `idle` while unfocused. */
export function useAgentUnreadTracking(
	snapshot: NodesSnapshot,
	readyNodeId: string | undefined,
	activeAgent: string | undefined,
	setUnreadAgents: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>,
) {
	const prevAgentStatuses = useRef(new Map<string, AgentInfo["runState"]>());
	useEffect(() => {
		const prev = prevAgentStatuses.current;
		const nextPrev = new Map<string, AgentInfo["runState"]>();
		const toAdd: string[] = [];
		const toRemove: string[] = [];
		for (const view of snapshot.nodes) {
			for (const agent of view.agents ?? []) {
				const key = agentInboxKey(view.info.id, agent.agentId);
				nextPrev.set(key, agent.runState);
				const was = prev.get(key);
				const isFocused = readyNodeId === view.info.id && activeAgent === agent.agentId && document.visibilityState === "visible";
				if (was === "running" && (agent.runState === "waiting_approval" || agent.runState === "idle") && !isFocused) {
					toAdd.push(key);
				} else if (isFocused || agent.runState === "running") {
					toRemove.push(key);
				}
			}
		}
		prevAgentStatuses.current = nextPrev;
		if (toAdd.length || toRemove.length) {
			setUnreadAgents((current) => {
				let changed = false;
				const next = new Set(current);
				for (const key of toAdd) {
					if (!next.has(key)) {
						next.add(key);
						changed = true;
					}
				}
				for (const key of toRemove) {
					if (next.delete(key)) changed = true;
				}
				return changed ? next : current;
			});
		}
	}, [snapshot, readyNodeId, activeAgent, setUnreadAgents]);
}
