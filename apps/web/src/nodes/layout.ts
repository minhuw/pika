import { storageKey } from "../lib/storage";

export const MAJOR_MODE_VALUES = ["agent", "code", "writing", "browser", "desktop"] as const;
export type MajorMode = (typeof MAJOR_MODE_VALUES)[number];

export const SHELL_DOMAIN_VALUES = ["agents", "conversations", "bots", "chatrooms", "pika", "fleet"] as const;
export type ShellDomain = (typeof SHELL_DOMAIN_VALUES)[number];

/** Workspace's pane sizes and v2 shell state, kept per browser. */
export interface NodesLayout {
	/** The agent list on the left. */
	rail: number;
	railOpen: boolean;
	/** The explorer and changes on the right. */
	files: number;
	filesOpen: boolean;
	/** Dotfiles in the tree. */
	hidden: boolean;
	/** What the right sidebar shows: the explorer's tree, or git's changes. */
	sidebar: "files" | "changes";
	/** Diffs one column above the other, rather than side by side. */
	diffInline: boolean;
	/** Whether the Agent-mode docked right Session Inspector rail is open. */
	highlightsOpen: boolean;
	/** Whether the Docked Right Agent companion is open in non-Agent Major Modes. */
	companionOpen: boolean;
	/** Active Emacs-inspired Major Mode for the workspace canvas and left sidebar. */
	majorMode: MajorMode;
	/** Active top-level Activity Rail domain. */
	domain: ShellDomain;
}

/** Full v2 layout or legacy v1 layout object (omitted v2 fields fall back to defaults on load). */
export type NodesLayoutInput = Omit<NodesLayout, "highlightsOpen" | "companionOpen" | "majorMode" | "domain"> &
	Partial<Pick<NodesLayout, "highlightsOpen" | "companionOpen" | "majorMode" | "domain">>;

export const LAYOUT_KEY = "pika.nodes.layout";

export const LAYOUT_DEFAULTS: NodesLayout = {
	rail: 280,
	railOpen: true,
	files: 300,
	filesOpen: true,
	hidden: false,
	sidebar: "files",
	diffInline: false,
	highlightsOpen: false,
	companionOpen: true,
	majorMode: "agent",
	domain: "agents",
};

/** Least and most width of each pane, in CSS pixels. */
export const LAYOUT_BOUNDS = {
	rail: [220, 500],
	files: [200, 720],
} as const satisfies Record<"rail" | "files", readonly [number, number]>;

export const clampWidth = (pane: keyof typeof LAYOUT_BOUNDS, value: number): number => {
	const [min, max] = LAYOUT_BOUNDS[pane];
	return Math.round(Math.min(max, Math.max(min, value)));
};

const isMajorMode = (value: unknown): value is MajorMode =>
	typeof value === "string" && (MAJOR_MODE_VALUES as readonly string[]).includes(value);

const isShellDomain = (value: unknown): value is ShellDomain =>
	typeof value === "string" && (SHELL_DOMAIN_VALUES as readonly string[]).includes(value);

/** The stored layout; a missing, unreadable, or out-of-range value falls back to its default. */
export function loadLayout(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): NodesLayout {
	let stored: Partial<Record<keyof NodesLayout, unknown>> = {};
	try {
		const parsed: unknown = JSON.parse(storage?.getItem(storageKey(LAYOUT_KEY)) ?? "{}");
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as typeof stored;
	} catch {
		// Unreadable: the defaults.
	}
	const width = (pane: keyof typeof LAYOUT_BOUNDS) => {
		const value = stored[pane];
		return typeof value === "number" && Number.isFinite(value) ? clampWidth(pane, value) : LAYOUT_DEFAULTS[pane];
	};
	const flag = (name: "railOpen" | "filesOpen" | "hidden" | "diffInline" | "highlightsOpen" | "companionOpen") => {
		const value = stored[name];
		return typeof value === "boolean" ? value : LAYOUT_DEFAULTS[name];
	};
	const sidebar = stored.sidebar === "changes" || stored.sidebar === "files" ? stored.sidebar : LAYOUT_DEFAULTS.sidebar;
	const majorMode = isMajorMode(stored.majorMode) ? stored.majorMode : LAYOUT_DEFAULTS.majorMode;
	const domain = stored.domain === "workspaces" ? "agents" : isShellDomain(stored.domain) ? stored.domain : LAYOUT_DEFAULTS.domain;
	return {
		rail: width("rail"),
		railOpen: flag("railOpen"),
		files: width("files"),
		filesOpen: flag("filesOpen"),
		hidden: flag("hidden"),
		sidebar,
		diffInline: flag("diffInline"),
		highlightsOpen: flag("highlightsOpen"),
		companionOpen: flag("companionOpen"),
		majorMode,
		domain,
	};
}

export function saveLayout(layout: NodesLayoutInput, storage: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): void {
	try {
		storage?.setItem(storageKey(LAYOUT_KEY), JSON.stringify(layout));
	} catch {
		// Private browsing or a full quota: the layout lasts for this page only.
	}
}
