import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { ME_KEY, SIGNED_OUT, useMe } from "../components/AuthGate";
import { Icon } from "../components/icons";
import { useSigningOut } from "../components/Layout";
import { BUTTON, Callout, ConfirmDialog, cx, Dialog, EmptyState, ErrorState, Page, PageTitle, Pill, SkeletonLines, Switch } from "../components/ui";
import { ApiError, apiErrorCode, authModeOf, useApi } from "../lib/api";
import { useCopyFeedback } from "../lib/clipboard";
import { getDesktopBridge, useDesktop } from "../lib/desktop";
import { DEVICE_NAME_RULE, isValidDeviceName, shortUserAgent } from "../lib/devices";
import { formatDateTime, formatRelative } from "../lib/format";
import { indexedDbName, readStorageBase } from "../lib/storage";
import type { BrowserSession, NodeSummary } from "../lib/types";
import { toBase64Url } from "@pika/protocol";
import { AddNodeModal } from "../nodes/AddNodeModal";
import {
	buildQuickRoots,
	extractLocalNodeIdentity,
	makeNativeDirectoryPicker,
	makeNodeListFolders,
	type LocalDesktopNodeIdentity,
} from "../nodes/chrome/folderPickerWiring";
import { CloneCheckoutDialog } from "../nodes/CloneCheckoutDialog";
import { clientIdentity, IndexedDbKeyStore } from "../nodes/identity";
import { ModelsPanel } from "../nodes/ModelsPanel";
import { NodeClientsPanel } from "../nodes/NodeClientsPanel";
import { NodeDiagnosticsModal } from "../nodes/NodeDiagnosticsModal";
import { useOptionalWorkspaceRuntime } from "../nodes/runtime";

const NODES_KEY = ["nodes"] as const;
const BROWSER_SESSIONS_KEY = ["browser-sessions"] as const;
const EMPTY_SNAP = { status: "loading" as const, nodes: [] };
const noop = () => () => {};

type Notice = { tone: "green" | "red"; text: string };

function messageOf(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

function H2({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
	return (
		<div className="mt-9 mb-2 flex flex-wrap items-center gap-2">
			<h2 className="text-[16px] font-semibold">{children}</h2>
			{aside}
		</div>
	);
}

function Code({ children }: { children: ReactNode }) {
	return <code className="code-chip">{children}</code>;
}

const TH = "h-7 px-2 pb-1.5 text-left align-bottom text-[12px] font-medium whitespace-nowrap text-subtle";
const TD = "px-2 py-2 align-middle";
const INPUT = "mt-1 h-8 w-full max-w-[320px] rounded-[5px] border border-line-strong bg-page px-2.5 text-[13.5px] outline-none focus:border-accent";

export const NODE_ID_SHOWN = 8;

function NodeId({ id, name }: { id: string; name: string }) {
	const { copied, copy } = useCopyFeedback();
	const short = [...id].length > NODE_ID_SHOWN ? `${[...id].slice(0, NODE_ID_SHOWN).join("")}…` : id;
	return (
		<span className="flex items-center gap-1 text-[11.5px] text-muted">
			<span className="font-mono text-muted" title={id} data-node-id={id}>
				{short}
			</span>
			<button
				type="button"
				onClick={() => void copy(id)}
				title={copied ? "Copied" : "Copy id"}
				aria-label={copied ? `Copied the id of ${name}` : `Copy the id of ${name}`}
				className="rounded-sm p-0.5 text-muted opacity-60 hover:bg-hover hover:opacity-100 focus-visible:opacity-100"
				data-copy-node-id=""
			>
				<Icon name={copied ? "check" : "copy"} size={12} />
			</button>
		</span>
	);
}

const READ_ACCESS_DESCRIPTION_ID = "node-read-access-description";

/** The "Agents can read" switch: OFF by default in RFC-004 v2. */
function ReadAccessSwitch({ node, saving, onChange }: { node: NodeSummary; saving: boolean | undefined; onChange: (readAccess: boolean) => void }) {
	const checked = saving ?? node.readAccess === true;
	return (
		<label className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap select-none" data-read-access={checked ? "on" : "off"}>
			<Switch
				checked={checked}
				disabled={saving !== undefined}
				aria-label={`Agents can read on ${node.name}`}
				aria-busy={saving !== undefined}
				aria-describedby={READ_ACCESS_DESCRIPTION_ID}
				onCheckedChange={(next) => onChange(next)}
			/>
			<span className={checked ? "text-ink" : "text-muted"}>Agents can read</span>
		</label>
	);
}

function RenameNodeDialog({
	node,
	onDone,
	onCancel,
}: {
	node: NodeSummary;
	onDone: (renamed: { id: string; name: string }) => void;
	onCancel: () => void;
}) {
	const api = useApi();
	const [name, setName] = useState(node.name);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		inputRef.current?.select();
	}, []);

	const valid = isValidDeviceName(name);
	const inputId = `rename-node-${node.id}`;

	const save = async () => {
		if (!valid || busy) return;
		setBusy(true);
		setError(null);
		try {
			const result = await api.patchNode(node.id, { name: name.trim() });
			onDone({ id: result.id, name: result.name });
		} catch (cause) {
			const code = apiErrorCode(cause);
			if (code === "invalid_name") setError(`The server refused this name. ${DEVICE_NAME_RULE}`);
			else if (cause instanceof ApiError && cause.status === 404) setError("This node no longer exists.");
			else setError(messageOf(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog title={`Rename ${node.name}`} onCancel={onCancel} label="rename-node">
			<form
				onSubmit={(event) => {
					event.preventDefault();
					void save();
				}}
			>
				<label htmlFor={inputId} className="mt-3 block text-[13px] text-muted">
					Node name
				</label>
				<input
					ref={inputRef}
					id={inputId}
					value={name}
					onChange={(event) => {
						setName(event.target.value);
						setError(null);
					}}
					spellCheck={false}
					autoComplete="off"
					aria-invalid={!valid}
					className={cx(INPUT, "max-w-none")}
				/>
				{!valid && <div className="mt-1 text-[13px] text-red">{DEVICE_NAME_RULE}</div>}
				{error && (
					<div role="alert" className="mt-2 text-[13px] text-red">
						{error}
					</div>
				)}
				<div className="mt-2 text-[13px] text-muted">
					Its id stays <code className="font-mono">{node.id}</code>, so its sessions and <Code>pkn_</Code> credential are unchanged.
				</div>
				<div className="mt-5 flex justify-end gap-2">
					<button type="button" onClick={onCancel} className={BUTTON.secondary}>
						Cancel
					</button>
					<button type="submit" disabled={!valid || busy} className={BUTTON.primary}>
						Rename
					</button>
				</div>
			</form>
		</Dialog>
	);
}

function AdoptDeviceDialog({
	node,
	onDone,
	onCancel,
}: {
	node: NodeSummary;
	onDone: (summary: { legacyDeviceId: string; reboundSessions: number; reboundScopes: number }) => void;
	onCancel: () => void;
}) {
	const api = useApi();
	const [legacyDeviceId, setLegacyDeviceId] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const submit = async () => {
		const trimmed = legacyDeviceId.trim();
		if (!trimmed || busy) return;
		setBusy(true);
		setError(null);
		try {
			const res = await api.adoptDevice(node.id, trimmed);
			onDone({
				legacyDeviceId: res.legacyDeviceId,
				reboundSessions: res.reboundSessions,
				reboundScopes: res.reboundScopes,
			});
		} catch (cause) {
			setError(messageOf(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog title={`Adopt Legacy Device · ${node.name}`} onCancel={onCancel} label="adopt-device">
			<form
				className="mt-3 space-y-3 text-[13px]"
				onSubmit={(event) => {
					event.preventDefault();
					void submit();
				}}
				data-adopt-device-dialog={node.id}
			>
				<p className="text-muted">
					Bind a migrated v26 <Code>device_id</Code> to this node so its historical sessions and <Code>local:*@device</Code> memories follow{" "}
					<strong className="text-ink">{node.name}</strong>.
				</p>
				<div>
					<label htmlFor="legacy-device-id" className="block text-[12px] text-muted">
						Legacy device ID
					</label>
					<input
						id="legacy-device-id"
						value={legacyDeviceId}
						onChange={(event) => setLegacyDeviceId(event.target.value)}
						placeholder="e.g. dev-old-laptop"
						spellCheck={false}
						className={cx(INPUT, "max-w-none")}
						data-adopt-device-input=""
					/>
				</div>
				{error && <Callout tone="red">{error}</Callout>}
				<div className="flex justify-end gap-2 pt-2">
					<button type="button" className={BUTTON.secondary} onClick={onCancel}>
						Cancel
					</button>
					<button type="submit" className={BUTTON.primary} disabled={busy || !legacyDeviceId.trim()} data-adopt-device-submit="">
						{busy ? "Adopting…" : "Adopt Device"}
					</button>
				</div>
			</form>
		</Dialog>
	);
}

function webHubNodesUrl(origin: string | undefined, basePath: string | undefined): string | undefined {
	const cleanOrigin = origin?.trim().replace(/\/+$/, "");
	if (!cleanOrigin || !/^https?:\/\//i.test(cleanOrigin)) return undefined;
	const cleanBase = basePath && basePath !== "/" ? `/${basePath.replace(/^\/+|\/+$/g, "")}` : "";
	return `${cleanOrigin}${cleanBase}/nodes`;
}

function NodesSection({
	nodes,
	fallbackItems,
	restricted,
	webNodesUrl,
	onOpenWebHub,
	selectedNodeId,
	onSelectNode,
	onOpenAddNode,
	onOpenDiagnostics,
	onOpenClone,
	onNotice,
	canManageNode,
}: {
	nodes: UseQueryResult<{ items: NodeSummary[]; restricted: boolean }>;
	fallbackItems: readonly NodeSummary[];
	restricted: boolean;
	webNodesUrl?: string;
	onOpenWebHub?: (url: string) => void;
	selectedNodeId: string | null;
	onSelectNode: (nodeId: string) => void;
	onOpenAddNode: () => void;
	onOpenDiagnostics: (node: NodeSummary) => void;
	onOpenClone: (node: NodeSummary) => void;
	onNotice: (notice: Notice) => void;
	canManageNode: (nodeId: string) => boolean;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [revoking, setRevoking] = useState<NodeSummary | null>(null);
	const [renaming, setRenaming] = useState<NodeSummary | null>(null);
	const [adopting, setAdopting] = useState<NodeSummary | null>(null);
	const [busy, setBusy] = useState(false);
	const [savingAccess, setSavingAccess] = useState<Readonly<Record<string, boolean>>>({});
	const items = restricted ? fallbackItems : (nodes.data?.items ?? []);

	const setReadAccess = async (node: NodeSummary, readAccess: boolean) => {
		setSavingAccess((saving) => ({ ...saving, [node.id]: readAccess }));
		try {
			const result = await api.patchNode(node.id, { readAccess });
			queryClient.setQueryData<{ items: NodeSummary[]; restricted: boolean }>(NODES_KEY, (data) =>
				data ? { ...data, items: data.items.map((item) => (item.id === node.id ? { ...item, readAccess: result.readAccess } : item)) } : data,
			);
			onNotice({
				tone: "green",
				text: result.readAccess ? `Agents on ${node.name} can now read trajectories.` : `Agents on ${node.name} can no longer read trajectories.`,
			});
		} catch (cause) {
			onNotice({ tone: "red", text: `Could not change read access for ${node.name}: ${messageOf(cause)}` });
			if (cause instanceof ApiError && cause.status === 404) {
				void queryClient.invalidateQueries({ queryKey: NODES_KEY });
			}
		} finally {
			setSavingAccess(({ [node.id]: _done, ...rest }) => rest);
		}
	};

	const revoke = async (node: NodeSummary) => {
		setBusy(true);
		try {
			await api.deleteNode(node.id);
			onNotice({ tone: "green", text: `Revoked ${node.name}.` });
		} catch (cause) {
			onNotice({ tone: "red", text: `Could not revoke ${node.name}: ${messageOf(cause)}` });
		} finally {
			setBusy(false);
			setRevoking(null);
			void queryClient.invalidateQueries({ queryKey: NODES_KEY });
		}
	};

	return (
		<>
			<H2
				aside={
					restricted && webNodesUrl && onOpenWebHub ? (
						<button
							type="button"
							onClick={() => onOpenWebHub(webNodesUrl)}
							className={cx(BUTTON.secondary, "ml-auto h-7 px-3 text-[12.5px]")}
							data-manage-nodes-web-btn=""
						>
							Manage in Browser ↗
						</button>
					) : (
						<button type="button" onClick={onOpenAddNode} className={cx(BUTTON.primary, "ml-auto h-7 px-3 text-[12.5px]")} data-add-node-btn="">
							<Icon name="plus" size={13} />
							Add Node
						</button>
					)
				}
			>
				Nodes
			</H2>
			{restricted && (
				<div className="mb-3 rounded-[4px] border border-line bg-soft px-3 py-2 text-[12px] text-muted" data-nodes-token-notice="">
					Signed in with a desktop token (<Code>pko_</Code>). Live connected nodes are shown below; enrolling, renaming, toggling read access, or revoking nodes requires interactive browser sign-in.
				</div>
			)}
			{nodes.isPending ? (
				<SkeletonLines lines={3} />
			) : nodes.isError && !nodes.data ? (
				<ErrorState error={nodes.error} onRetry={() => void nodes.refetch()} />
			) : items.length === 0 ? (
				<EmptyState title="No nodes yet">
					Click <strong className="text-ink">Add Node</strong> to mint a <Code>pkt_</Code> join ticket and enroll a machine with{" "}
					<Code>pika-node join</Code>.
				</EmptyState>
			) : (
				<>
					<p id={READ_ACCESS_DESCRIPTION_ID} className="mb-2 text-[13px] text-muted">
						<span className="font-medium text-ink">Agents can read:</span> Off by default. Enable to let agents on a node search and read trajectories (credentials scrubbed).
					</p>
					<div className="overflow-x-auto">
						<table className="w-full border-collapse text-[13px]" data-node-list="">
							<thead>
								<tr className="border-b border-line-strong">
									<th className={TH}>Node</th>
									<th className={TH}>Status</th>
									<th className={TH}>Host</th>
									<th className={TH}>Last seen</th>
									{!restricted && <th className={TH}>Agents</th>}
									<th className={TH}>
										<span className="sr-only">Actions</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{items.map((node) => {
									const connected = canManageNode(node.id);
									const selected = selectedNodeId === node.id;
									return (
										<tr
											key={node.id}
											className={cx("border-b border-line hover:bg-hover", selected && "bg-accent-soft/20")}
											data-node={node.id}
											data-node-name={node.name}
										>
											<td className={TD}>
												<div className="min-w-0">
													<button
														type="button"
														onClick={() => onSelectNode(node.id)}
														className="block text-left font-medium break-words hover:text-accent"
														data-node-label=""
													>
														{node.name}
													</button>
													<NodeId id={node.id} name={node.name} />
													{node.legacyDeviceIds.length > 0 && (
														<div className="mt-0.5 text-[11px] text-muted" data-adopted-devices={node.legacyDeviceIds.join(",")}>
															Adopted: {node.legacyDeviceIds.join(", ")}
														</div>
													)}
												</div>
											</td>
											<td className={cx(TD, "whitespace-nowrap")}>
												<Pill tone={node.online ? "green" : "neutral"}>{node.online ? "Online" : "Offline"}</Pill>
											</td>
											<td className={cx(TD, "min-w-[8rem] text-muted [overflow-wrap:anywhere]")}>{node.host || "—"}</td>
											<td
												className={cx(TD, "tnum whitespace-nowrap text-muted")}
												title={node.lastSeenAt ? formatDateTime(typeof node.lastSeenAt === "number" ? new Date(node.lastSeenAt).toISOString() : node.lastSeenAt) : undefined}
											>
												{node.lastSeenAt ? formatRelative(typeof node.lastSeenAt === "number" ? new Date(node.lastSeenAt).toISOString() : node.lastSeenAt) : "never"}
											</td>
											{!restricted && (
												<td className={TD}>
													<ReadAccessSwitch node={node} saving={savingAccess[node.id]} onChange={(next) => void setReadAccess(node, next)} />
												</td>
											)}
											<td className={cx(TD, "text-right whitespace-nowrap")}>
												{connected && (
													<>
														<button
															type="button"
															onClick={() => onSelectNode(node.id)}
															className={cx(BUTTON.quiet, "!px-2")}
															data-manage-node={node.id}
														>
															{selected ? "Managing" : "Manage"}
														</button>
														<button
															type="button"
															onClick={() => onOpenClone(node)}
															className={cx(BUTTON.quiet, "!px-2")}
															data-clone-node={node.id}
														>
															Clone
														</button>
														<button
															type="button"
															onClick={() => onOpenDiagnostics(node)}
															className={cx(BUTTON.quiet, "!px-2")}
															data-diagnostics-node={node.id}
														>
															Diagnostics
														</button>
													</>
												)}
												{!restricted && (
													<>
														<button
															type="button"
															onClick={() => setAdopting(node)}
															className={cx(BUTTON.quiet, "!px-2")}
															aria-label={`Adopt device on ${node.name}`}
															data-adopt-device-btn={node.id}
														>
															Adopt device
														</button>
														<button
															type="button"
															onClick={() => setRenaming(node)}
															className={cx(BUTTON.quiet, "!px-2")}
															aria-label={`Rename ${node.name}`}
														>
															Rename
														</button>
														<button
															type="button"
															onClick={() => setRevoking(node)}
															className={cx(BUTTON.quiet, "!px-2 text-red")}
															aria-label={`Revoke ${node.name}`}
														>
															Revoke
														</button>
													</>
												)}
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				</>
			)}
			{renaming && (
				<RenameNodeDialog
					node={renaming}
					onDone={(result) => {
						setRenaming(null);
						onNotice({ tone: "green", text: `Renamed ${renaming.name} to ${result.name}.` });
						void queryClient.invalidateQueries();
					}}
					onCancel={() => setRenaming(null)}
				/>
			)}
			{adopting && (
				<AdoptDeviceDialog
					node={adopting}
					onDone={(result) => {
						setAdopting(null);
						onNotice({
							tone: "green",
							text: `Adopted legacy device ${result.legacyDeviceId} on ${adopting.name} (${result.reboundSessions} sessions, ${result.reboundScopes} memory scopes rebound).`,
						});
						void queryClient.invalidateQueries({ queryKey: NODES_KEY });
					}}
					onCancel={() => setAdopting(null)}
				/>
			)}
			{revoking && (
				<ConfirmDialog
					title={`Revoke ${revoking.name}?`}
					confirmLabel="Revoke"
					busy={busy}
					onConfirm={() => void revoke(revoking)}
					onCancel={() => setRevoking(null)}
				>
					Its <Code>pkn_</Code> credential stops working at once, and any live NodeSocket or Relay v2 connection closes within 2 seconds. Sessions already uploaded stay. Node id <Code>{revoking.id}</Code>.
				</ConfirmDialog>
			)}
		</>
	);
}

function BrowserSessionSection({ onNotice }: { onNotice: (notice: Notice) => void }) {
	const api = useApi();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const { setSigningOut } = useSigningOut();
	const sessions = useQuery({
		queryKey: BROWSER_SESSIONS_KEY,
		queryFn: async (): Promise<{ items: BrowserSession[]; restricted: boolean }> => {
			try {
				const res = await api.browserSessions();
				return { items: res.items, restricted: false };
			} catch (cause) {
				if (cause instanceof ApiError && cause.status === 403) return { items: [], restricted: true };
				throw cause;
			}
		},
		retry: false,
	});
	const [confirmAll, setConfirmAll] = useState(false);
	const [busy, setBusy] = useState(false);
	const restricted = sessions.data?.restricted === true;
	const items = sessions.data?.items ?? [];

	const signedOut = () => {
		queryClient.removeQueries();
		queryClient.setQueryData(ME_KEY, SIGNED_OUT);
		navigate("/login", { replace: true });
	};

	const signOut = async (session: BrowserSession) => {
		setBusy(true);
		if (session.current) setSigningOut(true);
		try {
			await api.deleteBrowserSession(session.id);
		} catch (cause) {
			setBusy(false);
			setSigningOut(false);
			if (!(cause instanceof ApiError && cause.status === 401)) onNotice({ tone: "red", text: `Could not sign out that browser: ${messageOf(cause)}` });
			return;
		}
		if (session.current) return signedOut();
		setBusy(false);
		onNotice({ tone: "green", text: `Signed out ${shortUserAgent(session.userAgent)}.` });
		void queryClient.invalidateQueries({ queryKey: BROWSER_SESSIONS_KEY });
	};

	const signOutEverywhere = async () => {
		setBusy(true);
		setSigningOut(true);
		try {
			await api.revokeAllBrowserSessions();
			signedOut();
		} catch (cause) {
			setBusy(false);
			setSigningOut(false);
			setConfirmAll(false);
			if (!(cause instanceof ApiError && cause.status === 401)) onNotice({ tone: "red", text: `Could not sign out everywhere: ${messageOf(cause)}` });
		}
	};

	return (
		<>
			<H2
				aside={
					items.length > 0 && (
						<button type="button" onClick={() => setConfirmAll(true)} className={cx(BUTTON.secondary, "ml-auto")}>
							Sign out everywhere
						</button>
					)
				}
			>
				Browser sessions
			</H2>
			{sessions.isPending ? (
				<SkeletonLines lines={2} />
			) : sessions.isError && !sessions.data ? (
				<ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />
			) : restricted ? (
				<div className="rounded-[4px] border border-line bg-soft px-3 py-2 text-[12px] text-muted" data-browser-sessions-token-notice="">
					Managing browser sessions requires interactive browser sign-in (cookie auth; desktop <Code>pko_</Code> tokens are excluded).
				</div>
			) : (
				<div className="overflow-x-auto">
					<table className="w-full border-collapse text-[13px]" data-browser-sessions="">
						<thead>
							<tr className="border-b border-line-strong">
								<th className={TH}>Browser</th>
								<th className={TH}>IP</th>
								<th className={TH}>Signed in</th>
								<th className={TH}>Last seen</th>
								<th className={TH}>
									<span className="sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{items.map((session) => (
								<tr key={session.id} className="border-b border-line hover:bg-hover" data-browser-session={session.id}>
									<td className={TD} title={session.userAgent}>
										<span className="flex min-w-0 flex-wrap items-center gap-2 break-all">
											{shortUserAgent(session.userAgent)}
											{session.current && <Pill tone="green">This browser</Pill>}
										</span>
									</td>
									<td className={cx(TD, "font-mono text-[12px] text-muted")}>{session.ip || "—"}</td>
									<td className={cx(TD, "whitespace-nowrap text-muted")}>{formatDateTime(session.createdAt)}</td>
									<td className={cx(TD, "whitespace-nowrap text-muted")} title={formatDateTime(session.lastSeenAt)}>
										{formatRelative(session.lastSeenAt)}
									</td>
									<td className={cx(TD, "text-right")}>
										<button
											type="button"
											disabled={busy}
											onClick={() => void signOut(session)}
											className={BUTTON.quiet}
											aria-label={session.current ? "Sign out this browser" : `Sign out ${shortUserAgent(session.userAgent)}`}
										>
											Sign out
										</button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{confirmAll && (
				<ConfirmDialog
					title="Sign out everywhere?"
					confirmLabel="Sign out everywhere"
					busy={busy}
					onConfirm={() => void signOutEverywhere()}
					onCancel={() => setConfirmAll(false)}
				>
					Every browser signed in to pika, this one included, has to sign in again. Nodes keep running.
				</ConfirmDialog>
			)}
		</>
	);
}

export interface NodesPageProps {
	/** Optional override for Linux systemd user linger status (e.g. "Linger=no"). */
	lingerStatus?: string;
	/** Optional admin SPKI identity override (useful for tests without IndexedDB/WebCrypto). */
	adminIdentity?: { spki: string; spkiBytes: Uint8Array; fingerprint: string };
}

export function NodesPage({ lingerStatus: lingerProp, adminIdentity: identityProp }: NodesPageProps = {}) {
	const api = useApi();
	const me = useMe();
	const desktop = useDesktop();
	const runtime = useOptionalWorkspaceRuntime();
	const client = runtime?.client ?? null;
	const ensureClient = runtime?.ensureClient;
	useEffect(() => {
		if (ensureClient && !client) ensureClient();
	}, [client, ensureClient]);
	const snapshot = useSyncExternalStore(client?.subscribe ?? noop, client?.getSnapshot ?? (() => EMPTY_SNAP));

	const [notice, setNotice] = useState<Notice | null>(null);
	const [addNodeOpen, setAddNodeOpen] = useState(false);
	const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
	const [diagnosticsNode, setDiagnosticsNode] = useState<NodeSummary | null>(null);
	const [cloneNode, setCloneNode] = useState<NodeSummary | null>(null);
	const [detectedLinger, setDetectedLinger] = useState<string | undefined>(undefined);
	const [localNodeIdentity, setLocalNodeIdentity] = useState<LocalDesktopNodeIdentity | undefined>(undefined);
	const [localIdentity, setLocalIdentity] = useState<{ spki: string; spkiBytes: Uint8Array; fingerprint: string } | undefined>(undefined);
	const desktopBridge = desktop.bridge ?? getDesktopBridge();

	const nodes = useQuery({
		queryKey: NODES_KEY,
		queryFn: async (): Promise<{ items: NodeSummary[]; restricted: boolean }> => {
			try {
				const res = await api.listNodes();
				return { items: res.items, restricted: false };
			} catch (cause) {
				if (cause instanceof ApiError && cause.status === 403) return { items: [], restricted: true };
				throw cause;
			}
		},
		retry: false,
	});

	// Detect Linux loginctl linger status and local node identity once per Desktop session.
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
				if (cancelled) return;
				setDetectedLinger(status.lingerStatus);
				setLocalNodeIdentity(extractLocalNodeIdentity(status));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [desktopBridge]);

	// Load browser SPKI identity locally when opening Add Node if NodesClient has not already started.
	useEffect(() => {
		if (!addNodeOpen || identityProp || client?.identitySpkiBytes()) return;
		let cancelled = false;
		const storageScope = desktop.config?.basePath ?? readStorageBase();
		void clientIdentity(new IndexedDbKeyStore(indexedDbName(storageScope)))
			.then((id) => {
				if (!cancelled) {
					setLocalIdentity({ spki: toBase64Url(id.spki), spkiBytes: id.spki, fingerprint: id.fingerprint });
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [addNodeOpen, identityProp, client, desktop.config?.basePath]);

	const effectiveLinger = (lingerProp ?? detectedLinger ?? "").toLowerCase();
	const showLingerBanner = effectiveLinger === "no" || effectiveLinger === "disabled" || effectiveLinger.includes("linger=no");

	const canManageNode = (nodeId: string) => Boolean(client?.channel(nodeId));
	const restricted = nodes.data?.restricted === true;
	const fallbackNodes: NodeSummary[] = snapshot.nodes.map((view) => ({
		id: view.info.id,
		name: view.info.name,
		online: view.info.online,
		readAccess: false,
		legacyDeviceIds: [],
		...(view.info.publicKey ? { publicKey: view.info.publicKey } : {}),
		...(view.info.host ? { host: view.info.host, lastHost: view.info.host } : {}),
		...(view.info.connectedAt !== undefined ? { connectedAt: view.info.connectedAt } : {}),
		...(view.info.lastSeenAt !== undefined ? { lastSeenAt: view.info.lastSeenAt } : {}),
	}));
	const activeNodeItems = restricted ? fallbackNodes : (nodes.data?.items ?? []);
	const managedNode = activeNodeItems.find((item) => item.id === selectedNodeId && canManageNode(item.id));
	const webNodesUrl = webHubNodesUrl(desktop.config?.origin || api.origin, desktop.config?.basePath ?? api.base);
	const cloneNodeView = cloneNode ? snapshot.nodes.find((v) => v.info.id === cloneNode.id) : undefined;
	const cloneNodeHome = cloneNodeView?.link.kind === "ready" ? cloneNodeView.link.welcome.home : "/";
	const cloneListFolders = cloneNode ? makeNodeListFolders(client?.files(cloneNode.id)) : undefined;
	const cloneQuickRoots = cloneNode ? buildQuickRoots(cloneNodeView?.checkouts, cloneNodeHome) : undefined;
	const clonePickNative = cloneNode
		? makeNativeDirectoryPicker(cloneNodeView, localNodeIdentity, desktopBridge, {
				title: `Choose folder on ${cloneNode.name}`,
				buttonLabel: "Select Folder",
			})
		: undefined;

	const resolvedAdminSpki = identityProp?.spki ?? client?.identitySpki() ?? localIdentity?.spki;
	const resolvedAdminSpkiBytes = identityProp?.spkiBytes ?? client?.identitySpkiBytes() ?? localIdentity?.spkiBytes;
	const resolvedAdminFingerprint = identityProp?.fingerprint ?? client?.identityFingerprint() ?? localIdentity?.fingerprint;
	const serverUrl = api.origin || (typeof window !== "undefined" ? window.location.origin : "https://pika.local");
	const passwordAuth = authModeOf(me.data) === "password";

	return (
		<Page>
			<PageTitle>Nodes</PageTitle>
			<p className="mt-1 text-[13.5px] text-muted">
				Manage enrolled pika-node machines, client access, model providers, and browser sessions.
			</p>

			{showLingerBanner && (
				<div className="mt-4" data-linger-banner="">
					<Callout tone="yellow" title="Linux user linger is disabled (Linger=no)">
						Systemd user services stop when you log out unless linger is enabled. Run{" "}
						<Code>loginctl enable-linger $USER</Code> so <Code>pika-node</Code> stays online in the background.
					</Callout>
				</div>
			)}

			{notice && (
				<div className="mt-4">
					<Callout tone={notice.tone}>
						<span>{notice.text}</span>
						<button type="button" onClick={() => setNotice(null)} className={cx(BUTTON.quiet, "ml-2 h-6 px-1.5")}>
							Dismiss
						</button>
					</Callout>
				</div>
			)}

			<NodesSection
				nodes={nodes}
				fallbackItems={fallbackNodes}
				restricted={restricted}
				{...(webNodesUrl ? { webNodesUrl } : {})}
				{...(desktopBridge ? { onOpenWebHub: (url: string) => void desktopBridge.openExternal(url) } : {})}
				selectedNodeId={selectedNodeId}
				onSelectNode={(id) => setSelectedNodeId((current) => (current === id ? null : id))}
				onOpenAddNode={() => setAddNodeOpen(true)}
				onOpenDiagnostics={(node) => setDiagnosticsNode(node)}
				onOpenClone={(node) => setCloneNode(node)}
				onNotice={setNotice}
				canManageNode={canManageNode}
			/>

			{managedNode && client && (
				<div className="mt-8 space-y-6" data-node-admin-panels={managedNode.id}>
					<NodeClientsPanel
						nodeId={managedNode.id}
						nodeName={managedNode.name}
						client={client}
						clientRole={client.clientRole(managedNode.id)}
					/>
					<ModelsPanel
						nodeId={managedNode.id}
						nodeName={managedNode.name}
						client={client}
					/>
				</div>
			)}

			{passwordAuth && <BrowserSessionSection onNotice={setNotice} />}

			{addNodeOpen && (
				<AddNodeModal
					{...(resolvedAdminSpki ? { adminSpki: resolvedAdminSpki } : {})}
					{...(resolvedAdminSpkiBytes ? { adminSpkiBytes: resolvedAdminSpkiBytes } : {})}
					{...(resolvedAdminFingerprint ? { adminFingerprint: resolvedAdminFingerprint } : {})}
					serverUrl={serverUrl}
					onClose={() => setAddNodeOpen(false)}
				/>
			)}

			{diagnosticsNode && client && (
				<NodeDiagnosticsModal
					nodeId={diagnosticsNode.id}
					nodeName={diagnosticsNode.name}
					client={client}
					clientRole={client.clientRole(diagnosticsNode.id)}
					onClose={() => setDiagnosticsNode(null)}
				/>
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
						setNotice({ tone: "green", text: `Cloned repository onto ${cloneNode.name}.` });
					}}
					onCreate={async (params) => {
						await client.createCheckout(cloneNode.id, params);
						setCloneNode(null);
						setNotice({ tone: "green", text: `Created checkout on ${cloneNode.name}.` });
					}}
					onCancel={() => setCloneNode(null)}
				/>
			)}
		</Page>
	);
}

/** Alias kept for route & import compatibility with `/devices`. */
export const DevicesPage = NodesPage;
