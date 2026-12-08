import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import pikaExtension from "../index.ts";
import { currentUploader } from "../uploader.ts";
import { MockIngest } from "./support/ingest-server.ts";
import { readText, sleep, spooledNames, startSession, waitFor, Workspace, type Harness } from "./support/runtime.ts";

let workspace: Workspace;
let ingest: MockIngest;
const sessions: Harness[] = [];
beforeEach(async () => { workspace = await Workspace.create(); ingest = await new MockIngest().reserve(); });
afterEach(async () => { for (const h of sessions.splice(0).reverse()) await h.shutdown(); await ingest.stop(); await workspace.cleanup(); });

const open = async () => { const h = await startSession({ workspace, extensions: [pikaExtension] }); sessions.push(h); return h; };
const spooled = (dir: "requests" | "blobs") => spooledNames(join(workspace.pikaDir, "spool", dir));
const cursorLen = async (key: string) => (JSON.parse(await readFile(join(workspace.pikaDir, "streams", `${encodeURIComponent(key)}.json`), "utf8")) as { length: number }).length;
const expectExactlyOnce = () => expect([ingest.gaps, ingest.conflicts, [...ingest.requestReceipts.values()].every((c) => c === 1)]).toEqual([[], [], true]);

it("spools while the server is down and delivers everything exactly once when it comes up", async () => {
	await workspace.enable(ingest.url);
	const h = await open();
	h.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	await h.session.prompt("first"); await h.session.prompt("second");
	const key = `session:${h.session.sessionId}`;
	await waitFor(async () => (await spooled("requests")).length === 2, 3_000, "spooled requests");
	await sleep(1_000);
	expect([await cursorLen(key), currentUploader()!.status(), currentUploader()!.status().queuedItems > 2])
		.toEqual([0, expect.objectContaining({ queuedItems: expect.any(Number), lastError: expect.stringMatching(/upload failed/) }), true]);

	await ingest.start();
	await waitFor(async () => ingest.data(key) === await readText(h.session.sessionFile!) && ingest.sessionRequests(h.session.sessionId).length === 2, 10_000, "delivery");
	expectExactlyOnce();
	await waitFor(async () => (await spooled("requests")).length === 0 && (await spooled("blobs")).length === 0, 2_000, "empty spool");
	expect([await cursorLen(key), h.errors]).toEqual([Buffer.byteLength(await readText(h.session.sessionFile!)), []]);
}, 30_000);

it("delivers what an earlier pi process left behind when pi starts again", async () => {
	await workspace.enable(ingest.url);
	const first = await open();
	first.faux.setResponses([fauxAssistantMessage("offline answer")]); await first.session.prompt("while offline");
	const [file, id] = [first.session.sessionFile!, first.session.sessionId];
	await first.shutdown();
	expect([currentUploader(), (await spooled("requests")).length, await cursorLen(`session:${id}`)]).toEqual([undefined, 1, 0]);

	await ingest.start();
	const second = await open();
	await waitFor(async () => ingest.data(`session:${id}`) === await readText(file) && ingest.sessionRequests(id).length === 1, 10_000, "delivery after restart");
	expect(ingest.sessionRequests(id)[0]).toMatchObject({ fidelity: "context", assistant: { timestamp: expect.any(Number) } });
	expectExactlyOnce();
	await waitFor(async () => (await spooled("requests")).length === 0, 2_000, "empty spool");
	await second.shutdown();
	const sent = ingest.bodies.length;
	await open(); await sleep(1_200);
	expect(ingest.bodies.length).toBe(sent);
}, 30_000);
