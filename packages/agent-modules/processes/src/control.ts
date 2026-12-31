import { withUserStop, type SharedState } from "./state.ts";
import type { LaunchGate, ProcessInfo, ProcessManager } from "./types.ts";

/** Bounded log tail defaults for direct process control (also mirrored by the protocol schema). */
export const DEFAULT_LOG_TAIL_BYTES = 16_384;
export const MAX_LOG_TAIL_BYTES = 65_536;

export type ProcessControlAction = "stop" | "restart" | "logs";
export type ProcessControlErrorCode = "not_found" | "forbidden" | "io" | "busy";

export class ProcessControlError extends Error {
	readonly code: ProcessControlErrorCode;
	constructor(code: ProcessControlErrorCode, message: string) {
		super(message);
		this.code = code;
	}
}

export interface ProcessControlInput {
	manager: ProcessManager;
	state: SharedState;
	action: ProcessControlAction;
	processId: string;
	/** Sessions (current root + active child sessions) whose processes may be controlled. */
	allowedOwners: ReadonlySet<string>;
	tailBytes?: number;
	/** Resolves the owning session's current launch gate exactly like `process_restart`. */
	resolveLaunchGate?: (ownerSessionId: string) => Promise<LaunchGate | undefined> | LaunchGate | undefined;
	redactLogs?: (text: string) => string;
}

export interface ProcessControlOutcome {
	process: ProcessInfo;
	logs?: string;
	truncated?: boolean;
	nextCursor?: number;
}

/** Keeps the last `maxBytes` UTF-8 bytes without splitting a multi-byte code point or surrogate pair. */
export function tailUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const limit = Math.max(0, Math.floor(maxBytes));
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= limit) return { text, truncated: false };
	if (limit === 0) return { text: "", truncated: true };
	let start = buf.length - limit;
	while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
	return { text: buf.subarray(start).toString("utf8"), truncated: true };
}

function findOwnedProcess(manager: ProcessManager, processId: string, allowedOwners: ReadonlySet<string>): ProcessInfo {
	const found = manager.list().find((process) => process.id === processId && !process.attached);
	if (!found || !allowedOwners.has(found.owner)) {
		throw new ProcessControlError("not_found", `Unknown process "${processId}" for this session.`);
	}
	return found;
}

/**
 * Applies a direct owner control action to a managed process strictly scoped to the
 * target agent's active session owners. Never resolves processes by name and never
 * bypasses the owning session's current sandbox/launch gate on restart.
 */
export async function controlProcess(input: ProcessControlInput): Promise<ProcessControlOutcome> {
	const { manager, state, action, processId, allowedOwners } = input;
	const target = findOwnedProcess(manager, processId, allowedOwners);

	if (action === "logs") {
		const requested = input.tailBytes ?? DEFAULT_LOG_TAIL_BYTES;
		const maxBytes = Math.min(MAX_LOG_TAIL_BYTES, Math.max(1, Math.floor(Number.isFinite(requested) ? requested : DEFAULT_LOG_TAIL_BYTES)));
		const tail = await manager.tailLog(target.id, maxBytes);
		const redacted = input.redactLogs ? input.redactLogs(tail.text) : tail.text;
		const capped = tailUtf8Bytes(redacted, maxBytes);
		let current = target;
		try {
			current = manager.get(target.id);
		} catch {
			// The process was evicted while its log tail was being read; report the last snapshot.
		}
		return {
			process: current,
			logs: capped.text,
			truncated: tail.truncated || tail.totalBytes > maxBytes || capped.truncated,
			nextCursor: tail.nextCursor,
		};
	}

	if (action === "stop") {
		const result = await withUserStop(target.id, () => manager.stop(target.id), state);
		if (result.outcome === "stuck") {
			throw new ProcessControlError("io", `Process "${target.name}" survived SIGKILL; its process group is still alive.`);
		}
		return { process: result.process };
	}

	// Restart: resolve the owning session's fresh launch gate BEFORE touching the live process.
	// `null` explicitly records that the current live policy is unsandboxed (ON→OFF must not
	// fall back to the stale gate captured when the process started under sandbox).
	const gate = input.resolveLaunchGate ? ((await input.resolveLaunchGate(target.owner)) ?? null) : undefined;
	const restarted = await withUserStop(target.id, () => manager.restart(target.id, undefined, gate), state);
	return { process: restarted };
}
