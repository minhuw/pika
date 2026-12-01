import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function log(message: string): void {
	process.stdout.write(`e2e: ${message}\n`);
}

export class CheckFailed extends Error {}

export function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new CheckFailed(message);
}

export function checkEqual(actual: unknown, expected: unknown, message: string): void {
	if (!isDeepStrictEqual(actual, expected)) {
		const show = (value: unknown) => {
			const text = JSON.stringify(value);
			return text && text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text;
		};
		throw new CheckFailed(`${message}\n  expected: ${show(expected)}\n  actual:   ${show(actual)}`);
	}
}

export function checkMatches(text: string, pattern: RegExp, message: string): void {
	if (!pattern.test(text)) {
		const shown = text.length > 500 ? `${text.slice(0, 500)}…` : text;
		throw new CheckFailed(`${message}\n  expected to match: ${String(pattern)}\n  actual: ${JSON.stringify(shown)}`);
	}
}

/** Polls `probe` until it returns a value other than undefined or false; returns that value. */
export async function waitFor<T>(probe: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs: number, label: string, intervalMs = 100): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	for (;;) {
		try {
			const value = await probe();
			if (value !== undefined && value !== false) return value;
		} catch (error) {
			lastError = error;
		}
		if (Date.now() > deadline) {
			throw new CheckFailed(`timed out after ${timeoutMs} ms waiting for ${label}${lastError ? ` (last error: ${(lastError as Error).message})` : ""}`);
		}
		await sleep(intervalMs);
	}
}

export function env(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set; run scripts/e2e.sh`);
	return value;
}

export function envOptional(name: string): string | undefined {
	const value = process.env[name];
	return value && value.length > 0 ? value : undefined;
}

export function sha256Hex(input: string | Uint8Array): string {
	return createHash("sha256").update(input).digest("hex");
}

export function base64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

export function pkcePair(): { verifier: string; challenge: string } {
	const verifier = base64Url(randomBytes(32));
	const challenge = base64Url(createHash("sha256").update(verifier).digest());
	return { verifier, challenge };
}

export function createTempDir(prefix = "pika-e2e-"): string {
	const base = process.env.PIKA_E2E_TMP || tmpdir();
	return mkdtempSync(join(base, prefix));
}

export function removeDir(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
}
