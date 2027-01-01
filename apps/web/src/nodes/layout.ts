import { storageKey } from "../lib/storage";

export const MAJOR_MODE_VALUES = ["agent", "code", "writing", "browser", "desktop"] as const;
export type MajorMode = (typeof MAJOR_MODE_VALUES)[number];

export const SHELL_DOMAIN_VALUES = ["agents", "conversations", "bots", "chatrooms", "pika", "fleet"] as const;
/** The domains a reload may return to. `documents` is not one: its route says it, and a server may lack it. */
export type StoredDomain = (typeof SHELL_DOMAIN_VALUES)[number];
export type ShellDomain = StoredDomain | "documents";

/** Workspace's pane sizes and v2 shell state, kept per browser. */
export interface NodesLayout {
	/** The sidebar on the left; null until its width was dragged, so that it follows the window. */
	rail: number | null;
	railOpen: boolean;
	/** The explorer and changes on the right. */
	files: number;
	filesOpen: boolean;
	/** Dotfiles in the tree. */
	hidden: boolean;
	/** What the code sidebar shows: the file explorer, workspace search, or git changes. */
	sidebar: "files" | "search" | "changes";
	/** Diffs one column above the other, rather than side by side. */
	diffInline: boolean;
	/** Whether the Agent-mode docked right Session Inspector rail is open. */
	highlightsOpen: boolean;
	/** Whether the composer usage strip stands above the prompt; false keeps the collapsed ring or compact meter. */
	usageStripOpen: boolean;
	/** Whether the Docked Right Agent companion is open in non-Agent Major Modes. */
	companionOpen: boolean;
	/** Active Emacs-inspired Major Mode for the workspace canvas and left sidebar. */
	majorMode: MajorMode;
	/** Active top-level Activity Rail domain. */
	domain: StoredDomain;
	/** Whether Bot Home stands beside the chat, as the owner chose. Folding it for want of room is not a choice. */
	botHomeOpen: boolean;
	/** Bots whose work the owner unfolded in the sidebar. */
	expandedBots: string[];
}

export const LAYOUT_KEY = "pika.nodes.layout";

export const LAYOUT_DEFAULTS: NodesLayout = {
	rail: null,
	railOpen: true,
	files: 300,
	filesOpen: true,
	hidden: false,
	sidebar: "files",
	diffInline: false,
	highlightsOpen: false,
	usageStripOpen: true,
	companionOpen: true,
	majorMode: "agent",
	domain: "agents",
	botHomeOpen: true,
	expandedBots: [],
};

/** Least and most width of each pane, in CSS pixels. */
export const LAYOUT_BOUNDS = {
	rail: [184, 500],
	files: [200, 720],
} as const satisfies Record<"rail" | "files", readonly [number, number]>;

/**
 * The sidebar's width while nobody has dragged it: `wide` in a window of at least `SIDEBAR_WIDE_PX`, `narrow` in one of
 * at most `SIDEBAR_NARROW_PX`.
 */
export const SIDEBAR_WIDTH = { wide: 240, middle: 208, narrow: 184 } as const;
export const SIDEBAR_WIDE_PX = 1400;
export const SIDEBAR_NARROW_PX = 1280;

/** The default until this design. Every change of the layout stored it, so without `railDragged` it is nobody's wish. */
const FORMER_DEFAULT_RAIL = 272;

export const clampWidth = (pane: keyof typeof LAYOUT_BOUNDS, value: number): number => {
	const [min, max] = LAYOUT_BOUNDS[pane];
	return Math.round(Math.min(max, Math.max(min, value)));
};

const isMajorMode = (value: unknown): value is MajorMode =>
	typeof value === "string" && (MAJOR_MODE_VALUES as readonly string[]).includes(value);

const isShellDomain = (value: unknown): value is StoredDomain =>
	typeof value === "string" && (SHELL_DOMAIN_VALUES as readonly string[]).includes(value);

/** The stored layout; a missing, unreadable, or out-of-range value falls back to its default. */
export function loadLayout(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): NodesLayout {
	let stored: Partial<Record<keyof NodesLayout | "railDragged", unknown>> = {};
	try {
		const parsed: unknown = JSON.parse(storage?.getItem(storageKey(LAYOUT_KEY)) ?? "{}");
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as typeof stored;
	} catch {
		// Unreadable: the defaults.
	}
	const width = <P extends keyof typeof LAYOUT_BOUNDS>(pane: P): number | NodesLayout[P] => {
		const value = stored[pane];
		return typeof value === "number" && Number.isFinite(value) ? clampWidth(pane, value) : LAYOUT_DEFAULTS[pane];
	};
	const flag = (
		name: "railOpen" | "filesOpen" | "hidden" | "diffInline" | "highlightsOpen" | "usageStripOpen" | "companionOpen" | "botHomeOpen",
	) => {
		const value = stored[name];
		return typeof value === "boolean" ? value : LAYOUT_DEFAULTS[name];
	};
	const sidebar =
		stored.sidebar === "changes" || stored.sidebar === "files" || stored.sidebar === "search" ? stored.sidebar : LAYOUT_DEFAULTS.sidebar;
	const majorMode = isMajorMode(stored.majorMode) ? stored.majorMode : LAYOUT_DEFAULTS.majorMode;
	const domain = isShellDomain(stored.domain) ? stored.domain : LAYOUT_DEFAULTS.domain;
	const expandedBots = Array.isArray(stored.expandedBots)
		? [...new Set(stored.expandedBots.filter((id): id is string => typeof id === "string" && id !== ""))]
		: [];
	return {
		rail: stored.rail === FORMER_DEFAULT_RAIL && stored.railDragged !== true ? null : width("rail"),
		railOpen: flag("railOpen"),
		files: width("files"),
		filesOpen: flag("filesOpen"),
		hidden: flag("hidden"),
		sidebar,
		diffInline: flag("diffInline"),
		highlightsOpen: flag("highlightsOpen"),
		usageStripOpen: flag("usageStripOpen"),
		companionOpen: flag("companionOpen"),
		majorMode,
		domain,
		botHomeOpen: flag("botHomeOpen"),
		expandedBots,
	};
}

export function saveLayout(layout: NodesLayout, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
	try {
		storage?.setItem(storageKey(LAYOUT_KEY), JSON.stringify({ ...layout, railDragged: layout.rail !== null }));
	} catch {
		// Private browsing or a full quota: the layout lasts for this page only.
	}
}
