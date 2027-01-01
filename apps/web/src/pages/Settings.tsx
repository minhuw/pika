import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useSignOut } from "../components/Layout";
import type { SettingsWorkspaceContext } from "../components/settings/SettingsSections";
import { useDesktop } from "../lib/desktop";
import { useHealth } from "../lib/relay";
import { useWorkspaceMode } from "../lib/workspaceMode";
import {
	CLIENT_SETTINGS_SECTIONS,
	type ClientSettingsSection,
	ClientSettingsView,
	isClientSettingsSection,
} from "../nodes/chrome/ClientSettingsView";
import { SettingsCommandPalette } from "../nodes/chrome/SettingsCommandPalette";

export { AppearanceSection, PublishingDataSection, type SettingsWorkspaceContext } from "../components/settings/SettingsSections";

export type SettingsTab = "models" | "nodes" | "appearance" | "publishing";

export interface SettingsPageProps {
	initialTab?: SettingsTab | ClientSettingsSection;
	workspace?: SettingsWorkspaceContext;
}

function resolveInitialSection(
	routeSection: string | undefined,
	initialTab: SettingsTab | ClientSettingsSection | undefined,
): ClientSettingsSection {
	if (routeSection && isClientSettingsSection(routeSection)) return routeSection;
	if (initialTab && isClientSettingsSection(initialTab)) return initialTab;
	return "general";
}

export function SettingsPage({ initialTab, workspace }: SettingsPageProps = {}) {
	const params = useParams<{ section?: string; nodeId?: string }>();
	const navigate = useNavigate();
	const desktop = useDesktop();
	const workspaceMode = useWorkspaceMode();
	const health = useHealth();
	const signOut = useSignOut();

	const hasRouteParams = params.section !== undefined || params.nodeId !== undefined;
	const derivedSection = resolveInitialSection(params.section, initialTab);
	const [localSection, setLocalSection] = useState<ClientSettingsSection>(derivedSection);
	const [localNodeId, setLocalNodeId] = useState<string | null>(params.nodeId ?? null);

	useEffect(() => setLocalSection(resolveInitialSection(params.section, initialTab)), [params.section, initialTab]);
	useEffect(() => {
		if (params.nodeId !== undefined) setLocalNodeId(params.nodeId);
		else if (params.section !== "nodes") setLocalNodeId(null);
	}, [params.nodeId, params.section]);

	const activeSection: ClientSettingsSection = hasRouteParams ? derivedSection : localSection;
	const activeNodeId: string | null = params.nodeId ?? localNodeId;

	const selectSection = (next: ClientSettingsSection) => {
		setLocalSection(next);
		setLocalNodeId(null);
		if (hasRouteParams || !initialTab) navigate(`/settings/${next}`, { replace: true });
	};

	return (
		<div className="relative h-full w-full">
			<ClientSettingsView
				section={activeSection}
				onSelectSection={selectSection}
				selectedNodeId={activeNodeId}
				onSelectNodeId={(nodeId) => {
					setLocalNodeId(nodeId);
					if (hasRouteParams || !initialTab)
						navigate(nodeId ? `/settings/nodes/${encodeURIComponent(nodeId)}` : "/settings/nodes", { replace: true });
				}}
				onClose={() =>
					navigate(
						workspaceMode.lastDashboardRoute && !workspaceMode.lastDashboardRoute.startsWith("/settings")
							? workspaceMode.lastDashboardRoute
							: desktop.bridge
								? "/workspace"
								: "/",
					)
				}
				backLabel={desktop.bridge ? "Back to workspace" : "Back to Pika"}
				darwinDesktop={desktop.bridge?.platform === "darwin"}
				workspace={workspace}
				{...(health.data?.version ? { version: health.data.version } : {})}
				{...(health.data?.revision ? { revision: health.data.revision } : {})}
				onDocs={() => navigate("/docs")}
				onOpenStatisticsVisitors={() => navigate("/statistics?view=visitors")}
				{...(signOut ? { onSignOut: () => void signOut() } : {})}
			/>
			<SettingsCommandPalette sections={CLIENT_SETTINGS_SECTIONS} onSelectSection={selectSection} />
		</div>
	);
}
