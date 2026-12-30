import type { DreamMode, Outcome } from "./dream/run.ts";

export const PIN_ENTRY = "pika-memory";

/** `index` is null when the fetch failed, timed out, or pika was logged out, so the session never gains a section. */
export interface MemoryPin {
	index: string | null;
	archivalCount?: number;
	fetchedAt: string;
	/** Tri-state logical Project binding active when this pin was captured (`string` | `null` explicit unscoped | `undefined` legacy default). */
	projectId?: string | null;
	project?: string;
	repository?: string;
	error?: string;
}

export const DREAM_ENTRY = "pika-memory-dream";

/** Uploaded with the session; holds no note title, hook, or body because public/agent namespaces omit only `pika-memory`. */
export interface DreamRecord {
	leaseId: string; mode: DreamMode; outcome: Outcome; reason: string; startedAt: string; endedAt: string;
	scope?: string; sessions: string[]; batches: number; notesChanged: number; discarded: number; uncertain: number;
	turns: number; tokens: number; childSessionId?: string; model: string;
	changes: { noteId: string; revision: number; action: "save" | "forget"; created: boolean }[];
}
