import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChildSession, SessionLink } from "../src/lib/types";
import { assistantMessage, entry, header, iso, summary, toolCall, toolResultMessage, turn, userMessage } from "./support/fixtures";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer, type FakeSession } from "./support/server";

const child = (id: string, parent: string, toolCallId: string, link: Partial<SessionLink>, at = 0): ChildSession => ({
	...summary(id, { parentSessionId: parent, startedAt: iso(at), title: `Child ${id}` }),
	parentToolCallId: toolCallId,
	link: { kind: "subagent", parentSessionId: parent, parentToolCallId: toolCallId, ...link },
});

function session(id: string, prompt: string, calls: ReturnType<typeof toolCall>[] = [], children: ChildSession[] = []): FakeSession {
	const entries = [entry(0, header(id)), entry(1, userMessage(prompt))];
	let seq = 2;
	for (const c of calls)
		entries.push(entry(seq++, assistantMessage([c])), entry(seq++, toolResultMessage(c.id, c.name, `${c.name} finished`)));
	entries.push(entry(seq, assistantMessage([{ type: "text", text: `${id} done` }])));
	return {
		detail: summary(id, { childCount: children.length, children }),
		entries,
		turns: [turn(0, 1, seq, { userText: prompt, modelCalls: calls.length + 1, toolCalls: calls.length, finalText: `${id} done` })],
	};
}

function fixture() {
	const worker = child("c1", "p1", "call_agent", { agentType: "worker", description: "Fix tests", agentId: "a1" }, 1000);
	const nested = child("c1n", "c1", "call_nested", { agentType: "recon", description: "Look around", parentAgentId: "a1" }, 2000);
	const reviewA = child("w1", "p1", "call_wf", { agentType: "reviewer", description: "Review A", workflowId: "wf-1" }, 3000);
	const reviewB = child("w2", "p1", "call_wf", { agentType: "reviewer", description: "Review B", workflowId: "wf-1" }, 4000);
	const parent = session(
		"p1",
		"Ship the feature",
		[
			toolCall("call_agent", "Agent", { subagent_type: "worker", description: "Fix tests", prompt: "Fix the tests." }),
			toolCall("call_wf", "SubagentWorkflow", { name: "review-fanout", script: "await Promise.all([agent('a'), agent('b')])" }),
		],
		[worker, reviewA, reviewB],
	);
	const c1 = session(
		"c1",
		"Child prompt for c1",
		[toolCall("call_nested", "Agent", { subagent_type: "recon", description: "Look around" })],
		[nested],
	);
	c1.detail = { ...c1.detail, parentSessionId: "p1", link: worker.link };
	return [parent, c1, session("c1n", "Nested prompt for c1n"), session("w1", "Review prompt A"), session("w2", "Review prompt B")];
}

const findEl = (sel: string, root: ParentNode = document, opts?: Parameters<typeof waitFor>[1]) =>
	waitFor(() => {
		const n = root.querySelector<HTMLElement>(sel);
		if (!n) throw new Error(`missing ${sel}`);
		return n;
	}, opts);
const openTool = async (id: string, root: ParentNode = document) =>
	fireEvent.click(await findEl(`[data-tool="${id}"] > button[aria-expanded="false"]`, root));
async function openTranscript() {
	const server = createFakeServer({ sessions: fixture() });
	renderApp("/s/p1?view=transcript", server.fetch);
	fireEvent.click(await screen.findByRole("button", { name: /3 model calls/ }, firstRender));
	return server;
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("inline subagents", () => {
	it("lists the children in the Subagents tile", async () => {
		renderApp("/s/p1", createFakeServer({ sessions: fixture() }).fetch);
		const tile = await findEl("[data-kpi='subagents']", document, firstRender);
		const list = tile.querySelector<HTMLElement>("[data-subagents]")!;
		const hrefs = () => [...list.querySelectorAll("a")].map((l) => l.getAttribute("href"));
		expect([tile.querySelector("[data-kpi-value]")?.textContent, hrefs()]).toEqual(["3", ["/s/c1"]]);
		fireEvent.click(within(list).getByRole("button", { name: "+2" }));
		expect([hrefs(), within(list).getByText("Fix tests") !== null, within(list).getAllByText("reviewer").length]).toEqual([
			["/s/c1", "/s/c1", "/s/w1", "/s/w2"],
			true,
			2,
		]);
	});

	it("expands an Agent call into its child session, lazily and recursively", async () => {
		const server = await openTranscript();
		await openTool("agent");
		const card = await findEl("[data-agent-card]");
		const toggle = within(card).getByRole("button", { name: /Subagent session/ });
		expect([server.calls.some((c) => c.startsWith("/api/v1/sessions/c1")), toggle.getAttribute("aria-expanded")]).toEqual([false, "false"]);
		fireEvent.click(toggle);
		const inline = await findEl("[data-inline-session='c1']");
		expect(await within(inline).findByText("Child prompt for c1")).toBeTruthy();
		expect([
			within(inline).getByText("worker") !== null,
			within(inline)
				.getAllByRole("link", { name: /Open as page/ })[0]
				.getAttribute("href"),
			server.calls.includes("/api/v1/sessions/c1"),
			server.calls.includes("/api/v1/sessions/c1/turns?limit=100"),
			server.calls.some((c) => c.startsWith("/api/v1/sessions/c1/entries")),
		]).toEqual([true, "/s/c1", true, true, false]);

		fireEvent.click(within(inline).getByRole("button", { name: /2 model calls/ }));
		expect(await within(inline).findByText("c1 done", { selector: "[data-entry-seq] p" })).toBeTruthy();
		await openTool("agent", inline);
		const nestedCard = inline.querySelector<HTMLElement>("[data-agent-card]")!;
		expect(within(nestedCard).getByText("Look around")).toBeTruthy();
		fireEvent.click(within(nestedCard).getByRole("button", { name: /Subagent session/ }));
		const nested = await findEl("[data-inline-session='c1n']", inline);
		expect([(await within(nested).findByText("Nested prompt for c1n")) !== null, within(nested).getByText("recon") !== null]).toEqual([
			true,
			true,
		]);
	});

	it("groups workflow children under their workflow call", async () => {
		await openTranscript();
		await openTool("workflow");
		const card = await findEl("[data-workflow-card]");
		const group = card.querySelector<HTMLElement>("[data-workflow-group='wf-1']")!;
		expect([
			within(card).getByText("review-fanout") !== null,
			within(card).getByText("2 agents") !== null,
			[...group.querySelectorAll("[data-inline-toggle]")].map((n) => n.getAttribute("data-inline-toggle")),
		]).toEqual([true, true, ["w1", "w2"]]);
		fireEvent.click(within(group).getByRole("button", { name: /Review B/ }));
		const inline = await findEl("[data-inline-session='w2']", group);
		expect([(await within(inline).findByText("Review prompt B")) !== null, group.querySelector("[data-inline-session='w1']")]).toEqual([
			true,
			null,
		]);
	});
});
