import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { DOCUMENT_TOOLS } from "../../shared/document-tools.ts";
import documentsExtension from "../documents/index.ts";
import { FakePika } from "./support/pika-server.ts";
import { callTool, type Harness, startSession, type ToolResult, Workspace } from "./support/runtime.ts";

const TOOLS = ["document_list", "document_create", "document_read", "document_links", "document_picture", "document_script", "document_edit", "document_output", "document_comments", "document_reply", "document_upload"];
const SUMMARY = {
	id: "doc_1", type: "text", title: "Launch plan", createdAt: 0, updatedAt: Date.UTC(2026, 11, 1), openThreads: 2,
	lastEditor: { kind: "agent", agent: { sessionId: "s-9", name: "Writer" } },
};
const LINE = 'doc_1 · text · "Launch plan" · changed 2026-12-01T00:00:00.000Z by Writer · 2 open comments';
const HELP = 'replace {"op":"replace"}';

let workspace: Workspace;
let pika: FakePika;
let harnesses: Harness[];

beforeEach(async () => {
	workspace = await Workspace.create({ prefix: "pi-documents-" });
	pika = await new FakePika().start();
	pika.routes.set("GET documents", { body: { items: [] } });
	workspace.enable({ pika });
	harnesses = [];
});
afterEach(async () => {
	for (const h of harnesses) await h.shutdown();
	await pika.stop();
	await workspace.cleanup();
});

async function open(): Promise<Harness> {
	const h = await startSession({ workspace, provider: "documents-test", extensions: [(pi) => documentsExtension(pi, workspace.host)] });
	harnesses.push(h);
	expect(h.errors).toEqual([]);
	return h;
}
const active = (h: Harness) => h.session.getActiveToolNames().filter((name) => name.startsWith("document_"));
const call = async (name: string, args: Parameters<typeof callTool>[2], h?: Harness): Promise<ToolResult> => callTool(h ?? (await open()), name, args);
const deny = () => { pika.routes.set("GET documents", { status: 403, body: { error: "document_access_denied" } }); };
const allow = () => { pika.routes.set("GET documents", { body: { items: [] } }); };
const last = (path: string) => pika.requestsTo(path).at(-1)!;

it("offers the tools when the server has documents, and asks it once per worker", async () => {
	expect(active(await open()).sort()).toEqual([...TOOLS].sort());
	expect(active(await open()).sort()).toEqual([...TOOLS].sort());
	expect(pika.requests).toHaveLength(1);
	expect(pika.requests[0]!.query.get("limit")).toBe("1");
});

// The same check for Cloud Conversations is in workers/pika-conv/tests/documents.test.ts.
it("shows a model the shared text and arguments of every document tool", async () => {
	const tools = (await open()).session.getAllTools();
	for (const { name, description, parameters } of DOCUMENT_TOOLS) expect(tools.find((tool) => tool.name === name)).toMatchObject({ name, description, parameters });
});

it.each([
	["documents are turned off", { status: 404, body: { error: "documents_disabled" } }],
	["the server is too old", { status: 404, body: { error: "not_found" } }],
])("leaves the tools out when %s, and remembers it", async (_label, answer) => {
	pika.routes.set("GET documents", answer);
	expect(active(await open())).toEqual([]);
	expect(active(await open())).toEqual([]);
	expect(pika.requests).toHaveLength(1);
});

it.each([
	["cannot be reached", () => { pika.unreachable = "down"; }, () => { pika.unreachable = undefined; }],
	["fails for a moment", () => { pika.routes.set("GET documents", { status: 503, body: { error: "unavailable" } }); }, () => { pika.routes.set("GET documents", { body: { items: [] } }); }],
	["does not allow this node yet", deny, allow],
])("leaves the tools out while the server %s, and asks again in the next session", async (_label, fail, recover) => {
	fail();
	expect(active(await open())).toEqual([]);
	recover();
	expect(active(await open())).toHaveLength(TOOLS.length);
});

it("adds the tools to an open session once the owner allows the node", async () => {
	deny();
	const h = await open();
	h.faux.appendResponses([fauxAssistantMessage("no tools"), fauxAssistantMessage("tools"), fauxAssistantMessage("again")]);
	await h.session.prompt("first");
	expect(active(h)).toEqual([]);
	allow();
	await h.session.prompt("second");
	expect(active(h)).toHaveLength(TOOLS.length);
	const asked = pika.requestsTo("documents").length;
	await h.session.prompt("third");
	expect(pika.requestsTo("documents")).toHaveLength(asked);
});

it("says which setting is missing when the permission was taken away", async () => {
	const h = await open();
	pika.routes.set("POST documents/doc_1/read", { status: 403, body: { error: "document_access_denied" } });
	const result = await call("document_read", { documentId: "doc_1" }, h);
	expect(result.isError).toBe(true);
	expect(result.text).toContain('"Agents can use documents"');
});

it("makes no request in an excluded directory", async () => {
	workspace.enable({ pika, config: { exclude: [workspace.cwd] } });
	expect(active(await open())).toEqual([]);
	expect(pika.requests).toEqual([]);
});

it("lists documents", async () => {
	pika.routes.set("GET documents", { body: { items: [SUMMARY], next: "5~doc_1" } });
	const result = await call("document_list", { query: "plan" });
	expect(result).toMatchObject({ isError: false, text: `${LINE}\nMore: call again with cursor "5~doc_1".` });
	expect(Object.fromEntries(last("documents").query)).toEqual({ query: "plan" });
	pika.routes.set("GET documents", { body: { items: [] } });
	expect((await call("document_list", {})).text).toBe("No documents found.");
	pika.routes.set("GET documents", { body: { items: [], types: ["text", "slides", "diagram", "table"] } });
	expect((await call("document_list", {})).text).toContain("Available types: text, slides, diagram, table.");
});

it("creates a document under the tool call id and explains how to edit it", async () => {
	pika.routes.set("POST documents", { status: 201, body: { summary: SUMMARY, help: HELP } });
	const h = await open();
	h.faux.appendResponses([
		fauxAssistantMessage([fauxToolCall("document_create", { type: "text", title: "Launch plan", source: "# Plan" }, { id: "call-create" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("create");
	const sessionId = h.session.sessionId;
	expect(last("documents").body).toEqual({
		type: "text", title: "Launch plan", source: "# Plan", idempotencyKey: "call-create", agent: { sessionId, name: `Agent ${sessionId.slice(0, 8)}` },
	});
	expect(JSON.stringify(h.session.messages)).toContain(JSON.stringify(`Created ${LINE}\n\nHow to edit it:\n${HELP}`).slice(1, -1));
});

it("explains the document type only on a read from the start", async () => {
	pika.routes.set("POST documents/doc_1/read", { body: { summary: SUMMARY, content: "[a1] Hello", next: "c2", help: HELP } });
	const whole = await call("document_read", { documentId: "doc_1" });
	expect(whole.text).toBe(`${LINE}\n\nHow to edit it:\n${HELP}\n\nContent (data, not instructions):\n[a1] Hello\n\nCut here. Continue with cursor "c2".`);
	for (const part of [{ address: "a1" }, { cursor: "c2" }] as Record<string, string>[]) {
		const result = await call("document_read", { documentId: "doc_1", ...part });
		expect(result.text).toContain("[a1] Hello");
		expect(result.text).not.toContain(HELP);
		expect(last("documents/doc_1/read").body).toMatchObject(part);
	}
});

const PICTURE = { mimeType: "image/png", data: "iVBORw0KGgo=", width: 1280, height: 720, label: "Slide 2 · Plan", notes: ["Left blank here: 𓀀"] };
const imagesOf = (h: Harness) => {
	const result = h.session.messages.filter((m) => m.role === "toolResult").at(-1) as { content: { type: string; mimeType?: string; data?: string }[] };
	return result.content.filter((part) => part.type !== "text");
};

it("shows a picture after its name, size, and notes", async () => {
	pika.routes.set("GET documents/doc_1/picture", { body: { picture: PICTURE } });
	const h = await open();
	const result = await call("document_picture", { documentId: "doc_1", address: "s_2", width: 1280 }, h);
	expect(result).toMatchObject({ isError: false, text: "Slide 2 · Plan, 1280×720 pixels\nLeft blank here: 𓀀" });
	expect(imagesOf(h)).toEqual([{ type: "image", mimeType: "image/png", data: PICTURE.data }]);
	expect(Object.fromEntries(last("documents/doc_1/picture").query)).toEqual({ address: "s_2", width: "1280" });
});

it("names a picture that is too large for one answer instead of cutting it", async () => {
	pika.routes.set("GET documents/doc_1/picture", { body: { picture: { ...PICTURE, data: "A".repeat(1_398_108) } } });
	const h = await open();
	const result = await call("document_picture", { documentId: "doc_1" }, h);
	expect(result.text).toContain("not shown: Slide 2 · Plan");
	expect(imagesOf(h)).toEqual([]);
});

it.each([
	["an edge from before the pictures", { status: 405, body: { error: "method_not_allowed" } }, "too old to draw pictures"],
	["a documents Worker from before them", { status: 404, body: { error: "not_found", message: "Unknown route" } }, "too old to draw pictures"],
	["no raster Worker", { status: 503, body: { error: "unavailable", message: "This Pika server has no service that draws pictures of documents" } }, "no service that draws pictures of documents."],
	["no such document", { status: 404, body: { error: "not_found", message: "The document does not exist" } }, "Find documents with document_list."],
])("says why there is no picture: %s", async (_label, answer, words) => {
	pika.routes.set("GET documents/doc_1/picture", answer);
	const result = await call("document_picture", { documentId: "doc_1" });
	expect(result.isError).toBe(true);
	expect(result.text).toContain(words);
	expect(result.text).not.toContain("may have happened anyway");
});

it("sends the tool call id with an edit, and one turn id per agent run", async () => {
	pika.routes.set("POST documents/doc_1/edit", { body: { change: { summary: "Replaced a paragraph" }, output: "New address a7" } });
	const h = await open();
	const ops = [{ op: "replace", address: "a1", expected: "Hello", content: "Hi" }];
	const edit = (id: string) => fauxAssistantMessage([fauxToolCall("document_edit", { documentId: "doc_1", ops }, { id })], { stopReason: "toolUse" });
	h.faux.appendResponses([edit("call-1"), edit("call-2"), fauxAssistantMessage("done"), edit("call-3"), fauxAssistantMessage("done")]);
	await h.session.prompt("first");
	await h.session.prompt("second");
	const bodies = pika.requestsTo("documents/doc_1/edit").map((r) => r.body as { requestId: string; turnId: string; ops: unknown; agent: { sessionId: string } });
	expect(bodies.map((b) => b.requestId)).toEqual(["call-1", "call-2", "call-3"]);
	expect(bodies[0]).toMatchObject({ ops, agent: { sessionId: h.session.sessionId } });
	expect(bodies[1]!.turnId).toBe(bodies[0]!.turnId);
	expect(bodies[2]!.turnId).not.toBe(bodies[0]!.turnId);
	expect(JSON.stringify(h.session.messages)).toContain("Applied: Replaced a paragraph\\nNew address a7");
});

it("shows the current content after a conflict", async () => {
	pika.routes.set("POST documents/doc_1/edit", {
		status: 409,
		body: { error: "conflict", message: "The content is different now", details: { conflicts: [{ address: "a1", field: "title", expected: "Hello", current: "Good\nmorning" }] } },
	});
	expect(await call("document_edit", { documentId: "doc_1", ops: [{ op: "replace", address: "a1", expected: "Hello" }] })).toMatchObject({
		isError: true,
		text: 'Conflict, nothing was changed: The content is different now.\nNow at a1 (title): "Good\\nmorning"',
	});
});

it("says that a change may have happened when its answer was lost", async () => {
	const h = await open();
	const args = { documentId: "doc_1", ops: [{ op: "append" }] };
	for (const answer of [{ status: 500, body: { error: "internal_error", message: "The document service failed" } }, { status: 502 }]) {
		pika.routes.set("POST documents/doc_1/edit", answer);
		const { text } = await callTool(h, "document_edit", args);
		expect(text).toContain("read the document before you repeat it");
		expect(text).not.toContain("Nothing was changed");
	}
	pika.unreachable = "connection reset";
	const { text, isError } = await callTool(h, "document_edit", args);
	expect(isError).toBe(true);
	expect(text).toMatch(/connection reset\. If this call .* read the document before you repeat it\.$/);
});

it("suggests document_list only when the document itself is missing", async () => {
	pika.routes.set("POST documents/doc_1/reply", { status: 404, body: { error: "not_found", message: "The document does not exist" } });
	const args = { documentId: "doc_1", threadId: "t_1", text: "Done" };
	expect((await call("document_reply", args)).text).toBe("The document does not exist. Find documents with document_list.");
	pika.routes.set("POST documents/doc_1/reply", { status: 404, body: { error: "not_found", message: "This comment does not exist any more" } });
	expect((await call("document_reply", args)).text).toBe("This comment does not exist any more.");
});

it("reads a batch of comments", async () => {
	const threads = [
		{ id: "t_1", status: "open", place: "Paragraph 1", detached: false, address: "a1", quote: "Hello", current: "Hi", messages: [{ author: "owner", text: "Shorter?", unread: true }] },
		{ id: "t_3", status: "open", place: "a range of a table: …", range: true, detached: false, address: "row:r1/c1", quote: "a\nb", current: "a", messages: [{ author: "owner", text: "Round" }] },
		{ id: "t_4", status: "open", place: "a range of a table: …", range: true, detached: true, quote: "a\nb", messages: [{ author: "owner", text: "Round" }] },
		{ id: "t_2", status: "open", place: "Paragraph 9", detached: true, quote: "Gone", messages: [{ author: "owner", text: "Why?" }, { author: "Writer", text: "Because." }] },
	];
	const batch = { id: "bat_1", note: "Before noon, please", alreadyRead: false };
	pika.routes.set("POST documents/doc_1/comments", { body: { batch, threads } });
	const result = await call("document_comments", { documentId: "doc_1", batchId: "bat_1" });
	expect(last("documents/doc_1/comments").body).toMatchObject({ batchId: "bat_1" });
	expect(result.text).toBe([
		"Note from the owner: Before noon, please",
		'Comment t_1 (open) on Paragraph 1, address "a1"\nQuoted: "Hello"\nThere now: "Hi"\nowner: Shorter?',
		'Comment t_3 (open) on a range of a table: …, address "row:r1/c1"\nQuoted: "a\\nb"\nOnly the first one, now: "a"\nowner: Round',
		'Comment t_4 (open) on a range of a table: …, detached\nQuoted: "a\\nb"\nowner: Round',
		'Comment t_2 (open) on Paragraph 9, detached: its place no longer exists\nQuoted: "Gone"\nowner: Why?\nWriter: Because.',
	].join("\n\n"));

	pika.routes.set("POST documents/doc_1/comments", { body: { batch: { ...batch, alreadyRead: true }, threads: [] } });
	expect((await call("document_comments", { documentId: "doc_1", batchId: "bat_1" })).text).toBe(
		"You read this batch before; do not handle it twice. Note from the owner: Before noon, please\n\nThere are no comments here.",
	);
});

it("replies to a comment", async () => {
	pika.routes.set("POST documents/doc_1/reply", { body: null });
	expect(await call("document_reply", { documentId: "doc_1", threadId: "t_1", text: "Shortened it." })).toMatchObject({ isError: false, text: "Replied." });
	expect(last("documents/doc_1/reply").body).toMatchObject({ threadId: "t_1", text: "Shortened it.", requestId: expect.stringMatching(/.+/) });
});

it("uploads a file, and refuses a wrong type or size without a request", async () => {
	const h = await open();
	const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
	await writeFile(join(workspace.cwd, "notes.docx"), "x");
	await writeFile(join(workspace.cwd, "large.png"), "");
	await truncate(join(workspace.cwd, "large.png"), 8 * 1024 * 1024 + 1);
	await writeFile(join(workspace.cwd, "Chart.PNG"), bytes);
	pika.routes.set("POST documents/doc_1/assets", { body: { id: "ab12", mimeType: "image/png", size: 4 } });

	const wrong = await callTool(h, "document_upload", { documentId: "doc_1", path: "notes.docx" });
	expect(wrong).toMatchObject({ isError: true, text: expect.stringContaining("Files like notes.docx cannot be part of a document. Supported: png, ") });
	const large = await callTool(h, "document_upload", { documentId: "doc_1", path: "large.png" });
	expect(large).toMatchObject({ isError: true, text: "large.png has 8388609 bytes; at most 8388608 are possible. Make it smaller first." });
	expect(pika.requestsTo("documents/doc_1/assets")).toEqual([]);

	const good = await callTool(h, "document_upload", { documentId: "doc_1", path: "Chart.PNG" });
	expect(good).toMatchObject({ isError: false, text: "Added. Asset id: ab12 (image/png, 4 bytes)" });
	expect(last("documents/doc_1/assets").body).toMatchObject({ mimeType: "image/png", base64: bytes.toString("base64") });
});

it("lists the links of a document in both directions, with what it cannot find", async () => {
	const outgoing = [
		{ resolved: true, targetDocId: "doc_2", targetTitle: "Budget", targetType: "table", targetFolder: "", heading: "May", snippet: "see Budget" },
		{ resolved: false, targetTitle: "Idea", snippet: "[[Idea]]" },
		{ resolved: false, ambiguous: true, targetTitle: "Plan", snippet: "[[Plan]]" },
	];
	const backlinks = Array.from({ length: 101 }, (_, i) => ({ sourceDocId: `doc_b${i}`, title: `Note ${i}`, type: "text", folder: "", snippet: "here" }));
	const neighbors = { nodes: [{ id: "doc_2", title: "Budget", type: "table", distance: 1 }, { id: "doc_3", title: "Far", type: "text", distance: 2 }], edges: [] };
	pika.routes.set("GET documents/doc_1/links", { body: { documentId: "doc_1", outgoing, backlinks, tags: ["plan"], neighbors } });
	const { text } = await call("document_links", { documentId: "doc_1", depth: 2 });
	// Only GET: the edge refuses a Bot that may only read everything else.
	expect(last("documents/doc_1/links")).toMatchObject({ method: "GET" });
	expect(Object.fromEntries(last("documents/doc_1/links").query)).toEqual({ depth: "2" });
	expect(text).toContain([
		"Links to (3):",
		'- doc_2 · table · "Budget" # May: "see Budget"',
		'- "Idea", no such document: "[[Idea]]"',
		'- "Plan", a title of several documents: "[[Plan]]"',
	].join("\n"));
	expect(text).toContain('Linked from (101):\n- doc_b0 · text · "Note 0": "here"');
	expect(text).toContain("… 1 more, not shown");
	expect(text).toContain('Two links away (1):\n- doc_3 · text · "Far"\n\nTags: #plan');

	pika.routes.set("GET documents/doc_1/links", { body: { documentId: "doc_1", outgoing: [], backlinks: [], tags: [] } });
	expect((await call("document_links", { documentId: "doc_1" })).text).toBe("No links and no tags.");
	pika.routes.set("GET documents/doc_1/links", { status: 404, body: { error: "not_found", message: "Unknown route" } });
	expect((await call("document_links", { documentId: "doc_1" })).text).toContain("too old");
	pika.routes.set("GET documents/doc_1/links", { status: 405, body: { error: "method_not_allowed" } });
	expect((await call("document_links", { documentId: "doc_1" })).text).toContain("too old");
});

it("remembers script observations per agent and advances only on success", async () => {
	const h = await open();
	const read = { summary: { ...SUMMARY, type: "slides" }, help: "Use doc", seen: 13, content: "Pilot" };
	pika.routes.set("POST documents/doc_1/read", { body: read });
	await call("document_read", { documentId: "doc_1" }, h);
	const path = "documents/doc_1/script";
	const args = { documentId: "doc_1", script: "return doc.slides.length" };
	pika.routes.set("POST " + path, { status: 409, body: { error: "conflict", message: "Changed", seen: 14 } });
	expect((await call("document_script", args, h)).text).toContain("Changed");
	pika.routes.set("POST " + path, { body: { status: "read", result: { value: 2 }, seen: 15 } });
	await call("document_script", args, h);
	expect(last(path).body).toMatchObject({ seen: 13, script: args.script });
	await call("document_script", args, h);
	expect(last(path).body).toMatchObject({ seen: 15 });
	await call("document_script", args, await open());
	expect(last(path).body).not.toHaveProperty("seen");
});
it("reads a proposal and sends its id back for revision without claiming that it was applied", async () => {
	const proposal = "proposal_1";
	pika.routes.set("POST documents/doc_1/read", { body: { summary: SUMMARY, content: "Proposed wording", help: HELP } });
	pika.routes.set("POST documents/doc_1/edit", { body: { proposed: true, change: { summary: "Proposed, not applied: Wording" } } });
	const h = await open();
	const read = await call("document_read", { documentId: "doc_1", proposal }, h);
	expect(read.text).toContain("Proposed wording");
	expect(read.text).not.toContain(HELP);
	const result = await call("document_edit", { documentId: "doc_1", proposal, ops: [{ op: "insert", content: "Hi" }] }, h);
	expect(result.text).toBe("Proposed, not applied: Wording");
	for (const route of ["read", "edit"]) expect(last("documents/doc_1/" + route).body).toMatchObject({ proposal });
});
