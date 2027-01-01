/** The rows of the Command Palette that the workspace and the Settings page share; each caller says how it gets to a place. */
import { isProjectRoomVisible } from "../../components/messenger/helpers";
import type { CloudConversationSummary } from "../../lib/cloud";
import { applyThemePreference, readThemePreference } from "../../lib/theme";
import type { RelayRoom } from "../../lib/types";
import { agentLabel, type NodeView } from "../client";
import type { AgentInfo } from "../contract";
import { shortAgo } from "../workspace/inbox";
import { agentMark, markLabel } from "../workspace/status";
import {
	type CommandPaletteItem,
	GROUP_ACTIONS,
	GROUP_AGENTS,
	GROUP_BOTS,
	GROUP_CONVERSATIONS,
	GROUP_DOCUMENTS,
	GROUP_NODES,
	GROUP_ROOMS,
	GROUP_SETTINGS,
} from "./commandPaletteItems";

const THEMES = [
	["light", "Light"],
	["dark", "Dark"],
	["system", "System"],
] as const;

export function themeRows(): CommandPaletteItem[] {
	const current = readThemePreference();
	return THEMES.map(([theme, label]) => ({
		id: `action:theme-${theme}`,
		group: GROUP_ACTIONS,
		title: `Switch theme: ${label}`,
		hint: current === theme ? "Current" : undefined,
		run: () => applyThemePreference(theme),
	}));
}

const MARK_TONES: Partial<Record<ReturnType<typeof agentMark>, CommandPaletteItem["tone"]>> = {
	waiting: "yellow",
	working: "blue",
	stale: "blue",
	error: "red",
	done: "green",
};

interface PaletteAgent {
	key: string;
	node: NodeView;
	agent: AgentInfo;
	where?: string;
}

export const agentRows = <T extends PaletteAgent>(agents: readonly T[], open: (agent: T) => void): CommandPaletteItem[] =>
	agents.map((item) => {
		const mark = agentMark(item.agent);
		return {
			id: `agent:${item.key}`,
			group: GROUP_AGENTS,
			title: agentLabel(item.agent),
			...(item.where ? { subtitle: item.where } : {}),
			hint: item.node.info.name,
			tone: MARK_TONES[mark] ?? "neutral",
			statusLabel: markLabel(mark),
			run: () => open(item),
		};
	});

export const conversationRows = (
	conversations: readonly CloudConversationSummary[],
	titleOf: (conversation: CloudConversationSummary) => string,
	open: (id: string) => void,
): CommandPaletteItem[] =>
	conversations.map((conversation) => ({
		id: `conversation:${conversation.id}`,
		group: GROUP_CONVERSATIONS,
		title: titleOf(conversation),
		subtitle: shortAgo(conversation.updatedAt ?? conversation.createdAt, Date.now()),
		hint: conversation.pinned ? "Pinned" : undefined,
		run: () => open(conversation.id),
	}));

export const botRows = (
	bots: readonly { id: string; name: string; slug: string; preset?: string | undefined }[],
	open: (id: string) => void,
): CommandPaletteItem[] =>
	bots.map((bot) => ({
		id: `bot:${bot.id}`,
		group: GROUP_BOTS,
		title: bot.name,
		subtitle: `@${bot.slug}`,
		hint: bot.preset,
		run: () => open(bot.id),
	}));

const DOCUMENT_TYPES: Readonly<Record<string, string>> = {
	text: "Text",
	latex: "LaTeX",
	typst: "LaTeX",
	slides: "Slides",
	table: "Table",
	diagram: "Diagram",
	web: "Web page",
};

export const documentRows = (
	documents: readonly { id: string; title: string; type: string; updatedAt: number }[],
	open: (id: string) => void,
): CommandPaletteItem[] =>
	documents.map((document) => ({
		id: `document:${document.id}`,
		group: GROUP_DOCUMENTS,
		title: document.title,
		subtitle: shortAgo(document.updatedAt, Date.now()),
		hint: DOCUMENT_TYPES[document.type] ?? document.type,
		run: () => open(document.id),
	}));

export const roomRows = (rooms: readonly RelayRoom[], open: (name: string) => void): CommandPaletteItem[] =>
	rooms
		.filter((room) => isProjectRoomVisible(room))
		.map((room) => ({
			id: `room:${room.name}`,
			group: GROUP_ROOMS,
			title: `#${room.name}`,
			...(room.topic ? { subtitle: room.topic } : {}),
			hint: room.kind,
			run: () => open(room.name),
		}));

export const nodeRows = (nodes: readonly NodeView[], open: (id: string) => void): CommandPaletteItem[] =>
	nodes.map((view) => {
		const online = view.link.kind === "ready";
		return {
			id: `node:${view.info.id}`,
			group: GROUP_NODES,
			title: view.info.name,
			hint: online ? "Online" : "Offline",
			tone: online ? "green" : "neutral",
			statusLabel: online ? "Online" : "Offline",
			run: () => open(view.info.id),
		};
	});

export const settingsRows = <T extends string>(
	sections: readonly { id: T; label: string }[],
	open: (section: T) => void,
): CommandPaletteItem[] =>
	sections.map((section) => ({
		id: `settings:${section.id}`,
		group: GROUP_SETTINGS,
		title: section.label,
		hint: "Settings",
		run: () => open(section.id),
	}));
