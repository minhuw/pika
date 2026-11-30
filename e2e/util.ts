import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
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

export function checkIncludes(haystack: string, needle: string, message: string): void {
	if (!haystack.includes(needle)) {
		const shown = haystack.length > 500 ? `${haystack.slice(0, 500)}…` : haystack;
		throw new CheckFailed(`${message}\n  expected to include: ${JSON.stringify(needle)}\n  actual: ${JSON.stringify(shown)}`);
	}
}

export function checkMatches(text: string, pattern: RegExp, message: string): void {
	if (!pattern.test(text)) {
		const shown = text.length > 500 ? `${text.slice(0, 500)}…` : text;
		throw new CheckFailed(`${message}\n  expected to match: ${String(pattern)}\n  actual: ${JSON.stringify(shown)}`);
	}
}

export async function checkRejects(fn: () => Promise<unknown>, pattern: RegExp | string, message: string): Promise<void> {
	let caught: unknown;
	let rejected = false;
	try {
		await fn();
	} catch (error) {
		rejected = true;
		caught = error;
	}
	if (!rejected) throw new CheckFailed(`${message}\n  expected promise to reject, but it resolved`);
	const text = caught instanceof Error ? caught.message : String(caught);
	if (typeof pattern === "string") {
		if (!text.includes(pattern)) {
			throw new CheckFailed(`${message}\n  expected error to include: ${JSON.stringify(pattern)}\n  actual error: ${JSON.stringify(text)}`);
		}
	} else if (!pattern.test(text)) {
		throw new CheckFailed(`${message}\n  expected error to match: ${String(pattern)}\n  actual error: ${JSON.stringify(text)}`);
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

export async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address() as AddressInfo;
	const port = address.port;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

export function createTempDir(prefix = "pika-e2e-"): string {
	const base = process.env.PIKA_E2E_TMP || tmpdir();
	return mkdtempSync(join(base, prefix));
}

export function removeDir(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
}
