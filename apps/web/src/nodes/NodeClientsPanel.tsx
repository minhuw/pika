import { QrCode as QrCodeIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Icon, uiIcon } from "../components/icons";
import { Callout } from "../components/ui";
import { Button } from "../components/ui/button";
import { ApiContext } from "../lib/api";
import { useCopyFeedback } from "../lib/clipboard";
import { formatRelative } from "../lib/format";
import { NodeRequestError } from "./channel";
import type { NodesClient } from "./client";
import {
	displayFingerprint,
	timing,
	type ClientKey,
	type ClientRole,
	type PendingClient,
} from "./contract";
import type { LivePairRequest } from "./client/types";
import {
	buildPairInviteUrl,
	formatMonoCountdown,
	formatRemoteBrowserLabel,
	getRemoveFailure,
	isMobileBrowserLabel,
	resolvePairRequestDeadlineMono,
	setRemoveFailure,
	subscribeRemoveFailure,
	useSafeConfirmAction,
} from "./pair";
import { QrCode } from "./QrCode";

export interface NodeClientsPanelProps {
	nodeId: string;
	nodeName: string;
	client: NodesClient;
	clientRole?: ClientRole;
	/** Explicit override for `"pair-v2"` capability detection (defaults to `client.hasCapability(nodeId, "pair-v2")`). */
	supportsPairV2?: boolean;
	/** Render flat inside Settings (no outer card border, matching design shots). */
	embedded?: boolean;
}

interface ActivePairInvite {
	pid: string;
	url: string;
	expiresMono: number;
}

function formatAddedAt(addedAt: number): string {
	if (!Number.isFinite(addedAt) || addedAt <= 0) return "Added";
	const date = new Date(addedAt);
	const now = new Date();
	if (date.toDateString() === now.toDateString()) return "Added today";
	return `Added ${formatRelative(date.toISOString())}`;
}

const LIST_CHANGE_COOLDOWN_MS = 500;

function PairApprovalBanner({
	request,
	nodeName,
	expiresMono,
	monoNow,
	disabled,
	listGuardKey,
	onApprove,
	onDeny,
}: {
	request: LivePairRequest;
	nodeName: string;
	expiresMono: number | undefined;
	monoNow: number;
	disabled: boolean;
	listGuardKey: string;
	onApprove: (req: LivePairRequest) => void;
	onDeny: (req: LivePairRequest) => void;
}) {
	const safeLabel = formatRemoteBrowserLabel(request.label);
	const allowGuard = useSafeConfirmAction(() => onApprove(request), disabled, {
		cooldownMs: LIST_CHANGE_COOLDOWN_MS,
		cooldownKey: listGuardKey,
	});

	return (
		<div
			className="rounded-sm border border-yellow/35 bg-yellow-soft px-4 py-3 text-ui"
			data-pair-request={request.pid}
			role="region"
			aria-label={`${safeLabel} wants to connect to ${nodeName}`}
		>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="min-w-0 flex-1 space-y-1.5">
					<div className="flex flex-wrap items-center gap-2">
						<span className="size-1.5 shrink-0 rounded-full bg-yellow-glyph" aria-hidden="true" />
						<span className="font-medium text-ink">
							{safeLabel} wants to connect to {nodeName}
						</span>
						<span className="inline-flex items-center rounded-xs bg-yellow/15 px-1.5 py-0.5 text-meta font-medium text-yellow">
							Needs approval
						</span>
					</div>

					<div className="flex flex-wrap items-center gap-2 text-ui text-ink">
						<span className="text-muted">Confirm that {safeLabel || "your other device"} shows the same code:</span>
						<span
							className="inline-flex items-center rounded-xs bg-raised px-2 py-0.5 font-mono text-body font-semibold text-ink tnum"
							data-pair-approve-code={request.checkCode}
						>
							{request.checkCode}
						</span>
					</div>

					<p className="text-meta text-muted tnum">
						If you did not scan the QR code just now, press Deny.{" "}
						{expiresMono !== undefined
							? `Expires in ${formatMonoCountdown(expiresMono, monoNow)}.`
							: "Expires in up to 5 minutes."}
					</p>
				</div>

				<div className="flex shrink-0 items-center gap-2 max-sm:w-full">
					<Button
						type="button"
						variant="outline"
						disabled={disabled}
						onClick={() => onDeny(request)}
						className="max-sm:h-11 max-sm:flex-1"
						data-deny-pair={request.pid}
					>
						Deny
					</Button>
					<Button
						type="button"
						disabled={disabled}
						onClick={allowGuard.onClick}
						className="max-sm:h-11 max-sm:flex-1"
						data-allow-pair={request.pid}
					>
						Allow
					</Button>
				</div>
			</div>
		</div>
	);
}

function LegacyPendingApproveButton({
	entry,
	disabled,
	listGuardKey,
	onApprove,
}: {
	entry: PendingClient;
	disabled: boolean;
	listGuardKey: string;
	onApprove: (entry: PendingClient) => void;
}) {
	const approveGuard = useSafeConfirmAction(() => onApprove(entry), disabled, {
		cooldownMs: LIST_CHANGE_COOLDOWN_MS,
		cooldownKey: listGuardKey,
	});
	return (
		<Button
			type="button"
			variant="default"
			size="sm"
			className="max-sm:h-11"
			disabled={disabled}
			onClick={approveGuard.onClick}
			data-allow-client={entry.fingerprint}
		>
			Approve
		</Button>
	);
}

function GuardedRemoveButton({
	fingerprint,
	disabled,
	listGuardKey,
	onOpen,
}: {
	fingerprint: string;
	disabled: boolean;
	listGuardKey: string;
	onOpen: () => void;
}) {
	const guard = useSafeConfirmAction(onOpen, disabled, {
		cooldownMs: LIST_CHANGE_COOLDOWN_MS,
		cooldownKey: listGuardKey,
	});
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			className="px-2 text-red hover:bg-red-soft hover:text-red max-sm:h-11"
			disabled={disabled}
			onClick={guard.onClick}
			data-remove-client={fingerprint}
		>
			Remove
		</Button>
	);
}

function RemoveClientConfirm({
	entry,
	nodeName,
	otherNodes,
	loadingOtherNodes,
	alsoRemoveIds,
	onToggleAlsoRemove,
	busy,
	listGuardKey,
	onCancel,
	onConfirm,
}: {
	entry: ClientKey;
	nodeName: string;
	otherNodes: readonly { nodeId: string; nodeName: string }[];
	loadingOtherNodes: boolean;
	alsoRemoveIds: boolean;
	onToggleAlsoRemove: (checked: boolean) => void;
	busy: boolean;
	listGuardKey: string;
	onCancel: () => void;
	onConfirm: () => void;
}) {
	const cancelRef = useRef<HTMLButtonElement | null>(null);
	const safeLabel = formatRemoteBrowserLabel(entry.label);
	const confirmGuard = useSafeConfirmAction(onConfirm, busy, {
		cooldownMs: LIST_CHANGE_COOLDOWN_MS,
		cooldownKey: listGuardKey,
	});

	useEffect(() => {
		cancelRef.current?.focus();
	}, []);

	const otherLabel =
		otherNodes.length === 1
			? `Also remove from 1 other connected machine (${otherNodes[0]!.nodeName})`
			: `Also remove from ${otherNodes.length} other connected machines (${otherNodes.map((n) => n.nodeName).join(", ")})`;

	return (
		<div
			className="mt-2.5 rounded-sm border border-red/25 bg-red-soft px-4 py-3 text-ui"
			data-remove-client-confirm={entry.fingerprint}
			role="region"
			aria-label={`Remove ${safeLabel} from ${nodeName}?`}
		>
			<div className="flex items-start gap-2 font-medium text-red">
				<Icon name="alert" size={14} className="mt-0.5 shrink-0 text-red" />
				<span>
					Remove {safeLabel} from {nodeName}?
				</span>
			</div>
			<p className="mt-1.5 text-meta text-muted">
				Open terminals and agent views on that browser will close right away. Files and history on {nodeName} stay.
			</p>

			{!loadingOtherNodes && otherNodes.length > 0 && (
				<label className="mt-2.5 flex cursor-pointer items-center gap-2 text-meta text-ink" data-remove-also-other-nodes="">
					<input
						type="checkbox"
						checked={alsoRemoveIds}
						onChange={(event) => onToggleAlsoRemove(event.target.checked)}
						className="size-3.5 rounded-xs accent-accent"
						data-remove-also-other-checkbox=""
					/>
					<span>{otherLabel}</span>
				</label>
			)}

			<div className="mt-3 flex flex-wrap items-center gap-2">
				<Button
					ref={cancelRef}
					type="button"
					variant="outline"
					disabled={busy}
					onClick={onCancel}
					className="max-sm:h-11 max-sm:flex-1"
					data-cancel-remove-client={entry.fingerprint}
				>
					Cancel
				</Button>
				<Button
					type="button"
					variant="destructive"
					disabled={busy}
					onClick={confirmGuard.onClick}
					className="max-sm:h-11 max-sm:flex-1"
					data-confirm-remove-client={entry.fingerprint}
				>
					<Icon name="trash" size={14} />
					<span>{busy ? "Removing…" : "Remove browser"}</span>
				</Button>
			</div>
		</div>
	);
}

/**
 * Node E2E browser allowlist management UI (`clients.list`, `clients.allow`, `clients.remove`,
 * plus pair-v2 `clients.pair_create`, `clients.pair_cancel`, `clients.pair_approve`, `clients.pair_deny`).
 * Strictly gates QR invite UI on `"pair-v2"` capability; older daemons render legacy pending approval.
 */
export function NodeClientsPanel({
	nodeId,
	nodeName,
	client,
	clientRole,
	supportsPairV2,
	embedded = false,
}: NodeClientsPanelProps) {
	const api = useContext(ApiContext);
	const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
	const nodeView = useMemo(() => snapshot.nodes.find((item) => item.info.id === nodeId), [snapshot.nodes, nodeId]);
	const hasPairV2 = supportsPairV2 ?? Boolean(nodeView?.capabilities?.has("pair-v2") || client.hasCapability(nodeId, "pair-v2"));
	const livePairRequests = nodeView?.pairRequests ?? [];
	const currentFingerprint = client.identityFingerprint();

	const [allowed, setAllowed] = useState<ClientKey[]>([]);
	const [pending, setPending] = useState<PendingClient[]>([]);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [creatingInviteByNode, setCreatingInviteByNode] = useState<Record<string, boolean>>({});
	const [invitesByNode, setInvitesByNode] = useState<Record<string, ActivePairInvite>>({});
	const [monoNow, setMonoNow] = useState(() => performance.now());
	const [error, setError] = useState<string | null>(null);
	const [errorReqId, setErrorReqId] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const invite = invitesByNode[nodeId] ?? null;
	const creatingInvite = Boolean(creatingInviteByNode[nodeId]);

	const removeFailure = useSyncExternalStore(
		useCallback((listener) => subscribeRemoveFailure(client, listener), [client]),
		useCallback(() => getRemoveFailure(client), [client]),
	);

	const panelHeadingRef = useRef<HTMLHeadingElement | null>(null);
	const dismissFailureRef = useRef<HTMLButtonElement | null>(null);
	const requestDeadlinesRef = useRef(new Map<string, number | undefined>());
	const otherNodesReqIdRef = useRef(0);
	const loadInFlightRef = useRef(false);
	const loadQueuedRef = useRef(false);
	const activeNodeRef = useRef(nodeId);
	activeNodeRef.current = nodeId;

	const focusAfterMutation = useCallback((preferDismiss = false) => {
		queueMicrotask(() => {
			if (preferDismiss && dismissFailureRef.current) {
				dismissFailureRef.current.focus();
			} else {
				panelHeadingRef.current?.focus();
			}
		});
	}, []);

	const [confirmRemoveFp, setConfirmRemoveFp] = useState<string | null>(null);
	const confirmRemoveFpRef = useRef<string | null>(null);
	confirmRemoveFpRef.current = confirmRemoveFp;
	const [otherNodes, setOtherNodes] = useState<Array<{ nodeId: string; nodeName: string }>>([]);
	const [loadingOtherNodes, setLoadingOtherNodes] = useState(false);
	const [alsoRemoveOthers, setAlsoRemoveOthers] = useState(false);

	const { copied: copiedInvite, copy: copyInvite } = useCopyFeedback();

	const load = useCallback(async (opts?: { silent?: boolean }) => {
		const targetNode = nodeId;
		if (opts?.silent && loadInFlightRef.current) {
			loadQueuedRef.current = true;
			return;
		}
		loadInFlightRef.current = true;
		loadQueuedRef.current = false;
		if (!opts?.silent) {
			setLoading(true);
			setError(null);
			setErrorReqId(null);
		}
		try {
			const res = await client.listClients(targetNode);
			if (activeNodeRef.current !== targetNode) return;
			setAllowed(res.clients);
			setPending(res.pending);
			const activeConfirmFp = confirmRemoveFpRef.current;
			if (activeConfirmFp && !res.clients.some((c) => c.fingerprint === activeConfirmFp)) {
				otherNodesReqIdRef.current++;
				setConfirmRemoveFp(null);
				setOtherNodes([]);
				setLoadingOtherNodes(false);
				setAlsoRemoveOthers(false);
			}
		} catch (cause) {
			if (activeNodeRef.current !== targetNode) return;
			if (!opts?.silent) {
				setError(cause instanceof Error ? cause.message : String(cause));
				setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
			}
		} finally {
			loadInFlightRef.current = false;
			if (!opts?.silent && activeNodeRef.current === targetNode) {
				setLoading(false);
			}
			if (loadQueuedRef.current && activeNodeRef.current === targetNode) {
				loadQueuedRef.current = false;
				void load({ silent: true });
			}
		}
	}, [client, nodeId]);

	useEffect(() => {
		void load();
	}, [load]);

	// Refresh when the window/tab regains focus (essential for older daemons that do not push `clients.changed`).
	useEffect(() => {
		if (typeof window === "undefined") return;
		const onFocus = () => {
			void load({ silent: true });
		};
		const onVisibility = () => {
			if (typeof document !== "undefined" && document.visibilityState === "visible") {
				void load({ silent: true });
			}
		};
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [load]);

	// Reset transient confirm/notice state when switching nodes (invites remain strictly keyed per nodeId).
	useEffect(() => {
		otherNodesReqIdRef.current++;
		setConfirmRemoveFp(null);
		setOtherNodes([]);
		setLoadingOtherNodes(false);
		setAlsoRemoveOthers(false);
		setNotice(null);
	}, [nodeId]);

	// Watch `clients.changed` and `clients.pair_resolved` so the browser list updates live without reopening the panel,
	// and each machine's QR invite closes automatically on conflict/approved/denied/expired.
	useEffect(() => {
		return client.onEvent((eventNode, event) => {
			if (event.type === "clients.changed") {
				if (eventNode === nodeId) void load({ silent: true });
				return;
			}
			if (event.type === "clients.pair_resolved") {
				setInvitesByNode((prev) => {
					const existing = prev[eventNode];
					if (!existing || existing.pid !== event.pid) return prev;
					const next = { ...prev };
					delete next[eventNode];
					return next;
				});
				if (eventNode !== nodeId) return;
				if (event.outcome === "approved") {
					void load({ silent: true });
				} else if (event.outcome === "conflict") {
					setError("Two browsers tried to use the same invite, so it was cancelled automatically.");
				}
			}
		});
	}, [client, load, nodeId]);

	const activePairRequests = useMemo(() => {
		const map = requestDeadlinesRef.current;
		const livePids = new Set(livePairRequests.map((r) => r.pid));
		for (const pid of map.keys()) {
			if (!livePids.has(pid)) map.delete(pid);
		}
		const result: Array<{ req: LivePairRequest; expiresMono: number | undefined }> = [];
		for (const req of livePairRequests) {
			let deadline = req.expiresMono;
			if (deadline === undefined) {
				if (!map.has(req.pid)) {
					map.set(req.pid, resolvePairRequestDeadlineMono(req));
				}
				deadline = map.get(req.pid);
			} else {
				map.set(req.pid, deadline);
			}
			if (deadline === undefined || monoNow < deadline) {
				result.push({ req, expiresMono: deadline });
			}
		}
		return result;
	}, [livePairRequests, monoNow]);

	// Hide QR once the matching invite has transitioned to a live approval request.
	const inviteVisible = Boolean(
		invite && invite.expiresMono > monoNow && !activePairRequests.some(({ req }) => req.pid === invite.pid),
	);

	useEffect(() => {
		if (Object.keys(invitesByNode).length === 0 && activePairRequests.length === 0) return;
		const timer = setInterval(() => {
			const current = performance.now();
			setMonoNow(current);
			setInvitesByNode((prev) => {
				let changed = false;
				const next: Record<string, ActivePairInvite> = {};
				for (const [id, entry] of Object.entries(prev)) {
					if (entry.expiresMono <= current) changed = true;
					else next[id] = entry;
				}
				return changed ? next : prev;
			});
		}, 1_000);
		return () => clearInterval(timer);
	}, [invitesByNode, activePairRequests.length]);

	const startInvite = async () => {
		const targetNodeId = nodeId;
		setCreatingInviteByNode((prev) => ({ ...prev, [targetNodeId]: true }));
		setError(null);
		setErrorReqId(null);
		setNotice(null);
		try {
			const res = await client.createPairInvite(targetNodeId);
			const url = buildPairInviteUrl({
				nodeId: targetNodeId,
				pid: res.pid,
				secret: res.secret,
				nodeFingerprint: res.nodeFingerprint,
				...(api?.origin ? { apiOrigin: api.origin } : {}),
				...(api?.base ? { apiBase: api.base } : {}),
				mode: "confirm_on_approver",
			});
			const remMs =
				typeof res.remainingMs === "number" && Number.isFinite(res.remainingMs)
					? Math.min(Math.max(1_000, res.remainingMs), timing.pairTokenTtlMs)
					: typeof res.expiresAt === "number" && res.expiresAt > Date.now()
						? Math.min(res.expiresAt - Date.now(), timing.pairTokenTtlMs)
						: timing.pairTokenTtlMs;
			const nowMono = performance.now();
			setMonoNow(nowMono);
			setInvitesByNode((prev) => ({ ...prev, [targetNodeId]: { pid: res.pid, url, expiresMono: nowMono + remMs } }));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setCreatingInviteByNode((prev) => {
				if (!prev[targetNodeId]) return prev;
				const next = { ...prev };
				delete next[targetNodeId];
				return next;
			});
		}
	};

	const cancelInvite = async () => {
		if (!invite) return;
		const targetNodeId = nodeId;
		const pid = invite.pid;
		setBusy(true);
		setError(null);
		try {
			await client.cancelPairInvite(targetNodeId, pid);
			setInvitesByNode((prev) => {
				if (prev[targetNodeId]?.pid !== pid) return prev;
				const next = { ...prev };
				delete next[targetNodeId];
				return next;
			});
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setBusy(false);
		}
	};

	const approvePair = async (req: LivePairRequest) => {
		const targetNodeId = nodeId;
		setBusy(true);
		setError(null);
		setErrorReqId(null);
		setNotice(null);
		try {
			await client.approvePairRequest(targetNodeId, req.pid, req.checkCode);
			setInvitesByNode((prev) => {
				if (prev[targetNodeId]?.pid !== req.pid) return prev;
				const next = { ...prev };
				delete next[targetNodeId];
				return next;
			});
			await load();
			focusAfterMutation();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setBusy(false);
		}
	};

	const denyPair = async (req: LivePairRequest) => {
		const targetNodeId = nodeId;
		setBusy(true);
		setError(null);
		setErrorReqId(null);
		setNotice(null);
		try {
			await client.denyPairRequest(targetNodeId, req.pid);
			setInvitesByNode((prev) => {
				if (prev[targetNodeId]?.pid !== req.pid) return prev;
				const next = { ...prev };
				delete next[targetNodeId];
				return next;
			});
			focusAfterMutation();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setBusy(false);
		}
	};

	const allowLegacy = async (entry: PendingClient) => {
		setBusy(true);
		setError(null);
		setErrorReqId(null);
		try {
			await client.allowClient(nodeId, { fingerprint: entry.fingerprint, role: "admin", label: entry.label });
			await load();
			focusAfterMutation();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setBusy(false);
		}
	};

	const openRemoveConfirm = (entry: ClientKey) => {
		const reqId = ++otherNodesReqIdRef.current;
		const targetNodeId = nodeId;
		setConfirmRemoveFp(entry.fingerprint);
		setAlsoRemoveOthers(false);
		setOtherNodes([]);
		setLoadingOtherNodes(true);
		setNotice(null);
		void client
			.findClientOnOtherNodes(targetNodeId, entry.fingerprint)
			.then((matches) => {
				if (otherNodesReqIdRef.current !== reqId) return;
				setOtherNodes(matches);
			})
			.catch(() => {
				if (otherNodesReqIdRef.current !== reqId) return;
				setOtherNodes([]);
			})
			.finally(() => {
				if (otherNodesReqIdRef.current !== reqId) return;
				setLoadingOtherNodes(false);
			});
	};

	const confirmRemove = async (entry: ClientKey) => {
		setBusy(true);
		setError(null);
		setErrorReqId(null);
		setRemoveFailure(client, null);
		setNotice(null);
		let hadFailure = false;
		try {
			if (alsoRemoveOthers && otherNodes.length > 0) {
				const targetIds = [nodeId, ...otherNodes.map((item) => item.nodeId)];
				const outcome = await client.removeClientAcrossNodes(targetIds, entry.fingerprint);
				if (outcome.failed.length > 0) {
					hadFailure = true;
					const summary = outcome.failed.map((f) => `${f.nodeName} (${f.reason})`).join(", ");
					setRemoveFailure(
						client,
						`Removed from ${outcome.removed.length} of ${targetIds.length} machines. Could not remove from: ${summary}.`,
					);
				} else {
					setNotice(`Removed ${formatRemoteBrowserLabel(entry.label)} from ${outcome.removed.length} machines.`);
				}
			} else {
				await client.removeClient(nodeId, entry.fingerprint);
			}
			otherNodesReqIdRef.current++;
			setConfirmRemoveFp(null);
			setOtherNodes([]);
			setAlsoRemoveOthers(false);
			await load();
			focusAfterMutation(hadFailure);
		} catch (cause) {
			hadFailure = true;
			const msg = cause instanceof Error ? cause.message : String(cause);
			setRemoveFailure(client, `Could not remove ${formatRemoteBrowserLabel(entry.label)} from ${nodeName}: ${msg}`);
			focusAfterMutation(true);
		} finally {
			setBusy(false);
		}
	};

	// Unified daemons report `role: "admin"` for every allowlisted client; only N-1 daemons may report `"member"`.
	const canManage = clientRole !== "member";
	const wrapperClass = embedded ? "" : "rounded-md border border-line bg-raised p-4";

	return (
		<section className={wrapperClass} data-node-clients-panel={nodeId}>
			<div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-line">
				<div>
					<h3 ref={panelHeadingRef} tabIndex={-1} className="text-ui font-semibold text-ink outline-none">
						{hasPairV2 ? "Authorized browsers" : `Allowed Clients · ${nodeName}`}
					</h3>
					<p className="mt-0.5 text-meta text-muted">
						{hasPairV2
							? `Browsers connected end-to-end to ${nodeName}.`
							: "Approved devices connect end-to-end to this node. Approve new devices below or revoke access at any time."}
					</p>
				</div>
				<div className="flex items-center gap-2">
					{hasPairV2 ? (
						canManage &&
						(invite ? (
							<Button
								type="button"
								variant="outline"
								disabled={busy}
								onClick={() => void cancelInvite()}
								className="max-sm:h-11"
								data-cancel-invite-btn=""
							>
								Cancel invite
							</Button>
						) : (
							<Button
								type="button"
								variant="outline"
								disabled={creatingInvite || busy}
								onClick={() => void startInvite()}
								className="max-sm:h-11"
								data-add-browser-btn=""
							>
								<QrCodeIcon {...uiIcon(14)} />
								<span>{creatingInvite ? "Creating…" : "Add browser"}</span>
							</Button>
						))
					) : (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className="px-2 max-sm:h-11"
							disabled={loading}
							onClick={() => void load()}
							data-refresh-clients-btn=""
						>
							Refresh
						</Button>
					)}
				</div>
			</div>

			{!canManage && (
				<div className="mt-3">
					<Callout tone="neutral">
						This node is running an older daemon where this device cannot manage other clients. Approve devices from an admin client or
						upgrade <code className="code-chip">pika-node</code>.
					</Callout>
				</div>
			)}

			{removeFailure && (
				<div className="mt-3" data-remove-failure-banner="">
					<Callout tone="red" icon="alert">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span>{removeFailure}</span>
							<Button
								ref={dismissFailureRef}
								type="button"
								variant="outline"
								onClick={() => setRemoveFailure(client, null)}
								className="max-sm:h-11"
								data-dismiss-remove-failure=""
							>
								Dismiss
							</Button>
						</div>
					</Callout>
				</div>
			)}

			{error && (
				<div className="mt-3">
					<Callout tone="red">
						{error}
						{errorReqId && (
							<span className="ml-2 font-mono text-meta" data-clients-error-req-id={errorReqId}>
								Request ID: {errorReqId}
							</span>
						)}
					</Callout>
				</div>
			)}

			{notice && (
				<div className="mt-3">
					<Callout tone="green">{notice}</Callout>
				</div>
			)}

			{/* Active pair-v2 QR invite (shot 05) */}
			{hasPairV2 && inviteVisible && invite && (
				<div
					className="mt-4 flex flex-wrap items-start gap-5 border-b border-line pb-5"
					data-pair-invite-panel={invite.pid}
				>
					<QrCode value={invite.url} label={`QR code to connect another browser to ${nodeName}`} />
					<div className="min-w-[220px] flex-1">
						<h4 className="text-body font-semibold text-ink">Connect another browser to {nodeName}</h4>
						<p className="mt-1 text-ui text-muted">
							Scan this QR code or copy the link to open on your other device. You will confirm a 4-digit code here before it connects.
						</p>
						<div className="mt-3 flex flex-wrap items-center gap-3">
							<Button
								type="button"
								onClick={() => void copyInvite(invite.url)}
								className="max-sm:h-11"
								data-copy-invite-link=""
							>
								<Icon name={copiedInvite ? "check" : "copy"} size={14} />
								<span>{copiedInvite ? "Copied" : "Copy link"}</span>
							</Button>
							<span className="inline-flex items-center gap-1.5 text-meta text-muted tnum">
								<Icon name="clock" size={14} />
								<span>Expires in {formatMonoCountdown(invite.expiresMono, monoNow)}</span>
							</span>
						</div>
						<p className="mt-2.5 text-meta text-muted">
							Works once. If two browsers try this invite, it cancels automatically.
						</p>
					</div>
				</div>
			)}

			{/* Live 4-digit check-code approval banners (shot 08); appended in arrival order */}
			{hasPairV2 && activePairRequests.length > 0 && (
				<div className="mt-4 space-y-2.5" data-pair-requests-list="">
					{activePairRequests.map(({ req, expiresMono }) => (
						<PairApprovalBanner
							key={req.pid}
							request={req}
							nodeName={nodeName}
							expiresMono={expiresMono}
							monoNow={monoNow}
							disabled={!canManage || busy}
							listGuardKey={`${invite?.pid ?? ""}|${activePairRequests.map(({ req: r }) => r.pid).join(",")}|${pending.map((p) => p.fingerprint).join(",")}|${allowed.map((a) => a.fingerprint).join(",")}`}
							onApprove={(target) => void approvePair(target)}
							onDeny={(target) => void denyPair(target)}
						/>
					))}
				</div>
			)}

			{loading && allowed.length === 0 && pending.length === 0 ? (
				<div className="mt-3 text-meta text-muted">Loading browsers…</div>
			) : (
				<div className="mt-3 space-y-4">
					{/* Legacy pending clients: pair-v2 nodes show CLI command only (no one-click Approve without digits); N-1 nodes keep Approve */}
					{pending.length > 0 && (
						<div data-pending-clients="">
							<h4 className="mb-1.5 text-meta font-medium text-muted">Pending approval ({pending.length})</h4>
							<div className="space-y-1.5">
								{pending.map((entry) => {
									const safePendingLabel = formatRemoteBrowserLabel(entry.label);
									const listGuardKey = `${invite?.pid ?? ""}|${activePairRequests.map(({ req: r }) => r.pid).join(",")}|${pending.map((p) => p.fingerprint).join(",")}|${allowed.map((a) => a.fingerprint).join(",")}`;
									return (
										<div
											key={entry.fingerprint}
											className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-yellow/40 bg-page px-3 py-2 text-ui"
											data-pending-client={entry.fingerprint}
										>
											<div className="min-w-0">
												<div className="font-medium text-ink">{safePendingLabel}</div>
												{hasPairV2 ? (
													<div className="mt-0.5 text-meta text-muted">
														No 4-digit check code. Approve on {nodeName} with{" "}
														<code className="code-chip">pika-node clients add {entry.fingerprint.slice(0, 32)}</code>
													</div>
												) : (
													<div className="font-mono text-meta text-muted">{displayFingerprint(entry.fingerprint)}</div>
												)}
											</div>
											{!hasPairV2 && (
												<div className="flex items-center gap-2">
													<LegacyPendingApproveButton
														entry={entry}
														disabled={!canManage || busy}
														listGuardKey={listGuardKey}
														onApprove={(target) => void allowLegacy(target)}
													/>
												</div>
											)}
										</div>
									);
								})}
							</div>
						</div>
					)}

					<div data-allowed-clients="">
						{!hasPairV2 && <h4 className="mb-1.5 text-meta font-medium text-muted">Allowed ({allowed.length})</h4>}
						{allowed.length === 0 ? (
							<div className="py-2 text-meta text-muted">No authorized browsers listed.</div>
						) : (
							<div className="divide-y divide-line">
								{allowed.map((entry) => {
									const isCurrent = Boolean(currentFingerprint && entry.fingerprint === currentFingerprint);
									const confirming = confirmRemoveFp === entry.fingerprint;
									const safeEntryLabel = formatRemoteBrowserLabel(entry.label);
									const mobile = isMobileBrowserLabel(safeEntryLabel);
									const listGuardKey = `${invite?.pid ?? ""}|${activePairRequests.map(({ req: r }) => r.pid).join(",")}|${pending.map((p) => p.fingerprint).join(",")}|${allowed.map((a) => a.fingerprint).join(",")}|${confirmRemoveFp ?? ""}`;
									return (
										<div key={entry.fingerprint} className="py-3" data-allowed-client={entry.fingerprint}>
											<div className="flex flex-wrap items-center justify-between gap-2">
												<div className="min-w-0">
													<div className="flex flex-wrap items-center gap-2">
														<Icon name={mobile ? "tablet" : "laptop"} size={14} className="shrink-0 text-muted" />
														<span className="truncate text-ui font-medium text-ink">{safeEntryLabel}</span>
														{isCurrent && (
															<span className="rounded-xs bg-soft px-1.5 py-0.5 text-meta text-muted">
																This browser
															</span>
														)}
													</div>
													<div className="mt-0.5 text-meta text-muted">
														{hasPairV2 ? (
															<>
																{formatAddedAt(entry.addedAt)}
																{isCurrent ? " · Connected now" : ""}
															</>
														) : (
															<span className="font-mono">{displayFingerprint(entry.fingerprint)}</span>
														)}
													</div>
												</div>
												{canManage && !confirming && (
													<GuardedRemoveButton
														fingerprint={entry.fingerprint}
														disabled={busy}
														listGuardKey={listGuardKey}
														onOpen={() => openRemoveConfirm(entry)}
													/>
												)}
											</div>

											{canManage && confirming && (
												<RemoveClientConfirm
													entry={entry}
													nodeName={nodeName}
													otherNodes={otherNodes}
													loadingOtherNodes={loadingOtherNodes}
													alsoRemoveIds={alsoRemoveOthers}
													onToggleAlsoRemove={setAlsoRemoveOthers}
													busy={busy}
													listGuardKey={listGuardKey}
													onCancel={() => {
														setConfirmRemoveFp(null);
														setOtherNodes([]);
														setAlsoRemoveOthers(false);
													}}
													onConfirm={() => void confirmRemove(entry)}
												/>
											)}
										</div>
									);
								})}
							</div>
						)}
					</div>
				</div>
			)}
		</section>
	);
}
