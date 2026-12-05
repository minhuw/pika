import {
	getDesktopBridge,
	pickDesktopDirectory,
	type DesktopLocalNodeStatus,
	type PickDirectoryOptions,
	type PikaDesktopBridge,
} from "../../lib/desktop";
import { readLocal, writeLocal } from "../../lib/storage";
import type { NodeView } from "../client";
import { sanitize, type Checkout } from "../contract";
import { baseName, type NodeFiles } from "../files";
import { type FolderQuickRoot, normalizeFolderPath } from "./FolderPickerDialog";

/** Cryptographic identity of the Desktop app's embedded local pika-node daemon. */
export interface LocalDesktopNodeIdentity {
	fingerprint?: string;
	publicKey?: string;
}

/** Extract normalized cryptographic identity from `electronAPI.localNode.getStatus()`. */
export function extractLocalNodeIdentity(status: DesktopLocalNodeStatus | undefined | null): LocalDesktopNodeIdentity | undefined {
	if (!status) return undefined;
	const fingerprint = status.nodeFingerprint?.trim().toLowerCase() || undefined;
	const publicKey = status.nodePublicKey?.trim() || undefined;
	if (!fingerprint && !publicKey) return undefined;
	return {
		...(fingerprint ? { fingerprint } : {}),
		...(publicKey ? { publicKey } : {}),
	};
}

/**
 * Cryptographically verifies whether `view` is the Desktop app's own local pika-node daemon
 * AND the native directory picker bridge is available.
 * Never guesses by hostname, display name, or node id.
 */
export function isLocalDesktopNode(
	view: Pick<NodeView, "info" | "link" | "pin"> | undefined,
	localIdentity: LocalDesktopNodeIdentity | undefined,
	bridge: PikaDesktopBridge | undefined,
): boolean {
	if (!bridge?.pickDirectory || !view || !localIdentity) return false;
	if (!localIdentity.fingerprint && !localIdentity.publicKey) return false;

	const targetFingerprint = (view.link.kind === "ready" ? view.link.nodeFingerprint : view.pin?.fingerprint)?.trim().toLowerCase();
	if (localIdentity.fingerprint && targetFingerprint) {
		return targetFingerprint === localIdentity.fingerprint;
	}
	if (localIdentity.publicKey && view.info.publicKey) {
		return view.info.publicKey.trim() === localIdentity.publicKey;
	}
	return false;
}

/**
 * Returns a native directory picker callback ONLY when targeting the verified local Desktop node.
 * Returns `undefined` for Web browsers and remote nodes so `FolderPathField` uses `FolderPickerDialog`.
 */
export function makeNativeDirectoryPicker(
	view: Pick<NodeView, "info" | "link" | "pin"> | undefined,
	localIdentity: LocalDesktopNodeIdentity | undefined,
	bridge: PikaDesktopBridge | undefined,
	options?: Omit<PickDirectoryOptions, "defaultPath">,
): ((defaultPath?: string) => Promise<string | null>) | undefined {
	if (!isLocalDesktopNode(view, localIdentity, bridge) || !bridge?.pickDirectory) return undefined;
	const activeBridge = bridge;
	return async (defaultPath?: string): Promise<string | null> => {
		const opts: PickDirectoryOptions = {
			...(defaultPath ? { defaultPath } : {}),
			...(options?.title ? { title: options.title } : {}),
			...(options?.buttonLabel ? { buttonLabel: options.buttonLabel } : {}),
		};
		if (activeBridge === getDesktopBridge()) {
			return pickDesktopDirectory(opts);
		}
		if (!activeBridge.pickDirectory) return null;
		const result = await activeBridge.pickDirectory(opts);
		if (!result || result.canceled) return null;
		const picked = typeof result.path === "string" ? result.path.trim() : "";
		return picked || null;
	};
}

const listFoldersCache = new WeakMap<Pick<NodeFiles, "readDir">, (dir: string) => Promise<string[]>>();

/**
 * Builds a referentially stable `listFolders` callback backed by `files.readDir`.
 * Returns `undefined` when the node is disconnected or a mock `files` lacks `readDir`.
 */
export function makeNodeListFolders(files: Pick<NodeFiles, "readDir"> | undefined): ((dir: string) => Promise<string[]>) | undefined {
	if (!files || typeof files.readDir !== "function") return undefined;
	let cached = listFoldersCache.get(files);
	if (!cached) {
		cached = async (dir: string) =>
			(await files.readDir(dir)).entries.filter((entry) => entry.kind === "dir").map((entry) => entry.name);
		listFoldersCache.set(files, cached);
	}
	return cached;
}

/**
 * Builds deduplicated `quickRoots` for `FolderPathField` / `FolderPickerDialog`:
 * `~` Home first (when non-empty), followed by the target node's existing checkouts.
 */
export function buildQuickRoots(checkouts: readonly Checkout[] | undefined, home?: string): FolderQuickRoot[] {
	const seen = new Set<string>();
	const roots: FolderQuickRoot[] = [];
	const normalizedHome = normalizeFolderPath(home ?? "");
	if (normalizedHome) {
		seen.add(normalizedHome);
		roots.push({ label: "~", path: normalizedHome, kind: "home" });
	}
	if (!checkouts) return roots;
	for (const checkout of checkouts) {
		const abs = normalizeFolderPath(checkout.path);
		if (!abs || seen.has(abs)) continue;
		seen.add(abs);
		const label = sanitize(checkout.name || baseName(abs)) || baseName(abs) || abs;
		roots.push({
			label,
			path: abs,
			kind: checkout.kind === "git" ? "git" : "folder",
		});
	}
	return roots;
}

export const RECENT_FOLDERS_STORAGE_KEY = "pika.workspace.recentFolders.v1";
const MAX_RECENT_FOLDERS = 5;

function readRecentFoldersMap(): Record<string, string[]> {
	const raw = readLocal(RECENT_FOLDERS_STORAGE_KEY);
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const result: Record<string, string[]> = {};
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (!Array.isArray(value)) continue;
			const clean: string[] = [];
			const seen = new Set<string>();
			for (const entry of value) {
				if (typeof entry !== "string") continue;
				const normalized = normalizeFolderPath(entry);
				if (!normalized?.startsWith("/") || seen.has(normalized)) continue;
				seen.add(normalized);
				clean.push(normalized);
				if (clean.length >= MAX_RECENT_FOLDERS) break;
			}
			if (clean.length > 0) result[key] = clean;
		}
		return result;
	} catch {
		return {};
	}
}

/** Load up to 5 recently used custom folders for `nodeKey` from `localStorage`. */
export function loadRecentFolders(nodeKey: string): string[] {
	if (!nodeKey) return [];
	return readRecentFoldersMap()[nodeKey] ?? [];
}

/** Record an absolute custom folder for `nodeKey` (deduped, most-recent first, capped at 5). */
export function saveRecentFolder(nodeKey: string, absPath: string): string[] {
	if (!nodeKey) return [];
	const normalized = normalizeFolderPath(absPath);
	if (!normalized?.startsWith("/")) return loadRecentFolders(nodeKey);
	const map = readRecentFoldersMap();
	const prev = map[nodeKey] ?? [];
	const next = [normalized, ...prev.filter((item) => item !== normalized)].slice(0, MAX_RECENT_FOLDERS);
	map[nodeKey] = next;
	writeLocal(RECENT_FOLDERS_STORAGE_KEY, JSON.stringify(map));
	return next;
}
