import { type ReactNode, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useSignOut } from "../../components/Layout";
import { Callout } from "../../components/ui";
import { useDesktop } from "../../lib/desktop";
import { hasCloudConversationsFeature, useHealth } from "../../lib/relay";
import { ActivityRail } from "../../nodes/chrome/ActivityRail";
import { WorkspaceTopStrip } from "../../nodes/chrome/Chrome";
import { type ClientSettingsSection, ClientSettingsView } from "../../nodes/chrome/ClientSettingsView";
import {
	getPikaArchiveSectionLabel,
	type PikaArchiveSection,
	PikaArchiveSidebar,
} from "../../nodes/chrome/PikaArchiveView";
import type { NodesSnapshot } from "../../nodes/client";
import { currentKeymap, focusOf, resolveKey } from "../../nodes/keys";
import type { MajorMode, ShellDomain } from "../../nodes/workspace/majorMode";
import { useOpenSettingsEvent } from "./useNodeWorkspaceHooks";
import { ChatroomsWorkbenchSidebar, useChatroomsWorkspace } from "./useChatroomsWorkspace";
import { renderWorkspaceSharedDomain, WorkspaceEmpty, WorkspaceFrame } from "./WorkspaceCanvas";

/** Fallback workspace shell rendered while `/api/v1/health` is loading or when `PIKA_NODES=off`. */
export function WorkspaceFallback() {
	const health = useHealth();
	const desktop = useDesktop();
	const navigate = useNavigate();
	const signOut = useSignOut();
	const [fallbackDomain, setFallbackDomain] = useState<ShellDomain>("agents");
	const [fallbackPikaSection, setFallbackPikaSection] = useState<PikaArchiveSection>("sessions");
	const [fallbackSidebarOpen, setFallbackSidebarOpen] = useState(true);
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
			if (action === "help" && !document.querySelector("[data-client-settings]")) {
				event.preventDefault();
				event.stopPropagation();
				setFallbackSettingsSection("shortcuts");
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, []);

	const showSidebar = (fallbackDomain === "pika" || fallbackDomain === "chatrooms") && fallbackSidebarOpen;
	return (
		<WorkspaceFrame
			darwinDesktop={darwinDesktop}
			activityRail={
				<ActivityRail
					domain={fallbackDomain}
					onSelectDomain={(next) => {
						setFallbackDomain((current) => (next === "fleet" && current === "fleet" ? "agents" : next));
						if (next === "pika" || next === "chatrooms") setFallbackSidebarOpen(true);
					}}
					darwinDesktop={darwinDesktop}
					showConversations={cloudEnabled}
					socket="loading"
					online={0}
					nodes={0}
					settingsOpen={Boolean(fallbackSettingsSection)}
					onSettings={() => setFallbackSettingsSection((current) => (current ? null : "general"))}
				/>
			}
			sidebar={
				showSidebar ? (
					<aside
						className="flex w-[264px] shrink-0 flex-col bg-[var(--ws-shell,var(--color-sidebar))]"
						aria-label={fallbackDomain === "chatrooms" ? "Chatrooms" : "Pika Archive"}
					>
						{fallbackDomain === "chatrooms" ? (
							<ChatroomsWorkbenchSidebar
								ctrl={chatroomsCtrl}
								darwinDesktop={darwinDesktop}
								onCollapse={() => setFallbackSidebarOpen(false)}
							/>
						) : (
							<PikaArchiveSidebar
								section={fallbackPikaSection}
								onSelectSection={setFallbackPikaSection}
								darwinDesktop={darwinDesktop}
								onCollapse={() => setFallbackSidebarOpen(false)}
							/>
						)}
					</aside>
				) : undefined
			}
			topStrip={
				fallbackDomain === "chatrooms" ? undefined : (
					<WorkspaceTopStrip
						domain={fallbackDomain}
						majorMode="agent"
						sidebarOpen={showSidebar}
						{...(fallbackDomain === "pika" ? { onToggleSidebar: () => setFallbackSidebarOpen((open) => !open) } : {})}
						darwinDesktop={darwinDesktop}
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
							setFallbackSidebarOpen(true);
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
					sidebarOpen: showSidebar,
					onToggleSidebar: () => setFallbackSidebarOpen((open) => !open),
					darwinDesktop,
				},
			}) ??
				(health.isPending ? (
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
	overlays,
	snapshot,
}: {
	domain: ShellDomain;
	majorMode: MajorMode;
	darwinDesktop: boolean;
	activityRail: ReactNode;
	overlays: ReactNode;
	snapshot: NodesSnapshot;
}) {
	return (
		<WorkspaceFrame
			darwinDesktop={darwinDesktop}
			activityRail={activityRail}
			topStrip={
				<WorkspaceTopStrip
					domain={domain}
					majorMode={majorMode}
					sidebarOpen={false}
					darwinDesktop={darwinDesktop}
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
