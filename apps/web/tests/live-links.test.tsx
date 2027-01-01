// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CloudConversationCanvas } from "../src/cloud/CloudConversationCanvas";
import { DocumentPlacesContext } from "../src/components/DocumentEmbed";
import { Markdown } from "../src/components/Markdown";
import { StreamingMarkdown } from "../src/components/StreamingMarkdown";
import { ApiContext, PikaApi } from "../src/lib/api";
import type { CloudMessageEntry } from "../src/lib/cloud";
import type { SummaryFacts } from "../src/lib/documentFacts";
import type { AgentInfo } from "../src/nodes/contract";
import { BotTranscript } from "../src/nodes/workspace/bots/BotTranscript";
import {
	type LiveAgentRef,
	LiveLinksContext,
	LiveLinksEnabledContext,
	LiveReferenceLink,
	LiveStreamingContext,
	liveAgentsFromNodes,
	openLiveAgent,
} from "../src/rich/LiveLinks";
import { hideHalfReference, referenceOf } from "../src/rich/links";
import { makeController, makeConversation } from "./support/cloud";
import { makeNodeView } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

afterEach(() => cleanup());
beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

const AGENT_ID = "019c41d2-7a3e-7c10-9b52-e4f08d6a1c77";
const OTHER_AGENT_ID = "019c43f8-61da-7e95-8c04-d7a92b5e30f1";
const DOC_ID = "doc_Hq3vT8mYx2LkRb7NwZc5Pd";
const MISSING_DOC_ID = "doc_BBBBBBBBBBBBBBBBBBBBBB";
const TRASH_DOC_ID = "doc_CCCCCCCCCCCCCCCCCCCCCC";
const RELAY_SESSION_ID = "019c4a2e-9c9f-7b3a-8a1e-2b8d1a4e5f60";

const makeAgent = (over: Partial<AgentInfo> = {}): AgentInfo => ({
	agentId: AGENT_ID,
	sessionId: AGENT_ID,
	rootSessionId: AGENT_ID,
	cwd: "/work",
	name: "Roof repair",
	runState: "running",
	archived: false,
	pinned: false,
	generation: 0,
	leafId: null,
	pendingRequests: [],
	...over,
});

const docs = vi.hoisted(() => ({ now: new Map<string, SummaryFacts>(), deleted: new Set<string>(), calls: [] as string[] }));
vi.mock("../src/documents/client", async (original) => {
	const real = await original<typeof import("../src/documents/client")>();
	return {
		...real,
		documentsClientFor: () => ({
			get: async (id: string) => {
				docs.calls.push(id);
				if (docs.deleted.has(id)) throw Object.assign(new Error("deleted"), { code: "deleted" });
				const found = docs.now.get(id);
				if (!found) throw Object.assign(new Error("missing"), { code: "not_found" });
				return found;
			},
			listLocal: async () => [],
			probeTrash: async () => "supported",
			listTrashedDocuments: async () => ({ items: [] }),
			restoreDocument: async () => {
				throw Object.assign(new Error("missing"), { code: "not_found" });
			},
			purgeDocument: async () => {},
			trashCapability: { get: () => "supported", subscribe: () => () => {} },
		}),
	};
});

const docSummary = (id: string, title: string): SummaryFacts => ({
	id,
	type: "text",
	title,
	createdAt: 1,
	updatedAt: Date.now() - 30 * 60_000,
	lastEditor: { kind: "owner" },
	openThreads: 0,
});

function places(open = vi.fn()) {
	return { server: "http://localhost/", open, openFull: vi.fn() };
}

function WithApi({ children, placesValue }: { children: ReactNode; placesValue?: ReturnType<typeof places> }) {
	const api = new PikaApi("/", (async () => new Response("{}")) as typeof fetch);
	const queries = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
	const body = placesValue ? <DocumentPlacesContext.Provider value={placesValue}>{children}</DocumentPlacesContext.Provider> : children;
	return (
		<ApiContext.Provider value={api}>
			<QueryClientProvider client={queries}>{body}</QueryClientProvider>
		</ApiContext.Provider>
	);
}

function enabled(
	children: ReactNode,
	links: { agent?: (id: string) => LiveAgentRef | undefined; openAgent?: (id: string) => void } = {},
	streaming = false,
) {
	return (
		<LiveLinksEnabledContext.Provider value={true}>
			<LiveStreamingContext.Provider value={streaming}>
				<LiveLinksContext.Provider value={links}>{children}</LiveLinksContext.Provider>
			</LiveStreamingContext.Provider>
		</LiveLinksEnabledContext.Provider>
	);
}

describe("link references and half links", () => {
	it("reads Agent and Cloud document links only", () => {
		expect(referenceOf(`agent:${AGENT_ID}`)).toEqual({ kind: "agent", id: AGENT_ID });
		expect(referenceOf(DOC_ID)).toEqual({ kind: "document", id: DOC_ID });
		expect(referenceOf("https://example.com")).toBeUndefined();
		expect(referenceOf(`pika-document:${DOC_ID}`)).toBeUndefined();
		expect(referenceOf("agent:")).toBeUndefined();
		expect(referenceOf(undefined)).toBeUndefined();
	});

	it("hides half-written plain and formatted links linearly and keeps complete links", () => {
		expect(hideHalfReference(`See [Fix](agent:${AGENT_ID.slice(0, 8)}`)).toBe("See Fix");
		expect(hideHalfReference("See [Notes](doc_Hq3vT8")).toBe("See Notes");
		expect(hideHalfReference("See [Fix](agent:")).toBe("See Fix");
		expect(hideHalfReference("See [Fix](age")).toBe("See Fix");
		expect(hideHalfReference("See [**Fix**](agent:01")).toBe("See **Fix**");
		expect(hideHalfReference(`See [Fix](agent:${AGENT_ID})`)).toBe(`See [Fix](agent:${AGENT_ID})`);
		expect(hideHalfReference("See [notes](https://example.com/a")).toBe("See [notes](https://example.com/a");
		expect(hideHalfReference("See [Fix](agent:019c  ")).toBe("See Fix  ");
		const start = performance.now();
		const repeated = "[a](".repeat(30_000);
		expect(hideHalfReference(repeated)).toBe(`${"[a](".repeat(29_999)}a`);
		expect(performance.now() - start).toBeLessThan(500);
	});

	it("hides half links through the real Markdown and StreamingMarkdown, including formatted labels, lists and quotes", () => {
		const prose = render(enabled(<Markdown text={"See [Pump schedule](doc_Hq3vT8"} />));
		expect(prose.container.textContent).toBe("See Pump schedule");
		cleanup();
		const bold = render(enabled(<Markdown text={"See [**Fix**](agent:01"} />));
		expect(bold.container.textContent).toBe("See Fix");
		expect(bold.container.querySelector("strong")?.textContent).toBe("Fix");
		cleanup();
		const quote = render(enabled(<Markdown text={"> See [**Fix**](agent:01"} />));
		expect(quote.container.textContent?.trim()).toBe("See Fix");
		expect(quote.container.textContent).not.toContain("(agent:01");
		cleanup();
		const streaming = render(enabled(<StreamingMarkdown streaming reducedMotion text={"See [**Fix**](agent:01"} />));
		expect(streaming.container.textContent).toBe("See Fix");
		expect(streaming.container.textContent).not.toContain("(agent:01");
		cleanup();
		const inlineCode = render(enabled(<Markdown text={"See [Fix `parser` bug](agent:01"} />));
		expect(inlineCode.container.textContent).toBe("See Fix parser bug");
		expect(inlineCode.container.textContent).not.toContain("(agent:01");
		cleanup();
		const code = render(enabled(<Markdown text={"```text\nSee [Fix](agent:01"} />));
		expect(code.container.textContent).toContain("[Fix](agent:01");
		cleanup();
		const plain = render(<Markdown text={"[Fix](agent:01 [Notes](doc_Hq3vT8"} />);
		expect(plain.container.textContent).toBe("[Fix](agent:01 [Notes](doc_Hq3vT8");
	});
});

describe("Agent and document links", () => {
	it("keeps Agents of a disconnected machine and opens links through the workspace mode switch", () => {
		const offline = makeNodeView("offline-node", [makeAgent()], { ready: false });
		const agents = liveAgentsFromNodes([offline]);
		expect(agents.get(AGENT_ID)?.state).toBe("offline");
		const select = vi.fn();
		expect(openLiveAgent(agents, select, AGENT_ID)).toBe(true);
		expect(select).toHaveBeenCalledWith("agent", { node: "offline-node", agentId: AGENT_ID });
		const reconnecting = makeNodeView("reconnecting-node", [makeAgent()], { ready: false });
		reconnecting.info.online = true;
		reconnecting.link = { kind: "closed", code: "client_gone" } as never;
		expect(liveAgentsFromNodes([reconnecting]).get(AGENT_ID)?.state).toBe("connecting");
		expect(openLiveAgent(agents, select, "missing")).toBe(false);
	});

	it("shows the Agent's 16 px face and live state, reserves its room while streaming, blocks a middle click, and leaves unknown ids as words", () => {
		const openAgent = vi.fn();
		const links = {
			agent: (id: string) => (id === AGENT_ID ? { agent: makeAgent(), node: "n1", state: "online" as const } : undefined),
			openAgent,
		};
		const live = render(
			enabled(<LiveReferenceLink reference={{ kind: "agent", id: AGENT_ID }}>Different words</LiveReferenceLink>, links, true),
		);
		expect(live.container.querySelector("a")).toBeNull();
		expect(live.container.querySelector("span.size-4")).toBeTruthy();
		expect(live.container.textContent).toBe("Different words");
		cleanup();
		const settled = render(
			enabled(<LiveReferenceLink reference={{ kind: "agent", id: AGENT_ID }}>Different words</LiveReferenceLink>, links),
		);
		const link = settled.container.querySelector("a")!;
		expect(link.getAttribute("data-agent-state")).toBe("Working");
		expect(link.getAttribute("title")).toBe("Roof repair · Working");
		expect(link.querySelector("[data-agent-face]")?.getAttribute("data-size")).toBe("16");
		expect(link.querySelector(".sr-only.select-none")?.textContent).toContain("Working");
		expect(link.textContent).toContain("Different words");
		fireEvent.click(link);
		expect(openAgent).toHaveBeenCalledWith(AGENT_ID);
		const aux = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
		fireEvent(link, aux);
		expect(aux.defaultPrevented).toBe(true);
		cleanup();
		const offline = render(
			enabled(<LiveReferenceLink reference={{ kind: "agent", id: AGENT_ID }}>Roof</LiveReferenceLink>, {
				...links,
				agent: () => ({ agent: makeAgent(), node: "offline-node", state: "offline" as const }),
			}),
		);
		expect(offline.container.querySelector("a")?.getAttribute("data-agent-state")).toBe("Offline");
		expect(offline.container.textContent).not.toContain("Working");
		cleanup();
		const connecting = render(
			enabled(<LiveReferenceLink reference={{ kind: "agent", id: AGENT_ID }}>Roof</LiveReferenceLink>, {
				...links,
				agent: () => ({ agent: makeAgent(), node: "reconnecting-node", state: "connecting" as const }),
			}),
		);
		expect(connecting.container.querySelector("a")?.getAttribute("data-agent-state")).toBe("Connecting");
		expect(connecting.container.textContent).not.toContain("Offline");
		cleanup();
		const unknown = render(
			enabled(<LiveReferenceLink reference={{ kind: "agent", id: OTHER_AGENT_ID }}>Old warehouse</LiveReferenceLink>, links),
		);
		expect(unknown.container.querySelector("a")).toBeNull();
		expect(unknown.container.textContent).toBe("Old warehouse");
		cleanup();
		const outside = render(<LiveReferenceLink reference={{ kind: "agent", id: AGENT_ID }}>Outside</LiveReferenceLink>);
		expect(outside.container.querySelector("a")).toBeNull();
		expect(outside.container.textContent).toBe("Outside");
	});

	it("uses DocumentEmbed's DocumentLink for known and missing documents and reserves the sign while streaming", async () => {
		docs.now.set(DOC_ID, docSummary(DOC_ID, "Pump replacement schedule"));
		const open = vi.fn();
		const view = render(
			<WithApi placesValue={places(open)}>
				{enabled(
					<>
						<LiveReferenceLink reference={{ kind: "document", id: DOC_ID }}>Pump schedule</LiveReferenceLink>
						{" · "}
						<LiveReferenceLink reference={{ kind: "document", id: MISSING_DOC_ID }}>Gone notes</LiveReferenceLink>
						{" · "}
						<LiveStreamingContext.Provider value={true}>
							<LiveReferenceLink reference={{ kind: "document", id: DOC_ID }}>Streaming notes</LiveReferenceLink>
						</LiveStreamingContext.Provider>
					</>,
				)}
			</WithApi>,
		);
		await waitFor(
			() => expect(view.container.querySelector(`[data-document-link="${DOC_ID}"][data-document-state="ready"]`)).toBeTruthy(),
			{ timeout: 3_000 },
		);
		const link = view.container.querySelector(`[data-document-link="${DOC_ID}"]`)!;
		expect(link.textContent).toContain("Pump schedule");
		fireEvent.click(link);
		expect(open).toHaveBeenCalledWith(DOC_ID);
		await waitFor(
			() => expect(view.container.querySelector(`[data-document-link="${MISSING_DOC_ID}"][data-document-state="missing"]`)).toBeTruthy(),
			{ timeout: 3_000 },
		);
		expect(view.container.querySelector(`a[data-document-link="${MISSING_DOC_ID}"]`)).toBeNull();
		expect(view.container.textContent).toContain("Gone notes");
		expect(view.container.querySelector("span.size-3\\.5")).toBeTruthy();
		expect(view.container.textContent).toContain("Streaming notes");
		expect(view.container.querySelectorAll("a").length).toBe(1);
	});

	it("shows a document in the Trash as disabled words and makes no document request when documents are off", async () => {
		docs.deleted.add(TRASH_DOC_ID);
		const trashed = render(
			<WithApi placesValue={places()}>
				{enabled(<LiveReferenceLink reference={{ kind: "document", id: TRASH_DOC_ID }}>Old notes</LiveReferenceLink>)}
			</WithApi>,
		);
		await waitFor(
			() => expect(trashed.container.querySelector(`[data-document-link="${TRASH_DOC_ID}"][data-document-state="trash"]`)).toBeTruthy(),
			{ timeout: 3_000 },
		);
		expect(trashed.container.querySelector("a")).toBeNull();
		expect(trashed.container.textContent).toContain("Old notes");
		expect(trashed.container.textContent).toContain("document in Trash");
		cleanup();
		docs.calls.length = 0;
		const plain = render(
			<WithApi>{enabled(<LiveReferenceLink reference={{ kind: "document", id: DOC_ID }}>Plain words</LiveReferenceLink>)}</WithApi>,
		);
		expect(plain.container.querySelector("a")).toBeNull();
		expect(plain.container.textContent).toBe("Plain words");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(docs.calls).toEqual([]);
	});
});

describe("Cloud and Bot transcripts", () => {
	const answer = `Ask [Roof repair](agent:${AGENT_ID}) and read [Pump schedule](${DOC_ID}), not [Old](agent:${OTHER_AGENT_ID}).`;
	const entry = (id: number, text: string): CloudMessageEntry => ({
		id,
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text }] },
	});

	it("draws live links in the Bot transcript and opens a known Agent", async () => {
		docs.now.set(DOC_ID, docSummary(DOC_ID, "Pump replacement schedule"));
		const openAgent = vi.fn();
		const view = render(
			<WithApi placesValue={places()}>
				<BotTranscript
					conversationId="cc_bot_links"
					botName="Caretaker Bot"
					entries={[entry(1, answer)]}
					loaded
					loading={false}
					streamingText=""
					active={false}
					liveAgents={new Map([[AGENT_ID, { agent: makeAgent(), node: "workshop", state: "online" as const }]])}
					onOpenAgent={openAgent}
				/>
			</WithApi>,
		);
		const agentLink = view.container.querySelector(`[data-live-link="agent"][data-reference="${AGENT_ID}"]`)!;
		expect(agentLink.textContent).toContain("Roof repair");
		fireEvent.click(agentLink);
		expect(openAgent).toHaveBeenCalledWith("workshop", AGENT_ID);
		await waitFor(
			() => expect(view.container.querySelector(`[data-document-link="${DOC_ID}"][data-document-state="ready"]`)).toBeTruthy(),
			{ timeout: 3_000 },
		);
		expect(view.container.textContent).toContain("Old");
		expect(view.container.querySelector(`[data-reference="${OTHER_AGENT_ID}"]`)).toBeNull();
		expect(view.container.querySelectorAll("a").length).toBe(2);
	});

	it("hides half links and keeps links unclickable while the Bot answer streams", () => {
		const view = render(
			<BotTranscript
				conversationId="cc_bot_stream"
				botName="Caretaker Bot"
				entries={[]}
				loaded
				loading={false}
				streamingText={`See [Roof repair](agent:${AGENT_ID}) and [Pump schedule](doc_Hq3vT8`}
				active
				liveAgents={new Map([[AGENT_ID, { agent: makeAgent(), node: "workshop", state: "online" as const }]])}
				onOpenAgent={vi.fn()}
			/>,
		);
		const live = view.container.querySelector("[data-bot-chat-streaming]")!;
		expect(live.querySelector("a")).toBeNull();
		expect(live.querySelector("span.size-4")).toBeTruthy();
		expect(live.textContent).toContain("Pump schedule");
		expect(live.textContent).not.toContain("(doc_Hq3vT8");
		cleanup();
		const formatted = render(
			<BotTranscript
				conversationId="cc_bot_code_link"
				botName="Caretaker Bot"
				entries={[]}
				loaded
				loading={false}
				streamingText={"See [Fix `parser` bug](agent:01"}
				active
				liveAgents={new Map()}
				onOpenAgent={vi.fn()}
			/>,
		);
		const formattedLive = formatted.container.querySelector("[data-bot-chat-streaming]")!;
		expect(formattedLive.textContent).toContain("Fix parser bug");
		expect(formattedLive.textContent).not.toContain("(agent:01");
	});

	it("draws live links in the Cloud transcript, opens known links, and keeps streaming links hidden and unclickable", async () => {
		docs.now.set(DOC_ID, docSummary(DOC_ID, "Pump replacement schedule"));
		const openAgent = vi.fn();
		const liveAgents = new Map([[AGENT_ID, { agent: makeAgent(), node: "workshop", state: "online" as const }]]);
		const view = render(
			<WithApi placesValue={places()}>
				<CloudConversationCanvas ctrl={makeController({ messages: [entry(1, answer)] })} liveAgents={liveAgents} onOpenAgent={openAgent} />
			</WithApi>,
		);
		expect(view.container.querySelector("[data-cloud-conversation-canvas]")?.getAttribute("data-face-ground")).toBe("page");
		const agentLink = view.container.querySelector(`[data-live-link="agent"][data-reference="${AGENT_ID}"]`)!;
		fireEvent.click(agentLink);
		expect(openAgent).toHaveBeenCalledWith(AGENT_ID);
		await waitFor(
			() => expect(view.container.querySelector(`[data-document-link="${DOC_ID}"][data-document-state="ready"]`)).toBeTruthy(),
			{ timeout: 3_000 },
		);
		expect(view.container.querySelectorAll("a").length).toBe(2);
		cleanup();
		const streaming = render(
			<WithApi placesValue={places()}>
				<CloudConversationCanvas
					ctrl={makeController({
						messages: [],
						streaming: {
							text: `See [Roof repair](agent:${AGENT_ID}) and [**Pump**](doc_Hq3vT8`,
							thinking: "",
							activeTools: [],
						},
					})}
					liveAgents={liveAgents}
					onOpenAgent={openAgent}
				/>
			</WithApi>,
		);
		const live = streaming.container.querySelector("[data-cloud-streaming]")!;
		expect(live.querySelector("a")).toBeNull();
		expect(live.querySelector("span.size-4")).toBeTruthy();
		expect(live.textContent).toContain("Pump");
		expect(live.textContent).not.toContain("(doc_Hq3vT8");
	});

	it("lets agentId and sessionId win over another Agent's rootSessionId in both orders", () => {
		const sharedOldSession = "session-shared-old";
		const changed = makeAgent({ agentId: AGENT_ID, sessionId: "session-new", rootSessionId: sharedOldSession });
		const owner = makeAgent({ agentId: OTHER_AGENT_ID, sessionId: sharedOldSession, rootSessionId: sharedOldSession });
		for (const list of [
			[changed, owner],
			[owner, changed],
		]) {
			const agents = liveAgentsFromNodes([makeNodeView("n1", list)]);
			expect(agents.get(sharedOldSession)?.agent.agentId).toBe(OTHER_AGENT_ID);
			expect(agents.get(AGENT_ID)?.agent.agentId).toBe(AGENT_ID);
			expect(agents.get("session-new")?.agent.agentId).toBe(AGENT_ID);
			expect(agents.get(OTHER_AGENT_ID)?.agent.agentId).toBe(OTHER_AGENT_ID);
			const select = vi.fn();
			expect(openLiveAgent(agents, select, sharedOldSession)).toBe(true);
			expect(select).toHaveBeenCalledWith("agent", { node: "n1", agentId: OTHER_AGENT_ID });
		}
	});

	it("opens a relay_list session id and root session id as the Agent's own id in both transcripts", () => {
		const relayItem = {
			id: RELAY_SESSION_ID,
			device: "n1",
			deviceName: "mac",
			host: "mac.local",
			cwd: "/work",
			project: "pika",
			state: "busy",
			connectedAt: "2027-01-06T10:00:00.000Z",
			stateSince: "2027-01-06T10:01:00.000Z",
			lastSeenAt: "2027-01-06T10:02:00.000Z",
			recorded: true,
		};
		const agent = makeAgent({ sessionId: relayItem.id, rootSessionId: "root-session-id" });
		const liveAgents = liveAgentsFromNodes([makeNodeView("n1", [agent])]);
		expect(liveAgents.get(AGENT_ID)?.agent.agentId).toBe(AGENT_ID);
		expect(liveAgents.get(relayItem.id)?.agent.agentId).toBe(AGENT_ID);
		expect(liveAgents.get("root-session-id")?.agent.agentId).toBe(AGENT_ID);
		const relayAnswer = `Ask [Roof repair](agent:${relayItem.id}) and [Root](agent:root-session-id).`;
		const openBot = vi.fn();
		const bot = render(
			<WithApi>
				<BotTranscript
					conversationId="cc_bot_relay"
					botName="Caretaker Bot"
					entries={[entry(1, relayAnswer)]}
					loaded
					loading={false}
					streamingText=""
					active={false}
					liveAgents={liveAgents}
					onOpenAgent={openBot}
				/>
			</WithApi>,
		);
		fireEvent.click(bot.container.querySelector(`[data-live-link="agent"][data-reference="${relayItem.id}"]`)!);
		expect(openBot).toHaveBeenCalledWith("n1", AGENT_ID);
		cleanup();
		const openCloud = vi.fn();
		const cloud = render(
			<WithApi>
				<CloudConversationCanvas
					ctrl={makeController({ messages: [entry(1, relayAnswer)] })}
					liveAgents={liveAgents}
					onOpenAgent={openCloud}
				/>
			</WithApi>,
		);
		fireEvent.click(cloud.container.querySelector(`[data-live-link="agent"][data-reference="root-session-id"]`)!);
		expect(openCloud).toHaveBeenCalledWith(AGENT_ID);
	});
});

describe("Cloud link navigation through the rail", () => {
	it("opens an Agent link after leaving and returning to Conversations by the rail", async () => {
		const answer = `Ask [Roof repair](agent:${AGENT_ID}).`;
		const item = { id: 1, type: "message", message: { role: "assistant", content: [{ type: "text", text: answer }] } };
		const page = await mountWorkspacePage({
			initialPath: "/workspace/cloud/cc_rail_links",
			moreRoutes: ["/workspace/cloud/:conversationId"],
			agents: [makeAgent()],
			fetchOverride: (url) => {
				if (url.includes("/api/health")) {
					return new Response(
						JSON.stringify({
							ok: true,
							version: "0.4.1",
							basePath: "/",
							features: ["nodes", "cloud_conversations"],
							cloudCapabilities: ["messages", "sse", "memory", "web"],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.includes("/cloud/models")) {
					return new Response(
						JSON.stringify({
							providers: [
								{
									providerId: "magpie",
									name: "Cloud Magpie",
									configured: true,
									models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 200_000 }],
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.includes("/cloud/conversations/cc_rail_links/messages")) {
					return new Response(JSON.stringify({ items: [item], hasMoreBefore: false, hasMoreAfter: false }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url.includes("/cloud/conversations/cc_rail_links")) {
					return new Response(JSON.stringify(makeConversation({ id: "cc_rail_links", name: "Rail links" })), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url.includes("/cloud/conversations")) {
					return new Response(
						JSON.stringify({ items: [makeConversation({ id: "cc_rail_links", name: "Rail links" })], nextCursor: null }),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				return undefined;
			},
		});
		await waitFor(() => expect(document.querySelector("[data-cloud-conversation-canvas]")).not.toBeNull(), { timeout: 5_000 });
		await waitFor(() => expect(document.querySelector(`[data-live-link="agent"][data-reference="${AGENT_ID}"]`)).not.toBeNull(), {
			timeout: 5_000,
		});
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-rail-domain='agents']")!);
		await waitFor(() => expect(document.querySelector("[data-rail-domain='agents']")?.getAttribute("aria-pressed")).toBe("true"));
		expect(document.querySelector("[data-cloud-conversation-canvas]")).toBeNull();
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-rail-domain='conversations']")!);
		await waitFor(() => expect(document.querySelector("[data-rail-domain='conversations']")?.getAttribute("aria-pressed")).toBe("true"));
		await waitFor(() => expect(document.querySelector(`[data-live-link="agent"][data-reference="${AGENT_ID}"]`)).not.toBeNull(), {
			timeout: 5_000,
		});
		fireEvent.click(document.querySelector(`[data-live-link="agent"][data-reference="${AGENT_ID}"]`)!);
		await waitFor(() => expect(document.querySelector("[data-rail-domain='agents']")?.getAttribute("aria-pressed")).toBe("true"));
		expect(document.querySelector("[data-cloud-conversation-canvas]")).toBeNull();
		page.view.unmount();
	});
});
