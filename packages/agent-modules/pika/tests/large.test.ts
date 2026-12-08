import { appendFileSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../config.ts";
import pikaExtension, { statusText } from "../index.ts";
import { BUDGET_RECOVERY_STEP, BUDGET_RECOVERY_STREAK, currentUploader, MAX_BATCH_BYTES, Uploader } from "../uploader.ts";
import { type MockIngest, TOKEN } from "./support/ingest-server.ts";
import { ingestSuite, readText, sleep, waitFor } from "./support/runtime.ts";

const env = ingestSuite();
const HUGE = 20 * 1024 * 1024;
const big = (pi: ExtensionAPI) => {
	pi.registerTool({ name: "big", label: "big", description: "Returns 20 MiB", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "x".repeat(HUGE) }], details: {} }) });
};
const units = (body: MockIngest["bodies"][number]) => (body.streams ?? []).reduce((n, s) => n + s.lines.length + (s.stagedLines?.length ?? 0), 0)
	+ (body.blobs?.length ?? 0) + (body.requests?.length ?? 0) + (body.documents?.length ?? 0);
const reconstructs = (id: string) => { try { env.ingest.payload(id); return true; } catch { return false; } };

async function run() {
	await env.workspace.enable(env.ingest.url);
	const h = await env.open({ extensions: [big, pikaExtension], tools: ["big"] });
	h.faux.setResponses([fauxAssistantMessage([fauxToolCall("big", {})]), fauxAssistantMessage("read it"), fauxAssistantMessage("normal")]);
	await h.session.prompt("call big"); await h.session.prompt("a normal question");
	expect(h.errors).toEqual([]);
	return { sessionId: h.session.sessionId, file: h.session.sessionFile! };
}

it("keeps batches under the budget and sends a 20 MiB block and line alone, so later requests still upload", async () => {
	const h = await run();
	await waitFor(async () => env.ingest.data(`session:${h.sessionId}`) === await readText(h.file)
		&& env.ingest.sessionRequests(h.sessionId).length === 3 && env.ingest.sessionRequests(h.sessionId).every((r) => reconstructs(r.id)), 15_000, "everything");
	for (const [i, body] of env.ingest.bodies.entries()) if (env.ingest.sizes[i]! > MAX_BATCH_BYTES) expect(units(body)).toBe(1);
	const stagedBatches = env.ingest.bodies.filter((b) => b.streams?.some((s) => (s.stagedLines?.length ?? 0) > 0));
	expect([env.ingest.sizes.filter((s) => s > HUGE).length, env.ingest.stagedSizes.filter((s) => s > HUGE).length, stagedBatches.length, units(stagedBatches[0]!),
		env.ingest.bodies.flatMap((b) => b.blobs ?? []).filter((b) => b.data.length > HUGE).length, env.ingest.responses.includes(413)]).toEqual([1, 1, 1, 1, 1, false]);
}, 40_000);

it("parks a block and a line the server keeps refusing as too large, reports them, and uploads everything else", async () => {
	env.ingest.maxBody = 4 * 1024 * 1024;
	const h = await run();
	const key = `session:${h.sessionId}`;
	await waitFor(() => env.ingest.sessionRequests(h.sessionId).length === 3 && (currentUploader()?.status().stoppedStreams.some((s) => s.key === key) ?? false), 20_000, "parked items");
	const [status, text, file, uploaded] = [currentUploader()!.status(), statusText(loadConfig(env.workspace.agentDir), true, h.sessionId, undefined), await readText(h.file), env.ingest.data(key)!];
	expect([status.parked.items, status.parked.bytes > HUGE, (await readdir(join(env.workspace.pikaDir, "spool", "parked"))).length, status.stoppedStreams.find((s) => s.key === key)!.reason,
		text, text, file.startsWith(uploaded), file.slice(uploaded.length).split("\n")[0]!.length > HUGE]).toEqual([
		1, true, 1, expect.stringMatching(/413/), expect.stringMatching(/Parked, too large for the server: 1 item\(s\)/), expect.stringMatching(new RegExp(`Stream ${key} stopped: .*413`)), true, true,
	]);
	const [first, ...later] = env.ingest.sessionRequests(h.sessionId);
	expect(reconstructs(first!.id)).toBe(true);
	for (const req of later) expect(req.blocks.filter((hash) => !env.ingest.blobs.has(hash))).toHaveLength(1);
	for (const size of env.ingest.sizes) expect(size).toBeLessThanOrEqual(MAX_BATCH_BYTES);
	await sleep(1_000);
	const [sent, stagedSent] = [env.ingest.batchRequests, env.ingest.stageLineRequests];
	await sleep(1_500);
	expect([env.ingest.batchRequests, env.ingest.stageLineRequests, env.ingest.responses.filter((c) => c === 413).length]).toEqual([sent, stagedSent, 6]);
}, 40_000);

it("additively restores the batch budget after accepted streaks and resets the streak on another 413", async () => {
	const [MiB, halfMiB, key, file] = [1024 * 1024, `${"x".repeat(512 * 1024)}\n`, "session:budget-recovery", join(env.workspace.sessionDir, "budget-recovery.jsonl")];
	const u = env.track(new Uploader({ url: env.ingest.url, token: TOKEN, dir: env.workspace.pikaDir }));
	await u.openStream({ key, kind: "session", path: file }); await u.flush();
	const send = async (content: string) => {
		const before = env.ingest.bodies.length;
		appendFileSync(file, content); await u.flush();
		await waitFor(() => env.ingest.data(key) === readFileSync(file, "utf8"), 5_000, "stream caught up");
		return env.ingest.bodies.slice(before).map((b) => b.streams?.reduce((n, s) => n + s.lines.length, 0) ?? 0);
	};
	const sendSmall = async (n: number) => { for (let i = 0; i < n; i++) expect(await send("ok\n")).toEqual([1]); };

	env.ingest.maxBody = 4 * MiB;
	expect([await send(halfMiB.repeat(10)), env.ingest.responses]).toEqual([[7, 3], [413, 200, 200]]);
	env.ingest.maxBody = Number.POSITIVE_INFINITY;
	await sendSmall(BUDGET_RECOVERY_STREAK - 3);
	expect([await send(halfMiB.repeat(8)), await send(halfMiB.repeat(12))]).toEqual([[7, 1], [9, 3]]);

	await sendSmall(BUDGET_RECOVERY_STREAK - 4);
	env.ingest.maxBody = 100; const beforeSingle = env.ingest.responses.length;
	appendFileSync(file, "ok\n"); await u.flush();
	expect(env.ingest.responses.slice(beforeSingle)).toEqual([413]);
	env.ingest.maxBody = Number.POSITIVE_INFINITY; await u.drain(5_000);
	expect([env.ingest.responses.slice(beforeSingle), await send(halfMiB.repeat(12))]).toEqual([[413, 200], [9, 3]]);

	await sendSmall(BUDGET_RECOVERY_STREAK - 4);
	env.ingest.maxBody = 3 * MiB; const beforeSecond = env.ingest.responses.length;
	expect([await send(halfMiB.repeat(8)), env.ingest.responses.slice(beforeSecond)]).toEqual([[4, 4], [413, 200, 200]]);
	env.ingest.maxBody = Number.POSITIVE_INFINITY;
	expect(await send(halfMiB.repeat(6))).toEqual([4, 2]);

	const halvedTwice = Math.floor((Math.floor(MAX_BATCH_BYTES / 2) + BUDGET_RECOVERY_STEP) / 2);
	await sendSmall((Math.ceil((MAX_BATCH_BYTES - halvedTwice) / BUDGET_RECOVERY_STEP) + 1) * BUDGET_RECOVERY_STREAK - 4);
	expect(await send(halfMiB.repeat(16))).toEqual([15, 1]);
}, 40_000);
