import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageDialog } from "../src/components/MessageDialog";
import { ContextDrawer, loadContextAncestry } from "../src/context/ContextDrawer";
import { detectShape, newMessageStart, normalizeRequest, reconstructContextFromAncestry, sectionsToSystemText, systemSections } from "../src/context/payload";
import { PikaApi } from "../src/lib/api";
import type { Entry, ModelRequest, RawEntry } from "../src/lib/types";
import { assistantMessage, customMessage, entry, header, onlineSession, summary, toolCall, toolResultMessage, turn, userMessage } from "./support/fixtures";
import { firstRender, mockLayout, renderApp, renderWithApi } from "./support/render";
import { piContextPayload } from "./support/requests";
import { createFakeServer, type FakeSession } from "./support/server";

const drawer = () => document.querySelector<HTMLElement>("[data-context-drawer]")!;
const msgRows = (panel: ParentNode) => [...panel.querySelectorAll<HTMLElement>("[data-context-message]")];
const clickBtn = (panel: HTMLElement, name: string | RegExp) => fireEvent.click(within(panel).getByRole("button", { name }));
const normCtx = (req: ModelRequest | null) => normalizeRequest(req!.payload, { fidelity: "context" });
const linked = (seq: number, raw: RawEntry, parentId: string | null) => entry(seq, { ...raw, parentId } as RawEntry);
const u = (seq: number, id: string, parent: string | null, text: string, at = seq * 1000) => linked(seq, { ...userMessage(text, at), id }, parent);
const a = (seq: number, id: string, parent: string | null, content: string | unknown[], at = seq * 1000) =>
	linked(seq, { ...assistantMessage(typeof content === "string" ? [{ type: "text", text: content }] : content, at), id }, parent);
const tr = (seq: number, id: string, parent: string | null, callId: string, tool: string, text: string, at = seq * 1000) =>
	linked(seq, { ...toolResultMessage(callId, tool, text, { at }), id }, parent);
const snap = (seq: number, id: string, parentId: string | null, sections: Record<string, unknown>, tools: unknown[] = [{ name: "read", description: "Read a file", parameters: { type: "object" } }]) =>
	entry(seq, { type: "custom", id, parentId, timestamp: "2026-10-20T09:00:00.500Z", customType: "pi-extensions.context-snapshot", data: { hash: `hash-${seq}`, sections, tools } } as unknown as RawEntry);
const comp = (seq: number, id: string, parentId: string, summaryText: string, firstKeptEntryId: string | null, extra: Record<string, unknown> = {}) =>
	entry(seq, { type: "compaction", id, parentId, timestamp: "2026-10-20T09:00:06.000Z", summary: summaryText, firstKeptEntryId, tokensBefore: 1200, ...extra } as unknown as RawEntry);
const ctxEdit = (seq: number, id: string, parentId: string, targetId: string, replacement: { content: string } | null) =>
	entry(seq, { type: "context_edit", id, parentId, timestamp: `2026-10-20T09:00:03.${seq}00Z`, targetId, replacement } as unknown as RawEntry);

function renderInlineDrawer(sessionId: string, entries: Entry[], seq: number, turns = [] as FakeSession["turns"]) {
	const server = createFakeServer({ sessions: [{ detail: summary(sessionId, { entryCount: entries.length }), entries, turns }] });
	renderWithApi(<ContextDrawer target={{ sessionId, seq }} onClose={() => undefined} />, server.fetch);
	return { server, panel: drawer() };
}

function loadAncestry(id: string, entries: Entry[], seq: number) {
	const server = createFakeServer({ sessions: [{ detail: summary(id, { entryCount: entries.length }), entries, turns: [] }] });
	return loadContextAncestry(new PikaApi("/", server.fetch), new QueryClient({ defaultOptions: { queries: { retry: false } } }), id, seq);
}

function compactedSession(id: string, withKeptSnap = false): Entry[] {
	const o = withKeptSnap ? 1 : 0;
	return [
		entry(0, header(id)), snap(1, "snap1", null, { preamble: "Prompt 1" }),
		u(2, "u1", "snap1", "Turn 1", 1000), a(3, "a1", "u1", "Reply 1", 2000), u(4, "u2", "a1", "Turn 2", 3000),
		...(withKeptSnap ? [snap(5, "snapKept", "u2", { preamble: "Prompt kept" })] : []),
		a(5 + o, "a2", withKeptSnap ? "snapKept" : "u2", "Reply 2", 4000),
		comp(6 + o, "c1", "a2", "Compacted summary", "u2"),
		snap(7 + o, "snap2", "c1", { preamble: "Prompt 2" }), u(8 + o, "u3", "snap2", "Turn 3", 5000), a(9 + o, "a3", "u3", "Reply 3", 6000),
	];
}

const branchedRetainNone = (id: string): Entry[] => [
	entry(0, header(id)), snap(1, "snapA", null, { preamble: "Branch A prompt" }), u(2, "uA", "snapA", "Branch A user", 1000), a(3, "aA", "uA", "Branch A reply", 2000),
	u(4, "uB1", null, "Branch B initial", 3000), comp(5, "cB", "uB1", "Branch B summary", null, { tokensBefore: 900 }),
	snap(6, "snapB", "cB", { preamble: "Branch B prompt" }), u(7, "uB2", "snapB", "Branch B turn 2", 4000), a(8, "aB2", "uB2", "Branch B reply 2", 5000),
];

function ComposerOverlay({ onClose }: { onClose: () => void }) {
	const [open, setOpen] = useState(true);
	return open ? <MessageDialog session={onlineSession("s1", { name: "Alpha" })} onClose={() => (onClose(), setOpen(false))} /> : null;
}

async function openTranscriptButtons(path: string, server: ReturnType<typeof createFakeServer>) {
	renderApp(path, server.fetch);
	fireEvent.click(await screen.findByRole("button", { name: /2 model calls/ }, firstRender));
	return screen.findAllByRole("button", { name: "Show what the model saw" });
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("what the model saw", () => {
	it("leaves Escape to a message composer open above it", async () => {
		const entries = [entry(0, header("s1")), snap(1, "s-1", null, { preamble: "You are pi." }), u(2, "u-1", "s-1", "Hello", 1000), a(3, "a-1", "u-1", "Hi", 2000)];
		const server = createFakeServer({ sessions: [{ detail: summary("s1", { entryCount: entries.length }), entries, turns: [] }] });
		const [closeDrawer, closeDialog] = [vi.fn(), vi.fn()];
		renderWithApi(<><ContextDrawer target={{ sessionId: "s1", seq: 3 }} onClose={closeDrawer} /><ComposerOverlay onClose={closeDialog} /></>, server.fetch);
		const text = within(screen.getByRole("dialog", { name: "Message Alpha" })).getByLabelText("Message text");
		fireEvent.change(text, { target: { value: "Hello" } });
		fireEvent.keyDown(text, { key: "Escape" });
		expect([closeDialog.mock.calls.length, closeDrawer.mock.calls.length]).toEqual([0, 0]);
		fireEvent.change(text, { target: { value: "" } });
		fireEvent.keyDown(text, { key: "Escape" });
		expect([closeDialog.mock.calls.length, screen.queryByRole("dialog", { name: "Message Alpha" }), closeDrawer.mock.calls.length]).toEqual([1, null, 0]);
		fireEvent.keyDown(screen.getByRole("dialog", { name: "What the model saw" }), { key: "Escape", bubbles: true });
		expect(closeDrawer).toHaveBeenCalledTimes(1);
	});

	it("virtualizes a 2,000-message context", async () => {
		restore();
		restore = mockLayout({ viewport: 800, rowHeight: 100 });
		const entries: Entry[] = [entry(0, header("rv")), snap(1, "s-0", null, { preamble: "Prompt" })];
		let prev = "s-0";
		for (let i = 0; i < 2000; i++) {
			const id = `m-${i}`;
			entries.push(i % 2 ? a(i + 2, id, prev, `Message ${i}`, (i + 2) * 100) : u(i + 2, id, prev, `Message ${i}`, (i + 2) * 100));
			prev = id;
		}
		entries.push(a(2002, "m-final", prev, "Done", 300_000));
		const { panel } = renderInlineDrawer("rv", entries, 2002);
		expect(await within(panel).findByText("Message 0")).toBeTruthy();
		const count = () => msgRows(panel).length;
		expect(count()).toBeGreaterThan(0);
		expect(count()).toBeLessThan(40);
		const pane = panel.querySelector<HTMLElement>("[data-scroll-pane]")!;
		await act(async () => {
			pane.scrollTop = 100_000;
			pane.dispatchEvent(new Event("scroll"));
		});
		const indices = () => msgRows(panel).map((r) => Number(r.getAttribute("data-context-message")));
		await waitFor(() => expect(Math.min(...indices())).toBeGreaterThan(800));
		expect([within(panel).queryByText("Message 0"), count() < 40]).toEqual([null, true]);
		expect(within(panel).getByText(`Message ${indices()[0]}`)).toBeTruthy();
	});
});

describe("payload normalization", () => {
	it("normalizes pi context payloads and falls back to generic for non-context shapes", () => {
		expect([detectShape(piContextPayload, { fidelity: "context" }), detectShape({ prompt: "hello" }, {})]).toEqual(["pi-context", "generic"]);
		const normal = normalizeRequest(piContextPayload, { fidelity: "context" });
		expect([normal.system, normal.tools.map((t) => t.name), normal.messages.map((m) => m.role)]).toEqual([
			expect.stringContaining("expert coding assistant"), ["read"], ["user", "assistant", "toolResult"],
		]);
		const hash = "c".repeat(64);
		const missing = normalizeRequest({ ...piContextPayload, systemPrompt: { $pika: hash, $type: "string" } }, { fidelity: "context" });
		expect([missing.systemMissing, missing.system]).toEqual([[hash], null]);
	});

	it("splits system prompts into tag and heading sections", () => {
		expect(systemSections("Intro\n<rules>\n- be concise\n</rules>\n# Context\nrepo notes\n```\n# not a heading\n```")).toEqual([
			{ title: "", text: "Intro" }, { title: "rules", text: "- be concise" }, { title: "Context", text: "repo notes\n```\n# not a heading\n```" },
		]);
	});

	it("counts new messages after the longest common prefix", () => {
		const msgs = normalizeRequest(piContextPayload, { fidelity: "context" }).messages;
		expect([newMessageStart(msgs, msgs.slice(0, 1)), newMessageStart(msgs, msgs), newMessageStart(msgs, undefined)]).toEqual([1, 3, undefined]);
	});
});

describe("client-side context reconstruction without requestId", () => {
	it("opens ContextButton without requestId, renders pi context callout, and computes newMessageStart", async () => {
		const entries = [
			entry(0, header("s-inline")), snap(1, "e-snap", null, { preamble: "You are pi.", rules: "<rules>\nBe concise.\n</rules>" }),
			u(2, "e-u1", "e-snap", "Check config", 1000), a(3, "e-a1", "e-u1", [toolCall("c1", "read", { path: "a.ts" })], 2000),
			tr(4, "e-tr1", "e-a1", "c1", "read", "export const x = 1;", 3000), a(5, "e-a2", "e-tr1", "Looks good.", 4000),
		];
		const server = createFakeServer({ sessions: [{ detail: summary("s-inline", { entryCount: entries.length }), entries, turns: [turn(0, 2, 5, { userText: "Check config", modelCalls: 2, toolCalls: 1 })] }] });
		const buttons = await openTranscriptButtons("/s/s-inline?view=transcript", server);
		expect(buttons.map((b) => b.getAttribute("data-context-button"))).toEqual(["3", "5"]);

		fireEvent.click(buttons[1]);
		const panel = await screen.findByRole("dialog", { name: "What the model saw" });
		expect(await within(panel).findByText("pi context")).toBeTruthy();
		expect(within(panel).getByText("context", { selector: "span" })).toBeTruthy();
		for (const t of ["pi context, not the provider payload", "You are pi."]) expect(within(panel).getByText(t)).toBeTruthy();
		clickBtn(panel, /rules/);
		expect(within(panel).getByText("Be concise.")).toBeTruthy();
		clickBtn(panel, "1 tool declaration");
		expect(panel.querySelector("[data-tool-decl='read']")?.textContent).toContain("Read a file");
		await waitFor(() => expect(panel.querySelector("[data-new-count]")?.getAttribute("data-new-count")).toBe("2"));
		expect(msgRows(panel).map((r) => r.hasAttribute("data-new"))).toEqual([false, true, true]);
		expect(server.calls.some((c) => c.startsWith("/api/v1/requests/"))).toBe(false);
	});

	it("respects compaction firstKeptEntryId, retain-none compaction, and compaction.systemMessage fallback", () => {
		const [snap1, uOld, uKept, aKept] = [snap(1, "s1", null, { preamble: "Old prompt" }), u(2, "u-old", "s1", "Pre-compaction dropped", 1000), u(3, "u-kept", "u-old", "Kept user", 2000), a(4, "a-kept", "u-kept", "Kept reply", 3000)];
		const c1 = comp(5, "c1", "a-kept", "Summarized old turn", "u-kept", { tokensBefore: 1500, systemMessage: { role: "system", content: "", sections: { preamble: "Prompt from compaction" }, toolsAdded: [{ name: "bash", description: "Run shell", parameters: {} }] } });
		const [uAfter, target] = [u(6, "u-after", "c1", "After compaction", 4000), a(7, "a-target", "u-after", "Final", 5000)];
		const norm = normCtx(reconstructContextFromAncestry(target, [uKept, aKept, c1, uAfter], "s-comp"));
		expect([norm.system, norm.tools.map((t) => t.name), norm.messages.map((m) => m.role), norm.messages[0].blocks[0]]).toEqual(["Prompt from compaction", ["bash"], ["compactionSummary", "user", "assistant", "user"], { kind: "text", text: "Summarized old turn" }]);
		expect(JSON.stringify(norm.messages)).not.toContain("Pre-compaction dropped");

		const cNone = comp(5, "c-none", "a-kept", "Retain none summary", "c-none", { tokensBefore: 1500, systemMessage: { role: "system", content: "Retain none prompt" } });
		const normNone = normCtx(reconstructContextFromAncestry(target, [snap1, uOld, uKept, aKept, cNone, { ...uAfter, parentId: "c-none" }], "s-comp-none"));
		expect([normNone.system, normNone.messages.map((m) => m.role)]).toEqual(["Retain none prompt", ["compactionSummary", "user"]]);
	});

	it("applies context_edit deletions, content replacements (latest-wins), and ignores future edits", () => {
		const chain = [
			snap(1, "snap", null, { preamble: "System" }), u(2, "u1", "snap", "Original user", 1000), a(3, "a1", "u1", "Original assistant", 2000),
			tr(4, "tr1", "a1", "tc1", "read", "secret file", 2500), linked(5, { ...customMessage("note", "Custom note", 2800), id: "cm1" }, "tr1"),
			ctxEdit(6, "e1", "cm1", "a1", { content: "First edit" }), ctxEdit(7, "e2", "e1", "a1", { content: "Latest edit" }),
			ctxEdit(8, "e3", "e2", "tr1", null), ctxEdit(9, "e4", "e3", "cm1", { content: "Edited custom" }),
		];
		const target = a(10, "a2", "e4", "Target", 4000);
		void ctxEdit(11, "e5", "a2", "u1", null);
		expect(normCtx(reconstructContextFromAncestry(target, chain, "s-edit")).messages.map((m) => [m.role, m.blocks[0]])).toEqual([
			["user", { kind: "text", text: "Original user" }], ["assistant", { kind: "text", text: "Latest edit" }], ["custom", { kind: "text", text: "Edited custom" }],
		]);
	});

	it("handles omit_memory { omitted: 'memory' } and skips null sections", () => {
		expect(sectionsToSystemText({ preamble: "Base prompt", memory: { omitted: "memory" }, removed: null })).toBe("Base prompt\n\n<memory>\n[memory omitted]\n</memory>");
		const norm = normalizeRequest({ sections: { preamble: "Base prompt", memory: { omitted: "memory" }, optional: null }, tools: [], messages: [{ role: "user", content: "hi" }] }, { fidelity: "context" });
		expect([norm.system, norm.system?.includes("null"), norm.settings, systemSections(norm.system!).map((s) => s.title)]).toEqual([
			expect.stringContaining("[memory omitted]"), false, {}, expect.arrayContaining(["memory"]),
		]);
	});

	it("pages backward across >200 entries to resolve context-snapshot and compaction boundaries", async () => {
		const entries: Entry[] = [entry(0, header("s-long")), snap(1, "e-1", null, { preamble: "Paged prompt" })];
		let prev = "e-1";
		for (let seq = 2; seq <= 260; seq++) entries.push(u(seq, (prev = `e-${seq}`), seq === 2 ? "e-1" : `e-${seq - 1}`, `Msg ${seq}`, seq * 100));
		entries.push(a(261, "e-261", prev, "Paged reply", 30_000));
		const { server, panel } = renderInlineDrawer("s-long", entries, 261, [turn(0, 260, 261, { userText: "Msg 260", modelCalls: 1, toolCalls: 0 })]);
		expect(await within(panel).findByText("Paged prompt")).toBeTruthy();
		expect(panel.querySelector("[data-new-count]")?.textContent).toContain("first request in this session");
		expect(server.calls.filter((c) => c.includes("/entries")).length).toBeGreaterThanOrEqual(2);
	});

	it.each([
		["walks previous call ancestry across compaction firstKeptEntryId when prev is in kept[] (s-comp-prev)", "s-comp-prev", false, 9, "Prompt 1", true],
		["includes pre-firstKeptEntryId messages for prev when a snapshot sits inside kept[] (s-comp-kept)", "s-comp-kept", true, 10, "Prompt kept", false],
	])("%s", async (_label, id, withKeptSnap, seq, expectedSystem, checkCur) => {
		const res = await loadAncestry(id, compactedSession(id, withKeptSnap), seq);
		expect(res.previousReconstructed !== null).toBe(true);
		const prevNorm = normCtx(res.previousReconstructed);
		expect([prevNorm.system, prevNorm.messages.map((m) => [m.role, m.blocks[0]])]).toEqual([
			expectedSystem, [["user", { kind: "text", text: "Turn 1" }], ["assistant", { kind: "text", text: "Reply 1" }], ["user", { kind: "text", text: "Turn 2" }]],
		]);
		if (checkCur) expect(normCtx(res.request).messages.map((m) => m.role)).toEqual(["compactionSummary", "user", "assistant", "user"]);
	});

	it("renders post-compaction ContextDrawer without falsely claiming first request and marks new messages (s-comp-ui)", async () => {
		const { panel } = renderInlineDrawer("s-comp-ui", compactedSession("s-comp-ui"), 9);
		expect(await within(panel).findByText("Prompt 2")).toBeTruthy();
		await waitFor(() => expect(panel.querySelector("[data-new-count]")?.getAttribute("data-new-count")).toBe("4"));
		expect(panel.querySelector("[data-new-count]")?.textContent).not.toContain("first request in this session");
		const rows = msgRows(panel);
		expect([rows.map((r) => r.querySelector("span")?.textContent), rows.every((r) => r.hasAttribute("data-new"))]).toEqual([["compactionSummary", "user", "assistant", "user"], true]);
	});

	it("does not cross into sibling branches after retain-none compaction when branch has no prior calls (Probe 5b)", async () => {
		const res = await loadAncestry("s-ret-branch-none", branchedRetainNone("s-ret-branch-none"), 8);
		expect([res.request !== null, res.previousReconstructed]).toEqual([true, null]);
	});

	it("renders first request in this session on branched retain-none compaction with no prior branch calls (Probe 5d)", async () => {
		const { panel } = renderInlineDrawer("s-ret-branch-ui", branchedRetainNone("s-ret-branch-ui"), 8);
		expect(await within(panel).findByText("Branch B prompt")).toBeTruthy();
		await waitFor(() => expect(panel.querySelector("[data-new-count]")?.textContent).toContain("first request in this session"));
	});

	it("resolves previous call on own branch lineage instead of higher-seq sibling branch after retain-none compaction (Probe 5c)", async () => {
		const entries = [
			entry(0, header("s-ret-branch-wrong")), snap(1, "snapB0", null, { preamble: "Prompt B0" }),
			u(2, "uB1", "snapB0", "Branch B turn 1", 1000), a(3, "aB1", "uB1", "Branch B reply 1", 2000),
			u(4, "uA", "snapB0", "Branch A turn 1", 3000), a(5, "aA", "uA", "Branch A reply 1", 4000),
			comp(6, "cB", "aB1", "Branch B compacted", "cB", { tokensBefore: 1100 }),
			snap(7, "snapB1", "cB", { preamble: "Prompt B1" }), u(8, "uB2", "snapB1", "Branch B turn 2", 5000), a(9, "aB2", "uB2", "Branch B reply 2", 6000),
		];
		const res = await loadAncestry("s-ret-branch-wrong", entries, 9);
		expect(res.previousReconstructed?.id).toBe("ctx:s-ret-branch-wrong:3");
		const prevNorm = normCtx(res.previousReconstructed);
		expect([prevNorm.system, prevNorm.messages.map((m) => m.blocks[0])]).toEqual(["Prompt B0", [{ kind: "text", text: "Branch B turn 1" }]]);
	});

	it("pages backward along parentId across >200 entries after linear retain-none compaction (Probe 5a)", async () => {
		const entries: Entry[] = [entry(0, header("s-ret-long")), snap(1, "snap-early", null, { preamble: "Early prompt" }), u(2, "u-early", "snap-early", "Early user", 1000), a(3, "a-early", "u-early", "Early reply", 2000)];
		let prev = "a-early";
		for (let seq = 4; seq <= 255; seq++) entries.push(u(seq, (prev = `f-${seq}`), seq === 4 ? "a-early" : `f-${seq - 1}`, `Filler ${seq}`, seq * 100));
		entries.push(comp(256, "c-none", prev, "Long retain-none summary", "c-none", { tokensBefore: 9000 }), snap(257, "snap-late", "c-none", { preamble: "Late prompt" }), u(258, "u-late", "snap-late", "Late user", 30_000), a(259, "a-late", "u-late", "Late reply", 31_000));
		const res = await loadAncestry("s-ret-long", entries, 259);
		expect(res.previousReconstructed?.id).toBe("ctx:s-ret-long:3");
		const prevNorm = normCtx(res.previousReconstructed);
		expect([prevNorm.system, prevNorm.messages.map((m) => [m.role, m.blocks[0]])]).toEqual(["Early prompt", [["user", { kind: "text", text: "Early user" }]]]);
	});
});
