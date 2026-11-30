import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageDialog } from "../src/components/MessageDialog";
import { ContextDrawer, loadContextAncestry } from "../src/context/ContextDrawer";
import { detectShape, newMessageStart, normalizeRequest, reconstructContextFromAncestry, sectionsToSystemText, systemSections, type PayloadShape } from "../src/context/payload";
import { PikaApi } from "../src/lib/api";
import type { Entry, ModelRequest, RawEntry } from "../src/lib/types";
import { assistantMessage, customMessage, entry, header, onlineSession, summary, toolCall, toolResultMessage, turn, userMessage } from "./support/fixtures";
import { firstRender, mockLayout, renderApp, renderWithApi } from "./support/render";
import {
	anthropicCachedPayloads,
	anthropicPayload,
	bedrockCachedPayloads,
	googlePayload,
	modelRequest,
	openAiChatPayload,
	openAiResponsesPayload,
	piContextPayload,
} from "./support/requests";
import { createFakeServer, type FakeSession } from "./support/server";

function withRequest(item: Entry, requestId: string): Entry {
	return { ...item, requestId };
}

function sessionWithRequests(): FakeSession {
	const entries = [
		entry(0, header("s1")),
		entry(1, userMessage("Fix the failing test")),
		withRequest(entry(2, assistantMessage([toolCall("toolu_1", "read", { path: "src/api.ts" })])), "r1"),
		entry(3, toolResultMessage("toolu_1", "read", "export const base = '/';")),
		withRequest(entry(4, assistantMessage([{ type: "text", text: "The base path is fine." }], 5000)), "r2"),
	];
	return { detail: summary("s1"), entries, turns: [turn(0, 1, 4, { userText: "Fix the failing test", modelCalls: 2, toolCalls: 1 })] };
}

function drawer(): HTMLElement {
	return document.querySelector<HTMLElement>("[data-context-drawer]")!;
}

function renderDrawer(request: ModelRequest, extraRequests: ModelRequest[] = []) {
	const server = createFakeServer({
		sessions: [{ detail: summary("s1"), entries: [entry(0, header("s1"))], turns: [] }],
		requests: [request, ...extraRequests],
	});
	renderWithApi(<ContextDrawer target={{ requestId: request.id, sessionId: "s1", seq: 5 }} onClose={() => undefined} />, server.fetch);
	return server;
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("what the model saw", () => {
	it("opens from a model call and highlights messages new since the previous request", async () => {
		const r1 = modelRequest("r1", { ...anthropicPayload, messages: anthropicPayload.messages.slice(0, 1) });
		const r2 = modelRequest("r2", anthropicPayload);
		const server = createFakeServer({ sessions: [sessionWithRequests()], requests: [r1, r2] });
		renderApp("/s/s1?view=transcript", server.fetch);
		fireEvent.click(await screen.findByRole("button", { name: /2 model calls/ }, firstRender));
		const buttons = await screen.findAllByRole("button", { name: "Show what the model saw" });
		expect(buttons).toHaveLength(2);
		fireEvent.click(buttons[1]);

		const panel = await screen.findByRole("dialog", { name: "What the model saw" });
		expect(await within(panel).findByText("Anthropic messages")).toBeTruthy();
		expect(within(panel).getByText("payload")).toBeTruthy();
		// The provider is pika's internal detail: the drawer names the API and the model, not the provider.
		expect(within(panel).queryByText("Provider")).toBeNull();
		expect(within(panel).getByText("anthropic-messages")).toBeTruthy();
		expect(within(panel).getAllByText("claude-sonnet-4-5").length).toBeGreaterThan(0);
		expect(server.calls).toContain("/api/v1/requests/r2");

		// The previous request is found in the cached entries and compared by prefix.
		await waitFor(() => expect(panel.querySelector("[data-new-count]")?.getAttribute("data-new-count")).toBe("2"));
		expect(server.calls).toContain("/api/v1/requests/r1");
		const rows = [...panel.querySelectorAll("[data-context-message]")];
		expect(rows.map((row) => row.hasAttribute("data-new"))).toEqual([false, true, true]);

		// System prompt sections, tools, and the raw JSON view.
		expect(within(panel).getByText("You are an expert coding assistant.")).toBeTruthy();
		expect(panel.querySelector("[data-system-sections]")?.getAttribute("data-system-sections")).toBe("3");
		fireEvent.click(within(panel).getByRole("button", { name: /Project Context/ }));
		expect(within(panel).getByText("Use conventional commits.")).toBeTruthy();
		fireEvent.click(within(panel).getByRole("button", { name: "1 tool declaration" }));
		expect(within(panel).getByText("Read the contents of a file.", { selector: "span" })).toBeTruthy();
		expect(panel.querySelector("[data-raw-json]")).toBeNull();
		fireEvent.click(within(panel).getByRole("button", { name: /Show the reconstructed request/ }));
		expect(panel.querySelector("[data-raw-json] pre")?.textContent).toContain('"max_tokens": 32000');

		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(document.querySelector("[data-context-drawer]")).toBeNull());
	});

	it("leaves Escape to a message composer open above it", async () => {
		const request = modelRequest("r1", anthropicPayload);
		const server = createFakeServer({ sessions: [{ detail: summary("s1"), entries: [entry(0, header("s1"))], turns: [] }], requests: [request] });
		const closeDrawer = vi.fn();
		const closeDialog = vi.fn();
		function Composer() {
			const [open, setOpen] = useState(true);
			const onClose = () => {
				closeDialog();
				setOpen(false);
			};
			return open ? <MessageDialog session={onlineSession("s1", { name: "Alpha" })} onClose={onClose} /> : null;
		}
		renderWithApi(
			<>
				<ContextDrawer target={{ requestId: request.id, sessionId: "s1", seq: 5 }} onClose={closeDrawer} />
				<Composer />
			</>,
			server.fetch,
		);
		const text = within(screen.getByRole("dialog", { name: "Message Alpha" })).getByLabelText("Message text");
		fireEvent.change(text, { target: { value: "Hello" } });
		fireEvent.keyDown(text, { key: "Escape" });
		expect(closeDialog).not.toHaveBeenCalled();
		expect(closeDrawer).not.toHaveBeenCalled();
		fireEvent.change(text, { target: { value: "" } });
		fireEvent.keyDown(text, { key: "Escape" });
		expect(closeDialog).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole("dialog", { name: "Message Alpha" })).toBeNull();
		expect(closeDrawer).not.toHaveBeenCalled();
		// Without the composer in the way, Escape is the drawer's.
		fireEvent.keyDown(screen.getByRole("dialog", { name: "What the model saw" }), { key: "Escape", bubbles: true });
		expect(closeDrawer).toHaveBeenCalledTimes(1);
	});

	const shapes: [string, ModelRequest, PayloadShape, string[]][] = [
		["Anthropic messages", modelRequest("ra", anthropicPayload), "anthropic-messages", ["user", "assistant", "user"]],
		[
			"OpenAI chat completions",
			modelRequest("rc", openAiChatPayload, { api: "openai-completions", model: "gpt-5" }),
			"openai-chat",
			["user", "assistant", "tool"],
		],
		[
			"OpenAI responses",
			modelRequest("rr", openAiResponsesPayload, { api: "openai-responses", model: "gpt-5-codex" }),
			"openai-responses",
			["user", "assistant", "assistant", "tool"],
		],
		[
			"Google contents",
			modelRequest("rg", googlePayload, { api: "google-generative-ai", model: "gemini-2.5-pro" }),
			"google",
			["user", "model", "user"],
		],
	];

	it.each(shapes)("renders %s payloads", async (label, request, shape, roles) => {
		expect(detectShape(request.payload, { api: request.api })).toBe(shape);
		renderDrawer(request);
		const panel = drawer();
		expect(await within(panel).findByText(label)).toBeTruthy();
		expect(within(panel).getByText("You are an expert coding assistant.")).toBeTruthy();
		const rows = [...panel.querySelectorAll<HTMLElement>("[data-context-message]")];
		expect(rows.map((row) => row.querySelector("span")?.textContent)).toEqual(roles);
		expect(within(rows[0]).getByText("Fix the failing test")).toBeTruthy();
		expect(panel.querySelector("[data-block='tool-call']")?.textContent).toContain("read");
		expect(panel.querySelector("[data-block='tool-call']")?.textContent).toContain('"path": "src/api.ts"');
		expect(panel.querySelector("[data-block='tool-result']")?.textContent).toContain("export const base = '/';");
		fireEvent.click(within(panel).getByRole("button", { name: "1 tool declaration" }));
		expect(panel.querySelector("[data-tool-decl='read']")?.textContent).toContain("Read the contents of a file.");
	});

	it("marks pi context captures", async () => {
		renderDrawer(modelRequest("rp", piContextPayload, { fidelity: "context", api: "openai-responses" }));
		const panel = drawer();
		expect(await within(panel).findByText("pi context")).toBeTruthy();
		expect(within(panel).getByText("context", { selector: "span" })).toBeTruthy();
		expect(within(panel).getByText("pi context, not the provider payload")).toBeTruthy();
		expect(within(panel).getByText("You are an expert coding assistant.")).toBeTruthy();
		const roles = [...panel.querySelectorAll("[data-context-message]")].map((row) => row.querySelector("span")?.textContent);
		expect(roles).toEqual(["user", "assistant", "toolResult"]);
	});

	it("shows an incomplete notice and placeholders for missing blocks", async () => {
		const payload = { ...anthropicPayload, messages: [anthropicPayload.messages[0], { $pika: "ab".repeat(32) }] };
		renderDrawer(modelRequest("ri", payload, { complete: false }));
		const panel = drawer();
		expect(await within(panel).findByText("Incomplete request")).toBeTruthy();
		expect(within(panel).getByText("incomplete")).toBeTruthy();
		expect(panel.querySelector("[data-block='missing']")?.textContent).toContain("abababababab");
	});

	it("shows placeholders for a missing system prompt and tool declarations", async () => {
		const hash = (c: string) => c.repeat(64);
		const payload = { ...anthropicPayload, system: [{ $pika: hash("a") }], tools: [anthropicPayload.tools[0], { $pika: hash("b") }] };
		renderDrawer(modelRequest("rs", payload, { complete: false }));
		const panel = drawer();
		expect(await within(panel).findByText("Incomplete request")).toBeTruthy();
		const system = within(panel).getByRole("heading", { name: /System prompt/ }).closest("section")!;
		expect(system.querySelector("[data-block='missing']")?.textContent).toContain("aaaaaaaaaaaa");
		expect(within(system).queryByText("None")).toBeNull();
		fireEvent.click(within(panel).getByRole("button", { name: "2 tool declarations" }));
		expect(panel.querySelector("[data-tool-decl='read']")).toBeTruthy();
		const tools = within(panel).getByRole("heading", { name: /Tools/ }).closest("section")!;
		expect(tools.querySelector("[data-block='missing']")?.textContent).toContain("bbbbbbbbbbbb");
		expect(tools.querySelectorAll("[data-tool-decl]")).toHaveLength(1);
	});

	it("shows a placeholder for long OpenAI instructions that are not uploaded yet", () => {
		const hash = "c".repeat(64);
		const normal = normalizeRequest({ ...openAiResponsesPayload, instructions: { $pika: hash, $type: "string" } }, { api: "openai-responses" });
		expect(normal.system).toBeNull();
		expect(normal.systemMissing).toEqual([hash]);
		expect(normal.settings).not.toHaveProperty("instructions");
		const pi = normalizeRequest({ ...piContextPayload, systemPrompt: { $pika: hash, $type: "string" } }, { fidelity: "context" });
		expect(pi.systemMissing).toEqual([hash]);
		expect(pi.system).toContain("expert coding assistant");
	});

	it("refetches an incomplete request when the drawer opens again", async () => {
		const r1 = modelRequest("r1", { ...anthropicPayload, messages: anthropicPayload.messages.slice(0, 1) });
		const r2 = modelRequest("r2", { ...anthropicPayload, messages: [anthropicPayload.messages[0], { $pika: "ab".repeat(32) }] }, { complete: false });
		const server = createFakeServer({ sessions: [sessionWithRequests()], requests: [r1, r2] });
		renderApp("/s/s1?view=transcript", server.fetch);
		fireEvent.click(await screen.findByRole("button", { name: /2 model calls/ }, firstRender));
		const open = async () => {
			fireEvent.click((await screen.findAllByRole("button", { name: "Show what the model saw" }))[1]);
			return screen.findByRole("dialog", { name: "What the model saw" });
		};
		const close = async () => {
			fireEvent.keyDown(window, { key: "Escape" });
			await waitFor(() => expect(document.querySelector("[data-context-drawer]")).toBeNull());
		};
		expect(await within(await open()).findByText("Incomplete request")).toBeTruthy();
		await close();

		// The device uploads the missing block; the server now reconstructs the full request.
		Object.assign(r2, { payload: anthropicPayload, complete: true });
		let panel = await open();
		await waitFor(() => expect(within(panel).queryByText("Incomplete request")).toBeNull());
		expect(panel.querySelector("[data-block='missing']")).toBeNull();
		expect(server.calls.filter((call) => call === "/api/v1/requests/r2")).toHaveLength(2);
		await close();

		// Complete requests are not fetched again.
		panel = await open();
		expect(await within(panel).findByText("Anthropic messages")).toBeTruthy();
		expect(server.calls.filter((call) => call === "/api/v1/requests/r2")).toHaveLength(2);
	});

	it("falls back to a JSON tree for unknown payloads", async () => {
		renderDrawer(modelRequest("rx", { prompt: "hello", options: { n: 1 } }, { api: "mystery" }));
		const panel = drawer();
		expect(await within(panel).findByText("Unrecognized payload")).toBeTruthy();
		expect(panel.querySelector("[data-json-tree]")?.textContent).toContain("hello");
	});

	it("virtualizes a 2,000-message request", async () => {
		restore();
		restore = mockLayout({ viewport: 800, rowHeight: 100 });
		const messages = Array.from({ length: 2000 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `Message ${i}` }));
		renderDrawer(modelRequest("rv", { ...anthropicPayload, messages }));
		const panel = drawer();
		expect(await within(panel).findByText("Message 0")).toBeTruthy();
		const count = () => panel.querySelectorAll("[data-context-message]").length;
		expect(count()).toBeGreaterThan(0);
		expect(count()).toBeLessThan(40);

		const pane = panel.querySelector<HTMLElement>("[data-scroll-pane]")!;
		await act(async () => {
			pane.scrollTop = 100_000;
			pane.dispatchEvent(new Event("scroll"));
		});
		const indices = () => [...panel.querySelectorAll("[data-context-message]")].map((row) => Number(row.getAttribute("data-context-message")));
		await waitFor(() => expect(Math.min(...indices())).toBeGreaterThan(800));
		expect(within(panel).queryByText("Message 0")).toBeNull();
		expect(within(panel).getByText(`Message ${indices()[0]}`)).toBeTruthy();
		expect(count()).toBeLessThan(40);
	});
});

describe("payload normalization", () => {
	it("pulls leading system messages into the system prompt", () => {
		const normal = normalizeRequest(openAiChatPayload, { api: "openai-completions" });
		expect(normal.system).toContain("expert coding assistant");
		expect(normal.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
		expect(normal.settings).toEqual({ model: "gpt-5", stream: true });
	});

	it("keeps Google config settings but not the system instruction or tools", () => {
		const normal = normalizeRequest(googlePayload, {});
		expect(normal.tools.map((tool) => tool.name)).toEqual(["read"]);
		expect(normal.settings).toEqual({ model: "gemini-2.5-pro", config: { temperature: 0.2 } });
	});

	it("splits system prompts into tag and heading sections", () => {
		expect(systemSections("Intro\n<rules>\n- be concise\n</rules>\n# Context\nrepo notes\n```\n# not a heading\n```")).toEqual([
			{ title: "", text: "Intro" },
			{ title: "rules", text: "- be concise" },
			{ title: "Context", text: "repo notes\n```\n# not a heading\n```" },
		]);
	});

	it("counts new messages after the longest common prefix", () => {
		const a = normalizeRequest(anthropicPayload, {}).messages;
		expect(newMessageStart(a, a.slice(0, 1))).toBe(1);
		expect(newMessageStart(a, a)).toBe(3);
		expect(newMessageStart(a, undefined)).toBeUndefined();
	});

	it("ignores moved Anthropic cache_control markers when counting new messages", () => {
		const { first, second, third } = anthropicCachedPayloads;
		const messages = (payload: unknown) => normalizeRequest(payload, { api: "anthropic-messages" }).messages;
		expect(newMessageStart(messages(second), messages(first))).toBe(1);
		expect(newMessageStart(messages(third), messages(second))).toBe(3);
		// A changed message still ends the common prefix.
		const edited = { ...third, messages: [{ role: "user", content: "Fix the other test" }, ...third.messages.slice(1)] };
		expect(newMessageStart(messages(edited), messages(second))).toBe(0);
	});

	it("ignores moved Bedrock cachePoint elements when counting new messages", () => {
		const { first, second } = bedrockCachedPayloads;
		const messages = (payload: unknown) => normalizeRequest(payload, { api: "bedrock-converse-stream" }).messages;
		expect(detectShape(second, { api: "bedrock-converse-stream" })).toBe("anthropic-messages");
		expect(newMessageStart(messages(second), messages(first))).toBe(1);
		const edited = { ...second, messages: [{ role: "user", content: [{ text: "Fix the other test" }] }, ...second.messages.slice(1)] };
		expect(newMessageStart(messages(edited), messages(first))).toBe(0);
	});
});

function linkedEntry(seq: number, raw: RawEntry, parentId: string | null): Entry {
	return entry(seq, { ...raw, parentId } as RawEntry);
}

function snapshotEntry(
	seq: number,
	id: string,
	parentId: string | null,
	sections: Record<string, unknown>,
	tools: unknown[] = [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
): Entry {
	return entry(seq, {
		type: "custom",
		id,
		parentId,
		timestamp: "2026-10-20T09:00:00.500Z",
		customType: "pi-extensions.context-snapshot",
		data: { hash: `hash-${seq}`, sections, tools },
	} as unknown as RawEntry);
}

describe("client-side context reconstruction without requestId", () => {
	it("opens ContextButton without requestId, renders pi context callout, and computes newMessageStart", async () => {
		const snap = snapshotEntry(1, "e-snap", null, {
			preamble: "You are pi.",
			rules: "<rules>\nBe concise.\n</rules>",
		});
		const u1 = linkedEntry(2, { ...userMessage("Check config", 1000), id: "e-u1" }, "e-snap");
		const a1 = linkedEntry(3, { ...assistantMessage([toolCall("c1", "read", { path: "a.ts" })], 2000), id: "e-a1" }, "e-u1");
		const tr1 = linkedEntry(4, { ...toolResultMessage("c1", "read", "export const x = 1;", { at: 3000 }), id: "e-tr1" }, "e-a1");
		const a2 = linkedEntry(5, { ...assistantMessage([{ type: "text", text: "Looks good." }], 4000), id: "e-a2" }, "e-tr1");
		const entries = [entry(0, header("s-inline")), snap, u1, a1, tr1, a2];
		const server = createFakeServer({
			sessions: [
				{
					detail: summary("s-inline", { entryCount: entries.length }),
					entries,
					turns: [turn(0, 2, 5, { userText: "Check config", modelCalls: 2, toolCalls: 1 })],
				},
			],
		});

		renderApp("/s/s-inline?view=transcript", server.fetch);
		fireEvent.click(await screen.findByRole("button", { name: /2 model calls/ }, firstRender));
		const buttons = await screen.findAllByRole("button", { name: "Show what the model saw" });
		expect(buttons).toHaveLength(2);
		expect(buttons[0].getAttribute("data-context-button")).toBe("3");
		expect(buttons[1].getAttribute("data-context-button")).toBe("5");

		fireEvent.click(buttons[1]);
		const panel = await screen.findByRole("dialog", { name: "What the model saw" });
		expect(await within(panel).findByText("pi context")).toBeTruthy();
		expect(within(panel).getByText("context", { selector: "span" })).toBeTruthy();
		expect(within(panel).getByText("pi context, not the provider payload")).toBeTruthy();
		expect(within(panel).getByText("You are pi.")).toBeTruthy();
		fireEvent.click(within(panel).getByRole("button", { name: /rules/ }));
		expect(within(panel).getByText("Be concise.")).toBeTruthy();
		fireEvent.click(within(panel).getByRole("button", { name: "1 tool declaration" }));
		expect(panel.querySelector("[data-tool-decl='read']")?.textContent).toContain("Read a file");

		// Target assistant entry (a2) is excluded; messages are u1, a1, tr1; a1 and tr1 are new since a1's call.
		await waitFor(() => expect(panel.querySelector("[data-new-count]")?.getAttribute("data-new-count")).toBe("2"));
		const rows = [...panel.querySelectorAll("[data-context-message]")];
		expect(rows).toHaveLength(3);
		expect(rows.map((row) => row.hasAttribute("data-new"))).toEqual([false, true, true]);
		expect(server.calls.some((c) => c.startsWith("/api/v1/requests/"))).toBe(false);
	});

	it("respects compaction firstKeptEntryId, retain-none compaction, and compaction.systemMessage fallback", () => {
		const snap1 = snapshotEntry(1, "s1", null, { preamble: "Old prompt" });
		const uOld = linkedEntry(2, { ...userMessage("Pre-compaction dropped", 1000), id: "u-old" }, "s1");
		const uKept = linkedEntry(3, { ...userMessage("Kept user", 2000), id: "u-kept" }, "u-old");
		const aKept = linkedEntry(4, { ...assistantMessage([{ type: "text", text: "Kept reply" }], 3000), id: "a-kept" }, "u-kept");
		const comp = entry(5, {
			type: "compaction",
			id: "c1",
			parentId: "a-kept",
			timestamp: "2026-10-20T09:00:05.000Z",
			summary: "Summarized old turn",
			firstKeptEntryId: "u-kept",
			tokensBefore: 1500,
			systemMessage: { role: "system", content: "", sections: { preamble: "Prompt from compaction" }, toolsAdded: [{ name: "bash", description: "Run shell", parameters: {} }] },
		} as unknown as RawEntry);
		const uAfter = linkedEntry(6, { ...userMessage("After compaction", 4000), id: "u-after" }, "c1");
		const target = linkedEntry(7, { ...assistantMessage([{ type: "text", text: "Final" }], 5000), id: "a-target" }, "u-after");

		const req = reconstructContextFromAncestry(target, [uKept, aKept, comp, uAfter], "s-comp");
		expect(req).not.toBeNull();
		const norm = normalizeRequest(req!.payload, { fidelity: "context" });
		expect(norm.system).toBe("Prompt from compaction");
		expect(norm.tools.map((t) => t.name)).toEqual(["bash"]);
		expect(norm.messages.map((m) => m.role)).toEqual(["compactionSummary", "user", "assistant", "user"]);
		expect(norm.messages[0].blocks[0]).toEqual({ kind: "text", text: "Summarized old turn" });
		expect(JSON.stringify(norm.messages)).not.toContain("Pre-compaction dropped");

		// Retain-none compaction (firstKeptEntryId === compaction.id): keeps only compaction summary + post-compaction entries.
		const retainNoneComp = entry(5, {
			type: "compaction",
			id: "c-none",
			parentId: "a-kept",
			timestamp: "2026-10-20T09:00:05.000Z",
			summary: "Retain none summary",
			firstKeptEntryId: "c-none",
			tokensBefore: 1500,
			systemMessage: { role: "system", content: "Retain none prompt" },
		} as unknown as RawEntry);
		const reqNone = reconstructContextFromAncestry(
			target,
			[snap1, uOld, uKept, aKept, retainNoneComp, { ...uAfter, parentId: "c-none" }],
			"s-comp-none",
		);
		const normNone = normalizeRequest(reqNone!.payload, { fidelity: "context" });
		expect(normNone.system).toBe("Retain none prompt");
		expect(normNone.messages.map((m) => m.role)).toEqual(["compactionSummary", "user"]);
	});

	it("applies context_edit deletions, content replacements (latest-wins), and ignores future edits", () => {
		const snap = snapshotEntry(1, "snap", null, { preamble: "System" });
		const u1 = linkedEntry(2, { ...userMessage("Original user", 1000), id: "u1" }, "snap");
		const a1 = linkedEntry(3, { ...assistantMessage([{ type: "text", text: "Original assistant" }], 2000), id: "a1" }, "u1");
		const tr1 = linkedEntry(4, { ...toolResultMessage("tc1", "read", "secret file", { at: 2500 }), id: "tr1" }, "a1");
		const cm1 = linkedEntry(5, { ...customMessage("note", "Custom note", 2800), id: "cm1" }, "tr1");
		const editReplace1 = entry(6, { type: "context_edit", id: "e1", parentId: "cm1", timestamp: "2026-10-20T09:00:03.000Z", targetId: "a1", replacement: { content: "First edit" } } as unknown as RawEntry);
		const editReplace2 = entry(7, { type: "context_edit", id: "e2", parentId: "e1", timestamp: "2026-10-20T09:00:03.100Z", targetId: "a1", replacement: { content: "Latest edit" } } as unknown as RawEntry);
		const editOmitTr = entry(8, { type: "context_edit", id: "e3", parentId: "e2", timestamp: "2026-10-20T09:00:03.200Z", targetId: "tr1", replacement: null } as unknown as RawEntry);
		const editReplaceCm = entry(9, { type: "context_edit", id: "e4", parentId: "e3", timestamp: "2026-10-20T09:00:03.300Z", targetId: "cm1", replacement: { content: "Edited custom" } } as unknown as RawEntry);
		const target = linkedEntry(10, { ...assistantMessage([{ type: "text", text: "Target" }], 4000), id: "a2" }, "e4");
		// Future edit after target (seq 11) must NOT affect seq 10 when walking ancestry.
		const futureEdit = entry(11, { type: "context_edit", id: "e5", parentId: "a2", timestamp: "2026-10-20T09:00:04.500Z", targetId: "u1", replacement: null } as unknown as RawEntry);
		void futureEdit;

		const req = reconstructContextFromAncestry(target, [snap, u1, a1, tr1, cm1, editReplace1, editReplace2, editOmitTr, editReplaceCm], "s-edit");
		const norm = normalizeRequest(req!.payload, { fidelity: "context" });
		expect(norm.messages.map((m) => m.role)).toEqual(["user", "assistant", "custom"]);
		expect(norm.messages[0].blocks[0]).toEqual({ kind: "text", text: "Original user" });
		expect(norm.messages[1].blocks[0]).toEqual({ kind: "text", text: "Latest edit" });
		expect(norm.messages[2].blocks[0]).toEqual({ kind: "text", text: "Edited custom" });
	});

	it("handles omit_memory { omitted: 'memory' } and skips null sections", () => {
		expect(
			sectionsToSystemText({
				preamble: "Base prompt",
				memory: { omitted: "memory" },
				removed: null,
			}),
		).toBe("Base prompt\n\n<memory>\n[memory omitted]\n</memory>");

		const norm = normalizeRequest(
			{
				sections: { preamble: "Base prompt", memory: { omitted: "memory" }, optional: null },
				tools: [],
				messages: [{ role: "user", content: "hi" }],
			},
			{ fidelity: "context" },
		);
		expect(norm.system).toContain("[memory omitted]");
		expect(norm.system).not.toContain("null");
		expect(norm.settings).toEqual({});
		expect(systemSections(norm.system!).map((s) => s.title)).toContain("memory");
	});

	it("pages backward across >200 entries to resolve context-snapshot and compaction boundaries", async () => {
		const entries: Entry[] = [entry(0, header("s-long"))];
		entries.push(snapshotEntry(1, "e-1", null, { preamble: "Paged prompt" }));
		let prevId = "e-1";
		for (let seq = 2; seq <= 260; seq++) {
			const id = `e-${seq}`;
			entries.push(linkedEntry(seq, { ...userMessage(`Msg ${seq}`, seq * 100), id }, prevId));
			prevId = id;
		}
		const target = linkedEntry(261, { ...assistantMessage([{ type: "text", text: "Paged reply" }], 30_000), id: "e-261" }, prevId);
		entries.push(target);

		const server = createFakeServer({
			sessions: [
				{
					detail: summary("s-long", { entryCount: entries.length }),
					entries,
					turns: [turn(0, 260, 261, { userText: "Msg 260", modelCalls: 1, toolCalls: 0 })],
				},
			],
		});

		renderWithApi(<ContextDrawer target={{ sessionId: "s-long", seq: 261 }} onClose={() => undefined} />, server.fetch);
		const panel = drawer();
		expect(await within(panel).findByText("Paged prompt")).toBeTruthy();
		expect(panel.querySelector("[data-new-count]")?.textContent).toContain("first request in this session");
		expect(server.calls.filter((c) => c.includes("/entries")).length).toBeGreaterThanOrEqual(2);
	});

	it("supports mixed-client newMessageStart when an inline call follows a legacy requestId call", async () => {
		const snap = snapshotEntry(1, "e-snap", null, { preamble: "Mixed prompt" });
		const u1 = linkedEntry(2, { ...userMessage("First prompt", 1000), id: "e-u1" }, "e-snap");
		const a1 = withRequest(linkedEntry(3, { ...assistantMessage([toolCall("c1", "read", { path: "x.ts" })], 2000), id: "e-a1" }, "e-u1"), "req-legacy");
		const tr1 = linkedEntry(4, { ...toolResultMessage("c1", "read", "ok", { at: 3000 }), id: "e-tr1" }, "e-a1");
		const a2 = linkedEntry(5, { ...assistantMessage([{ type: "text", text: "Done" }], 4000), id: "e-a2" }, "e-tr1");
		const legacyReq = modelRequest(
			"req-legacy",
			{
				systemPrompt: "Mixed prompt",
				tools: [],
				messages: [{ role: "user", content: "First prompt", timestamp: Date.parse("2026-10-20T09:00:01.000Z") }],
			},
			{ fidelity: "context", api: "anthropic-messages" },
		);
		const entries = [entry(0, header("s-mixed")), snap, u1, a1, tr1, a2];
		const server = createFakeServer({
			sessions: [
				{
					detail: summary("s-mixed", { entryCount: entries.length }),
					entries,
					turns: [turn(0, 2, 5, { userText: "First prompt", modelCalls: 2, toolCalls: 1 })],
				},
			],
			requests: [legacyReq],
		});

		renderApp("/s/s-mixed?view=transcript", server.fetch);
		fireEvent.click(await screen.findByRole("button", { name: /2 model calls/ }, firstRender));
		const buttons = await screen.findAllByRole("button", { name: "Show what the model saw" });
		expect(buttons[0].getAttribute("data-context-button")).toBe("req-legacy");
		expect(buttons[1].getAttribute("data-context-button")).toBe("5");

		fireEvent.click(buttons[1]);
		const panel = await screen.findByRole("dialog", { name: "What the model saw" });
		await waitFor(() => expect(panel.querySelector("[data-new-count]")?.getAttribute("data-new-count")).toBe("2"));
		expect(server.calls).toContain("/api/v1/requests/req-legacy");
	});

	it("walks previous call ancestry across compaction firstKeptEntryId when prev is in kept[] (s-comp-prev)", async () => {
		const entries: Entry[] = [
			entry(0, header("s-comp-prev")),
			snapshotEntry(1, "snap1", null, { preamble: "Prompt 1" }),
			linkedEntry(2, { ...userMessage("Turn 1", 1000), id: "u1" }, "snap1"),
			linkedEntry(3, { ...assistantMessage([{ type: "text", text: "Reply 1" }], 2000), id: "a1" }, "u1"),
			linkedEntry(4, { ...userMessage("Turn 2", 3000), id: "u2" }, "a1"),
			linkedEntry(5, { ...assistantMessage([{ type: "text", text: "Reply 2" }], 4000), id: "a2" }, "u2"),
			entry(6, {
				type: "compaction",
				id: "c1",
				parentId: "a2",
				timestamp: "2026-10-20T09:00:06.000Z",
				summary: "Compacted summary",
				firstKeptEntryId: "u2",
				tokensBefore: 1200,
			} as unknown as RawEntry),
			snapshotEntry(7, "snap2", "c1", { preamble: "Prompt 2" }),
			linkedEntry(8, { ...userMessage("Turn 3", 5000), id: "u3" }, "snap2"),
			linkedEntry(9, { ...assistantMessage([{ type: "text", text: "Reply 3" }], 6000), id: "a3" }, "u3"),
		];
		const server = createFakeServer({
			sessions: [{ detail: summary("s-comp-prev", { entryCount: entries.length }), entries, turns: [] }],
		});
		const api = new PikaApi("/", server.fetch);
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		const res = await loadContextAncestry(api, qc, "s-comp-prev", 9);
		expect(res.previousRequestId).toBeNull();
		expect(res.previousReconstructed).not.toBeNull();
		const prevNorm = normalizeRequest(res.previousReconstructed!.payload, { fidelity: "context" });
		expect(prevNorm.system).toBe("Prompt 1");
		expect(prevNorm.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		expect(prevNorm.messages.map((m) => m.blocks[0])).toEqual([
			{ kind: "text", text: "Turn 1" },
			{ kind: "text", text: "Reply 1" },
			{ kind: "text", text: "Turn 2" },
		]);
		const curNorm = normalizeRequest(res.request!.payload, { fidelity: "context" });
		expect(curNorm.messages.map((m) => m.role)).toEqual(["compactionSummary", "user", "assistant", "user"]);
	});

	it("includes pre-firstKeptEntryId messages for prev when a snapshot sits inside kept[] (s-comp-kept)", async () => {
		const entries: Entry[] = [
			entry(0, header("s-comp-kept")),
			snapshotEntry(1, "snap1", null, { preamble: "Prompt 1" }),
			linkedEntry(2, { ...userMessage("Turn 1", 1000), id: "u1" }, "snap1"),
			linkedEntry(3, { ...assistantMessage([{ type: "text", text: "Reply 1" }], 2000), id: "a1" }, "u1"),
			linkedEntry(4, { ...userMessage("Turn 2", 3000), id: "u2" }, "a1"),
			snapshotEntry(5, "snapKept", "u2", { preamble: "Prompt kept" }),
			linkedEntry(6, { ...assistantMessage([{ type: "text", text: "Reply 2" }], 4000), id: "a2" }, "snapKept"),
			entry(7, {
				type: "compaction",
				id: "c1",
				parentId: "a2",
				timestamp: "2026-10-20T09:00:07.000Z",
				summary: "Compacted summary",
				firstKeptEntryId: "u2",
				tokensBefore: 1200,
			} as unknown as RawEntry),
			snapshotEntry(8, "snap2", "c1", { preamble: "Prompt 2" }),
			linkedEntry(9, { ...userMessage("Turn 3", 5000), id: "u3" }, "snap2"),
			linkedEntry(10, { ...assistantMessage([{ type: "text", text: "Reply 3" }], 6000), id: "a3" }, "u3"),
		];
		const server = createFakeServer({
			sessions: [{ detail: summary("s-comp-kept", { entryCount: entries.length }), entries, turns: [] }],
		});
		const api = new PikaApi("/", server.fetch);
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		const res = await loadContextAncestry(api, qc, "s-comp-kept", 10);
		expect(res.previousRequestId).toBeNull();
		expect(res.previousReconstructed).not.toBeNull();
		const prevNorm = normalizeRequest(res.previousReconstructed!.payload, { fidelity: "context" });
		expect(prevNorm.system).toBe("Prompt kept");
		expect(prevNorm.messages).toHaveLength(3);
		expect(prevNorm.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		expect(prevNorm.messages.map((m) => m.blocks[0])).toEqual([
			{ kind: "text", text: "Turn 1" },
			{ kind: "text", text: "Reply 1" },
			{ kind: "text", text: "Turn 2" },
		]);
	});

	it("renders post-compaction ContextDrawer without falsely claiming first request and marks new messages (s-comp-ui)", async () => {
		const entries: Entry[] = [
			entry(0, header("s-comp-ui")),
			snapshotEntry(1, "snap1", null, { preamble: "Prompt 1" }),
			linkedEntry(2, { ...userMessage("Turn 1", 1000), id: "u1" }, "snap1"),
			linkedEntry(3, { ...assistantMessage([{ type: "text", text: "Reply 1" }], 2000), id: "a1" }, "u1"),
			linkedEntry(4, { ...userMessage("Turn 2", 3000), id: "u2" }, "a1"),
			linkedEntry(5, { ...assistantMessage([{ type: "text", text: "Reply 2" }], 4000), id: "a2" }, "u2"),
			entry(6, {
				type: "compaction",
				id: "c1",
				parentId: "a2",
				timestamp: "2026-10-20T09:00:06.000Z",
				summary: "Compacted summary",
				firstKeptEntryId: "u2",
				tokensBefore: 1200,
			} as unknown as RawEntry),
			snapshotEntry(7, "snap2", "c1", { preamble: "Prompt 2" }),
			linkedEntry(8, { ...userMessage("Turn 3", 5000), id: "u3" }, "snap2"),
			linkedEntry(9, { ...assistantMessage([{ type: "text", text: "Reply 3" }], 6000), id: "a3" }, "u3"),
		];
		const server = createFakeServer({
			sessions: [{ detail: summary("s-comp-ui", { entryCount: entries.length }), entries, turns: [] }],
		});

		renderWithApi(<ContextDrawer target={{ sessionId: "s-comp-ui", seq: 9 }} onClose={() => undefined} />, server.fetch);
		const panel = drawer();
		expect(await within(panel).findByText("Prompt 2")).toBeTruthy();
		await waitFor(() => expect(panel.querySelector("[data-new-count]")?.getAttribute("data-new-count")).toBe("4"));
		expect(panel.querySelector("[data-new-count]")?.textContent).not.toContain("first request in this session");
		const rows = [...panel.querySelectorAll("[data-context-message]")];
		expect(rows).toHaveLength(4);
		expect(rows.map((row) => row.querySelector("span")?.textContent)).toEqual(["compactionSummary", "user", "assistant", "user"]);
		expect(rows.every((row) => row.hasAttribute("data-new"))).toBe(true);
		expect(rows[0].hasAttribute("data-new")).toBe(true);
		expect(rows[3].hasAttribute("data-new")).toBe(true);
	});

	it("does not cross into sibling branches after retain-none compaction when branch has no prior calls (Probe 5b)", async () => {
		const entries: Entry[] = [
			entry(0, header("s-ret-branch-none")),
			snapshotEntry(1, "snapA", null, { preamble: "Branch A prompt" }),
			linkedEntry(2, { ...userMessage("Branch A user", 1000), id: "uA" }, "snapA"),
			linkedEntry(3, { ...assistantMessage([{ type: "text", text: "Branch A reply" }], 2000), id: "aA" }, "uA"),
			linkedEntry(4, { ...userMessage("Branch B initial", 3000), id: "uB1" }, null),
			entry(5, {
				type: "compaction",
				id: "cB",
				parentId: "uB1",
				timestamp: "2026-10-20T09:00:05.000Z",
				summary: "Branch B summary",
				firstKeptEntryId: null,
				tokensBefore: 900,
			} as unknown as RawEntry),
			snapshotEntry(6, "snapB", "cB", { preamble: "Branch B prompt" }),
			linkedEntry(7, { ...userMessage("Branch B turn 2", 4000), id: "uB2" }, "snapB"),
			linkedEntry(8, { ...assistantMessage([{ type: "text", text: "Branch B reply 2" }], 5000), id: "aB2" }, "uB2"),
		];
		const server = createFakeServer({
			sessions: [{ detail: summary("s-ret-branch-none", { entryCount: entries.length }), entries, turns: [] }],
		});
		const api = new PikaApi("/", server.fetch);
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		const res = await loadContextAncestry(api, qc, "s-ret-branch-none", 8);
		expect(res.request).not.toBeNull();
		expect(res.previousRequestId).toBeNull();
		expect(res.previousReconstructed).toBeNull();
	});

	it("renders first request in this session on branched retain-none compaction with no prior branch calls (Probe 5d)", async () => {
		const entries: Entry[] = [
			entry(0, header("s-ret-branch-ui")),
			snapshotEntry(1, "snapA", null, { preamble: "Branch A prompt" }),
			linkedEntry(2, { ...userMessage("Branch A user", 1000), id: "uA" }, "snapA"),
			linkedEntry(3, { ...assistantMessage([{ type: "text", text: "Branch A reply" }], 2000), id: "aA" }, "uA"),
			linkedEntry(4, { ...userMessage("Branch B initial", 3000), id: "uB1" }, null),
			entry(5, {
				type: "compaction",
				id: "cB",
				parentId: "uB1",
				timestamp: "2026-10-20T09:00:05.000Z",
				summary: "Branch B summary",
				firstKeptEntryId: null,
				tokensBefore: 900,
			} as unknown as RawEntry),
			snapshotEntry(6, "snapB", "cB", { preamble: "Branch B prompt" }),
			linkedEntry(7, { ...userMessage("Branch B turn 2", 4000), id: "uB2" }, "snapB"),
			linkedEntry(8, { ...assistantMessage([{ type: "text", text: "Branch B reply 2" }], 5000), id: "aB2" }, "uB2"),
		];
		const server = createFakeServer({
			sessions: [{ detail: summary("s-ret-branch-ui", { entryCount: entries.length }), entries, turns: [] }],
		});

		renderWithApi(<ContextDrawer target={{ sessionId: "s-ret-branch-ui", seq: 8 }} onClose={() => undefined} />, server.fetch);
		const panel = drawer();
		expect(await within(panel).findByText("Branch B prompt")).toBeTruthy();
		await waitFor(() => expect(panel.querySelector("[data-new-count]")?.textContent).toContain("first request in this session"));
	});

	it("resolves previous call on own branch lineage instead of higher-seq sibling branch after retain-none compaction (Probe 5c)", async () => {
		const entries: Entry[] = [
			entry(0, header("s-ret-branch-wrong")),
			snapshotEntry(1, "snapB0", null, { preamble: "Prompt B0" }),
			linkedEntry(2, { ...userMessage("Branch B turn 1", 1000), id: "uB1" }, "snapB0"),
			linkedEntry(3, { ...assistantMessage([{ type: "text", text: "Branch B reply 1" }], 2000), id: "aB1" }, "uB1"),
			linkedEntry(4, { ...userMessage("Branch A turn 1", 3000), id: "uA" }, "snapB0"),
			linkedEntry(5, { ...assistantMessage([{ type: "text", text: "Branch A reply 1" }], 4000), id: "aA" }, "uA"),
			entry(6, {
				type: "compaction",
				id: "cB",
				parentId: "aB1",
				timestamp: "2026-10-20T09:00:06.000Z",
				summary: "Branch B compacted",
				firstKeptEntryId: "cB",
				tokensBefore: 1100,
			} as unknown as RawEntry),
			snapshotEntry(7, "snapB1", "cB", { preamble: "Prompt B1" }),
			linkedEntry(8, { ...userMessage("Branch B turn 2", 5000), id: "uB2" }, "snapB1"),
			linkedEntry(9, { ...assistantMessage([{ type: "text", text: "Branch B reply 2" }], 6000), id: "aB2" }, "uB2"),
		];
		const server = createFakeServer({
			sessions: [{ detail: summary("s-ret-branch-wrong", { entryCount: entries.length }), entries, turns: [] }],
		});
		const api = new PikaApi("/", server.fetch);
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		const res = await loadContextAncestry(api, qc, "s-ret-branch-wrong", 9);
		expect(res.previousRequestId).toBeNull();
		expect(res.previousReconstructed?.id).toBe("ctx:s-ret-branch-wrong:3");
		const prevNorm = normalizeRequest(res.previousReconstructed!.payload, { fidelity: "context" });
		expect(prevNorm.system).toBe("Prompt B0");
		expect(prevNorm.messages.map((m) => m.blocks[0])).toEqual([{ kind: "text", text: "Branch B turn 1" }]);
	});

	it("pages backward along parentId across >200 entries after linear retain-none compaction (Probe 5a)", async () => {
		const entries: Entry[] = [
			entry(0, header("s-ret-long")),
			snapshotEntry(1, "snap-early", null, { preamble: "Early prompt" }),
			linkedEntry(2, { ...userMessage("Early user", 1000), id: "u-early" }, "snap-early"),
			linkedEntry(3, { ...assistantMessage([{ type: "text", text: "Early reply" }], 2000), id: "a-early" }, "u-early"),
		];
		let prevId = "a-early";
		for (let seq = 4; seq <= 255; seq++) {
			const id = `f-${seq}`;
			entries.push(linkedEntry(seq, { ...userMessage(`Filler ${seq}`, seq * 100), id }, prevId));
			prevId = id;
		}
		entries.push(
			entry(256, {
				type: "compaction",
				id: "c-none",
				parentId: prevId,
				timestamp: "2026-10-20T09:10:00.000Z",
				summary: "Long retain-none summary",
				firstKeptEntryId: "c-none",
				tokensBefore: 9000,
			} as unknown as RawEntry),
			snapshotEntry(257, "snap-late", "c-none", { preamble: "Late prompt" }),
			linkedEntry(258, { ...userMessage("Late user", 30_000), id: "u-late" }, "snap-late"),
			linkedEntry(259, { ...assistantMessage([{ type: "text", text: "Late reply" }], 31_000), id: "a-late" }, "u-late"),
		);
		const server = createFakeServer({
			sessions: [{ detail: summary("s-ret-long", { entryCount: entries.length }), entries, turns: [] }],
		});
		const api = new PikaApi("/", server.fetch);
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		const res = await loadContextAncestry(api, qc, "s-ret-long", 259);
		expect(res.previousRequestId).toBeNull();
		expect(res.previousReconstructed?.id).toBe("ctx:s-ret-long:3");
		const prevNorm = normalizeRequest(res.previousReconstructed!.payload, { fidelity: "context" });
		expect(prevNorm.system).toBe("Early prompt");
		expect(prevNorm.messages.map((m) => m.role)).toEqual(["user"]);
		expect(prevNorm.messages[0].blocks[0]).toEqual({ kind: "text", text: "Early user" });
	});
});
