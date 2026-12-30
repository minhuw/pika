import { storageKey } from "../../lib/storage";

/** Emacs-inspired mutually exclusive Workspace v2 Major Modes (`docs/specs/DESIGN_SYSTEM.md`, "Bar"). */
export type MajorMode = "agent" | "code" | "writing" | "browser" | "desktop";

/** The places of the app in the sidebar (`RFC-008` §4.5, `docs/specs/DESIGN_SYSTEM.md`, "Sidebar", `docs/specs/BOTS.md`). */
export type ShellDomain = "agents" | "conversations" | "bots" | "chatrooms" | "documents" | "pika" | "fleet";

export interface MajorModeMeta {
	id: MajorMode;
	label: string;
	shortLabel: string;
	sidebarHeading: string;
	shortcutHint: string;
}

export const DEFAULT_MAJOR_MODE: MajorMode = "agent";
export const DEFAULT_SHELL_DOMAIN: ShellDomain = "agents";
export const SESSION_MAJOR_MODES_KEY = "pika.workspace.sessionMajorModes.v1";
export const MAX_SESSION_MAJOR_MODES = 200;

export const MAJOR_MODES: readonly MajorModeMeta[] = [
	{ id: "agent", label: "Agent", shortLabel: "Agent", sidebarHeading: "Agents", shortcutHint: "⌘1" },
	{ id: "code", label: "Code", shortLabel: "Code", sidebarHeading: "Explorer", shortcutHint: "⌘2" },
	{ id: "writing", label: "Writing", shortLabel: "Write", sidebarHeading: "Document", shortcutHint: "⌘3" },
	{ id: "browser", label: "Browser", shortLabel: "Browser", sidebarHeading: "Browser", shortcutHint: "⌘4" },
	{ id: "desktop", label: "Desktop", shortLabel: "Desktop", sidebarHeading: "Displays", shortcutHint: "⌘5" },
] as const;

const MAJOR_MODE_SET: ReadonlySet<string> = new Set<MajorMode>(["agent", "code", "writing", "browser", "desktop"]);
const SHELL_DOMAIN_SET: ReadonlySet<string> = new Set<ShellDomain>([
	"agents",
	"conversations",
	"bots",
	"chatrooms",
	"documents",
	"pika",
	"fleet",
]);
const MAJOR_MODE_BY_ID: Readonly<Record<MajorMode, MajorModeMeta>> = {
	agent: MAJOR_MODES[0],
	code: MAJOR_MODES[1],
	writing: MAJOR_MODES[2],
	browser: MAJOR_MODES[3],
	desktop: MAJOR_MODES[4],
};

export function isMajorMode(value: unknown): value is MajorMode {
	return typeof value === "string" && MAJOR_MODE_SET.has(value);
}

export function isShellDomain(value: unknown): value is ShellDomain {
	return typeof value === "string" && SHELL_DOMAIN_SET.has(value);
}

export function getMajorModeMeta(mode: MajorMode): MajorModeMeta {
	return MAJOR_MODE_BY_ID[mode];
}

function resolveStorage<T>(storage: T | null | undefined): T | undefined {
	if (storage !== undefined) return storage ?? undefined;
	try {
		return globalThis.localStorage as unknown as T | undefined;
	} catch {
		return undefined;
	}
}

function readStoredMap(storage: Pick<Storage, "getItem"> | undefined): Record<string, MajorMode> {
	if (!storage) return {};
	let raw: string | null = null;
	try {
		raw = storage.getItem(storageKey(SESSION_MAJOR_MODES_KEY));
	} catch {
		return {};
	}
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, MajorMode> = {};
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			const cleanKey = key.trim();
			if (cleanKey && isMajorMode(value)) {
				out[cleanKey] = value;
			}
		}
		return out;
	} catch {
		return {};
	}
}

/**
 * Loads the last remembered Major Mode for an Agent session key (e.g. `${nodeId}:${agentId}`),
 * defaulting cleanly to `"agent"` when missing, corrupt, or when storage is unavailable.
 */
export function loadSessionMajorMode(sessionKey: string | undefined, storage?: Pick<Storage, "getItem"> | null): MajorMode {
	const cleanKey = sessionKey?.trim();
	if (!cleanKey) return DEFAULT_MAJOR_MODE;
	const map = readStoredMap(resolveStorage(storage));
	return map[cleanKey] ?? DEFAULT_MAJOR_MODE;
}

/**
 * Persists a session's active Major Mode into base-scoped `localStorage`, bounding total stored
 * entries to `MAX_SESSION_MAJOR_MODES` (most-recently-updated kept) and ignoring private/quota errors.
 */
export function saveSessionMajorMode(
	sessionKey: string | undefined,
	mode: MajorMode,
	storage?: Pick<Storage, "getItem" | "setItem"> | null,
): void {
	const cleanKey = sessionKey?.trim();
	if (!cleanKey || !isMajorMode(mode)) return;
	const store = resolveStorage(storage);
	if (!store) return;

	const current = readStoredMap(store);
	delete current[cleanKey];
	current[cleanKey] = mode;

	const entries = Object.entries(current);
	const bounded =
		entries.length > MAX_SESSION_MAJOR_MODES ? Object.fromEntries(entries.slice(entries.length - MAX_SESSION_MAJOR_MODES)) : current;

	try {
		store.setItem(storageKey(SESSION_MAJOR_MODES_KEY), JSON.stringify(bounded));
	} catch {
		// Private browsing or quota full: keep in-memory state cleanly.
	}
}
