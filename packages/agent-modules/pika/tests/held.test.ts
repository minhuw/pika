import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { utimes } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { acquireUploader, currentUploader, machineId, processStart, releaseUploader, Uploader, type OwnerProcess, type RequestInput } from "../uploader.ts";
import { MockIngest, TOKEN } from "./support/ingest-server.ts";
import { exitedPid, ingestSuite, spooledNames, waitFor, withEnv } from "./support/runtime.ts";

const children: ChildProcess[] = [];
const env = ingestSuite({ afterEach: async () => { const cur = currentUploader(); if (cur) await releaseUploader(cur); for (const c of children.splice(0)) c.kill(); } });
const payload = { model: "m", messages: [{ role: "user", content: "hello" }] };
const HOURS = 60 * 60 * 1000;
const input = (id: string, at = new Date()): RequestInput => ({ id, sessionId: "s1", seq: 1, at: at.toISOString(), fidelity: "payload", provider: "p", api: "a", model: "m" });
const spooled = async () => (await spooledNames(join(env.workspace.pikaDir, "spool", "requests"))).filter((n) => n.endsWith(".json")).sort();
const uploader = (url: string, owner?: OwnerProcess) => env.track(new Uploader({ url, token: TOKEN, dir: env.workspace.pikaDir, ...(owner ? { owner } : {}) }));
const flushNew = async () => { const b = uploader(env.ingest.url); await b.ready; await b.flush(); return b; };
const reqKeys = () => [...env.ingest.requests.keys()].sort();

async function liveProcess(): Promise<{ child: ChildProcess; owner: OwnerProcess }> {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	children.push(child); await once(child, "spawn");
	const started = await processStart(child.pid!);
	if (process.platform !== "win32") expect(started).toBeDefined();
	return { child, owner: { pid: child.pid!, machine: await machineId(), ...(started ? { started } : {}) } };
}
async function holdWith(url: string, owner: OwnerProcess, at?: Date) {
	const [id, a] = [randomUUID(), uploader(url, owner)];
	await a.enqueueRequest(input(id, at), { value: payload }, { awaiting: true });
	return { a, id };
}
async function hold(owner: OwnerProcess, at?: Date) { const { a, id } = await holdWith((await new MockIngest().reserve()).url, owner, at); await a.stop(); return id; }

it("uploads the completed copy of a request another process held, completed, and could not upload before it exited", async () => {
	const { child, owner } = await liveProcess();
	const { a, id } = await holdWith((await new MockIngest().reserve()).url, owner);
	const b = await flushNew();
	expect(env.ingest.requests.has(id)).toBe(false);
	await a.completeRequest(id, { assistant: { timestamp: 42, responseId: "resp_1" } }); await a.stop();
	const exited = once(child, "exit"); child.kill(); await exited;
	await b.flush(); await waitFor(() => env.ingest.requests.has(id), 5_000, "the request");
	expect([env.ingest.requests.get(id)!.assistant, env.ingest.payload(id), await spooled()]).toEqual([{ timestamp: 42, responseId: "resp_1" }, payload, []]);
});

it("keeps a request held by a live process, and forgets it once that process uploaded it", async () => {
	const { a, id } = await holdWith(env.ingest.url, (await liveProcess()).owner);
	const b = await flushNew();
	expect([env.ingest.requests.has(id), b.status().queuedItems]).toEqual([false, 2]);
	await a.completeRequest(id, { assistant: { timestamp: 42 } }); await a.flush();
	expect([env.ingest.requests.get(id)!.assistant, await spooled()]).toEqual([{ timestamp: 42 }, []]);
	await b.flush();
	expect([b.status(), env.ingest.requestReceipts.get(id)]).toEqual([expect.objectContaining({ queuedItems: 0, queuedBytes: 0 }), 1]);
});

it("uploads a held request as it is once its process is gone, also when another process now has its pid", async () => {
	const { owner: live } = await liveProcess();
	const [exited, reused] = [await hold({ ...live, pid: exitedPid() }), live.started === undefined ? undefined : await hold({ ...live, started: "1" })];
	const [held, elsewhere, elsewhereOld] = [await hold(live), await hold({ ...live, machine: "elsewhere.invalid" }), await hold({ ...live, machine: "elsewhere.invalid" }, new Date(Date.now() - 7 * HOURS))];
	await flushNew();
	expect([reqKeys(), await spooled()]).toEqual([[exited, elsewhereOld, ...(reused ? [reused] : [])].sort(), [`${held}.json`, `${elsewhere}.json`].sort()]);
	for (const req of env.ingest.requests.values()) expect([req.assistant, "awaiting" in req, env.ingest.payload(req.id)]).toEqual([undefined, false, payload]);
});

it.skipIf(process.platform === "win32")("fingerprints a process the same way whatever the caller's TZ", async () => {
	const starts: (string | undefined)[] = [];
	for (const TZ of ["America/New_York", "UTC", "Asia/Kolkata"]) starts.push(await withEnv({ TZ }, () => processStart(process.pid)));
	expect([starts[0] !== undefined, new Set(starts).size]).toEqual([true, 1]);
});

it.each([
	{ name: "recorded with its hostname and a localized start time", make: (l: OwnerProcess) => ({ pid: l.pid, host: hostname(), started: "Sat Oct 24 17:16:19 2026" }) as OwnerProcess },
	{ name: "carrying a different hostname after DHCP", make: (l: OwnerProcess) => ({ ...l, host: "before-dhcp.invalid" }) as OwnerProcess },
])("keeps a live holder and releases an exited one when $name", async ({ make }) => {
	const owner = make((await liveProcess()).owner);
	const [held, exited] = [await hold(owner), await hold({ ...owner, pid: exitedPid() })];
	await flushNew();
	expect([reqKeys(), env.ingest.requests.get(exited)!.assistant, await spooled()]).toEqual([[exited], undefined, [`${held}.json`]]);
});

it("never takes a record left with this process's pid by another process for its own, and caps holds it cannot verify", async () => {
	const [{ owner: live }, machine] = [await liveProcess(), await machineId()];
	const unverifiable = { pid: live.pid, machine };
	const [samePid, recent, stale] = [await hold({ pid: process.pid, machine }), await hold(unverifiable), await hold(unverifiable, new Date(Date.now() - 7 * HOURS))];
	await flushNew();
	expect([reqKeys(), await spooled()]).toEqual([[samePid, stale].sort(), [`${recent}.json`]]);
});

it.each(["stale first", "recent first"])("caps each request of one unverifiable holder by its own age, %s", async (order) => {
	const a = uploader((await new MockIngest().reserve()).url, { pid: (await liveProcess()).owner.pid, machine: await machineId() });
	const [stale, recent] = [randomUUID(), randomUUID()];
	await a.enqueueRequest(input(stale, new Date(Date.now() - 7 * HOURS)), { value: payload }, { awaiting: true });
	await a.enqueueRequest(input(recent), { value: payload }, { awaiting: true }); await a.stop();
	for (const [i, id] of (order === "stale first" ? [stale, recent] : [recent, stale]).entries()) {
		const t = new Date(Date.now() - (2 - i) * 60_000);
		await utimes(join(env.workspace.pikaDir, "spool", "requests", `${id}.json`), t, t);
	}
	await flushNew();
	expect([reqKeys(), await spooled()]).toEqual([[stale], [`${recent}.json`]]);
});

it("holds a call that is still streaming when the uploader in its process is replaced, until it completes", async () => {
	const [other, dir, id] = [env.track(await new MockIngest().start()), env.workspace.pikaDir, randomUUID()];
	const first = acquireUploader({ url: env.ingest.url, token: TOKEN, dir });
	const spooling = first.enqueueRequest(input(id), { value: payload }, { awaiting: true });
	const second = acquireUploader({ url: other.url, token: TOKEN, dir });
	await spooling; await second.ready; await second.flush();
	expect([second !== first, other.requests.has(id), env.ingest.requests.has(id)]).toEqual([true, false, false]);
	await second.completeRequest(id, { assistant: { timestamp: 7 } }); await second.flush();
	expect([other.requests.get(id), other.payload(id), await spooled()]).toEqual([expect.objectContaining({ assistant: { timestamp: 7 } }), payload, []]);
});
