import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { timing } from "../../relay/protocol.ts";
import { CHILD_SESSION_HOOKS, type ChildSessionHook, shared } from "../../relay/shared.ts";
import { RELAY_TOOLS, relayStatus, relaySuite, setCredentials, sleep, waitFor, waitReply, type Harness } from "./support/runtime.ts";

const s = relaySuite({ credentials: false });
const CHILD_STATUS = "this is a child session (a subagent or Herder step); relay connects only top-level sessions";
const relayPath = fileURLToPath(new URL("../../relay/index.ts", import.meta.url));
const orchestrationPath = fileURLToPath(new URL("../../../orchestration/index.ts", import.meta.url));
const registered = () => [...((globalThis as Record<symbol, Set<ChildSessionHook> | undefined>)[CHILD_SESSION_HOOKS] ?? [])];
const hookNames = () => registered().map((h) => h.name);
const delegateCall = () => fauxAssistantMessage([fauxToolCall("worker", { action: "spawn", role: "worker", description: "child task", prompt: "Say done." })], { stopReason: "toolUse" });
async function installRelayExt() {
	await mkdir(join(s.workspace.agentDir, "extensions"), { recursive: true });
	await writeFile(join(s.workspace.agentDir, "extensions", "relay.ts"), `export { default } from ${JSON.stringify(relayPath)};\n`);
}
const startChild = (parent: Harness, slow: (pi: ExtensionAPI) => void) => s.open({ sessionManager: SessionManager.create(s.workspace.cwd, s.workspace.sessionDir, { parentSession: parent.session.sessionFile }), extensions: [slow, registered()[0]!.extensionFactory], mode: "rpc" });

it("registers the child hook only while a relay session runs and pika has credentials", async () => {
	expect(registered()).toEqual([]);
	const h = await s.open();
	expect(registered()).toEqual([]);
	for (const [act, expected] of [[() => setCredentials(s.relay.url), ["relay"]], [() => setCredentials(undefined), []], [() => setCredentials(s.relay.url), ["relay"]], [() => h.shutdown(), []]] as const) {
		await act();
		expect(hookNames()).toEqual(expected);
	}
});

it("registers the child hook only while some session could connect: not excluded, not /relay off, in the TUI or RPC mode", async () => {
	setCredentials(s.relay.url);
	await s.open({ mode: "json" });
	await s.open({ mode: "print" });
	await sleep(100);
	expect(registered()).toEqual([]);
	const secret = join(s.workspace.root, "secret");
	await mkdir(secret, { recursive: true });
	const excludeSecret = { excluded: (cwd: string) => cwd.startsWith(secret) };
	setCredentials(s.relay.url, excludeSecret);
	await s.open({ cwd: secret });
	await sleep(100);
	expect(registered()).toEqual([]);
	const h = await s.online();
	expect(hookNames()).toEqual(["relay"]);
	for (const [act, expected] of [[() => h.ask("/relay off"), []], [() => h.ask("/relay on"), ["relay"]], [() => setCredentials(s.relay.url, { excluded: () => true }), []], [() => setCredentials(s.relay.url, excludeSecret), ["relay"]], [() => h.shutdown(), []]] as const) {
		await act();
		expect(hookNames()).toEqual(expected);
	}
});

it("keeps a child session offline and without tools, even when its session_start handlers are slow", async () => {
	setCredentials(s.relay.url);
	const parent = await s.online();
	const child = await startChild(parent, (pi) => { pi.on("session_start", async () => { await sleep(300); }); });
	await sleep(500);
	expect([relayStatus(child.id), shared().children.has(child.id), s.relay.hellos().map((h) => h.id), child.session.getActiveToolNames().filter((n) => RELAY_TOOLS.includes(n)), parent.session.getActiveToolNames()])
		.toEqual([CHILD_STATUS, true, [parent.id], [], expect.arrayContaining(RELAY_TOOLS)]);
	await child.shutdown();
	expect(shared().children.has(child.id)).toBe(false);
});

it("disconnects a session the child hook claims after relay already decided", async () => {
	timing.decideFallbackMs = 50;
	setCredentials(s.relay.url);
	const child = await startChild(await s.online(), (pi) => { pi.on("session_start", async () => { await waitFor(() => s.relay.hellos().length === 2, 5_000, "early hello"); }); });
	await waitFor(() => s.relay.connections.find((c) => c.hello?.id === child.id)?.closed !== undefined, 5_000, "child close");
	expect([relayStatus(child.id), child.session.getAllTools().filter((t) => RELAY_TOOLS.includes(t.name)).map((t) => t.exposure)]).toEqual([CHILD_STATUS, ["hidden", "hidden", "hidden"]]);
});

it("keeps a real orchestration worker child offline while its parent is online", async () => {
	setCredentials(s.relay.url);
	await installRelayExt();
	const childIds: string[] = [];
	const witness: ChildSessionHook = { name: "relay-test-witness", extensionFactory: (pi) => { pi.on("session_start", (_e, ctx) => { childIds.push(ctx.sessionManager.getSessionId()); }); } };
	const hooks = (globalThis as Record<symbol, Set<ChildSessionHook>>)[CHILD_SESSION_HOOKS] ??= new Set();
	hooks.add(witness);
	try {
		const parent = await s.online({ extensionPaths: [orchestrationPath] });
		let childMarked = false;
		await parent.ask("delegate it", delegateCall(), () => { childMarked = shared().children.has(childIds[0]!); return fauxAssistantMessage("child done"); }, "parent done");
		await waitReply(parent, "parent done", 20_000);
		expect([childIds.length, childMarked, relayStatus(childIds[0]!), s.relay.hellos().map((h) => h.id), s.relay.upgrades.length]).toEqual([1, true, undefined, [parent.id], 1]);
	} finally { hooks.delete(witness); }
}, 30_000);

it("gives a real orchestration worker child no relay tools when pika is logged out and no relay hook marks it", async () => {
	await installRelayExt();
	const parent = await s.open({ extensionPaths: [orchestrationPath] });
	expect(hookNames()).not.toContain("relay");
	const requests: string[] = [];
	await parent.ask("delegate it", (ctx) => (requests.push(JSON.stringify(ctx.messages)), delegateCall()), (ctx) => (requests.push(JSON.stringify(ctx.messages)), fauxAssistantMessage("child done")), "parent done");
	await waitReply(parent, "parent done", 20_000);
	expect(requests).toHaveLength(2);
	for (const name of RELAY_TOOLS) expect(requests[0]).toContain(`"${name}"`);
	expect([requests[1], /relay_(list|send|status)/.test(requests[1]!), s.relay.upgrades]).toEqual([expect.stringContaining("Say done."), false, []]);
}, 30_000);
