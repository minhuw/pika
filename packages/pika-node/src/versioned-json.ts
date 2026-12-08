/**
 * Shared `COMPATIBILITY.md` §1.4 forward-safe versioned JSON state persistence helper:
 * - Protects unknown future schema versions (`version !== 1`) from destructive overwrite on rollback.
 * - Preserves unknown optional top-level and per-record fields round-trip within schema version `1`.
 */
import { existsSync, readFileSync } from "node:fs";
import { writeAtomic } from "./paths.ts";

export const CURRENT_STATE_SCHEMA_VERSION = 1;

export type VersionedJsonReadResult =
	| { status: "missing" }
	| { status: "ok"; data: Record<string, unknown> }
	| { status: "unsupported_version"; version: unknown; reason: string }
	| { status: "invalid"; reason: string };

/**
 * Extracts unknown own properties from `raw` (not in `knownKeys` or optional `excludedKeys`)
 * so same-schema additive fields from newer builds survive a load -> modify -> save round-trip.
 */
export function extractUnknownFields(
	raw: unknown,
	knownKeys: ReadonlySet<string>,
	excludedKeys?: ReadonlySet<string>,
): Record<string, unknown> {
	const extras: Record<string, unknown> = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return extras;
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (knownKeys.has(key) || excludedKeys?.has(key) || value === undefined) continue;
		extras[key] = value;
	}
	return extras;
}

/**
 * Reads a schema-versioned JSON object file (`{ version: 1, ... }`).
 * Distinguishes missing files, unsupported schema versions (`version !== expectedVersion`),
 * and malformed JSON / non-object / unversioned payloads.
 */
export function readVersionedJson(
	filePath: string,
	expectedVersion: number = CURRENT_STATE_SCHEMA_VERSION,
): VersionedJsonReadResult {
	if (!existsSync(filePath)) return { status: "missing" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	} catch (error) {
		return {
			status: "invalid",
			reason: `${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return {
			status: "invalid",
			reason: `${filePath}: expected { "version": ${expectedVersion}, ... }`,
		};
	}
	const data = parsed as Record<string, unknown>;
	if (data.version !== expectedVersion) {
		if (data.version !== undefined) {
			return {
				status: "unsupported_version",
				version: data.version,
				reason: `unsupported schema version ${String(data.version)} (supported: ${expectedVersion})`,
			};
		}
		return {
			status: "invalid",
			reason: `${filePath}: expected { "version": ${expectedVersion}, ... }`,
		};
	}
	return { status: "ok", data };
}

/**
 * Strict fail-closed loader for critical node state files (`config.json`, `clients.json`, `pending.json`):
 * returns `undefined` when missing, throws on malformed JSON or unsupported schema version.
 */
export function loadVersionedJsonStrict(
	filePath: string,
	expectedVersion: number = CURRENT_STATE_SCHEMA_VERSION,
): Record<string, unknown> | undefined {
	const result = readVersionedJson(filePath, expectedVersion);
	if (result.status === "missing") return undefined;
	if (result.status === "ok") return result.data;
	if (result.status === "unsupported_version") {
		throw new Error(`${filePath}: ${result.reason}`);
	}
	throw new Error(result.reason);
}

/**
 * Atomically writes a schema-versioned JSON object (`version: 1`) while enforcing rollback write-protection:
 * - Refuses to overwrite when `writeProtectedReason` is set or (with `checkDiskVersion`) disk holds a future version.
 * - Always stamps `version: expectedVersion` (default `1`) and merges `extras` underneath known fields.
 */
export function writeVersionedJson(
	filePath: string,
	payload: Record<string, unknown>,
	options: {
		extras?: Record<string, unknown>;
		writeProtectedReason?: string;
		checkDiskVersion?: boolean;
		expectedVersion?: number;
		mode?: number;
		log?: (line: string) => void;
		label?: string;
	} = {},
): { written: boolean; writeProtectedReason?: string } {
	const expectedVersion = options.expectedVersion ?? CURRENT_STATE_SCHEMA_VERSION;
	let protectedReason = options.writeProtectedReason;
	if (!protectedReason && options.checkDiskVersion) {
		const disk = readVersionedJson(filePath, expectedVersion);
		if (disk.status === "unsupported_version") {
			protectedReason = disk.reason;
		}
	}
	if (protectedReason) {
		options.log?.(`skipped persisting ${filePath}: ${protectedReason}`);
		return { written: false, writeProtectedReason: protectedReason };
	}
	const serialized: Record<string, unknown> = {
		...(options.extras ?? {}),
		...payload,
		version: expectedVersion,
	};
	try {
		writeAtomic(filePath, `${JSON.stringify(serialized, null, 2)}\n`, options.mode ?? 0o600);
		return { written: true };
	} catch (error) {
		if (options.log) {
			options.log(`failed to persist ${options.label ?? filePath}: ${error instanceof Error ? error.message : String(error)}`);
			return { written: false };
		}
		throw error;
	}
}
