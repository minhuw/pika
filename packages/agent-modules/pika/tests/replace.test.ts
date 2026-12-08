import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { acquireUploader, currentUploader, releaseUploader } from "../uploader.ts";
import { TOKEN } from "./support/ingest-server.ts";
import { ingestSuite, readText, waitFor } from "./support/runtime.ts";

const env = ingestSuite({ afterEach: async () => { const cur = currentUploader(); if (cur) await releaseUploader(cur); } });
const key = "session:replaced";
const line = (n: number) => `${JSON.stringify({ type: "message", n })}\n`;
const waitSynced = (file: string, label: string) => waitFor(async () => env.ingest.data(key) === await readText(file), 5_000, label);

async function openSession() {
	const [file, options] = [join(env.workspace.root, "session.jsonl"), { url: env.ingest.url, token: TOKEN, dir: env.workspace.pikaDir }];
	await writeFile(file, line(1));
	const first = env.track(acquireUploader(options));
	await first.openStream({ key, kind: "session", path: file });
	await waitSynced(file, "first upload");
	return { file, options, first };
}

it("keeps a session stream open through two replacements in a row", async () => {
	const { file, options, first } = await openSession();
	const [second, third] = [env.track(acquireUploader({ ...options, token: "another-token" })), acquireUploader(options)];
	expect(new Set([first, second, third]).size).toBe(3);
	await third.ready; await third.flush();
	await appendFile(file, line(2));
	await waitSynced(file, "lines after the replacements");
	expect(third.status().lastError).toBeUndefined();
});

it("replaces an uploader a 401 stopped, even for the same login", async () => {
	const { file, options, first } = await openSession();
	env.ingest.mode = "unauthorized";
	await appendFile(file, line(2));
	await waitFor(() => first.isHalted, 5_000, "a 401");
	expect(first.status().halted).toMatch(/^the server rejected the token \(401\)/);
	env.ingest.mode = "ok";
	const second = acquireUploader(options);
	expect([second !== first, acquireUploader(options) === second]).toEqual([true, true]);
	await waitSynced(file, "upload after the replacement");
	expect(second.status().halted).toBeUndefined();
});
