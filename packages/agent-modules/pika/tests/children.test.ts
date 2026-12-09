import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { captureExtension, SESSION_LINK_TYPE } from "../index.ts";
import { ingestSuite, jsonlEntries, readText, sleep } from "./support/runtime.ts";

const env = ingestSuite();
const registered = () => env.host.childSessionHooks.list();
const hookNames = () => registered().map((h) => h.name).sort();
const hookFactories = () => registered().map((h) => h.extensionFactory);

async function openExcludedAndMain() {
	const secret = join(env.workspace.root, "secret");
	await mkdir(secret, { recursive: true });
	env.workspace.enable({ config: { exclude: [secret] } });
	const excluded = await env.open({ cwd: secret, extensions: [env.pikaExtension()] });
	expect(registered()).toEqual([]);
	const main = await env.open({ faux: excluded.faux, extensions: [env.pikaExtension()] });
	expect(hookNames()).toEqual(["pika", "relay"]);
	return { excluded, main };
}

it("registers a child-session hook whose factory captures the child as its own stream, link entry and inline timing included", async () => {
	env.workspace.enable();
	expect(registered()).toEqual([]);
	const main = await env.open({ extensions: [env.pikaExtension()] });
	expect(hookNames()).toEqual(["pika", "relay"]);
	main.faux.setResponses([fauxAssistantMessage("main")]);
	await main.session.prompt("parent prompt");
	const manager = SessionManager.create(env.workspace.cwd, env.workspace.sessionDir, { parentSession: main.session.sessionFile });
	const child = await env.open({ sessionManager: manager, faux: main.faux, extensions: hookFactories() });
	const link = { kind: "subagent", parentSessionId: main.session.sessionId, parentSessionFile: main.session.sessionFile, parentToolCallId: "call_1", agentId: "agent-1", agentType: "worker", description: "child task" };
	manager.appendCustomEntry("pi-extensions.session-link", link);
	main.faux.appendResponses([fauxAssistantMessage("child")]);
	await child.session.prompt("child prompt");
	const childSid = await env.waitStream(child, 5_000, "child stream");
	const childFile = env.ingest.streams.get(childSid)!.sessionFile;
	const entries = await jsonlEntries(childFile);
	const linkLine = (await readText(childFile)).trim().split("\n").find((l) => l.includes("pi-extensions.session-link"))!;
	expect([
		JSON.parse(linkLine),
		entries.filter((e) => e.customType === "pi-extensions.timing").length,
		entries.filter((e) => e.customType === "pi-extensions.context-snapshot").length,
		env.ingest.streams.get(childSid)!.pokes > 0,
		child.errors,
	]).toEqual([expect.objectContaining({ type: "custom", customType: "pi-extensions.session-link", data: link }), 1, 1, true, []]);
	await child.shutdown();
	expect(hookNames()).toEqual(["pika", "relay"]);
	await env.waitStream(main, 5_000, "parent stream");
	await main.shutdown();
	expect(registered()).toEqual([]);
});

it("captures once, with the last-loaded instance, when pika loads twice into one session", async () => {
	const provider = await env.provider();
	env.workspace.enable();
	const modify = (pi: ExtensionAPI) => { pi.on("before_provider_request", (e) => ({ ...(e.payload as object), metadata: { between: true } })); };
	const extraCapture = (pi: ExtensionAPI) => { captureExtension(pi, env.host); };
	const h = await env.open({ extensions: [env.pikaExtension(), modify, extraCapture], openAiBaseUrl: provider.baseUrl });
	await h.session.prompt("one");
	await h.session.prompt("two");
	await env.waitStream(h);
	await sleep(50);
	const entries = await jsonlEntries(h.session.sessionFile!);
	expect([
		entries.filter((e) => e.customType === "pi-extensions.timing").length,
		entries.filter((e) => e.customType === "pi-extensions.context-snapshot").length,
		h.errors,
	]).toEqual([2, 1, []]);
	await h.shutdown();
	expect(registered()).toEqual([]);
});

it("captures once when both direct factory and child hook attach to the same session", async () => {
	env.workspace.enable();
	const main = await env.open({ extensions: [env.pikaExtension()] });
	const hook = registered().find((c) => c.name === "pika")!;
	const child = await env.open({ faux: main.faux, extensions: [env.pikaExtension(), hook.extensionFactory] });
	main.faux.setResponses([fauxAssistantMessage("child")]);
	await child.session.prompt("child prompt");
	await env.waitStream(child, 5_000, "child stream");
	const entries = await jsonlEntries(child.session.sessionFile!);
	expect([entries.filter((e) => e.customType === "pi-extensions.timing").length, child.errors]).toEqual([1, []]);
	await child.shutdown();
	await main.shutdown();
	expect(registered()).toEqual([]);
});

it("registers no hook in an excluded session and skips its children while another session keeps the hook", async () => {
	const { excluded, main } = await openExcludedAndMain();
	const manager = SessionManager.create(env.workspace.cwd, env.workspace.sessionDir, { parentSession: excluded.session.sessionFile });
	const child = await env.open({ sessionManager: manager, faux: excluded.faux, extensions: hookFactories() });
	manager.appendCustomEntry("pi-extensions.session-link", { kind: "subagent", parentSessionId: excluded.session.sessionId });
	excluded.faux.setResponses([fauxAssistantMessage("child")]);
	await child.session.prompt("child prompt");
	await sleep(100);
	expect([env.ingest.streams.has(child.session.sessionId), child.errors]).toEqual([false, []]);
	await child.shutdown();
	await main.shutdown();
	expect([registered(), env.ingest.streams.has(excluded.session.sessionId)]).toEqual([[], false]);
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
	await main.session.prompt("main prompt");
	await step.session.prompt("step prompt");
	await env.waitStream(main, 5_000, "main stream");
	await sleep(100);
	expect([env.ingest.streams.has(step.session.sessionId), step.errors]).toEqual([false, []]);
});
