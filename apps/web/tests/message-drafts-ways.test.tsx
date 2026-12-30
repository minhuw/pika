import { isValidEntry } from "@pika/outbox";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, PendingAgentUIRequest } from "../src/nodes/contract";
import { nodeCrypto } from "./support/fakeNode";
import { makeAgent, reply, replyError } from "./support/workspace";
import { type MountWorkspacePageOptions, mountWorkspacePage } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => localStorage.clear());
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const QUESTION: Extract<PendingAgentUIRequest, { method: "ask_user" }> = {
	id: "ask-1",
	method: "ask_user",
	title: "Storage",
	createdAt: 1_796_650_000_000,
	payload: {
		questions: [
			{
				id: "where",
				prompt: "Which backend?",
				kind: "single",
				options: [
					{ id: "sqlite", label: "SQLite" },
					{ id: "pg", label: "Postgres" },
				],
			},
			{ id: "why", prompt: "Why?", kind: "text", required: false },
		],
	},
};
const AGENTS = (): AgentInfo[] => [
	makeAgent({ agentId: "ag-a", name: "Atlas", runState: "idle" }),
	makeAgent({ agentId: "ag-b", name: "Borealis", runState: "idle" }),
];
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const field = () => q<HTMLTextAreaElement>("[data-composer-textarea]")!;
const word = (agentId: string) => q(`[data-agent-row="agent:${agentId}"] [data-agent-draft]`)?.textContent;
const shows = (agentId: string) => waitFor(() => expect(q(`[data-agent-thread="${agentId}"] [data-composer-textarea]`)).not.toBeNull());
const type = (text: string, into: Element = field()) => act(async () => void fireEvent.change(into, { target: { value: text } }));
const open = async (agentId: string) => {
	fireEvent.click(q(`[data-agent-row="agent:${agentId}"]`)!);
	await shows(agentId);
};
async function mount(options: MountWorkspacePageOptions = {}, agentId = "ag-a") {
	const page = await mountWorkspacePage({
		role: "admin",
		agents: AGENTS(),
		capabilities: ["terminal", "files", "agent"],
		initialPath: `/workspace/n1/agent:${agentId}`,
		...options,
	});
	if (agentId) await shows(agentId);
	return page;
}
/** What is in the storage of the browser stays, and nothing else. */
const reload = async (page: Awaited<ReturnType<typeof mount>>, options?: MountWorkspacePageOptions, agentId?: string) => {
	page.view.unmount();
	return mount(options, agentId);
};
const code = () =>
	localStorage.setItem(
		"pika.nodes.layout",
		JSON.stringify({ domain: "agents", majorMode: "code", companionOpen: true, railOpen: true, sidebar: "files" }),
	);

describe("a message that was typed and not sent", () => {
	it("is there after another agent was opened", async () => {
		await mount();
		await type("Half a thought");
		await open("ag-b");
		expect(field().value).toBe("");
		expect([word("ag-a"), word("ag-b")]).toEqual(["Draft", undefined]);
		await open("ag-a");
		expect(field().value).toBe("Half a thought");
		await act(async () => void fireEvent.click(q("[data-agent-send]")!));
		const liveMessageEntries = () =>
			Object.keys(localStorage)
				.filter((key) => key.startsWith("pika-outbox-row:"))
				.map((key) => {
					try {
						return JSON.parse(localStorage.getItem(key)!) as Record<string, unknown>;
					} catch {
						return undefined;
					}
				})
				.filter((row) => Boolean(row && isValidEntry(row) && row.kind === "message"));
		await waitFor(() => expect(liveMessageEntries()).toEqual([]));
		expect([field().value, word("ag-a")]).toEqual(["", undefined]);
	});

	it("is there after a reload", async () => {
		const page = await mount();
		await type("Half a thought");
		await reload(page);
		expect(field().value).toBe("Half a thought");
	});

	it("is there after the docked agent was closed and opened", async () => {
		code();
		localStorage.setItem("pika.nodes.agent_modes", "{}");
		await mount({}, "ag-a");
		if (!q("[data-companion-agent]")) {
			fireEvent.click(q("[data-mode-switcher-trigger]")!);
			await waitFor(() => expect(q("[data-major-mode=code]")).not.toBeNull());
			fireEvent.click(q("[data-major-mode=code]")!);
		}
		await waitFor(() => expect(q("[data-companion-agent] [data-composer-textarea]")).not.toBeNull());
		await type("Half a thought");
		fireEvent.click(q("[data-toggle-companion]")!);
		await waitFor(() => expect(q("[data-companion-agent]")).toBeNull());
		await act(async () => void fireEvent.click(q("[data-toggle-companion]")!));
		await waitFor(() => expect(q("[data-companion-agent] [data-composer-textarea]")).not.toBeNull());
		expect(field().value).toBe("Half a thought");
	});

	it("is the same in the large and in the docked composer", async () => {
		await mount();
		await type("Half a thought");
		fireEvent.click(q("[data-mode-switcher-trigger]")!);
		await waitFor(() => expect(q("[data-major-mode=code]")).not.toBeNull());
		fireEvent.click(q("[data-major-mode=code]")!);
		await waitFor(() => expect(q("[data-companion-agent] [data-composer-textarea]")).not.toBeNull());
		expect(field().value).toBe("Half a thought");
	});

	it("is there when a new agent was not started", async () => {
		await mount();
		fireEvent.click(q("[data-new-rpc-agent]")!);
		await waitFor(() => expect(q("[data-draft-thread]")).not.toBeNull());
		await type("Start with this");
		await open("ag-a");
		expect(field().value).toBe("");
		fireEvent.click(q("[data-new-rpc-agent]")!);
		await waitFor(() => expect(q("[data-draft-thread]")).not.toBeNull());
		expect(field().value).toBe("Start with this");
	});

	it("is there when the send failed", async () => {
		await mount({
			onMessage: (msg, node) => {
				if (msg.type !== "agent.command") return;
				replyError(node, msg.id, "internal", "The disk is full");
				return true;
			},
		});
		await type("Half a thought");
		fireEvent.click(q("[data-agent-send]")!);
		await waitFor(() => expect(q("[data-agent-command-error]")).not.toBeNull());
		expect(field().value).toBe("Half a thought");
	});

	it("is there when the send failed after another agent was opened", async () => {
		let fail: (() => void) | undefined;
		await mount({
			onMessage: (msg, node) => {
				if (msg.type !== "agent.command") return;
				fail = () => replyError(node, msg.id, "internal", "The disk is full");
				return true;
			},
		});
		await type("Half a thought");
		await act(async () => void fireEvent.click(q("[data-agent-send]")!));
		await open("ag-b");
		await waitFor(() => expect(fail).toBeDefined());
		await act(async () => fail!());
		await open("ag-a");
		await waitFor(() => expect(field().value).toBe("Half a thought"));
	});
});

describe("answers that were typed and not sent", () => {
	const asking = (): MountWorkspacePageOptions => {
		const agents = AGENTS();
		agents[0] = { ...agents[0]!, runState: "waiting_approval", pendingRequests: [QUESTION] };
		return {
			agents,
			onMessage: (msg, node) => {
				if (msg.type !== "agent.attach" || msg.agentId !== "ag-a") return;
				reply(node, msg.id, {
					entries: [],
					hasMoreBefore: false,
					resync: false,
					generation: 1,
					runState: "waiting_approval",
					pendingRequests: [QUESTION],
				});
				return true;
			},
		};
	};
	const card = () => q("[data-card-ask-user]")!;
	const answer = async () => {
		await waitFor(() => expect(card()).not.toBeNull());
		fireEvent.click(q("[data-ask-user-option=pg]")!);
		fireEvent.click(q("[data-ask-user-add-note]")!);
		await type("Only for now", q("[data-ask-user-note]")!);
		fireEvent.click(q("[data-ask-user-next]")!);
		await type("It is there already", q("[data-ask-user-text-input]")!);
	};
	const expectAnswers = async () => {
		await waitFor(() => expect(card()).not.toBeNull());
		expect(q<HTMLInputElement>("[data-ask-user-note]")?.value).toBe("Only for now");
		fireEvent.click(q("[data-ask-user-tab=where]")!);
		await waitFor(() => expect(q("[data-ask-user-option=pg]")?.getAttribute("data-selected")).toBe("true"));
		fireEvent.click(q("[data-ask-user-tab=why]")!);
		await waitFor(() => expect(q<HTMLTextAreaElement>("[data-ask-user-text-input]")?.value).toBe("It is there already"));
	};

	it("are there after another agent was opened", async () => {
		await mount(asking());
		await answer();
		await open("ag-b");
		await open("ag-a");
		await expectAnswers();
	});

	it("are there after a reload", async () => {
		const page = await mount(asking());
		await answer();
		await reload(page, asking());
		await expectAnswers();
	});
});
