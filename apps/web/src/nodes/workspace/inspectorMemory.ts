import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { ApiContext } from "../../lib/api";
import type { MemoryNote, MemoryScopeSummary } from "../../lib/types";
import type { AgentAttachEntry } from "../contract";
import { sanitize } from "../contract";
import type { AgentChatroomSummary } from "./hud/types";
import { normalizeProjectMatchKey } from "./inspectorChatrooms";

export const MAX_MEMORY_OVERVIEW_ROWS = 3;

export interface InspectorMemoryItem {
	id: string;
	title: string;
	hook: string;
	body: string;
	scopeKey: string;
	scopeKind: "user" | "project" | "room";
	scopeLabel: string;
	category: string;
	tier: "pinned" | "archival";
	provenance?: "agent" | "dream" | "owner";
	updatedAt: string;
	lastUsedAt?: string | null;
	/** Set when the active session read or saved this note in its own transcript. */
	sessionAction?: "saved" | "read";
	/** Epoch ms of most recent reference (in-session action or server `lastUsedAt`). */
	referredAt: number;
}

export interface SessionMemoryRef {
	id: string;
	action: "saved" | "read";
	at: number;
	inlineNote?: InspectorMemoryItem;
}

export interface ExtractedSessionMemory {
	refs: ReadonlyMap<string, SessionMemoryRef>;
	forgottenIds: ReadonlySet<string>;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function parseTimestampMs(raw: unknown): number {
	if (typeof raw === "number" && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1_000;
	if (typeof raw === "string" && raw.trim()) {
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

function scopeKindOf(raw: unknown): "user" | "project" | "room" {
	return raw === "user" || raw === "room" ? raw : "project";
}

function parseInlineNote(raw: unknown, fallbackAt: number): InspectorMemoryItem | undefined {
	const rec = asRecord(raw);
	if (!rec || typeof rec.id !== "string" || !rec.id.trim()) return undefined;
	const scope = asRecord(rec.scope);
	const scopeKind = scopeKindOf(scope?.kind);
	const scopeLabel =
		typeof scope?.label === "string" && scope.label.trim() ? sanitize(scope.label.trim()) : scopeKind === "user" ? "user" : "project";
	const scopeKey =
		typeof scope?.key === "string" && scope.key.trim() ? scope.key.trim() : scopeKind === "user" ? "user" : `${scopeKind}:${scopeLabel}`;
	const updatedAt = typeof rec.updatedAt === "string" && rec.updatedAt ? rec.updatedAt : new Date(fallbackAt || Date.now()).toISOString();
	return {
		id: rec.id.trim(),
		title: typeof rec.title === "string" ? sanitize(rec.title) : rec.id.trim(),
		hook: typeof rec.hook === "string" ? sanitize(rec.hook) : "",
		body: typeof rec.body === "string" ? sanitize(rec.body) : "",
		scopeKey,
		scopeKind,
		scopeLabel,
		category: typeof rec.category === "string" ? sanitize(rec.category) : "project",
		tier: rec.tier === "archival" ? "archival" : "pinned",
		...(rec.provenance === "agent" || rec.provenance === "dream" || rec.provenance === "owner" ? { provenance: rec.provenance } : {}),
		updatedAt,
		lastUsedAt: updatedAt,
		sessionAction: "saved",
		referredAt: Math.max(fallbackAt, parseTimestampMs(updatedAt)),
	};
}

/**
 * Extracts `memory_read`, `memory_save`, and `memory_forget` references directly from the
 * session's in-memory transcript entries (`AgentThreadState.entries`), with zero network I/O.
 */
export function extractSessionMemoryRefs(entries: readonly AgentAttachEntry[] | undefined): ExtractedSessionMemory {
	const refs = new Map<string, SessionMemoryRef>();
	const forgottenIds = new Set<string>();
	if (!entries || entries.length === 0) return { refs, forgottenIds };

	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index] as unknown as Record<string, unknown>;
		if (!entry || entry.type !== "message") continue;
		const msg = asRecord(entry.message);
		if (!msg || msg.role !== "toolResult" || msg.isError === true) continue;
		const toolName = typeof msg.toolName === "string" ? msg.toolName : "";
		if (toolName !== "memory_read" && toolName !== "memory_save" && toolName !== "memory_forget") continue;
		const details = asRecord(msg.details);
		if (!details) continue;
		const at = parseTimestampMs(msg.timestamp ?? entry.timestamp) || index + 1;

		if (toolName === "memory_forget") {
			const note = asRecord(details.note);
			if (typeof note?.id === "string" && note.id.trim()) {
				const id = note.id.trim();
				forgottenIds.add(id);
				refs.delete(id);
			}
			continue;
		}

		if (toolName === "memory_save") {
			const parsed = parseInlineNote(details.note, at);
			if (parsed) {
				forgottenIds.delete(parsed.id);
				refs.set(parsed.id, { id: parsed.id, action: "saved", at: Math.max(at, parsed.referredAt), inlineNote: parsed });
			}
			continue;
		}

		if (toolName === "memory_read") {
			const noteIds = Array.isArray(details.noteIds) ? details.noteIds : [];
			for (const rawId of noteIds) {
				if (typeof rawId !== "string" || !rawId.trim()) continue;
				const id = rawId.trim();
				if (forgottenIds.has(id)) continue;
				const prev = refs.get(id);
				if (!prev || at >= prev.at) {
					refs.set(id, {
						id,
						action: prev?.action === "saved" ? "saved" : "read",
						at,
						...(prev?.inlineNote ? { inlineNote: prev.inlineNote } : {}),
					});
				}
			}
		}
	}

	return { refs, forgottenIds };
}

function normalizeRoom(name: string): string {
	return name.trim().replace(/^#/, "").toLowerCase();
}

/** Selects only the memory scopes relevant to the current session (`project`, `user`, and joined `room`s). */
export function selectRelevantMemoryScopes(
	scopes: readonly MemoryScopeSummary[],
	opts: {
		projectKey?: string;
		projectName?: string;
		chatrooms?: readonly AgentChatroomSummary[];
	},
): MemoryScopeSummary[] {
	const cleanProjectKey = opts.projectKey?.trim().toLowerCase();
	const normProjectKey = normalizeProjectMatchKey(opts.projectKey);
	const cleanProjectName = opts.projectName?.trim().toLowerCase();
	const joinedRooms = new Set((opts.chatrooms ?? []).map((r) => normalizeRoom(r.room)).filter(Boolean));

	const matchedProject: MemoryScopeSummary[] = [];
	const matchedUser: MemoryScopeSummary[] = [];
	const matchedRooms: MemoryScopeSummary[] = [];

	for (const scope of scopes) {
		if (scope.kind === "user") {
			matchedUser.push(scope);
		} else if (scope.kind === "project") {
			const scopeKeyLower = scope.key.trim().toLowerCase();
			const scopeLabelLower = scope.label.trim().toLowerCase();
			const scopeLabelTail = scopeLabelLower.split("/").filter(Boolean).at(-1) ?? scopeLabelLower;
			const keyMatch = Boolean(
				(cleanProjectKey && scopeKeyLower === cleanProjectKey) ||
					(normProjectKey && normalizeProjectMatchKey(scope.key) === normProjectKey),
			);
			const labelMatch = Boolean(cleanProjectName && (scopeLabelLower === cleanProjectName || scopeLabelTail === cleanProjectName));
			if (keyMatch || labelMatch) matchedProject.push(scope);
		} else if (scope.kind === "room") {
			const labelNorm = normalizeRoom(scope.label);
			const keyNorm = normalizeRoom(scope.key.replace(/^room:/i, ""));
			if (joinedRooms.has(labelNorm) || joinedRooms.has(keyNorm)) matchedRooms.push(scope);
		}
	}

	return [...matchedProject, ...matchedRooms, ...matchedUser];
}

function toInspectorItem(note: MemoryNote, ref?: SessionMemoryRef): InspectorMemoryItem {
	const usedMs = parseTimestampMs(note.lastUsedAt);
	const referredAt = Math.max(ref?.at ?? 0, usedMs);
	return {
		id: note.id,
		title: sanitize(note.title),
		hook: sanitize(note.hook),
		body: sanitize(note.body),
		scopeKey: note.scope.key,
		scopeKind: note.scope.kind,
		scopeLabel: sanitize(note.scope.label),
		category: sanitize(note.category),
		tier: note.tier === "archival" ? "archival" : "pinned",
		provenance: note.provenance,
		updatedAt: note.updatedAt,
		lastUsedAt: note.lastUsedAt ?? null,
		...(ref ? { sessionAction: ref.action } : {}),
		referredAt,
	};
}

export interface InspectorMemoryData {
	loading: boolean;
	scopes: readonly MemoryScopeSummary[];
	/** All memory scopes returned by the server (used as fallback browsing tabs when current project has 0 notes). */
	allScopes: readonly MemoryScopeSummary[];
	/** Strictly notes referenced in this session (`memory_read`/`memory_save`) or marked recently used on the server (`lastUsedAt`). */
	recentlyReferred: readonly InspectorMemoryItem[];
	/** All live notes across loaded scopes, keyed by `scopeKey`, for drill-down browsing. */
	notesByScope: ReadonlyMap<string, readonly InspectorMemoryItem[]>;
	totalScopeNotes: number;
	totalAllNotes: number;
	/** Notes this session explicitly read or saved (`memory_read` / `memory_save`), never account-wide fallback. */
	sessionCount: number;
	hasSessionSave: boolean;
	/** Lazily loads a scope's notes on demand when the user selects an unloaded scope tab in drill-down. */
	loadScope?: (scopeKey: string) => void;
}

/**
 * Lazily loads memory scopes & notes relevant to the current Agent session while the floating
 * Inspector is open, merging in-session `memory_read`/`memory_save` transcript references with
 * server `lastUsedAt` timestamps so the overview stays focused on recently referred-to memory.
 */
export function useInspectorMemory(opts: {
	enabled: boolean;
	entries?: readonly AgentAttachEntry[];
	projectKey?: string;
	projectName?: string;
	chatrooms?: readonly AgentChatroomSummary[];
	injectedMemories?: readonly InspectorMemoryItem[];
}): InspectorMemoryData {
	const api = useContext(ApiContext);
	const [loading, setLoading] = useState(false);
	const [allScopes, setAllScopes] = useState<readonly MemoryScopeSummary[]>([]);
	const [rawNotesByScope, setRawNotesByScope] = useState<ReadonlyMap<string, readonly MemoryNote[]>>(() => new Map());

	const extracted = useMemo(() => extractSessionMemoryRefs(opts.entries), [opts.entries]);
	const roomKeySig = useMemo(
		() =>
			(opts.chatrooms ?? [])
				.map((r) => normalizeRoom(r.room))
				.sort()
				.join(","),
		[opts.chatrooms],
	);

	// Re-fetch when the Inspector opens, scope identity changes, or a new save/read/forget lands in this session.
	const refSig = useMemo(
		() =>
			`${extracted.refs.size}:${extracted.forgottenIds.size}:${[...extracted.refs.values()].map((r) => `${r.id}:${r.action}`).join(",")}`,
		[extracted],
	);

	useEffect(() => {
		if (!opts.enabled || !api || opts.injectedMemories !== undefined) return;
		let cancelled = false;
		setLoading(true);
		void api
			.memoryScopes()
			.then(async (res) => {
				if (cancelled) return;
				const scopes = res.scopes ?? [];
				setAllScopes(scopes);
				const relevant = selectRelevantMemoryScopes(scopes, {
					...(opts.projectKey ? { projectKey: opts.projectKey } : {}),
					...(opts.projectName ? { projectName: opts.projectName } : {}),
					...(opts.chatrooms ? { chatrooms: opts.chatrooms } : {}),
				});
				const results = await Promise.all(
					relevant.map(async (scope) => {
						try {
							const data = await api.memoryNotes(scope.key);
							return [scope.key, (data.notes ?? []).filter((n) => !n.deletedAt)] as const;
						} catch {
							return [scope.key, [] as readonly MemoryNote[]] as const;
						}
					}),
				);
				if (cancelled) return;
				setRawNotesByScope(new Map(results));
			})
			.catch(() => {
				// Ignore transient/offline memory errors in the optional floating Inspector.
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [opts.enabled, api, opts.injectedMemories, opts.projectKey, opts.projectName, roomKeySig, refSig]);

	const loadScope = useCallback(
		(scopeKey: string) => {
			if (!api || !scopeKey || rawNotesByScope.has(scopeKey)) return;
			setLoading(true);
			void api
				.memoryNotes(scopeKey)
				.then((data) => {
					const live = (data.notes ?? []).filter((n) => !n.deletedAt);
					setRawNotesByScope((prev) => {
						const next = new Map(prev);
						next.set(scopeKey, live);
						return next;
					});
				})
				.catch(() => {
					// Ignore transient/offline memory errors in the optional floating Inspector.
				})
				.finally(() => {
					setLoading(false);
				});
		},
		[api, rawNotesByScope],
	);

	return useMemo<InspectorMemoryData>(() => {
		if (opts.injectedMemories !== undefined) {
			const byScope = new Map<string, InspectorMemoryItem[]>();
			const scopeMap = new Map<string, MemoryScopeSummary>();
			for (const item of opts.injectedMemories) {
				const arr = byScope.get(item.scopeKey) ?? [];
				arr.push(item);
				byScope.set(item.scopeKey, arr);
				const cur = scopeMap.get(item.scopeKey);
				if (cur) {
					cur.noteCount += 1;
				} else {
					scopeMap.set(item.scopeKey, {
						key: item.scopeKey,
						kind: item.scopeKind,
						label: item.scopeLabel,
						noteCount: 1,
						updatedAt: item.updatedAt,
					});
				}
			}
			const recent = opts.injectedMemories
				.filter((m) => Boolean(m.sessionAction) || Boolean(m.lastUsedAt) || m.referredAt > 0)
				.slice()
				.sort((a, b) => Number(Boolean(b.sessionAction)) - Number(Boolean(a.sessionAction)) || b.referredAt - a.referredAt);
			const scopesList = [...scopeMap.values()];
			return {
				loading: false,
				scopes: scopesList,
				allScopes: scopesList,
				recentlyReferred: recent,
				notesByScope: byScope,
				totalScopeNotes: opts.injectedMemories.length,
				totalAllNotes: opts.injectedMemories.length,
				sessionCount: recent.filter((m) => Boolean(m.sessionAction)).length,
				hasSessionSave: recent.some((m) => m.sessionAction === "saved"),
			};
		}

		const relevantScopes = selectRelevantMemoryScopes(allScopes, {
			...(opts.projectKey ? { projectKey: opts.projectKey } : {}),
			...(opts.projectName ? { projectName: opts.projectName } : {}),
			...(opts.chatrooms ? { chatrooms: opts.chatrooms } : {}),
		});

		const notesByScope = new Map<string, InspectorMemoryItem[]>();
		const seenIds = new Set<string>();
		const recentList: InspectorMemoryItem[] = [];
		const relevantKeySet = new Set(relevantScopes.map((s) => s.key));

		for (const [scopeKey, raw] of rawNotesByScope.entries()) {
			const isRelevant = relevantKeySet.has(scopeKey);
			const mapped: InspectorMemoryItem[] = [];
			for (const note of raw) {
				if (note.deletedAt || extracted.forgottenIds.has(note.id)) continue;
				const ref = extracted.refs.get(note.id);
				const item = toInspectorItem(note, ref);
				mapped.push(item);
				if (isRelevant) {
					seenIds.add(item.id);
					if (ref || item.lastUsedAt) {
						recentList.push(item);
					}
				}
			}
			notesByScope.set(scopeKey, mapped);
		}

		const effectiveScopes = [...relevantScopes];
		const knownScopeKeys = new Set(effectiveScopes.map((s) => s.key));

		// Include newly saved in-session notes even before server notes refresh.
		for (const ref of extracted.refs.values()) {
			if (seenIds.has(ref.id) || extracted.forgottenIds.has(ref.id) || !ref.inlineNote) continue;
			const item = ref.inlineNote;
			seenIds.add(item.id);
			recentList.push(item);
			const bucket = notesByScope.get(item.scopeKey) ?? [];
			bucket.unshift(item);
			notesByScope.set(item.scopeKey, bucket);
			if (!knownScopeKeys.has(item.scopeKey)) {
				knownScopeKeys.add(item.scopeKey);
				effectiveScopes.push({
					key: item.scopeKey,
					kind: item.scopeKind,
					label: item.scopeLabel,
					noteCount: bucket.length,
					updatedAt: item.updatedAt,
				});
			}
		}

		recentList.sort((a, b) => {
			const aSession = a.sessionAction === "saved" ? 2 : a.sessionAction === "read" ? 1 : 0;
			const bSession = b.sessionAction === "saved" ? 2 : b.sessionAction === "read" ? 1 : 0;
			if (aSession !== bSession) return bSession - aSession;
			return b.referredAt - a.referredAt;
		});

		const totalScopeNotes = Math.max(
			recentList.length,
			effectiveScopes.reduce((sum, scope) => {
				const loaded = notesByScope.get(scope.key);
				return sum + (loaded ? loaded.length : scope.noteCount);
			}, 0),
		);

		const mergedAllScopes = [...effectiveScopes];
		for (const scope of allScopes) {
			if (!knownScopeKeys.has(scope.key)) mergedAllScopes.push(scope);
		}
		const totalAllNotes = Math.max(
			totalScopeNotes,
			mergedAllScopes.reduce((sum, scope) => {
				const loaded = notesByScope.get(scope.key);
				return sum + (loaded ? loaded.length : scope.noteCount);
			}, 0),
		);

		return {
			loading,
			scopes: effectiveScopes,
			allScopes: mergedAllScopes,
			recentlyReferred: recentList,
			notesByScope,
			totalScopeNotes,
			totalAllNotes,
			sessionCount: recentList.filter((m) => Boolean(m.sessionAction)).length,
			hasSessionSave: recentList.some((m) => m.sessionAction === "saved"),
			loadScope,
		};
	}, [opts.injectedMemories, allScopes, rawNotesByScope, extracted, loading, opts.projectKey, opts.projectName, opts.chatrooms, loadScope]);
}
