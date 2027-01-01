/** The Command Palette over Settings that was opened by its own address, where no workspace is there to own the shortcut. */
import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { cloudConversationTitle } from "../../cloud/useCloudConversations";
import { useSigningOut } from "../../components/Layout";
import { useApi } from "../../lib/api";
import { CloudApiClient } from "../../lib/cloud";
import { loadDocuments } from "../../lib/documentFacts";
import { askBeforeLeaving } from "../../lib/leaveGuard";
import { hasCloudBotsFeature, hasCloudConversationsFeature, RELAY_ROOMS_KEY, useDocumentsReachable, useHealth } from "../../lib/relay";
import { agentAlertUrl, cloudConversationWorkspaceUrl, documentWorkspaceUrl, machineWorkspaceUrl } from "../../pages/workspace/store";
import { botWorkspaceUrl } from "../bot-alerts";
import type { NodesSnapshot } from "../client";
import type { PageCommands } from "../keys";
import { useOptionalWorkspaceRuntime } from "../runtime";
import { normalizeBotRecord } from "../workspace/bots/types";
import { agentInboxKey } from "../workspace/inbox";
import type { ClientSettingsSection } from "./ClientSettingsView";
import { CommandPalette, toggleCommandPalette } from "./CommandPalette";
import type { CommandPaletteItem } from "./commandPaletteItems";
import { agentRows, botRows, conversationRows, documentRows, nodeRows, roomRows, settingsRows, themeRows } from "./paletteSources";
import { useKeyDispatch } from "./useKeyDispatch";

const NO_NODES: NodesSnapshot = { status: "loading", nodes: [] };
const noNodes = () => NO_NODES;
const never = () => () => {};

export function SettingsCommandPalette({
	sections,
	onSelectSection,
}: {
	sections: readonly { id: ClientSettingsSection; label: string }[];
	onSelectSection: (section: ClientSettingsSection) => void;
}) {
	const api = useApi();
	const navigate = useNavigate();
	const health = useHealth();
	const { documents } = useDocumentsReachable();
	const { signingOut } = useSigningOut();
	const client = useOptionalWorkspaceRuntime()?.client;
	const { nodes } = useSyncExternalStore(client?.subscribe ?? never, client?.getSnapshot ?? noNodes);
	const [open, setOpen] = useState(false);
	const commands = useRef<PageCommands>({ commandPalette: () => toggleCommandPalette(setOpen) });
	useKeyDispatch(commands);

	const asks = open && !signingOut;
	const rooms = useQuery({
		queryKey: RELAY_ROOMS_KEY,
		queryFn: () => api.relayRooms(),
		enabled: asks && (health.data?.features?.includes("relay") ?? false),
		staleTime: 10_000,
	});
	const documentList = useQuery({
		queryKey: ["documents", "palette", api.url("")],
		queryFn: async () => (await loadDocuments(api)).list({ limit: 50 }),
		enabled: asks && documents,
		staleTime: 30_000,
	});
	const conversations = useQuery({
		queryKey: ["cloud", "palette", api.url("")],
		queryFn: () => new CloudApiClient(api).listConversations({ order: "updated", limit: 50, archived: false, owner: "human" }),
		enabled: asks && hasCloudConversationsFeature(health.data),
		staleTime: 30_000,
	});
	const bots = useQuery({
		queryKey: ["bots", "palette", api.url("")],
		queryFn: () => api.bots(),
		enabled: asks && hasCloudBotsFeature(health.data),
		staleTime: 30_000,
	});

	const items = useMemo<CommandPaletteItem[]>(() => {
		if (!open) return [];
		const go = (url: string) => askBeforeLeaving(() => navigate(url));
		const agents = nodes.flatMap((node) =>
			(node.agents ?? [])
				.filter((agent) => !agent.archived)
				.map((agent) => ({ key: agentInboxKey(node.info.id, agent.agentId), node, agent })),
		);
		return [
			...themeRows(),
			// As an alert does it: else the mode that the chat was last used in comes back and hides it.
			...agentRows(agents, ({ node, agent }) => go(agentAlertUrl(node.info.id, agent.agentId))),
			...conversationRows(conversations.data?.items ?? [], cloudConversationTitle, (id) => go(cloudConversationWorkspaceUrl(id))),
			...botRows((bots.data?.bots ?? []).map(normalizeBotRecord), (id) => go(botWorkspaceUrl(id))),
			...documentRows(documentList.data?.items ?? [], (id) => go(documentWorkspaceUrl(id))),
			...roomRows(rooms.data?.items ?? [], (name) => go(`/workspace/chatrooms/${encodeURIComponent(name)}`)),
			...nodeRows(nodes, (id) => go(machineWorkspaceUrl(id))),
			...settingsRows(sections, onSelectSection),
		];
	}, [bots.data, conversations.data, documentList.data, navigate, nodes, onSelectSection, open, rooms.data, sections]);
	return <CommandPalette open={open} onOpenChange={setOpen} items={items} />;
}
