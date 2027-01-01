/**
 * Which automatic versions to let go. Text and table documents share the rule: everything younger than 48 hours stays,
 * then the newest of each UTC hour until 30 days, then the newest of each UTC day. Named versions and versions that
 * the revert log still needs never go, and the newest version always stays so the next edit has a base.
 */
import { type DocumentVersion, DOCUMENT_LIMITS as LIMITS } from "./types.ts";

export interface RetentionVersion {
	id: string;
	createdAt: number;
	kind: DocumentVersion["kind"];
	name?: string;
	/** Bytes counted against the budget; absent or 0 for none. */
	bytes?: number;
}

export interface RetentionOptions {
	now: number;
	/** Version ids that the revert log or undo chain still needs. */
	protectedIds?: ReadonlySet<string>;
	/** Total bytes of automatic versions to keep. Undefined: no byte budget. */
	byteBudget?: number;
	recentMs?: number;
	hourlyMs?: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function isNamedVersion(version: Pick<RetentionVersion, "name">): boolean {
	return typeof version.name === "string" && version.name.length > 0;
}

/** Unnamed and not protected. */
export function isDroppableVersion(version: RetentionVersion, protectedIds?: ReadonlySet<string>): boolean {
	return !isNamedVersion(version) && !protectedIds?.has(version.id);
}

/** Unprotected automatic versions, oldest first, never the newest of all. */
export function droppableVersions<V extends RetentionVersion>(versions: readonly V[], protectedIds?: ReadonlySet<string>): V[] {
	const newest = versions.length - 1;
	return versions.filter((version, index) => index !== newest && isDroppableVersion(version, protectedIds));
}

/** Ids of the versions to drop, oldest first. `versions` is oldest first, as every authority lists them. */
export function selectVersionsToDrop(versions: readonly RetentionVersion[], options: RetentionOptions): string[] {
	const { now } = options;
	const recentMs = options.recentMs ?? LIMITS.versionRecentMs;
	const hourlyMs = options.hourlyMs ?? LIMITS.versionHourlyMs;
	const protectedIds = options.protectedIds;
	const dropped = new Set<string>();
	const seenHours = new Set<number>();
	const seenDays = new Set<number>();
	// Newest first: the first automatic version seen in a bucket is the last of it.
	for (let index = versions.length - 1; index >= 0; index--) {
		const version = versions[index]!;
		if (isNamedVersion(version)) continue;
		const age = now - version.createdAt;
		if (!Number.isFinite(age) || age <= recentMs) continue;
		if (age <= hourlyMs) {
			const bucket = Math.floor(version.createdAt / HOUR_MS);
			if (seenHours.has(bucket)) {
				if (isDroppableVersion(version, protectedIds)) dropped.add(version.id);
			} else seenHours.add(bucket);
			continue;
		}
		const bucket = Math.floor(version.createdAt / DAY_MS);
		if (seenDays.has(bucket)) {
			if (isDroppableVersion(version, protectedIds)) dropped.add(version.id);
		} else seenDays.add(bucket);
	}
	const budget = options.byteBudget;
	if (budget !== undefined && Number.isFinite(budget)) {
		let total = 0;
		for (const version of versions) if (!isNamedVersion(version) && !dropped.has(version.id)) total += version.bytes ?? 0;
		for (const version of droppableVersions(versions, protectedIds)) {
			if (total <= budget) break;
			if (dropped.has(version.id)) continue;
			dropped.add(version.id);
			total -= version.bytes ?? 0;
		}
	}
	return versions.filter((version) => dropped.has(version.id)).map((version) => version.id);
}

export const VERSION_SUMMARY_CHARS = 140;
const SENSITIVE_KEY = "[A-Za-z0-9_.-]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API[_-]?KEY|APIKEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|AUTH(?:ORIZATION)?)(?![A-Za-z])[A-Za-z0-9_.-]*";
const SECRET_PATTERNS: readonly [RegExp, string][] = [
	// Credentials embedded in a URL are redacted.
	[/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@"],
	[/\bpkn_[A-Za-z0-9_-]+/g, "[redacted]"],
	[/\bpko_[A-Za-z0-9_-]+/g, "[redacted]"],
	[/\bpkp_[A-Za-z0-9_-]+/g, "[redacted]"],
	[/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"],
	[/\b(?:sk|pk|ghp|gho|ghs|ghu|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{6,}\b/g, "[redacted]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
	// Ordinary assignments and headers: KEY=value / KEY: value where the key names a credential.
	[new RegExp(`(["\']?)(${SENSITIVE_KEY})\\1(\\s*[=:]\\s*)(?:"[^"]*"|\'[^\']*\'|[^\\s,;]+)`, "gi"), "$1$2$1$3[redacted]"],
];

/** One line, no control characters, common credentials hidden, at most 140 characters. */
export function cleanVersionSummary(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	let text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
	if (!text) return undefined;
	for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
	text = text.trim();
	if (!text) return undefined;
	if (text.length > VERSION_SUMMARY_CHARS) text = `${text.slice(0, VERSION_SUMMARY_CHARS - 1).trimEnd()}…`;
	return text;
}
