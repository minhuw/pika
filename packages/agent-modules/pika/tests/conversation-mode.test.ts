import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { setHostConfig } from "../../runtime-registry.ts";
import pikaExtension, { SESSION_KIND_TYPE } from "../index.ts";
import { memoryForgetTool, memoryReadTool, memorySaveTool } from "../memory/tools.ts";
import { MockIngest, TOKEN as INGEST_TOKEN } from "./support/ingest-server.ts";
import { FakePika, TOKEN as PIKA_TOKEN } from "./support/pika-server.ts";
import {
	callTool,
	type Harness,
	memorySection,
	note,
	PROJECT_SCOPE,
	setCredentials,
	startSession as startMemorySession,
	USER_SCOPE,
	Workspace as MemoryWorkspace,
} from "./memory/support/runtime.ts";
import { readText, startSession as startBaseSession, waitFor, Workspace as BaseWorkspace } from "./support/runtime.ts";

describe("pika Conversation mode (RFC-008)", () => {
	afterEach(() => {
		setHostConfig(undefined);
		setCredentials(undefined);
	});

	it("stamps pi-extensions.session-kind once and emits streams.meta.kind = 'conversation' without project/repository", async () => {
		const workspace = await BaseWorkspace.create({ prefix: "pi-conv-upload-" });
		const ingest = await new MockIngest().start();
		// Even when cwd happens to be inside a git repository with a remote, Conversation must never emit project/repository.
		execFileSync("git", ["init", "-q", workspace.cwd]);
		execFileSync("git", ["-C", workspace.cwd, "remote", "add", "origin", "git@github.com:org/secret-repo.git"]);

		setHostConfig({
			url: ingest.url,
			token: INGEST_TOKEN,
			spoolDir: workspace.agentDir,
			sessionKind: "conversation",
			conversationTools: { browser: false, mcp: false, memory: true, web: false },
		});

		const h = await startBaseSession({ workspace, extensions: [pikaExtension], mode: "rpc" });
		try {
			h.faux.setResponses([fauxAssistantMessage("hello back"), fauxAssistantMessage("reloaded")]);
			const key = `session:${h.session.sessionId}`;
			const file = h.session.sessionFile!;

			// Conversation sessions do not register relay tools.
			expect(h.session.getActiveToolNames()).not.toContain("relay_send");
			expect(h.session.getActiveToolNames()).not.toContain("relay_list");

			await h.session.prompt("hello");
			await waitFor(async () => ingest.data(key) === await readText(file), 5_000, "conversation upload");

			const kindEntries = h.session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === SESSION_KIND_TYPE);
			expect(kindEntries).toHaveLength(1);
			expect((kindEntries[0] as { data?: unknown }).data).toEqual({ kind: "conversation" });

			// Verify stream metadata has explicit kind: "conversation" and no project/repository.
			const streamMetas = ingest.bodies
				.flatMap((body) => body.streams ?? [])
				.filter((stream) => stream.key === key && stream.meta)
				.map((stream) => stream.meta as Record<string, unknown>);
			expect(streamMetas.length).toBeGreaterThan(0);
			for (const meta of streamMetas) {
				expect(meta.kind).toBe("conversation");
				expect(meta.project).toBeUndefined();
				expect(meta.repository).toBeUndefined();
			}

			// Reloading/resuming the same session must not duplicate pi-extensions.session-kind.
			await h.session.reload();
			const kindEntriesAfterReload = h.session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === SESSION_KIND_TYPE);
			expect(kindEntriesAfterReload).toHaveLength(1);

			// Reopening from disk also keeps exactly one session-kind entry.
			const resumedManager = SessionManager.open(file);
			const resumed = await startBaseSession({
				workspace,
				sessionManager: resumedManager,
				extensions: [pikaExtension],
				mode: "rpc",
			});
			try {
				const resumedKindEntries = resumed.session.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === SESSION_KIND_TYPE);
				expect(resumedKindEntries).toHaveLength(1);
			} finally {
				await resumed.shutdown();
			}
		} finally {
			await h.shutdown();
			await ingest.stop();
			await workspace.cleanup();
		}
	});

	describe("memory gating in Conversation mode", () => {
		let workspace: MemoryWorkspace;
		let pika: FakePika;
		const open: Harness[] = [];

		beforeEach(async () => {
			workspace = await MemoryWorkspace.create();
			pika = await new FakePika().start();
			setCredentials(pika.url);
		});

		afterEach(async () => {
			for (const h of open.splice(0)) await h.shutdown();
			setHostConfig(undefined);
			await pika.stop();
			await workspace.cleanup();
		});

		it("gates memory strictly to user scope when conversationTools.memory !== false", async () => {
			const userIndex = "# User memory\n## user\n- Name — call me Alex [user11111111]\n";
			const userNote = note({ id: "user11111111", scope: USER_SCOPE, category: "user", title: "Name", hook: "call me Alex", body: "Prefer concise answers." });
			const projectNote = note({ id: "proj22222222", scope: PROJECT_SCOPE, category: "project", title: "Secret", hook: "repo pitfall", body: "Never leak this." });
			const saveBodies: Array<Record<string, unknown>> = [];
			const forgetBodies: Array<Record<string, unknown>> = [];

			pika.routes.set("GET memory", (req) => {
				if (req.query.get("view") === "index") {
					return { body: { scopes: [USER_SCOPE], notes: [], index: userIndex, indexBytes: Buffer.byteLength(userIndex), indexLines: 3 } };
				}
				// Even if a buggy server returned a project note, client filtering must drop it.
				return { body: { scopes: [USER_SCOPE, PROJECT_SCOPE], notes: [userNote, projectNote], index: userIndex } };
			});
			pika.routes.set("GET memory/search", () => ({
				body: { scopes: [USER_SCOPE, PROJECT_SCOPE], notes: [userNote, projectNote], total: 2, mode: "fts" },
			}));
			pika.routes.set("POST memory/notes", (req) => {
				saveBodies.push(req.body as Record<string, unknown>);
				return { body: { note: userNote, index: userIndex, indexBytes: Buffer.byteLength(userIndex), indexLines: 3 } };
			});
			pika.routes.set("POST memory/notes/user11111111/forget", (req) => {
				forgetBodies.push(req.body as Record<string, unknown>);
				return { body: { note: { ...userNote, revision: 2 }, index: "", indexBytes: 0, indexLines: 0 } };
			});

			setHostConfig({
				url: pika.url,
				token: PIKA_TOKEN,
				sessionKind: "conversation",
				conversationTools: { browser: false, mcp: false, memory: true, web: false },
			});

			const h = await startMemorySession({ workspace, mode: "rpc" });
			open.push(h);

			expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining(["memory_read", "memory_save", "memory_forget"]));

			// Pin query must omit project/repository params completely.
			const system = await h.run("hi");
			expect(memorySection(system)).toContain("call me Alex");
			expect(Object.fromEntries(pika.requestsTo("memory")[0]!.query)).toEqual({ view: "index" });

			// memory_read returns strictly user-scope notes and never passes project/repository.
			const readAll = await callTool(h, "memory_read", {});
			expect(readAll.isError).toBe(false);
			expect(readAll.text).toContain("user11111111");
			expect(readAll.text).not.toContain("proj22222222");
			expect(readAll.text).not.toContain("Never leak this");
			const listQuery = Object.fromEntries(pika.requestsTo("memory").at(-1)!.query);
			expect(listQuery.project).toBeUndefined();
			expect(listQuery.repository).toBeUndefined();

			// memory_read search forces scope=user and omits project/repository.
			const searchRes = await callTool(h, "memory_read", { query: "Alex" });
			expect(searchRes.isError).toBe(false);
			expect(searchRes.text).toContain("user11111111");
			expect(searchRes.text).not.toContain("proj22222222");
			const searchQuery = Object.fromEntries(pika.requestsTo("memory/search")[0]!.query);
			expect(searchQuery.scope).toBe("user");
			expect(searchQuery.project).toBeUndefined();
			expect(searchQuery.repository).toBeUndefined();

			// Rejects project and local scopes explicitly without making HTTP requests.
			const beforeRejects = pika.requests.length;
			const badReadProject = await callTool(h, "memory_read", { scope: "project" });
			expect(badReadProject.isError).toBe(true);
			expect(badReadProject.text).toContain('"user"');
			const badReadLocal = await callTool(h, "memory_read", { scope: "local" });
			expect(badReadLocal.isError).toBe(true);

			const badSaveProject = await callTool(h, "memory_save", {
				expectedRevision: 0,
				scope: "project",
				category: "project",
				title: "No",
				hook: "no",
				body: "nope",
			});
			expect(badSaveProject.isError).toBe(true);
			expect(badSaveProject.text).toContain('"user"');
			expect(pika.requests.length).toBe(beforeRejects);

			// User-scope save succeeds with no project/repository fields.
			const goodSave = await callTool(h, "memory_save", {
				expectedRevision: 0,
				scope: "user",
				category: "user",
				title: "Name",
				hook: "call me Alex",
				body: "Prefer concise answers.",
			});
			expect(goodSave.isError).toBe(false);
			expect(saveBodies).toHaveLength(1);
			expect(saveBodies[0]!.scope).toBe("user");
			expect(saveBodies[0]!.project).toBeUndefined();
			expect(saveBodies[0]!.repository).toBeUndefined();

			// Forget succeeds with no project/repository fields.
			const goodForget = await callTool(h, "memory_forget", { id: "user11111111", expectedRevision: 1 });
			expect(goodForget.isError).toBe(false);
			expect(forgetBodies).toHaveLength(1);
			expect(forgetBodies[0]!.project).toBeUndefined();
			expect(forgetBodies[0]!.repository).toBeUndefined();
		});

		it("disables memory tools and skips pinning when conversationTools.memory === false", async () => {
			const userIndex = "# User memory\n## user\n- Name — call me Alex [user11111111]\n";
			pika.routes.set("GET memory", () => ({
				body: { scopes: [USER_SCOPE], notes: [], index: userIndex, indexBytes: Buffer.byteLength(userIndex), indexLines: 3 },
			}));

			setHostConfig({
				url: pika.url,
				token: PIKA_TOKEN,
				sessionKind: "conversation",
				conversationTools: { browser: false, mcp: false, memory: false, web: false },
			});

			const h = await startMemorySession({ workspace, mode: "rpc" });
			open.push(h);

			// Memory tools are inactive by default (not exposed to the model).
			const active = h.session.getActiveToolNames();
			expect(active).not.toContain("memory_read");
			expect(active).not.toContain("memory_save");
			expect(active).not.toContain("memory_forget");

			// Running a turn does not fetch or pin <memory>.
			const system = await h.run("hello without memory");
			expect(memorySection(system)).toBeUndefined();
			expect(h.pins()).toEqual([]);
			expect(pika.requestsTo("memory")).toHaveLength(0);

			// Direct tool execution also fails closed with zero HTTP calls.
			const fakeCtx = {
				cwd: workspace.cwd,
				sessionManager: h.session.sessionManager,
			} as never;
			const readRes = await memoryReadTool().execute("tc-1", {}, undefined, undefined, fakeCtx);
			expect(readRes.isError).toBe(true);
			expect((readRes.content[0] as { text: string }).text).toMatch(/disabled/i);

			const saveRes = await memorySaveTool().execute(
				"tc-2",
				{ expectedRevision: 0, scope: "user", category: "user", title: "T", hook: "H", body: "B" },
				undefined,
				undefined,
				fakeCtx,
			);
			expect(saveRes.isError).toBe(true);
			expect((saveRes.content[0] as { text: string }).text).toMatch(/disabled/i);

			const forgetRes = await memoryForgetTool().execute(
				"tc-3",
				{ id: "user11111111", expectedRevision: 1 },
				undefined,
				undefined,
				fakeCtx,
			);
			expect(forgetRes.isError).toBe(true);
			expect((forgetRes.content[0] as { text: string }).text).toMatch(/disabled/i);
			expect(pika.requests).toHaveLength(0);
		});
	});
});
