import { createHash } from "node:crypto";
import { STEP_KEY_VERSION } from "../config.ts";

export const stableJson = (value: unknown): string => stable(value) ?? "null";

function stable(value: unknown): string | undefined {
	if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	const json = (value as { toJSON?: () => unknown }).toJSON;
	if (typeof json === "function") return stable(json.call(value));
	if (Array.isArray(value)) return `[${value.map((item) => stable(item) ?? "null").join(",")}]`;
	const members: string[] = [];
	for (const key of Object.keys(value).sort()) {
		const item = stable((value as Record<string, unknown>)[key]);
		if (item !== undefined) members.push(`${JSON.stringify(key)}:${item}`);
	}
	return `{${members.join(",")}}`;
}

export const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
export const hashParts = (...parts: string[]): string => sha256Hex(JSON.stringify(parts));
export const stepId = (kind: string, role: string, prompt: string): string => hashParts(kind, role, prompt).slice(0, 12);

interface FingerprintInput {
	kind: string; role: string; roleSha: string; prompt: string; schema?: object; write: boolean; base: string;
	gates: ReadonlyArray<{ id: string; command: string }>;
}

export function stepFingerprint({ kind, role, roleSha, prompt, schema, write, base, gates }: FingerprintInput): string {
	return sha256Hex(stableJson({ keyVersion: STEP_KEY_VERSION, kind, role, roleSha, prompt, schema, write, base, gates: gates.map(({ id, command }) => ({ id, command })) }));
}

const MAX_KEY_ID = 64;

export function stepKey(id: string, occurrence: number): string {
	if (!Number.isSafeInteger(occurrence) || occurrence < 0) throw new Error(`invalid step occurrence: ${occurrence}`);
	let safe = id.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/\.{2,}/g, (dots) => "_".repeat(dots.length)).replace(/^[.-]/, "_");
	if (safe !== id || !safe || safe.length > MAX_KEY_ID || /[A-Z]/.test(safe)) safe = `${safe.slice(0, MAX_KEY_ID - 9)}_${sha256Hex(id).slice(0, 8)}`;
	return `${safe}-${occurrence}`;
}

export const isStepKey = (key: string): boolean =>
	key.length <= MAX_KEY_ID + 21 && /^[A-Za-z0-9_][A-Za-z0-9_.-]*-\d+$/.test(key) && !key.includes("..");

export const integrationKey = (from: string, source: string, message: string): string => hashParts(from, source, message);

export class Occurrences {
	readonly #seen = new Map<string, number>();
	next(id: string, fingerprint: string): number {
		const key = JSON.stringify([id, fingerprint]), count = this.#seen.get(key) ?? 0;
		this.#seen.set(key, count + 1);
		return count;
	}
}
