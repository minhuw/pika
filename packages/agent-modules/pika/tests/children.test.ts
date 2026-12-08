import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import pikaExtension, { captureExtension, CHILD_SESSION_HOOKS, SESSION_LINK_TYPE, type ChildSessionHook } from "../index.ts";
import { ingestSuite, readText, sleep, waitFor } from "./support/runtime.ts";

const env = ingestSuite();
const registered = () => [...((globalThis as Record<symbol, Set<ChildSessionHook> | undefined>)[CHILD_SESSION_HOOKS] ?? [])];
const hookNames = () => registered().map((h) => h.name).sort();
const hookFactories = () => registered().map((h) => h.extensionFactory);

async function openExcludedAndMain() {
	const secret = join(env.workspace.root, "secret");
	await mkdir(secret, { recursive: true }); await env.workspace.enable(env.ingest.url, { exclude: [secret] });
	const excluded = await env.open({ cwd: secret, extensions: [pikaExtension] });
	expect(registered()).toEqual([]);
	const main = await env.open({ faux: excluded.faux, extensions: [pikaExtension] });
	expect(hookNames()).toEqual(["pika", "relay"]);
	return { excluded, main };
}

it("registers a child-session hook whose factory captures the child as its own stream, link entry included", async () => {
	await env.workspace.enable(env.ingest.url);
	expect(registered()).toEqual([]);
	const main = await env.open({ extensions: [pikaExtension] });
	expect(hookNames()).toEqual(["pika", "relay"]);
	main.faux.setResponses([fauxAssistantMessage("main")]); await main.session.prompt("parent prompt");
	const manager = SessionManager.create(env.workspace.cwd, env.workspace.sessionDir, { parentSession: main.session.sessionFile });
	const child = await env.open({ sessionManager: manager, faux: main.faux, extensions: hookFactories() });
	const link = { kind: "subagent", parentSessionId: main.session.sessionId, parentSessionFile: main.session.sessionFile, parentToolCallId: "call_1", agentId: "agent-1", agentType: "worker", description: "child task" };
	manager.appendCustomEntry("pi-extensions.session-link", link);
	main.faux.appendResponses([fauxAssistantMessage("child")]); await child.session.prompt("child prompt");
	const key = await env.waitUploaded(child, 5_000, "child upload");
	const linkLine = env.ingest.data(key)!.trim().split("\n").find((l) => l.includes("pi-extensions.session-link"))!;
	await waitFor(() => env.ingest.sessionRequests(child.session.sessionId).length === 1, 5_000, "child request");
	expect([JSON.parse(linkLine), (await readText(child.session.sessionFile!)).split("\n").includes(linkLine), child.errors])
		.toEqual([expect.objectContaining({ type: "custom", customType: "pi-extensions.session-link", data: link }), true, []]);
	await child.shutdown();
	expect(hookNames()).toEqual(["pika", "relay"]);
	await env.waitUploaded(main, 5_000, "parent upload");
	await main.shutdown();
	expect(registered()).toEqual([]);
});

it("captures once, with the last-loaded instance, when pika loads twice into one session", async () => {
	const provider = await env.provider(); await env.workspace.enable(env.ingest.url);
	const modify = (pi: ExtensionAPI) => { pi.on("before_provider_request", (e) => ({ ...(e.payload as object), metadata: { between: true } })); };
	const h = await env.open({ extensions: [pikaExtension, modify, captureExtension], openAiBaseUrl: provider.baseUrl });
	await h.session.prompt("one"); await h.session.prompt("two");
	await env.waitUploaded(h);
	await waitFor(() => env.ingest.sessionRequests(h.session.sessionId).length >= 2, 5_000, "requests");
	await sleep(500);
	const requests = env.ingest.sessionRequests(h.session.sessionId);
	expect(requests.map((r) => r.seq)).toEqual([1, 2]);
	for (const [i, r] of requests.entries()) expect(env.ingest.payload(r.id)).toEqual(JSON.parse(provider.bodies[i]!));
	expect([env.ingest.payload(requests[0]!.id), env.ingest.conflicts, h.errors]).toEqual([expect.objectContaining({ metadata: { between: true } }), [], []]);
	await h.shutdown();
	expect(registered()).toEqual([]);
});

it("captures once when one module copy loads by path and another arrives through the hook", async () => {
	await env.workspace.enable(env.ingest.url);
	const main = await env.open({ extensions: [pikaExtension] });
	const [hook, path] = [registered().find((c) => c.name === "pika")!, fileURLToPath(new URL("../index.ts", import.meta.url))];
	const child = await env.open({ faux: main.faux, extensionPaths: [path], extensions: [hook.extensionFactory] });
	const loaded = child.session.resourceLoader.getExtensions().extensions.map((e) => e.path);
	expect([loaded.filter((p) => p === path || p.startsWith("<inline:")).length, loaded.includes(path)]).toEqual([3, true]);
	main.faux.setResponses([fauxAssistantMessage("child")]); await child.session.prompt("child prompt");
	await env.waitUploaded(child, 5_000, "child upload");
	await waitFor(() => env.ingest.sessionRequests(child.session.sessionId).length === 1, 5_000, "child request");
	await sleep(500);
	expect([env.ingest.sessionRequests(child.session.sessionId).length, child.errors]).toEqual([1, []]);
	await child.shutdown(); await main.shutdown();
	expect(registered()).toEqual([]);
});

it("registers no hook in an excluded session and skips its children while another session keeps the hook", async () => {
	const { excluded, main } = await openExcludedAndMain();
	const manager = SessionManager.create(env.workspace.cwd, env.workspace.sessionDir, { parentSession: excluded.session.sessionFile });
	const child = await env.open({ sessionManager: manager, faux: excluded.faux, extensions: hookFactories() });
	manager.appendCustomEntry("pi-extensions.session-link", { kind: "subagent", parentSessionId: excluded.session.sessionId });
	excluded.faux.setResponses([fauxAssistantMessage("child")]); await child.session.prompt("child prompt");
	await sleep(1_500);
	expect([env.ingest.streams.has(`session:${child.session.sessionId}`), child.errors]).toEqual([false, []]);
	await child.shutdown(); await main.shutdown();
	expect([registered(), env.ingest.streams.has(`session:${excluded.session.sessionId}`)]).toEqual([[], false]);
});

it.each([
	{ name: "its link entry's parentSessionId", header: false },
	{ name: "its parentSession header", header: true },
])("skips a Herder step session whose parent session is excluded through $name", async ({ header }) => {
	const { excluded, main } = await openExcludedAndMain();
	const manager = SessionManager.create(env.workspace.cwd, join(env.workspace.root, "run", "sessions"), header ? { parentSession: excluded.session.sessionFile } : undefined);
	manager.appendCustomEntry(SESSION_LINK_TYPE, {
		kind: "herder-step", ...(header ? {} : { parentSessionId: excluded.session.sessionId }),
		herder: { runId: "run-1", stepKey: "T1", stepId: "T1", role: "worker", attempt: 1, repo: "secret" },
	});
	const step = await env.open({ sessionManager: manager, faux: excluded.faux, extensions: hookFactories() });
	excluded.faux.setResponses([fauxAssistantMessage("main"), fauxAssistantMessage("step")]);
	await main.session.prompt("main prompt"); await step.session.prompt("step prompt");
	await env.waitUploaded(main, 5_000, "main upload"); await sleep(1_200);
	expect([env.ingest.streams.has(`session:${step.session.sessionId}`), env.ingest.sessionRequests(step.session.sessionId), step.errors]).toEqual([false, [], []]);
});
