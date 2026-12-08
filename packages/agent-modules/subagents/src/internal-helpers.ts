import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abortable.js";
import { type ModelRegistry, resolveModel } from "./model-resolver.js";
import type { AgentRecord } from "./types.js";

export const CHILD_SHUTDOWN_TIMEOUT_MS = 3_000;

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function isActiveStatus(status: string): boolean {
	return status === "running" || status === "queued";
}

export function isTerminalFailureStatus(status: string): boolean {
	return status === "error" || status === "stopped" || status === "aborted";
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function flushOutputCleanup(record: Pick<AgentRecord, "outputCleanup">): void {
	if (!record.outputCleanup) return;
	try {
		record.outputCleanup();
	} catch {
		/* ignore */
	}
	record.outputCleanup = undefined;
}

/** Resolve a configured model string, silently keeping `fallback` when unavailable. */
export function resolveConfiguredModel(
	modelInput: string | undefined,
	fallback: Model<any> | undefined,
	registry: ModelRegistry,
): Model<any> | undefined {
	if (!modelInput) return fallback;
	const resolved = resolveModel(modelInput, registry);
	return typeof resolved === "string" ? fallback : resolved;
}

/** Emit bounded `session_shutdown` on a child session's extension runner, then dispose. */
export async function shutdownChildSessionImpl(session: AgentSession | undefined, timeoutMs = CHILD_SHUTDOWN_TIMEOUT_MS): Promise<void> {
	try {
		const runner = session?.extensionRunner;
		if (runner?.hasHandlers?.("session_shutdown")) {
			await Promise.race([
				runner.emit({ type: "session_shutdown", reason: "quit" }),
				new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
			]);
		}
	} catch {
		/* ignore */
	}
	try {
		session?.dispose?.();
	} catch {
		/* ignore */
	}
}

/**
 * Wait through queued → async startup → running promise for a record.
 * Returns any non-abort startup error message so callers can surface it.
 */
export async function waitForRecordSettlement(
	record: Pick<AgentRecord, "id" | "status" | "startGate" | "promise">,
	awaitStartup: (id: string) => Promise<void>,
	signal: AbortSignal | undefined,
	pollMs: number,
): Promise<string | undefined> {
	let startupError: string | undefined;
	while (record.status === "queued") {
		await abortable(record.startGate ?? new Promise<void>((resolve) => setTimeout(resolve, pollMs)), signal);
	}
	if (record.status === "running" && !record.promise) {
		try {
			await abortable(awaitStartup(record.id), signal);
		} catch (err) {
			if (signal?.aborted) throw signal.reason;
			startupError = errorMessage(err);
		}
	}
	if (record.promise) await abortable(record.promise, signal);
	return startupError;
}
