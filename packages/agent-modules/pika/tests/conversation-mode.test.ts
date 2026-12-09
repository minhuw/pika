import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SESSION_KIND_TYPE } from "../index.ts";
import { memoryForgetTool, memoryReadTool, memorySaveTool } from "../memory/tools.ts";
import { FakePika } from "./support/pika-server.ts";
import {
	callTool, type Harness, memorySection, note, PROJECT_SCOPE, startSession as startMemorySession, USER_SCOPE, Workspace as MemoryWorkspace,
} from "./memory/support/runtime.ts";
import { git, ingestSuite } from "./support/runtime.ts";

const USER_INDEX = "# User memory\n## user\n- Name — call me Alex [user11111111]\n";
const IDX_META = { index: USER_INDEX, indexBytes: Buffer.byteLength(USER_INDEX), indexLines: 3, scopeIndexBytes: Buffer.byteLength(USER_INDEX), scopeIndexLines: 3 };
const kindEntries = (sm: SessionManager) => sm.getEntries().filter((e) => e.type === "custom" && e.customType === SESSION_KIND_TYPE);
const noRepoFields = (obj: Record<string, unknown>) => expect([obj.project, obj.repository, obj.projectName]).toEqual([undefined, undefined, undefined]);

describe("pika Conversation mode (RFC-008)", () => {
	describe("session-kind & daemon ingest IPC", () => {
		const env = ingestSuite();

		it("stamps pi-extensions.session-kind once and emits stream meta.kind = 'conversation' without project/repository", async () => {
			git(env.workspace.cwd, "init", "-q");
			git(env.workspace.cwd, "remote", "add", "origin", "git@github.com:org/secret-repo.git");
			env.workspace.enable({
				config: { sessionKind: "conversation", conversationTools: { browser: false, mcp: false, memory: true, web: false } },
			});
			const h = await env.open({ extensions: [env.pikaExtension()], mode: "rpc" });
			h.faux.setResponses([fauxAssistantMessage("hello back"), fauxAssistantMessage("reloaded")]);
			for (const t of ["relay_send", "relay_list"]) expect(h.session.getActiveToolNames()).not.toContain(t);
			await h.session.prompt("hello");
			const sid = await env.waitStream(h, 5_000, "conversation stream");
			expect(kindEntries(h.session.sessionManager)).toEqual([expect.objectContaining({ data: { kind: "conversation" } })]);
			const metas = env.ingest.metaUpdates.filter((u) => u.sessionId === sid).map((u) => u.meta);
			expect(metas.length).toBeGreaterThan(0);
			for (const meta of metas) {
				expect(meta.kind).toBe("conversation");
				noRepoFields(meta);
			}
			await h.session.reload();
			const resumed = await env.open({ sessionManager: SessionManager.open(h.session.sessionFile!), extensions: [env.pikaExtension()], mode: "rpc" });
			expect([kindEntries(h.session.sessionManager).length, kindEntries(resumed.session.sessionManager).length]).toEqual([1, 1]);
		});
	});

	describe("memory gating in Conversation mode", () => {
		let workspace: MemoryWorkspace;
		let pika: FakePika;
		const open: Harness[] = [];
		beforeEach(async () => { workspace = await MemoryWorkspace.create(); pika = await new FakePika().start(); });
		afterEach(async () => { for (const h of open.splice(0)) await h.shutdown(); await pika.stop(); await workspace.cleanup(); });
		async function openMemory(memory: boolean) {
			workspace.enable({
				pika,
				config: { sessionKind: "conversation", conversationTools: { browser: false, mcp: false, memory, web: false } },
			});
			const h = await startMemorySession({ workspace, mode: "rpc" });
			open.push(h);
			return h;
		}

		it("gates memory strictly to user scopeKey when conversationTools.memory !== false", async () => {
			const userNote = note({ id: "user11111111", scope: USER_SCOPE, category: "user", title: "Name", hook: "call me Alex", body: "Prefer concise answers." });
			const projectNote = note({ id: "proj22222222", scope: PROJECT_SCOPE, category: "project", title: "Secret", hook: "repo pitfall", body: "Never leak this." });
			const [saveBodies, forgetBodies]: Record<string, unknown>[][] = [[], []];
			pika.routes.set("GET memory", (req) => req.query.get("view") === "index"
				? { body: { scopes: [USER_SCOPE], notes: [], ...IDX_META } }
				: { body: { scopes: [USER_SCOPE, PROJECT_SCOPE], notes: [userNote, projectNote], index: USER_INDEX } });
			pika.routes.set("GET memory/search", () => ({ body: { scopes: [USER_SCOPE, PROJECT_SCOPE], notes: [userNote, projectNote], total: 2, mode: "fts" } }));
			pika.routes.set("POST memory/notes", (req) => { saveBodies.push(req.body as Record<string, unknown>); return { body: { note: userNote, ...IDX_META } }; });
			pika.routes.set("POST memory/notes/user11111111/forget", (req) => { forgetBodies.push(req.body as Record<string, unknown>); return { body: { note: { ...userNote, revision: 2 }, index: "", indexBytes: 0, indexLines: 0, scopeIndexBytes: 0, scopeIndexLines: 0 } }; });

			const h = await openMemory(true);
			expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining(["memory_read", "memory_save", "memory_forget"]));
			expect([memorySection(await h.run("hi")), Object.fromEntries(pika.requestsTo("memory")[0]!.query)]).toEqual([
				expect.stringContaining("call me Alex"), { view: "index", scopeKey: "user" },
			]);
			const readAll = await callTool(h, "memory_read", {});
			expect(readAll).toMatchObject({ isError: false, text: expect.stringContaining("user11111111") });
			expect(readAll.text).not.toMatch(/proj22222222|Never leak this/);
			noRepoFields(Object.fromEntries(pika.requestsTo("memory").at(-1)!.query));
			const searchRes = await callTool(h, "memory_read", { query: "Alex" });
			expect(searchRes).toMatchObject({ isError: false, text: expect.stringContaining("user11111111") });
			expect(searchRes.text).not.toContain("proj22222222");
			const searchQuery = Object.fromEntries(pika.requestsTo("memory/search")[0]!.query);
			expect([searchQuery.scope, searchQuery.scopeKey]).toEqual(["user", "user"]);
			noRepoFields(searchQuery);
			const beforeRejects = pika.requests.length;
			for (const [tool, args, expectMsg] of [
				["memory_read", { scope: "project" }, true], ["memory_read", { scope: "local" }, false],
				["memory_save", { expectedRevision: 0, scope: "project", category: "project", title: "No", hook: "no", body: "nope" }, true],
			] as const) {
				const res = await callTool(h, tool, args);
				expect(res.isError).toBe(true);
				if (expectMsg) expect(res.text).toContain('"user"');
			}
			expect(pika.requests.length).toBe(beforeRejects);
			expect((await callTool(h, "memory_save", { expectedRevision: 0, scope: "user", category: "user", title: "Name", hook: "call me Alex", body: "Prefer concise answers." })).isError).toBe(false);
			expect([saveBodies.length, saveBodies[0]!.scopeKey, "scope" in saveBodies[0]!]).toEqual([1, "user", false]);
			noRepoFields(saveBodies[0]!);
			expect((await callTool(h, "memory_forget", { id: "user11111111", expectedRevision: 1 })).isError).toBe(false);
			expect([forgetBodies.length, forgetBodies[0]!.scopeKey]).toEqual([1, "user"]);
			noRepoFields(forgetBodies[0]!);
		});

		it("disables memory tools and skips pinning when conversationTools.memory === false", async () => {
			pika.routes.set("GET memory", () => ({ body: { scopes: [USER_SCOPE], notes: [], ...IDX_META } }));
			const h = await openMemory(false);
			for (const name of ["memory_read", "memory_save", "memory_forget"]) expect(h.session.getActiveToolNames()).not.toContain(name);
			expect([memorySection(await h.run("hello without memory")), h.pins(), pika.requestsTo("memory")]).toEqual([undefined, [], []]);
			const fakeCtx = { cwd: workspace.cwd, sessionManager: h.session.sessionManager } as never;
			for (const [id, tool, args] of [
				["tc-1", memoryReadTool(workspace.host), {}],
				["tc-2", memorySaveTool(workspace.host), { expectedRevision: 0, scope: "user", category: "user", title: "T", hook: "H", body: "B" }],
				["tc-3", memoryForgetTool(workspace.host), { id: "user11111111", expectedRevision: 1 }],
			] as const) {
				const res = await (tool.execute as (...a: unknown[]) => Promise<{ isError?: boolean; content: { text: string }[] }>)(id, args, undefined, undefined, fakeCtx);
				expect([res.isError, res.content[0]!.text]).toEqual([true, expect.stringMatching(/disabled/i)]);
			}
			expect(pika.requests).toHaveLength(0);
		});
	});
});
