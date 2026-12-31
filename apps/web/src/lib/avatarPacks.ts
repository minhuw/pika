/**
 * Renderer-facing avatar pack store: a reactive snapshot of the active pack and its resolved 5×5 sheet URL for
 * `AgentFace`. The canonical preference + custom-pack storage lives in `nodes/avatar-packs/customPackStore.ts`
 * (`pika.avatarPackId`, `pika:avatar-pack-change`, IndexedDB `pika-avatar-packs`/`packs`); this module only mirrors
 * that contract with preloaded sheets so faces never flash blank or shift when the pack switches.
 */
import { useSyncExternalStore } from "react";
import type { CSSProperties } from "react";
import {
	AVATAR_PACK_CHANGE_EVENT,
	AVATAR_PACK_STORAGE_KEY,
	BUILT_IN_AVATAR_PACKS,
	type BuiltInAvatarPackId,
	customPackRecordId,
	isBuiltInAvatarPackId,
	readActiveAvatarPackId,
	readCustomPackSheet,
	setActiveAvatarPackId,
	subscribeAvatarPackChange,
} from "../nodes/avatar-packs/customPackStore";

export { AVATAR_PACK_CHANGE_EVENT, AVATAR_PACK_STORAGE_KEY };
export type AvatarPackId = BuiltInAvatarPackId | string;

export interface AvatarPackState {
	activeId: AvatarPackId;
	/** Resolved sprite/sheet URL for a non-model pack (undefined for `model` or an unavailable custom pack). */
	sheet: string | undefined;
	loaded: boolean;
}

function normalizePackId(raw: unknown): AvatarPackId | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith("custom:")) return trimmed;
	return isBuiltInAvatarPackId(trimmed) ? trimmed : undefined;
}

function builtinSprite(id: string): string | undefined {
	return BUILT_IN_AVATAR_PACKS.find((pack) => pack.id === id)?.spriteUrl ?? undefined;
}

/** Preloads and decodes a pack's sprite; resolves true only when the image is genuinely decoded/loaded. */
export async function preloadAvatarPackSheet(url: string | undefined): Promise<boolean> {
	if (!url || typeof Image === "undefined") return true;
	const image = new Image();
	if (typeof image.decode === "function") {
		try {
			image.src = url;
			await image.decode();
			return true;
		} catch {
			return false;
		}
	}
	return await new Promise<boolean>((resolve) => {
		image.onload = () => resolve(true);
		image.onerror = () => resolve(false);
		image.src = url;
	});
}

async function resolveSheet(id: AvatarPackId): Promise<string | undefined> {
	if (id === "model") return undefined;
	const builtIn = builtinSprite(id);
	if (builtIn) return builtIn;
	if (customPackRecordId(id)) {
		const sheet = await readCustomPackSheet(id);
		return sheet ?? undefined;
	}
	return undefined;
}

const initialRaw = readActiveAvatarPackId();
let state: AvatarPackState = {
	activeId: normalizePackId(initialRaw) ?? "model",
	sheet: undefined,
	loaded: false,
};

const listeners = new Set<() => void>();
let preloadSeq = 0;
let subscribed = false;
let suppressOwnChangeEvent = false;

function emit(next: AvatarPackState): void {
	state = next;
	for (const listener of [...listeners]) listener();
}

function update(next: Partial<AvatarPackState>): void {
	emit({ ...state, ...next });
}

async function applyPackId(packId: string, markLoaded = true): Promise<void> {
	const normalized = normalizePackId(packId) ?? "model";
	const seq = ++preloadSeq;
	if (normalized === "model") {
		update({ activeId: "model", sheet: undefined, ...(markLoaded ? { loaded: true } : {}) });
		return;
	}
	const sheet = await resolveSheet(normalized);
	if (seq !== preloadSeq) return;
	if (!sheet) {
		update({ activeId: "model", sheet: undefined, loaded: true });
		return;
	}
	const ok = await preloadAvatarPackSheet(sheet);
	if (seq !== preloadSeq) return;
	if (!ok) {
		// A broken/undecoded sheet falls back cleanly instead of rendering a broken background.
		update({ activeId: "model", sheet: undefined, loaded: true });
		return;
	}
	update({ activeId: normalized, sheet, loaded: true });
}

function ensureSubscribed(): void {
	if (subscribed || typeof window === "undefined") return;
	subscribed = true;
	subscribeAvatarPackChange((packId) => {
		if (suppressOwnChangeEvent) return;
		const normalized = normalizePackId(packId) ?? "model";
		// Any incoming preference change invalidates a pending decode, even when it returns to the displayed pack.
		preloadSeq += 1;
		// Built-in packs only need switching; a custom pack event can also mean its sheet was redrawn or deleted.
		const sameBuiltin =
			normalized === state.activeId && (normalized === "model" || builtinSprite(normalized) === state.sheet);
		if (sameBuiltin) return;
		void applyPackId(normalized);
	});
	void applyPackId(state.activeId, false);
}

export function subscribeAvatarPack(listener: () => void): () => void {
	ensureSubscribed();
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function getAvatarPackState(): AvatarPackState {
	return state;
}

export function useAvatarPackState(): AvatarPackState {
	return useSyncExternalStore(subscribeAvatarPack, getAvatarPackState, getAvatarPackState);
}

/** Switches the active pack after its sprite is decoded and ready; persists and notifies other listeners. */
export async function selectAvatarPack(id: AvatarPackId): Promise<void> {
	const normalized = normalizePackId(id) ?? "model";
	const seq = ++preloadSeq;
	if (normalized === "model") {
		update({ activeId: "model", sheet: undefined, loaded: true });
		suppressOwnChangeEvent = true;
		try {
			setActiveAvatarPackId("model");
		} finally {
			suppressOwnChangeEvent = false;
		}
		return;
	}
	const sheet = await resolveSheet(normalized);
	if (seq !== preloadSeq) return;
	if (!sheet) {
		update({ activeId: "model", sheet: undefined, loaded: true });
		suppressOwnChangeEvent = true;
		try {
			setActiveAvatarPackId("model");
		} finally {
			suppressOwnChangeEvent = false;
		}
		return;
	}
	const ok = await preloadAvatarPackSheet(sheet);
	if (seq !== preloadSeq) return;
	if (!ok) {
		update({ activeId: "model", sheet: undefined, loaded: true });
		suppressOwnChangeEvent = true;
		try {
			setActiveAvatarPackId("model");
		} finally {
			suppressOwnChangeEvent = false;
		}
		return;
	}
	update({ activeId: normalized, sheet, loaded: true });
	suppressOwnChangeEvent = true;
	try {
		setActiveAvatarPackId(normalized);
	} finally {
		suppressOwnChangeEvent = false;
	}
}

/** Deterministic 0..24 slot for an agent without a node-assigned face. */
export function hashAgentId(agentId: string): number {
	let hash = 2166136261;
	for (let i = 0; i < agentId.length; i += 1) {
		hash ^= agentId.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0) % 25;
}

/** `slot = ((face % 25) + 25) % 25` when the node assigned a face, else deterministic agent-id hash. */
export function avatarSlot(face: number | undefined, agentId: string): number {
	if (typeof face === "number" && Number.isFinite(face)) return ((Math.trunc(face) % 25) + 25) % 25;
	return hashAgentId(agentId);
}

/** CSS for one tile of a 5×5 sprite sheet, centered inside the circular face art disc. */
export function avatarSpriteStyle(sheet: string, slot: number): CSSProperties {
	const clamped = ((slot % 25) + 25) % 25;
	return {
		backgroundImage: `url(${sheet})`,
		backgroundSize: "500% 500%",
		backgroundPosition: `${(clamped % 5) * 25}% ${Math.floor(clamped / 5) * 25}%`,
		backgroundRepeat: "no-repeat",
	};
}

/** Resets the renderer snapshot for tests (storage and custom packs stay with `customPackStore`). */
export function resetAvatarPackStoreForTests(): void {
	preloadSeq += 1;
	state = { activeId: normalizePackId(readActiveAvatarPackId()) ?? "model", sheet: undefined, loaded: false };
	for (const listener of [...listeners]) listener();
	if (subscribed) void applyPackId(state.activeId, false);
}
