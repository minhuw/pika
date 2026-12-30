import { toBase64Url } from "@pika/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ApiError, apiErrorCode, useApi } from "../../lib/api";
import { useCopyFeedback } from "../../lib/clipboard";
import { getDesktopBridge, useDesktop } from "../../lib/desktop";
import { DEVICE_NAME_RULE, isValidDeviceName } from "../../lib/devices";
import { formatDateTime, formatRelative } from "../../lib/format";
import { indexedDbName, readStorageBase } from "../../lib/storage";
import { hasDocumentsFeature, useHealth } from "../../lib/relay";
import type { NodeSummary } from "../../lib/types";
import { AddNodeModal } from "../../nodes/AddNodeModal";
import { CloneCheckoutDialog } from "../../nodes/CloneCheckoutDialog";
import {
	buildQuickRoots,
	extractLocalNodeIdentity,
	type LocalDesktopNodeIdentity,
	makeNativeDirectoryPicker,
	makeNodeListFolders,
} from "../../nodes/chrome/folderPickerWiring";
import { type NodeView, nodeHasCapability } from "../../nodes/client";
import { clientIdentity, IndexedDbKeyStore } from "../../nodes/identity";
import { ModelsPanel } from "../../nodes/ModelsPanel";
import { NodeClientsPanel } from "../../nodes/NodeClientsPanel";
import { NodeDiagnosticsModal } from "../../nodes/NodeDiagnosticsModal";
import { useOptionalWorkspaceRuntime } from "../../nodes/runtime";
import { DismissibleNotice, errorMessage, SettingRow, SettingsDisclosure } from "../../nodes/workspace/settingsPrimitives";
import { NeedsUpgradeBanner } from "../../nodes/workspace/AgentCollaboration";
import { hasCloudCapability, needsCloudUpgrade } from "../../nodes/workspace/cloudCollaboration";
import { NodeCloudControlPanel } from "./NodeCloudControlPanel";
import { NodeLspSettingsPanel } from "./NodeLspSettingsPanel";
import { NodeSandboxSettingsPanel } from "./NodeSandboxSettingsPanel";
import { NodeUpgradeControl } from "./NodeUpgradeControl";
import type { SettingsWorkspaceContext } from "./SettingsSections";
import { Icon } from "../icons";
import { Callout, cx, EmptyState, ErrorState, Pill, SkeletonLines, Switch } from "../ui";
import { Button } from "../ui-shadcn/button";
import { Input } from "../ui-shadcn/input";

export const NODES_QUERY_KEY = ["nodes"] as const;
const EMPTY_SNAP = { status: "loading" as const, nodes: [] as NodeView[] };
const noop = () => () => {};

function formatChannelLabel(linkKind: string | undefined, online: boolean | undefined, onlineFallback: string): string {
	if (linkKind === "ready") return "E2E ready";
	if (linkKind) return linkKind.replace(/_/g, " ");
	return online ? onlineFallback : "Offline";
}

function webHubNodesUrl(origin: string | undefined, basePath: string | undefined): string | undefined {
	const cleanOrigin = origin?.trim().replace(/\/+$/, "");
	if (!cleanOrigin || !/^https?:\/\//i.test(cleanOrigin)) return undefined;
	const cleanBase = basePath && basePath !== "/" ? `/${basePath.replace(/^\/+|\/+$/g, "")}` : "";
	return `${cleanOrigin}${cleanBase}/settings/nodes`;
}

function nodeViewToSummary(view: NodeView): NodeSummary {
	return {
		id: view.info.id,
		name: view.info.name,
		online: view.info.online,
		readAccess: false,
		...(view.info.publicKey ? { publicKey: view.info.publicKey } : {}),
		...(view.info.host ? { host: view.info.host, lastHost: view.info.host } : {}),
		...(view.info.connectedAt !== undefined ? { connectedAt: view.info.connectedAt } : {}),
		...(view.info.lastSeenAt !== undefined ? { lastSeenAt: view.info.lastSeenAt } : {}),
	};
}

function formatLastSeen(value: string | number | null | undefined): { relative: string; full?: string } {
	if (!value) return { relative: "never" };
	const iso = typeof value === "number" ? new Date(value).toISOString() : value;
	return { relative: formatRelative(iso), full: formatDateTime(iso) };
}

export interface NodesSettingsSectionProps {
	workspace?: SettingsWorkspaceContext;
	selectedNodeId?: string | null;
	onSelectNodeId?: (nodeId: string | null) => void;
	onFeedback?: (message: string) => void;
	lingerStatus?: string;
	adminIdentity?: { spki: string; spkiBytes: Uint8Array; fingerprint: string };
}

export function NodesSettingsSection({
	workspace,
	selectedNodeId: controlledNodeId,
	onSelectNodeId,
	onFeedback,
	lingerStatus: lingerProp,
	adminIdentity: identityProp,
}: NodesSettingsSectionProps = {}) {
	const api = useApi();
	const desktop = useDesktop();
	const queryClient = useQueryClient();
	const runtime = useOptionalWorkspaceRuntime();
	const desktopBridge = desktop.bridge ?? getDesktopBridge();

	const client = workspace?.client ?? runtime?.client ?? null;
	const ensureClient = runtime?.ensureClient;
	useEffect(() => {
		if (!workspace?.client && ensureClient && !runtime?.client) ensureClient();
	}, [ensureClient, runtime?.client, workspace?.client]);

	const snapshot = useSyncExternalStore(client?.subscribe ?? noop, client?.getSnapshot ?? (() => EMPTY_SNAP));
	const liveViews = workspace?.nodes ?? snapshot.nodes;

	const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
	const selectedNodeId = controlledNodeId !== undefined ? controlledNodeId : internalSelectedId;
	const setSelectedNodeId = (next: string | null) => (onSelectNodeId ? onSelectNodeId(next) : setInternalSelectedId(next));

	const [addNodeOpen, setAddNodeOpen] = useState(false);
	const [diagnosticsNode, setDiagnosticsNode] = useState<NodeSummary | null>(null);
	const [cloneNode, setCloneNode] = useState<NodeSummary | null>(null);
	const [renaming, setRenaming] = useState(false);
	const [renameDraft, setRenameDraft] = useState("");
	const [renameError, setRenameError] = useState<string | null>(null);
	const [renameBusy, setRenameBusy] = useState(false);
	const [savingAccess, setSavingAccess] = useState<Readonly<Record<string, boolean>>>({});
	const [savingDocuments, setSavingDocuments] = useState<Readonly<Record<string, boolean>>>({});
	const documentsEnabled = hasDocumentsFeature(useHealth().data);
	const [providersOpen, setProvidersOpen] = useState(false);
	const [lspOpen, setLspOpen] = useState(false);
	const [sandboxOpen, setSandboxOpen] = useState(false);
	const [cloudOpen, setCloudOpen] = useState(false);
	const [confirmRevoke, setConfirmRevoke] = useState(false);
	const [revoking, setRevoking] = useState(false);
	const [notice, setNotice] = useState<{ tone: "green" | "red"; text: string } | null>(null);
	const [detectedLinger, setDetectedLinger] = useState<string | undefined>(undefined);
	const [localNodeIdentity, setLocalNodeIdentity] = useState<LocalDesktopNodeIdentity | undefined>(undefined);
	const [localIdentity, setLocalIdentity] = useState<{ spki: string; spkiBytes: Uint8Array; fingerprint: string } | undefined>(undefined);
	const { copied: copiedId, copy: copyId } = useCopyFeedback();

	const nodesQuery = useQuery({
		queryKey: NODES_QUERY_KEY,
		queryFn: async (): Promise<{ items: NodeSummary[]; restricted: boolean }> => {
			try {
				return { items: (await api.listNodes()).items, restricted: false };
			} catch (cause) {
				if (cause instanceof ApiError && cause.status === 403) return { items: [], restricted: true };
				throw cause;
			}
		},
		retry: false,
	});

	useEffect(() => {
		const localNode = desktopBridge?.localNode;
		if (!localNode) {
			setLocalNodeIdentity(undefined);
			return;
		}
		let cancelled = false;
		void localNode
			.getStatus()
			.then((status) => {
				if (!cancelled) {
					setDetectedLinger(status.lingerStatus);
					setLocalNodeIdentity(extractLocalNodeIdentity(status));
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [desktopBridge]);

	useEffect(() => {
		if (!addNodeOpen || identityProp || client?.identitySpkiBytes()) return;
		let cancelled = false;
		void clientIdentity(new IndexedDbKeyStore(indexedDbName(desktop.config?.basePath ?? readStorageBase())))
			.then((id) => {
				if (!cancelled) setLocalIdentity({ spki: toBase64Url(id.spki), spkiBytes: id.spki, fingerprint: id.fingerprint });
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [addNodeOpen, identityProp, client, desktop.config?.basePath]);

	useEffect(() => {
		setRenaming(false);
		setRenameError(null);
		setConfirmRevoke(false);
		setProvidersOpen(false);
		setLspOpen(false);
		setCloudOpen(false);
	}, [selectedNodeId]);

	const liveById = useMemo(() => new Map(liveViews.map((v) => [v.info.id, v])), [liveViews]);
	const restricted = nodesQuery.data?.restricted === true;
	const fallbackItems = useMemo(() => liveViews.map(nodeViewToSummary), [liveViews]);
	const items = restricted ? fallbackItems : (nodesQuery.data?.items ?? []);
	const manageInBrowserUrl = webHubNodesUrl(desktop.config?.origin || api.origin, desktop.config?.basePath ?? api.base);

	const effectiveLinger = (lingerProp ?? detectedLinger ?? "").toLowerCase();
	const showLingerBanner = effectiveLinger === "no" || effectiveLinger === "disabled" || effectiveLinger.includes("linger=no");

	const activeNode = selectedNodeId ? (items.find((item) => item.id === selectedNodeId) ?? null) : null;
	const activeLive = activeNode ? liveById.get(activeNode.id) : undefined;
	const activeConnected = Boolean(activeNode && client?.channel(activeNode.id));
	const activeCloudSource = activeNode ? { ...(activeLive ? { view: activeLive } : {}), summary: activeNode } : undefined;
	const activeNeedsCloudUpgrade = needsCloudUpgrade(activeCloudSource);
	const activeCloudCapable = hasCloudCapability(activeCloudSource);
	const activeNodeVersion = activeLive?.link.kind === "ready" ? activeLive.link.welcome.version : activeLive?.info.version;

	const notify = (tone: "green" | "red", text: string, persistent = false) => {
		if (tone === "green" && onFeedback && !persistent) {
			setNotice(null);
			onFeedback(text);
		} else {
			setNotice({ tone, text });
		}
	};

	const setReadAccess = async (node: NodeSummary, readAccess: boolean) => {
		setSavingAccess((prev) => ({ ...prev, [node.id]: readAccess }));
		try {
			const result = await api.patchNode(node.id, { readAccess });
			queryClient.setQueryData<{ items: NodeSummary[]; restricted: boolean }>(NODES_QUERY_KEY, (prev) =>
				prev ? { ...prev, items: prev.items.map((i) => (i.id === node.id ? { ...i, readAccess: result.readAccess } : i)) } : prev,
			);
			notify("green", result.readAccess ? `Agents on ${node.name} can now read trajectories.` : `Agents on ${node.name} can no longer read trajectories.`);
		} catch (cause) {
			notify("red", `Could not update read access for ${node.name}: ${errorMessage(cause)}`);
			if (cause instanceof ApiError && cause.status === 404) void queryClient.invalidateQueries({ queryKey: NODES_QUERY_KEY });
		} finally {
			setSavingAccess(({ [node.id]: _done, ...rest }) => rest);
		}
	};

	const setDocumentAccess = async (node: NodeSummary, documentAccess: boolean) => {
		setSavingDocuments((prev) => ({ ...prev, [node.id]: documentAccess }));
		try {
			const allowed = (await api.patchNode(node.id, { documentAccess })).documentAccess === true;
			queryClient.setQueryData<{ items: NodeSummary[]; restricted: boolean }>(NODES_QUERY_KEY, (prev) =>
				prev ? { ...prev, items: prev.items.map((i) => (i.id === node.id ? { ...i, documentAccess: allowed } : i)) } : prev,
			);
			notify("green", allowed ? `Agents on ${node.name} can now use documents.` : `Agents on ${node.name} can no longer use documents.`);
		} catch (cause) {
			notify("red", `Could not update document access for ${node.name}: ${errorMessage(cause)}`);
			if (cause instanceof ApiError && cause.status === 404) void queryClient.invalidateQueries({ queryKey: NODES_QUERY_KEY });
		} finally {
			setSavingDocuments(({ [node.id]: _done, ...rest }) => rest);
		}
	};

	const saveRename = async (node: NodeSummary) => {
		if (!isValidDeviceName(renameDraft) || renameBusy) return;
		setRenameBusy(true);
		setRenameError(null);
		try {
			const result = await api.patchNode(node.id, { name: renameDraft.trim() });
			client?.renamePinnedNode(node.id, result.name);
			setRenaming(false);
			notify("green", `Renamed ${node.name} to ${result.name}.`);
			void queryClient.invalidateQueries();
		} catch (cause) {
			const code = apiErrorCode(cause);
			if (code === "invalid_name") setRenameError(`Server refused this name. ${DEVICE_NAME_RULE}`);
			else if (cause instanceof ApiError && cause.status === 404) setRenameError("This node no longer exists.");
			else setRenameError(errorMessage(cause));
		} finally {
			setRenameBusy(false);
		}
	};

	const revokeNode = async (node: NodeSummary) => {
		setRevoking(true);
		try {
			await api.deleteNode(node.id);
			setSelectedNodeId(null);
			setConfirmRevoke(false);
			notify("green", `Revoked ${node.name}.`);
		} catch (cause) {
			notify("red", `Could not revoke ${node.name}: ${errorMessage(cause)}`);
		} finally {
			setRevoking(false);
			void queryClient.invalidateQueries({ queryKey: NODES_QUERY_KEY });
		}
	};

	const cloneNodeView = cloneNode ? liveById.get(cloneNode.id) : undefined;
	const cloneNodeHome = cloneNodeView?.link.kind === "ready" ? cloneNodeView.link.welcome.home : "/";
	const cloneListFolders = cloneNode ? makeNodeListFolders(client?.files(cloneNode.id)) : undefined;
	const cloneQuickRoots = cloneNode ? buildQuickRoots(cloneNodeView?.checkouts, cloneNodeHome) : undefined;
	const clonePickNative = cloneNode
		? makeNativeDirectoryPicker(cloneNodeView, localNodeIdentity, desktopBridge, { title: `Choose folder on ${cloneNode.name}`, buttonLabel: "Select Folder" })
		: undefined;

	const resolvedAdminSpki = identityProp?.spki ?? client?.identitySpki() ?? localIdentity?.spki;
	const resolvedAdminSpkiBytes = identityProp?.spkiBytes ?? client?.identitySpkiBytes() ?? localIdentity?.spkiBytes;
	const serverUrl = api.origin || (typeof window !== "undefined" ? window.location.origin : "https://pika.local");

	const dialogs = (
		<>
			{addNodeOpen && (
				<AddNodeModal
					{...(resolvedAdminSpki ? { adminSpki: resolvedAdminSpki } : {})}
					{...(resolvedAdminSpkiBytes ? { adminSpkiBytes: resolvedAdminSpkiBytes } : {})}
					serverUrl={serverUrl}
					onClose={() => setAddNodeOpen(false)}
				/>
			)}
			{diagnosticsNode && client && (
				<NodeDiagnosticsModal nodeId={diagnosticsNode.id} nodeName={diagnosticsNode.name} client={client} clientRole={client.clientRole(diagnosticsNode.id)} onClose={() => setDiagnosticsNode(null)} />
			)}
			{cloneNode && client && (
				<CloneCheckoutDialog
					key={cloneNode.id}
					nodeName={cloneNode.name}
					home={cloneNodeHome}
					{...(cloneListFolders ? { listFolders: cloneListFolders } : {})}
					{...(cloneQuickRoots ? { quickRoots: cloneQuickRoots } : {})}
					{...(clonePickNative ? { onPickNative: clonePickNative } : {})}
					onClone={async (params) => {
						await client.cloneCheckout(cloneNode.id, params);
						setCloneNode(null);
						notify("green", `Cloned repository onto ${cloneNode.name}.`);
					}}
					onCreate={async (params) => {
						await client.createCheckout(cloneNode.id, params);
						setCloneNode(null);
						notify("green", `Created checkout on ${cloneNode.name}.`);
					}}
					onCancel={() => setCloneNode(null)}
				/>
			)}
		</>
	);

	if (activeNode) {
		const channelLabel = formatChannelLabel(activeLive?.link.kind, activeNode.online, "Connected");
		const documentsChecked = savingDocuments[activeNode.id] ?? activeNode.documentAccess === true;
		const readChecked = savingAccess[activeNode.id] ?? activeNode.readAccess === true;
		const nodeFingerprint = activeLive?.link.kind === "ready" ? activeLive.link.nodeFingerprint : undefined;
		const lastSeen = formatLastSeen(activeNode.lastSeenAt);

		return (
			<section data-nodes-fleet-section="" data-node-detail={activeNode.id}>
				<div className="border-b border-line pb-4">
					<nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-meta text-muted">
						<button type="button" onClick={() => setSelectedNodeId(null)} data-node-detail-back="" className="hover:text-ink hover:underline underline-offset-2 max-sm:inline-flex max-sm:h-11 max-sm:items-center">
							Nodes
						</button>
						<Icon name="chevronRight" size={14} className="text-subtle" />
						<span className="font-medium text-ink">{activeNode.name}</span>
					</nav>

					<div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
						<div className="flex min-w-0 items-center gap-2">
							<span className={cx("size-2 shrink-0 rounded-full", activeNode.online ? "bg-green" : "bg-subtle/45")} />
							{renaming ? (
								<form
									className="flex flex-wrap items-center gap-1.5"
									onSubmit={(e) => {
										e.preventDefault();
										void saveRename(activeNode);
									}}
									data-rename-node-form=""
								>
									<Input
										value={renameDraft}
										onChange={(e) => {
											setRenameDraft(e.target.value);
											setRenameError(null);
										}}
										aria-label="Node name"
										spellCheck={false}
										autoComplete="off"
										className="w-[200px] font-sans font-medium"
										data-rename-node-input=""
									/>
									<Button type="submit" disabled={!isValidDeviceName(renameDraft) || renameBusy} data-rename-node-save="">
										{renameBusy ? "Saving…" : "Save"}
									</Button>
									<button
										type="button"
										onClick={() => {
											setRenaming(false);
											setRenameError(null);
										}}
										title="Cancel rename"
										aria-label="Cancel rename"
										className="inline-flex size-6 items-center justify-center rounded-xs text-muted hover:bg-hover hover:text-ink"
									>
										<Icon name="close" size={14} />
									</button>
								</form>
							) : (
								<>
									<h2 className="truncate text-heading font-semibold text-ink">{activeNode.name}</h2>
									{!restricted && (
										<button
											type="button"
											onClick={() => {
												setRenameDraft(activeNode.name);
												setRenameError(null);
												setRenaming(true);
											}}
											title={`Rename ${activeNode.name}`}
											aria-label={`Rename ${activeNode.name}`}
											data-rename-node-btn={activeNode.id}
											className="inline-flex size-6 items-center justify-center rounded-xs text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
										>
											<Icon name="pencil" size={14} />
										</button>
									)}
								</>
							)}
						</div>
						<Pill tone={activeNode.online ? "green" : "neutral"}>{channelLabel}</Pill>
					</div>

					{renaming && !isValidDeviceName(renameDraft) && <p className="mt-1.5 text-meta text-red">{DEVICE_NAME_RULE}</p>}
					{renameError && (
						<p role="alert" className="mt-1.5 text-meta text-red">
							{renameError}
						</p>
					)}

					<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-muted">
						{(activeNode.host || activeNode.lastHost) && <span className="font-mono">{activeNode.host || activeNode.lastHost}</span>}
						{activeLive?.info.version && <span className="font-mono">{activeLive.info.version}</span>}
						<span className="inline-flex items-center gap-1 font-mono" data-node-id={activeNode.id}>
							<span>{activeNode.id}</span>
							<button
								type="button"
								onClick={() => void copyId(activeNode.id)}
								title={copiedId ? "Copied" : "Copy node ID"}
								aria-label={`Copy ID of ${activeNode.name}`}
								data-copy-node-id=""
								className="inline-flex size-5 items-center justify-center rounded-xs text-subtle hover:bg-hover hover:text-ink"
							>
								<Icon name={copiedId ? "check" : "copy"} size={14} />
							</button>
						</span>
						<span className="inline-flex items-center gap-1 tnum" title={lastSeen.full}>
							<Icon name="clock" size={14} />
							<span>{lastSeen.relative}</span>
						</span>
						{nodeFingerprint && (
							<span className="font-mono text-meta text-subtle" title={`Node key fingerprint: ${nodeFingerprint}`}>
								{nodeFingerprint.slice(0, 14)}…
							</span>
						)}
					</div>
				</div>

				{notice && <DismissibleNotice tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} className="mt-4" />}

				<div className="mt-6 space-y-8">
					<div>
						<h3 className="text-ui font-semibold text-ink">Permissions &amp; routing</h3>
						<div className="mt-3 border-t border-line">
							{!restricted && (
								<SettingRow
									title="Agents can read trajectories"
									description="Off by default. Allows agents on this node to search and read prior sessions (credentials scrubbed)."
									right={
										<div data-read-access={readChecked ? "on" : "off"}>
											<Switch
												checked={readChecked}
												disabled={savingAccess[activeNode.id] !== undefined}
												aria-label={`Agents can read on ${activeNode.name}`}
												onCheckedChange={(next) => void setReadAccess(activeNode, next)}
											/>
										</div>
									}
								/>
							)}
							{!restricted && documentsEnabled && activeNode.documentAccess !== undefined && (
								<SettingRow
									title="Agents can use documents"
									description="Off by default. Allows agents on this node to read, create, and edit all your documents and to answer comments."
									right={
										<div data-document-access={documentsChecked ? "on" : "off"}>
											<Switch
												checked={documentsChecked}
												disabled={savingDocuments[activeNode.id] !== undefined}
												aria-label={`Agents can use documents on ${activeNode.name}`}
												onCheckedChange={(next) => void setDocumentAccess(activeNode, next)}
											/>
										</div>
									}
								/>
							)}
						</div>
					</div>

					<div data-node-clients-container="">
						{activeConnected && client ? (
							<NodeClientsPanel
								nodeId={activeNode.id}
								nodeName={activeNode.name}
								client={client}
								clientRole={client.clientRole(activeNode.id)}
								supportsPairV2={Boolean(activeLive && nodeHasCapability(activeLive, "pair-v2"))}
								embedded
							/>
						) : (
							<div>
								<h3 className="text-ui font-semibold text-ink">Authorized browsers</h3>
								<p className="mt-1 text-meta text-muted">
									Connect this node over an active E2E channel in Workspace to manage authorized browsers or add another browser.
								</p>
							</div>
						)}
					</div>

					<div>
						<h3 className="text-ui font-semibold text-ink">Management</h3>
						<div className="mt-3 border-t border-line">
							<div className="border-b border-line py-2.5">
								<SettingsDisclosure
									open={providersOpen}
									onToggle={() => setProvidersOpen((o) => !o)}
									title="Direct model providers"
									badge={<span className="text-meta text-muted">Local OAuth / API keys</span>}
									buttonAttrs={{ "data-toggle-node-providers": "" }}
									panelAttrs={{ "data-node-providers-container": "" }}
								>
									{activeConnected && client ? (
										<ModelsPanel
											key={activeNode.id}
											nodeId={activeNode.id}
											nodeName={activeNode.name}
											client={client}
											embedded
											onChanged={workspace?.onRefreshAllModels}
											onFeedback={onFeedback}
										/>
									) : (
										<p className="py-1 text-meta text-muted">
											Connect this node over an active E2E channel to manage direct per-node provider logins.
										</p>
									)}
								</SettingsDisclosure>
							</div>

							<div className="border-b border-line py-2.5">
								<SettingsDisclosure
									open={lspOpen}
									onToggle={() => setLspOpen((o) => !o)}
									title="Language servers (LSP)"
									badge={
										<span className="text-meta text-muted">
											{activeConnected && activeLive && !nodeHasCapability(activeLive, "lsp")
												? "Upgrade required"
												: "Code intelligence"}
										</span>
									}
									buttonAttrs={{ "data-toggle-node-lsp": "" }}
									panelAttrs={{ "data-node-lsp-container": "" }}
								>
									{activeConnected && client && activeLive ? (
										nodeHasCapability(activeLive, "lsp") ? (
											<NodeLspSettingsPanel
												key={activeNode.id}
												nodeId={activeNode.id}
												nodeName={activeNode.name}
												client={client}
												{...(client.clientRole(activeNode.id) ? { clientRole: client.clientRole(activeNode.id) } : {})}
												{...(onFeedback ? { onFeedback } : {})}
											/>
										) : (
											<p className="py-1 text-meta text-muted" data-node-lsp-upgrade-hint="">
												Upgrade pika-node to enable LSP language intelligence.
											</p>
										)
									) : (
										<p className="py-1 text-meta text-muted">
											Connect this node over an active E2E channel to manage language servers.
										</p>
									)}
								</SettingsDisclosure>
							</div>

							<div className="border-b border-line py-2.5">
								<SettingsDisclosure
									open={sandboxOpen}
									onToggle={() => setSandboxOpen((o) => !o)}
									title="Command sandbox"
									badge={
										<span className="text-meta text-muted">
											{activeConnected && activeLive && !nodeHasCapability(activeLive, "sandbox")
												? "Upgrade required"
												: "OS-level isolation"}
										</span>
									}
									buttonAttrs={{ "data-toggle-node-sandbox": "" }}
									panelAttrs={{ "data-node-sandbox-container": "" }}
								>
									{activeConnected && client && activeLive ? (
										nodeHasCapability(activeLive, "sandbox") ? (
											<NodeSandboxSettingsPanel
												key={activeNode.id}
												nodeId={activeNode.id}
												nodeName={activeNode.name}
												client={client}
												{...(client.clientRole(activeNode.id) ? { clientRole: client.clientRole(activeNode.id) } : {})}
												{...(onFeedback ? { onFeedback } : {})}
											/>
										) : (
											<p className="py-1 text-meta text-muted" data-node-sandbox-upgrade-hint="">
												Upgrade pika-node to enable the command sandbox.
											</p>
										)
									) : (
										<p className="py-1 text-meta text-muted">Connect this node over an active E2E channel to manage the command sandbox.</p>
									)}
								</SettingsDisclosure>
							</div>

							<NeedsUpgradeBanner
								nodeName={activeNode.name}
								{...(activeNodeVersion ? { version: activeNodeVersion } : {})}
								needsUpgrade={activeNeedsCloudUpgrade}
								className="my-3"
							/>

							<div className="border-b border-line py-2.5">
								<SettingsDisclosure
									open={cloudOpen}
									onToggle={() => setCloudOpen((o) => !o)}
									title="Cloud Bot control"
									badge={
										<span className="text-meta text-muted">
											{activeNeedsCloudUpgrade ? "Needs upgrade" : "Ceiling for Cloud Bots"}
										</span>
									}
									buttonAttrs={{ "data-toggle-node-cloud-control": "" }}
									panelAttrs={{ "data-node-cloud-control-container": "" }}
								>
									{activeConnected && client && activeLive ? (
										<NodeCloudControlPanel
											key={activeNode.id}
											nodeId={activeNode.id}
											nodeName={activeNode.name}
											client={client}
											cloudCapable={activeCloudCapable}
											{...(client.clientRole(activeNode.id) ? { clientRole: client.clientRole(activeNode.id) } : {})}
											{...(onFeedback ? { onFeedback } : {})}
										/>
									) : (
										<p className="py-1 text-meta text-muted">Connect this node over an active E2E channel to manage Cloud Bot control.</p>
									)}
								</SettingsDisclosure>
							</div>

							{activeConnected && client && (
								<NodeUpgradeControl
									key={activeNode.id}
									nodeId={activeNode.id}
									nodeName={activeNode.name}
									{...(activeLive?.info.version ? { currentVersion: activeLive.info.version } : {})}
									client={client}
									{...(onFeedback ? { onFeedback } : {})}
								/>
							)}

							{activeConnected && (
								<SettingRow
									stackOnMobile
									title="Tools"
									description="Channel diagnostics or clone a repository onto this node."
									right={
										<div className="flex shrink-0 flex-wrap items-center gap-1.5">
											<Button type="button" variant="outline" onClick={() => setDiagnosticsNode(activeNode)} data-diagnostics-node={activeNode.id}>
												<Icon name="pulse" size={14} />
												<span>Diagnostics</span>
											</Button>
											<Button type="button" variant="outline" onClick={() => setCloneNode(activeNode)} data-clone-node={activeNode.id}>
												<Icon name="branch" size={14} />
												<span>Clone</span>
											</Button>
										</div>
									}
								/>
							)}
						</div>
					</div>

					{!restricted && (
						<div>
							<h3 className="text-ui font-semibold text-red">Danger zone</h3>
							<div className="mt-3 border-t border-line">
								<SettingRow
									title="Revoke node"
									description={
										<>
											Immediately invalidates its <code className="code-chip">pkn_</code> credential and closes active connections. Uploaded sessions remain intact.
										</>
									}
									right={
										!confirmRevoke && (
											<Button
												type="button"
												variant="ghost"
												onClick={() => setConfirmRevoke(true)}
												aria-label={`Revoke ${activeNode.name}`}
												data-revoke-node-btn={activeNode.id}
												className="text-red hover:bg-red-soft hover:text-red"
											>
												<Icon name="trash" size={14} />
												<span>Revoke</span>
											</Button>
										)
									}
								>
									{confirmRevoke && (
										<div className="mt-3" data-revoke-node-confirm="">
											<Callout tone="red" title={`Revoke ${activeNode.name}?`}>
												<p className="text-meta text-muted">
													Node ID <code className="code-chip">{activeNode.id}</code> will lose access immediately.
												</p>
												<div className="mt-2.5 flex items-center gap-1.5">
													<Button type="button" variant="destructive" disabled={revoking} onClick={() => void revokeNode(activeNode)} data-confirm-revoke-node="">
														{revoking ? "Revoking…" : "Revoke node"}
													</Button>
													<Button type="button" variant="outline" disabled={revoking} onClick={() => setConfirmRevoke(false)}>
														Cancel
													</Button>
												</div>
											</Callout>
										</div>
									)}
								</SettingRow>
							</div>
						</div>
					)}
				</div>
				{dialogs}
			</section>
		);
	}

	const onlineCount = items.filter((n) => n.online).length;

	return (
		<section aria-labelledby="nodes-fleet-title" data-nodes-fleet-section="">
			{showLingerBanner && (
				<div className="mb-4" data-linger-banner="">
					<Callout tone="yellow" title="Linux user linger is disabled (Linger=no)">
						<p className="text-meta">
							Systemd user services stop when you log out unless linger is enabled. Run{" "}
							<code className="code-chip">loginctl enable-linger $USER</code> so <code className="code-chip">pika-node</code> stays online in the background.
						</p>
					</Callout>
				</div>
			)}

			{notice && <DismissibleNotice tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} className="mb-4" />}

			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 id="nodes-fleet-title" className="text-ui font-semibold text-ink">
						Paired fleet
					</h2>
					<p className="mt-0.5 text-meta text-muted tnum">
						{items.length > 0
							? `${onlineCount} of ${items.length} ${items.length === 1 ? "node" : "nodes"} online · click a node to manage permissions, clients, or tools.`
							: "Machines paired to your Pika account automatically pull synced Magpie settings on connect."}
					</p>
				</div>
				{restricted && desktopBridge && manageInBrowserUrl ? (
					<Button type="button" variant="outline" onClick={() => void desktopBridge.openExternal(manageInBrowserUrl)} data-settings-manage-nodes-web="">
						<span>Manage in Browser</span>
						<Icon name="external" size={14} />
					</Button>
				) : !restricted ? (
					<Button type="button" onClick={() => (workspace?.onAddNode ? workspace.onAddNode() : setAddNodeOpen(true))} className="max-sm:h-11" data-settings-add-node="" data-add-node-btn="">
						<Icon name="plus" size={14} />
						<span>Add Node</span>
					</Button>
				) : null}
			</div>

			{restricted && (
				<div className="mt-3" data-nodes-fleet-token-notice="">
					<Callout tone="neutral">
						<p className="text-meta text-muted">
							This server version requires interactive browser sign-in to add, rename, or revoke machines. Live fleet presence is shown below; manage nodes
							{desktopBridge && manageInBrowserUrl ? (
								<>
									{" "}
									on the{" "}
									<button
										type="button"
										onClick={() => void desktopBridge.openExternal(manageInBrowserUrl)}
										className="font-medium text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink"
									>
										web hub ↗
									</button>
									.
								</>
							) : (
								" in your browser."
							)}
						</p>
					</Callout>
				</div>
			)}

			{nodesQuery.isPending ? (
				<div className="mt-4">
					<SkeletonLines lines={3} />
				</div>
			) : nodesQuery.isError ? (
				<div className="mt-4">
					<ErrorState error={nodesQuery.error} onRetry={() => void nodesQuery.refetch()} />
				</div>
			) : items.length === 0 ? (
				<EmptyState title="No nodes paired yet">
					Click <strong className="text-ink">Add Node</strong> to generate a one-time join ticket and enroll a Mac or Linux machine with{" "}
					<code className="code-chip">pika-node join</code>.
				</EmptyState>
			) : (
				<ul className="mt-3 border-t border-line" data-node-list="">
					{items.map((node) => {
						const live = liveById.get(node.id);
						const lastSeen = formatLastSeen(node.lastSeenAt);
						return (
							<li key={node.id} data-settings-node-row={node.id} data-node={node.id} className="border-b border-line">
								<button
									type="button"
									onClick={() => setSelectedNodeId(node.id)}
									data-open-node={node.id}
									className="flex w-full items-center justify-between gap-3 px-1.5 py-2.5 text-left transition-colors duration-[120ms] hover:bg-hover"
								>
									<div className="flex min-w-0 flex-1 items-center gap-2.5">
										<span className={cx("size-1.5 shrink-0 rounded-full", node.online ? "bg-green" : "bg-subtle/45")} title={node.online ? "Online" : "Offline"} />
										<div className="min-w-0 flex-1">
											<div className="flex items-center gap-1.5">
												<span className="truncate text-ui font-medium text-ink">{node.name}</span>
												{node.readAccess && (
													<span className="inline-flex items-center text-subtle" title="Agents can read trajectories">
														<Icon name="eye" size={14} />
													</span>
												)}
											</div>
											<div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-meta text-subtle tnum">
												{(node.host || node.lastHost) && <span className="truncate font-mono">{node.host || node.lastHost}</span>}
												{live?.info.version && <span className="font-mono">{live.info.version}</span>}
												<span className="inline-flex items-center gap-1" title={lastSeen.full ? `Last seen ${lastSeen.full}` : undefined}>
													<Icon name="clock" size={14} />
													<span>{lastSeen.relative}</span>
												</span>
											</div>
										</div>
									</div>
									<div className="flex shrink-0 items-center gap-2">
										<Pill tone={node.online ? "green" : "neutral"}>{formatChannelLabel(live?.link.kind, node.online, "Online")}</Pill>
										<Icon name="chevronRight" size={14} className="text-subtle" />
									</div>
								</button>
							</li>
						);
					})}
				</ul>
			)}
			{dialogs}
		</section>
	);
}
