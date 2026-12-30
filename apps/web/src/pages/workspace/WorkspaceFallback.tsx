import { type ReactNode, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useSignOut } from "../../components/Layout";
import { Callout } from "../../components/ui";
import { useDesktop } from "../../lib/desktop";
import { usePhoneViewport } from "../../lib/phone";
import { hasCloudConversationsFeature, useHealth } from "../../lib/relay";
import { ActivityRail } from "../../nodes/chrome/ActivityRail";
import { WorkspaceTopStrip } from "../../nodes/chrome/Chrome";
import { type ClientSettingsSection, ClientSettingsView } from "../../nodes/chrome/ClientSettingsView";
import { getPikaArchiveSectionLabel, type PikaArchiveSection, PikaArchiveSidebar } from "../../nodes/chrome/PikaArchiveView";
import type { SidebarColumnState } from "../../nodes/chrome/SidebarColumn";
import type { NodesSnapshot } from "../../nodes/client";
import { currentKeymap, focusOf, resolveKey } from "../../nodes/keys";
import { loadLayout, type NodesLayout, saveLayout } from "../../nodes/layout";
import type { MajorMode, ShellDomain } from "../../nodes/workspace/majorMode";
import { documentWorkspaceUrl } from "./store";
import { ChatroomsWorkbenchSidebar, useChatroomsWorkspace } from "./useChatroomsWorkspace";
import { useOpenSettingsEvent } from "./useNodeWorkspaceHooks";
import { renderWorkspaceSharedDomain, WorkspaceEmpty, WorkspaceFrame } from "./WorkspaceCanvas";

/** Fallback workspace shell rendered while `/api/health` is loading or gets no answer, or when `PIKA_NODES=off`. */
export function WorkspaceFallback({ documents, failure }: { documents: boolean; failure: Error | null }) {
	const health = useHealth();
	const desktop = useDesktop();
	const navigate = useNavigate();
	const signOut = useSignOut();
	const [fallbackDomain, setFallbackDomain] = useState<ShellDomain>("agents");
	const [fallbackPikaSection, setFallbackPikaSection] = useState<PikaArchiveSection>("sessions");
	const phone = usePhoneViewport();
	const [phoneRailOpen, setPhoneRailOpen] = useState(false);
	const [layout, setLayout] = useState(loadLayout);
	const patchLayout = (patch: Partial<NodesLayout>, persist = true) => {
		const next = { ...layout, ...patch };
		setLayout(next);
		if (persist) saveLayout(next);
	};
	const [fallbackSettingsSection, setFallbackSettingsSection] = useState<ClientSettingsSection | null>(null);
	const darwinDesktop = desktop.bridge?.platform === "darwin";
	const cloudEnabled = hasCloudConversationsFeature(health.data);
	const relayOn = health.data?.features?.includes("relay") ?? false;
	const chatroomsCtrl = useChatroomsWorkspace({ enabled: fallbackDomain === "chatrooms", baseRoute: "/workspace/chatrooms" });

	useOpenSettingsEvent(setFallbackSettingsSection, true);
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			if (document.querySelector("[data-keys-recording]")) return;
			const action = resolveKey(currentKeymap(), event, focusOf(event.target));
			if (action === "settings") {
				event.preventDefault();
				event.stopPropagation();
				setFallbackSettingsSection((current) => (current ? null : "general"));
				return;
			}
			if (action === "sidebar.left") {
				event.preventDefault();
				event.stopPropagation();
				setLayout((current) => {
					const next = { ...current, railOpen: !current.railOpen };
					saveLayout(next);
					return next;
				});
				return;
			}
			if (action === "help" && !document.querySelector("[data-client-settings]")) {
				event.preventDefault();
				event.stopPropagation();
				setFallbackSettingsSection("shortcuts");
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, []);

	const column: SidebarColumnState = {
		open: phone ? phoneRailOpen : layout.railOpen,
		onOpenChange: (railOpen) => (phone ? setPhoneRailOpen(railOpen) : patchLayout({ railOpen })),
		width: layout.rail,
		onWidthChange: (rail, commit) => patchLayout({ rail }, commit),
	};
	const closePhoneSidebar = () => {
		if (phone) setPhoneRailOpen(false);
	};
	return (
		<WorkspaceFrame
			darwinDesktop={darwinDesktop}
			column={column}
			activityRail={
				<ActivityRail
					domain={fallbackDomain}
					onSelectDomain={(next) => {
						if (phone) setPhoneRailOpen(false);
						if (next === "documents") return navigate(documentWorkspaceUrl());
						setFallbackDomain((current) => (next === "fleet" && current === "fleet" ? "agents" : next));
						if ((next === "pika" || next === "chatrooms") && !phone) patchLayout({ railOpen: true });
					}}
					showConversations={cloudEnabled}
					showDocuments={documents}
					socket="loading"
					online={0}
					nodes={0}
					settingsOpen={Boolean(fallbackSettingsSection)}
					onSettings={() => setFallbackSettingsSection((current) => (current ? null : "general"))}
				/>
			}
			sidebar={
				fallbackDomain === "pika" ? (
					<PikaArchiveSidebar
						section={fallbackPikaSection}
						onSelectSection={(next) => {
							closePhoneSidebar();
							setFallbackPikaSection(next);
						}}
					/>
				) : fallbackDomain === "chatrooms" ? (
					<ChatroomsWorkbenchSidebar ctrl={chatroomsCtrl} onNavigate={closePhoneSidebar} />
				) : undefined
			}
			topStrip={
				fallbackDomain === "chatrooms" ? undefined : (
					<WorkspaceTopStrip
						domain={fallbackDomain}
						majorMode="agent"
						title={
							fallbackDomain === "pika"
								? getPikaArchiveSectionLabel(fallbackPikaSection)
								: fallbackDomain === "fleet"
									? "Active fleet"
									: fallbackDomain === "bots"
										? "Bots"
										: fallbackDomain === "conversations"
											? "Conversations"
											: "Agents"
						}
					/>
				)
			}
			overlays={
				fallbackSettingsSection ? (
					<ClientSettingsView
						section={fallbackSettingsSection}
						onSelectSection={setFallbackSettingsSection}
						onClose={() => setFallbackSettingsSection(null)}
						darwinDesktop={darwinDesktop}
						socket="loading"
						onlineNodes={0}
						totalNodes={0}
						{...(health.data?.version ? { version: health.data.version } : {})}
						{...(health.data?.revision ? { revision: health.data.revision } : {})}
						onDocs={() => {
							setFallbackSettingsSection(null);
							navigate("/docs");
						}}
						onOpenStatisticsVisitors={() => {
							setFallbackSettingsSection(null);
							setFallbackDomain("pika");
							setFallbackPikaSection("statistics");
							patchLayout({ railOpen: true });
							navigate("/workspace?view=visitors");
						}}
						{...(signOut ? { onSignOut: () => void signOut() } : {})}
					/>
				) : undefined
			}
		>
			{renderWorkspaceSharedDomain({
				domain: fallbackDomain,
				pikaSection: fallbackPikaSection,
				fleet: {
					socket: "loading",
					online: 0,
					nodes: 0,
					relayOn,
					...(health.data?.version ? { version: health.data.version } : {}),
					...(health.data?.revision ? { revision: health.data.revision } : {}),
					onManageNodes: () => setFallbackSettingsSection("nodes"),
				},
				chatrooms: {
					ctrl: chatroomsCtrl,
				},
			}) ??
				(!health.data && failure ? (
					<WorkspaceEmpty title="The server cannot be reached">
						{documents && "The documents on this device are still there, under Documents. "}
						This page goes on asking and returns when the server answers.
					</WorkspaceEmpty>
				) : health.isPending ? (
					<div className="p-8 text-muted" role="status">
						Loading…
					</div>
				) : (
					<WorkspaceEmpty title="Nodes are off on this server">
						Start pika with <code className="code-chip">PIKA_NODES=on</code> to reach terminals on your machines.
					</WorkspaceEmpty>
				))}
		</WorkspaceFrame>
	);
}

/** Error shell rendered when WebCrypto is unavailable (insecure HTTP) or the browser node key failed to load. */
export function WorkspaceConnectionError({
	domain,
	majorMode,
	darwinDesktop,
	activityRail,
	column,
	overlays,
	snapshot,
}: {
	domain: ShellDomain;
	majorMode: MajorMode;
	darwinDesktop: boolean;
	activityRail: ReactNode;
	column: SidebarColumnState;
	overlays: ReactNode;
	snapshot: NodesSnapshot;
}) {
	return (
		<WorkspaceFrame
			darwinDesktop={darwinDesktop}
			activityRail={activityRail}
			column={column}
			topStrip={
				<WorkspaceTopStrip
					domain={domain}
					majorMode={majorMode}
					title={domain === "conversations" ? "Conversations" : domain === "bots" ? "Bots" : "Agents"}
				/>
			}
			overlays={overlays}
		>
			<div className="p-8">
				{snapshot.status === "insecure" ? (
					<Callout tone="red" title="Nodes need a secure context">
						This page reached pika over plain http, where browsers offer no WebCrypto. Open pika over https (or on localhost) to use nodes.
					</Callout>
				) : (
					<Callout tone="red" title="This browser's node key could not be loaded">
						{snapshot.failure}
					</Callout>
				)}
			</div>
		</WorkspaceFrame>
	);
}
