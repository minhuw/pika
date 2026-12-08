import { type ReactNode, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useSignOut } from "../../components/Layout";
import { Callout } from "../../components/ui";
import { useDesktop } from "../../lib/desktop";
import { useHealth } from "../../lib/relay";
import { ActivityRail } from "../../nodes/chrome/ActivityRail";
import { WorkspaceTopStrip } from "../../nodes/chrome/Chrome";
import { type ClientSettingsSection, ClientSettingsView } from "../../nodes/chrome/ClientSettingsView";
import { FleetCanvas } from "../../nodes/chrome/FleetView";
import {
	getPikaArchiveSectionLabel,
	PikaArchiveCanvas,
	type PikaArchiveSection,
	PikaArchiveSidebar,
} from "../../nodes/chrome/PikaArchiveView";
import type { NodesSnapshot } from "../../nodes/client";
import { currentKeymap, focusOf, resolveKey } from "../../nodes/keys";
import type { MajorMode, ShellDomain } from "../../nodes/workspace/majorMode";
import { ChatroomsPage } from "../Chatrooms";
import { useOpenSettingsEvent } from "./useNodeWorkspaceHooks";
import { WorkspaceEmpty, WorkspaceFrame } from "./WorkspaceCanvas";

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
	const relayOn = health.data?.features?.includes("relay") ?? false;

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

	const showSidebar = fallbackDomain === "pika" && fallbackSidebarOpen;
	return (
		<WorkspaceFrame
			darwinDesktop={darwinDesktop}
			activityRail={
				<ActivityRail
					domain={fallbackDomain}
					onSelectDomain={(next) => {
						setFallbackDomain((current) => (next === "fleet" && current === "fleet" ? "agents" : next));
						if (next === "pika") setFallbackSidebarOpen(true);
					}}
					darwinDesktop={darwinDesktop}
					showChatrooms={relayOn}
					socket="loading"
					online={0}
					nodes={0}
					settingsOpen={Boolean(fallbackSettingsSection)}
					onSettings={() => setFallbackSettingsSection((current) => (current ? null : "general"))}
				/>
			}
			sidebar={
				showSidebar ? (
					<aside className="flex w-[264px] shrink-0 flex-col bg-[var(--ws-shell,var(--color-sidebar))]" aria-label="Pika Archive">
						<PikaArchiveSidebar
							section={fallbackPikaSection}
							onSelectSection={setFallbackPikaSection}
							darwinDesktop={darwinDesktop}
							onCollapse={() => setFallbackSidebarOpen(false)}
						/>
					</aside>
				) : undefined
			}
			topStrip={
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
								: fallbackDomain === "chatrooms"
									? "Chatrooms"
									: fallbackDomain === "bots"
										? "Bots"
										: fallbackDomain === "conversations"
											? "Conversations"
											: "Agents"
					}
				/>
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
			{fallbackDomain === "pika" ? (
				<div className="flex min-h-0 flex-1 flex-col">
					<PikaArchiveCanvas section={fallbackPikaSection} />
				</div>
			) : fallbackDomain === "fleet" ? (
				<div className="flex min-h-0 flex-1 flex-col" data-workspace-subview="active">
					<FleetCanvas
						socket="loading"
						online={0}
						nodes={0}
						relayOn={relayOn}
						chatroomsPath="/workspace/chatrooms"
						{...(health.data?.version ? { version: health.data.version } : {})}
						{...(health.data?.revision ? { revision: health.data.revision } : {})}
						onManageNodes={() => setFallbackSettingsSection("nodes")}
					/>
				</div>
			) : fallbackDomain === "chatrooms" ? (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page text-ink" data-workspace-subview="chatrooms">
					<ChatroomsPage baseRoute="/workspace/chatrooms" />
				</div>
			) : health.isPending ? (
				<div className="p-8 text-muted" role="status">
					Loading…
				</div>
			) : (
				<WorkspaceEmpty title="Nodes are off on this server">
					Start pika with <code className="code-chip">PIKA_NODES=on</code> to reach terminals on your machines.
				</WorkspaceEmpty>
			)}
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
