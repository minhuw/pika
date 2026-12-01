import { QueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppProviders, AppRoutes } from "../src/App";
import { PikaApi } from "../src/lib/api";
import type { DesktopNotificationPayload, DesktopState, PikaDesktopBridge } from "../src/lib/desktop";
import { cleanAgent, NodesClient } from "../src/nodes/client";
import { generateIdentity, LIMITS, toBase64Url, type AgentInfo, type ClientMessage, type NodeEvent, type PendingAgentUIRequest } from "../src/nodes/contract";
import { MemoryKeyStore } from "../src/nodes/identity";
import { NodesClientFactory } from "../src/nodes/runtime";
import type { WebSocketLike } from "../src/nodes/socket";
import { agentRawSection, InboxTracker, layoutInbox } from "../src/nodes/workspace/inbox";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { createFakeServer } from "./support/server";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

function makeAgent(partial: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: "ag-1",
		name: "Reviewer",
		cwd: "/repo/work",
		pid: 4242,
		model: "claude-sonnet-4",
		status: "running",
		createdAt: 1000,
		latestSeq: 0,
		pendingRequests: [],
		...partial,
	};
}

function makeFakeRpcNode(initialAgents: AgentInfo[] = []) {
	let agents = [...initialAgents];
	const sentMessages: ClientMessage[] = [];

	return {
		agents: () => agents,
		setAgents: (next: AgentInfo[]) => {
			agents = next;
		},
		sentMessages,
		async createPairedNode(): Promise<{ node: FakeNode; store: MemoryKeyStore }> {
			const node = await FakeNode.create("node-1");
			node.welcome = () => ({
				type: "welcome",
				node: node.id,
				name: "mac-studio",
				host: "mac-studio.lan",
				home: "/home/me",
				version: "0.2.0",
				protocolVersion: 1,
				capabilities: ["terminal", "files", "status", "fs", "git", "agent"],
				limits: { maxRecordBytes: 1 << 20, maxSnapshotBytes: 512 << 10, maxReadBytes: 512 << 10, maxUploadBytes: 256 << 20, maxUploadChunkBytes: 512 << 10 },
			});
			const store = new MemoryKeyStore();
			const identity = await generateIdentity();
			await store.saveIdentity(identity);
			node.allowed.add(identity.fingerprint);
			await store.pin({ node: node.id, fingerprint: node.identity.fingerprint, publicKey: toBase64Url(node.identity.spki), name: "mac-studio", pinnedAt: 1 });

			node.onMessage = (message, fake) => {
				sentMessages.push(message);
				if (message.type === "term.list") {
					void fake.send({ type: "reply", id: message.id, result: { terminals: [] } });
				} else if (message.type === "agent.list") {
					void fake.send({ type: "reply", id: message.id, result: { agents } });
				} else if (message.type === "agent.spawn") {
					const created = makeAgent({ agentId: "ag-new", name: message.name ?? "Spawned", cwd: message.cwd, status: "waiting_input" });
					agents = [...agents, created];
					void fake.send({ type: "reply", id: message.id, result: { agent: created } });
					void fake.send({ type: "event", event: { type: "agent.created", agent: created } } as unknown as NodeEvent);
				} else if (message.type === "agent.attach") {
					const found = agents.find((a) => a.agentId === message.agentId) ?? makeAgent({ agentId: message.agentId });
					if (message.afterSeq === undefined) {
						void fake.send({
							type: "agent.event",
							agentId: message.agentId,
							seq: 1,
							event: {
								type: "message_update",
								assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Replayed output" },
							},
						});
					}
					void fake.send({
						type: "reply",
						id: message.id,
						result: {
							agent: found,
							latestSeq: Math.max(1, found.latestSeq),
							truncated: message.afterSeq === undefined,
						},
					});
				} else if (message.type === "agent.detach") {
					void fake.send({ type: "reply", id: message.id, result: {} });
				} else if (message.type === "agent.command") {
					void fake.send({
						type: "reply",
						id: message.id,
						result: { response: { id: "cmd-1", type: "response", command: message.command.type, success: true } },
					});
				} else if (message.type === "agent.respond") {
					agents = agents.map((a) =>
						a.agentId === message.agentId
							? { ...a, status: "running", pendingRequests: a.pendingRequests.filter((r) => r.id !== message.requestId) }
							: a,
					);
					void fake.send({
						type: "reply",
						id: message.id,
						result: { agent: agents.find((a) => a.agentId === message.agentId)! },
					});
				} else if (message.type === "agent.stop") {
					const exited = makeAgent({ agentId: message.agentId, status: "exited", exited: { code: 0, signal: null } });
					agents = agents.map((a) => (a.agentId === message.agentId ? exited : a));
					void fake.send({ type: "reply", id: message.id, result: { agent: exited } });
				}
			};
			return { node, store };
		},
	};
}

/** Routes socket frames both ways to `FakeNode` (including encrypted channel frames). */
function connectFakeSocketServer(node: FakeNode): {
	create: () => WebSocketLike;
	dropAndReconnect: () => void;
} {
	let activeRoute: ReturnType<FakeNode["route"]> | undefined;

	const makeSocket = (): WebSocketLike => {
		const sock = {
			readyState: 0,
			onopen: null as ((event: Event) => void) | null,
			onmessage: null as ((event: MessageEvent) => void) | null,
			onclose: null as ((event: CloseEvent) => void) | null,
			onerror: null as ((event: Event) => void) | null,
			emit(frame: object) {
				const data = JSON.stringify(frame);
				queueMicrotask(() => sock.onmessage?.(new MessageEvent("message", { data })));
			},
			send(text: string) {
				const frame = JSON.parse(text) as { type: string; ref?: string; node?: string; channel?: string; body?: Parameters<FakeNode["deliver"]>[0]; code?: string };
				if (frame.type === "open") {
					const route = node.route(frame.ref);
					activeRoute = route;
					route.onFrame = (body) => sock.emit({ type: "frame", channel: route.channel, body });
					route.onClose = (code) => sock.emit({ type: "close", channel: route.channel, code });
					sock.emit({ type: "opened", ref: frame.ref, channel: route.channel, node: node.id });
				} else if (frame.type === "frame" && frame.body && activeRoute) {
					activeRoute.send(frame.body);
				} else if (frame.type === "close" && activeRoute) {
					activeRoute.close(frame.code ?? "normal");
				}
			},
			close() {
				sock.readyState = 3;
			},
		};
		queueMicrotask(() => {
			sock.readyState = 1;
			sock.onopen?.(new Event("open"));
			sock.emit({ type: "welcome", serverVersion: "0.9.0", limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 } });
			sock.emit({ type: "nodes", items: [{ id: node.id, name: "mac-studio", online: true }] });
		});
		return sock;
	};

	return {
		create: makeSocket,
		dropAndReconnect: () => {
			node.closeChannel("disconnected");
		},
	};
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	delete (window as { electronAPI?: PikaDesktopBridge }).electronAPI;
	localStorage.clear();
});

describe("Inbox section mapping for RPC agents", () => {
	it("maps waiting_approval -> needs, non-zero/signal exit -> failed, exit 0 -> quiet, running -> working, waiting_input -> quiet/done", () => {
		expect(agentRawSection(makeAgent({ status: "waiting_approval" }))).toBe("needs");
		expect(agentRawSection(makeAgent({ status: "exited", exited: { code: 1, signal: null } }))).toBe("failed");
		expect(agentRawSection(makeAgent({ status: "exited", exited: { code: null, signal: "SIGKILL" } }))).toBe("failed");
		expect(agentRawSection(makeAgent({ status: "exited", exited: { code: 0, signal: null } }))).toBe("quiet");
		expect(agentRawSection(makeAgent({ status: "running" }))).toBe("working");
		expect(agentRawSection(makeAgent({ status: "waiting_input" }), false)).toBe("quiet");
		expect(agentRawSection(makeAgent({ status: "waiting_input" }), true)).toBe("done");

		const tracker = new InboxTracker();
		const entries = [
			{ key: "n1\nagent:a", agent: makeAgent({ agentId: "a", status: "waiting_approval", createdAt: 10 }) },
			{ key: "n1\nagent:b", agent: makeAgent({ agentId: "b", status: "exited", exited: { code: 2, signal: null }, createdAt: 10 }) },
			{ key: "n1\nagent:c", agent: makeAgent({ agentId: "c", status: "running", createdAt: 30 }) },
		];
		const layout = layoutInbox(entries, tracker.observe(entries, 100).placements);
		expect(layout.needs).toEqual(["n1\nagent:a"]);
		expect(layout.failed).toEqual(["n1\nagent:b"]);
		expect(layout.working).toEqual(["n1\nagent:c"]);
	});
});

describe("NodesClient agent.* protocol & reconnect", () => {
	it("lists agents on ready, spawns/attaches with truncated replay, clears pendingRequests on extension_ui_resolved, and re-attaches with afterSeq on reconnect", async () => {
		const rpc = makeFakeRpcNode([makeAgent({ agentId: "ag-1", status: "waiting_input" })]);
		const { node, store } = await rpc.createPairedNode();
		const server = connectFakeSocketServer(node);

		const client = new NodesClient({
			socketUrl: "wss://example.com/api/v1/node/connect",
			store,
			label: "test-browser",
			socket: { create: () => server.create() },
		});
		await client.start();
		await settle();

		const view1 = client.getSnapshot().nodes[0]!;
		expect(view1.agentsListed).toBe(true);
		expect(view1.agents?.map((a) => a.agentId)).toEqual(["ag-1"]);

		// Attach gets replay & truncated notice.
		const attachRes = await client.attachAgent("node-1", "ag-1");
		expect(attachRes.truncated).toBe(true);
		const thread = client.getSnapshot().nodes[0]!.agentThreads?.get("ag-1");
		expect(thread?.truncated).toBe(true);
		expect(thread?.latestSeq).toBe(1);
		expect(thread?.events).toHaveLength(1);

		// Incoming extension_ui_request + agent.status -> adds to pendingRequests; extension_ui_resolved clears it immediately.
		const req: PendingAgentUIRequest = { id: "req-1", method: "confirm", title: "Approve write?", message: "Write file?", createdAt: 200 };
		await node.send({
			type: "agent.status",
			agent: makeAgent({ agentId: "ag-1", status: "waiting_approval", latestSeq: 2, pendingRequests: [req] }),
		});
		await node.send({ type: "agent.event", agentId: "ag-1", seq: 2, event: { type: "extension_ui_request", ...req } });
		await settle();
		expect(client.getSnapshot().nodes[0]!.agents?.[0]?.pendingRequests.map((r) => r.id)).toEqual(["req-1"]);

		await node.send({ type: "agent.event", agentId: "ag-1", seq: 3, event: { type: "extension_ui_resolved", requestId: "req-1" } });
		await settle();
		expect(client.getSnapshot().nodes[0]!.agents?.[0]?.pendingRequests).toEqual([]);
		expect(client.getSnapshot().nodes[0]!.agentThreads?.get("ag-1")?.latestSeq).toBe(3);

		// Spawn, command, respond, stop.
		const spawned = await client.spawnAgent("node-1", { cwd: "/repo/work", name: "Builder" });
		expect(spawned.agentId).toBe("ag-new");
		await client.commandAgent("node-1", "ag-1", { type: "prompt", message: "hello" });
		await client.stopAgent("node-1", "ag-new");

		// Reconnect automatically re-attaches attached agent threads using afterSeq.
		rpc.sentMessages.length = 0;
		server.dropAndReconnect();
		await new Promise((r) => setTimeout(r, 40));
		await settle();
		const reattach = rpc.sentMessages.find((r) => r.type === "agent.attach");
		expect(reattach).toMatchObject({ type: "agent.attach", agentId: "ag-1", afterSeq: 3 });

		client.dispose();
	});

	it("tracks latestSeq strictly from delivered agent.event frames on mid-replay drop/reconnect", async () => {
		const rpc = makeFakeRpcNode([makeAgent({ agentId: "ag-1", status: "running", latestSeq: 5 })]);
		const { node, store } = await rpc.createPairedNode();
		const server = connectFakeSocketServer(node);
		const attachCalls: Array<{ agentId: string; afterSeq?: number }> = [];
		let dropOnce = true;

		node.onMessage = (message, fake) => {
			if (message.type === "term.list") {
				void fake.send({ type: "reply", id: message.id, result: { terminals: [] } });
			} else if (message.type === "agent.list") {
				void fake.send({ type: "reply", id: message.id, result: { agents: rpc.agents() } });
			} else if (message.type === "agent.attach") {
				attachCalls.push({
					agentId: message.agentId,
					...(message.afterSeq !== undefined ? { afterSeq: message.afterSeq } : {}),
				});
				const since = message.afterSeq ?? 0;
				// Synchronous reply reports latestSeq: 5 before streamed agent.event frames arrive.
				void fake.send({
					type: "reply",
					id: message.id,
					result: {
						agent: rpc.agents()[0]!,
						latestSeq: 5,
						truncated: false,
					},
				});
				if (since === 0 && dropOnce) {
					dropOnce = false;
					setTimeout(() => {
						void fake.send({ type: "agent.event", agentId: "ag-1", seq: 1, event: { type: "message_update", delta: "e1 " } });
						void fake.send({ type: "agent.event", agentId: "ag-1", seq: 2, event: { type: "message_update", delta: "e2 " } });
						setTimeout(() => {
							server.dropAndReconnect();
						}, 5);
					}, 5);
				} else {
					setTimeout(() => {
						for (let seq = since + 1; seq <= 5; seq += 1) {
							void fake.send({
								type: "agent.event",
								agentId: "ag-1",
								seq,
								event: { type: "message_update", delta: `e${seq} ` },
							});
						}
					}, 5);
				}
			}
		};

		const client = new NodesClient({
			socketUrl: "wss://example.com/api/v1/node/connect",
			store,
			label: "test-browser",
			socket: { create: () => server.create() },
		});
		await client.start();
		await settle();

		await client.attachAgent("node-1", "ag-1");
		await waitFor(() => expect(attachCalls.length).toBeGreaterThanOrEqual(2), { timeout: 4000 });
		await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentThreads?.get("ag-1")?.events).toHaveLength(5), { timeout: 4000 });

		expect(attachCalls[0]).toEqual({ agentId: "ag-1" });
		expect(attachCalls[1]).toEqual({ agentId: "ag-1", afterSeq: 2 });
		expect(client.getSnapshot().nodes[0]!.agentThreads?.get("ag-1")?.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
		expect(client.getSnapshot().nodes[0]!.agentThreads?.get("ag-1")?.latestSeq).toBe(5);

		client.dispose();
	});

	it("handles malformed select pendingRequests missing options without crashing cleanAgent", () => {
		const malformed = makeAgent({
			agentId: "ag-bad",
			status: "waiting_approval",
			pendingRequests: [
				{ id: "rq-bad", method: "select", title: "Pick\x07", createdAt: 1 } as unknown as PendingAgentUIRequest,
			],
		});
		const cleaned = cleanAgent(malformed);
		expect(cleaned.pendingRequests).toEqual([{ id: "rq-bad", method: "select", title: "Pick", options: [], createdAt: 1 }]);
	});
});

describe("AgentThreadView streaming, composer, and blocking approvals", () => {
	it("renders stream events, truncated banner, IME-safe composer, image limit, and blocking approval cards with zero auto-approval", async () => {
		const onCommand = vi.fn(async () => {});
		const onRespond = vi.fn(async () => {});
		const onStop = vi.fn(async () => {});
		const agent = makeAgent({
			agentId: "ag-1",
			status: "waiting_approval",
			pendingRequests: [
				{ id: "rq-confirm", method: "confirm", title: "Run shell?", message: "rm -rf build", createdAt: 100 },
				{ id: "rq-select", method: "select", title: "Pick branch", options: ["main", "dev"], createdAt: 101 },
				{ id: "rq-input", method: "input", title: "Enter tag", placeholder: "v1.0.0", createdAt: 102 },
				{ id: "rq-editor", method: "editor", title: "Edit commit", prefill: "feat: initial", createdAt: 103 },
			],
		});

		render(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={{
					agentId: "ag-1",
					attached: true,
					truncated: true,
					latestSeq: 5,
					events: [
						{ seq: 1, event: { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Checking files" } } },
						{ seq: 2, event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello from pi" } } },
						{ seq: 3, event: { type: "tool_execution_start", toolCallId: "tc1", toolName: "bash", args: { command: "ls" } } },
						{ seq: 4, event: { type: "tool_execution_end", toolCallId: "tc1", toolName: "bash", result: { ok: true }, isError: false } },
						{ seq: 5, event: { type: "extension_error", error: "Minor extension warning" } },
					],
				}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={onRespond}
				onStop={onStop}
			/>,
		);

		expect(document.querySelector("[data-agent-truncated]")).not.toBeNull();
		expect(screen.getByText("Checking files")).toBeTruthy();
		expect(screen.getByText("Hello from pi")).toBeTruthy();
		expect(screen.getByText("bash")).toBeTruthy();
		expect(screen.getByText("Minor extension warning")).toBeTruthy();

		// Zero auto-approval: nothing called before user explicitly clicks.
		expect(onRespond).not.toHaveBeenCalled();

		// All 4 pending approval types work and submit explicit user decisions.
		const confirmCard = document.querySelector("[data-agent-approval='rq-confirm']")!;
		fireEvent.click(confirmCard.querySelector("button")!);
		await waitFor(() => expect(onRespond).toHaveBeenCalledWith("ag-1", "rq-confirm", { confirmed: true }));

		const selectCard = document.querySelector("[data-agent-approval='rq-select']")!;
		fireEvent.click([...selectCard.querySelectorAll("button")].find((b) => b.textContent === "dev")!);
		await waitFor(() => expect(onRespond).toHaveBeenCalledWith("ag-1", "rq-select", { value: "dev" }));

		const inputCard = document.querySelector("[data-agent-approval='rq-input']")!;
		fireEvent.change(inputCard.querySelector("input")!, { target: { value: "v2.0.0" } });
		fireEvent.submit(inputCard.querySelector("form")!);
		await waitFor(() => expect(onRespond).toHaveBeenCalledWith("ag-1", "rq-input", { value: "v2.0.0" }));

		const editorCard = document.querySelector("[data-agent-approval='rq-editor']")!;
		fireEvent.change(editorCard.querySelector("textarea")!, { target: { value: "feat: updated" } });
		fireEvent.click([...editorCard.querySelectorAll("button")].find((b) => b.textContent === "Submit")!);
		await waitFor(() => expect(onRespond).toHaveBeenCalledWith("ag-1", "rq-editor", { value: "feat: updated" }));

		// IME-safe composer: Enter during composition does NOT send; Steer submits steer command.
		const composer = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(composer, { target: { value: "Draft steer" } });
		fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
		expect(onCommand).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: "Steer" }));
		await waitFor(() => expect(onCommand).toHaveBeenCalledWith("ag-1", { type: "steer", message: "Draft steer" }));

		expect(LIMITS.maxAgentImages).toBe(16);
	});

	it("renders multi-turn prompts chronologically, deduplicates message_start/message_end user turns, retires optimistic prompts, and rolls back failed commands", async () => {
		let failNext = false;
		const onCommand = vi.fn(async () => {
			if (failNext) throw new Error("Command failed");
		});
		const agent = makeAgent({ agentId: "ag-1", status: "waiting_input" });

		const view = render(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={{ agentId: "ag-1", attached: true, truncated: false, latestSeq: 0, events: [] }}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		// Turn 1: send "First turn"
		const composer = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(composer, { target: { value: "First turn" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1));
		expect(screen.getAllByText("First turn")).toHaveLength(1);

		// Daemon echoes message_start + message_end for user, then assistant response.
		const turn1Events = [
			{ seq: 1, event: { type: "message_start", message: { role: "user", content: "First turn" } } },
			{ seq: 2, event: { type: "message_end", message: { role: "user", content: "First turn" } } },
			{ seq: 3, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Answer one" }] } } },
		];
		view.rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={{ agentId: "ag-1", attached: true, truncated: false, latestSeq: 3, events: turn1Events }}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		// Optimistic prompt retired and message_start/message_end deduplicated -> renders once.
		expect(screen.getAllByText("First turn")).toHaveLength(1);
		expect(screen.getByText("Answer one")).toBeTruthy();

		// Turn 2: send "Second turn" -> must appear AFTER "Answer one" chronologically.
		fireEvent.change(composer, { target: { value: "Second turn" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(2));

		const streamText = document.querySelector("[data-agent-stream]")!.textContent ?? "";
		expect(streamText.indexOf("First turn")).toBeLessThan(streamText.indexOf("Answer one"));
		expect(streamText.indexOf("Answer one")).toBeLessThan(streamText.indexOf("Second turn"));

		// Daemon echoes Turn 2 -> still renders once.
		view.rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={{
					agentId: "ag-1",
					attached: true,
					truncated: false,
					latestSeq: 5,
					events: [
						...turn1Events,
						{ seq: 4, event: { type: "message_start", message: { role: "user", content: "Second turn" } } },
						{ seq: 5, event: { type: "message_end", message: { role: "user", content: "Second turn" } } },
					],
				}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(screen.getAllByText("Second turn")).toHaveLength(1);

		// Failed command rolls back optimistic prompt and restores draft.
		failNext = true;
		fireEvent.change(composer, { target: { value: "Will fail" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(document.querySelector("[data-agent-command-error]")?.textContent).toBe("Command failed"));
		expect(composer.value).toBe("Will fail");
		expect(document.querySelector("[data-agent-stream]")?.textContent).not.toContain("Will fail");
	});

	it("retires queued identical optimistic prompts 1-to-1 as message_start events arrive", async () => {
		const onCommand = vi.fn(async () => {});
		const agent = makeAgent({ agentId: "ag-1", status: "running", latestSeq: 4 });
		const baseEvents = [{ seq: 4, event: { type: "message_update", delta: "Working…" } }];

		const view = render(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={{ agentId: "ag-1", attached: true, truncated: false, latestSeq: 4, events: baseEvents }}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const composer = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(composer, { target: { value: "continue" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1));

		fireEvent.change(composer, { target: { value: "continue" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(2));

		expect(screen.getAllByText("continue")).toHaveLength(2);

		// First queued prompt arrives as message_start at seq 5: 1 real event + 1 still-pending optimistic prompt = 2.
		const seq5Event = { seq: 5, event: { type: "message_start", message: { role: "user", content: "continue" } } };
		view.rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={{ ...agent, latestSeq: 5 }}
				connected
				thread={{ agentId: "ag-1", attached: true, truncated: false, latestSeq: 5, events: [...baseEvents, seq5Event] }}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(screen.getAllByText("continue")).toHaveLength(2);

		// Second queued prompt arrives at seq 6: both retired into real events -> still 2.
		const seq6Event = { seq: 6, event: { type: "message_start", message: { role: "user", content: "continue" } } };
		view.rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={{ ...agent, latestSeq: 6 }}
				connected
				thread={{ agentId: "ag-1", attached: true, truncated: false, latestSeq: 6, events: [...baseEvents, seq5Event, seq6Event] }}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(screen.getAllByText("continue")).toHaveLength(2);
	});

	it("handles StrictMode, rollback of a duplicate queued prompt, sequential identical turns, and agentId switches", async () => {
		let failNext = false;
		const onCommand = vi.fn(async () => {
			if (failNext) throw new Error("Queue rejected");
		});
		const agent1 = makeAgent({ agentId: "ag-1", status: "running", latestSeq: 4 });
		const agent2 = makeAgent({ agentId: "ag-2", status: "running", latestSeq: 0 });
		const baseEvents = [{ seq: 4, event: { type: "message_update", delta: "Working…" } }];

		const view = render(
			<StrictMode>
				<AgentThreadView
					node="n1"
					nodeName="mac-studio"
					home="/home/me"
					agent={agent1}
					connected
					thread={{ agentId: "ag-1", attached: true, truncated: false, latestSeq: 4, events: baseEvents }}
					onAttach={() => {}}
					onDetach={() => {}}
					onCommand={onCommand}
					onRespond={async () => {}}
					onStop={async () => {}}
				/>
			</StrictMode>,
		);

		const composer = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(composer, { target: { value: "continue" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1));

		// First prompt matches seq 5 in StrictMode.
		const seq5Event = { seq: 5, event: { type: "message_start", message: { role: "user", content: "continue" } } };
		view.rerender(
			<StrictMode>
				<AgentThreadView
					node="n1"
					nodeName="mac-studio"
					home="/home/me"
					agent={{ ...agent1, latestSeq: 5 }}
					connected
					thread={{ agentId: "ag-1", attached: true, truncated: false, latestSeq: 5, events: [...baseEvents, seq5Event] }}
					onAttach={() => {}}
					onDetach={() => {}}
					onCommand={onCommand}
					onRespond={async () => {}}
					onStop={async () => {}}
				/>
			</StrictMode>,
		);
		expect(screen.getAllByText("continue")).toHaveLength(1);

		// Sequential identical prompt in next turn does not collide with seq 5.
		fireEvent.change(composer, { target: { value: "continue" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(2));
		expect(screen.getAllByText("continue")).toHaveLength(2);

		// A third identical prompt that fails onCommand rolls back only itself while keeping seq 5 and the pending 2nd prompt.
		failNext = true;
		fireEvent.change(composer, { target: { value: "continue" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(document.querySelector("[data-agent-command-error]")?.textContent).toBe("Queue rejected"));
		expect(document.querySelectorAll("[data-agent-user-prompt]")).toHaveLength(2);
		expect(composer.value).toBe("continue");

		// Switching agentId clears remaining optimistic prompts, draft, and commandError.
		view.rerender(
			<StrictMode>
				<AgentThreadView
					node="n1"
					nodeName="mac-studio"
					home="/home/me"
					agent={agent2}
					connected
					thread={{ agentId: "ag-2", attached: true, truncated: false, latestSeq: 0, events: [] }}
					onAttach={() => {}}
					onDetach={() => {}}
					onCommand={onCommand}
					onRespond={async () => {}}
					onStop={async () => {}}
				/>
			</StrictMode>,
		);
		expect(screen.queryAllByText("continue")).toHaveLength(0);
		expect(document.querySelector("[data-agent-command-error]")).toBeNull();
		expect(document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!.value).toBe("");
	});

	it("updates ApprovalCard editor prefill when pinned extension_ui_request replaces truncated summary without clobbering user edits", async () => {
		const summaryReq: PendingAgentUIRequest = { id: "rq-ed", method: "editor", title: "Edit", prefill: "TRUNCATED...", createdAt: 1 };
		const agent = makeAgent({ agentId: "ag-1", status: "waiting_approval", pendingRequests: [summaryReq] });

		const view = render(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={{ agentId: "ag-1", attached: true, truncated: false, latestSeq: 0, events: [] }}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const editor = document.querySelector<HTMLTextAreaElement>("[data-approval-editor]")!;
		expect(editor.value).toBe("TRUNCATED...");

		// Full pinned event arrives -> upgrades prefill cleanly.
		view.rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={{
					agentId: "ag-1",
					attached: true,
					truncated: false,
					latestSeq: 1,
					events: [{ seq: 1, event: { type: "extension_ui_request", id: "rq-ed", method: "editor", title: "Edit", prefill: "FULL_PINNED_PREFILL" } }],
				}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(editor.value).toBe("FULL_PINNED_PREFILL");

		// Once user edits the textarea, further prefill updates do not clobber user input.
		fireEvent.change(editor, { target: { value: "User custom edit" } });
		view.rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={{
					agentId: "ag-1",
					attached: true,
					truncated: false,
					latestSeq: 2,
					events: [{ seq: 2, event: { type: "extension_ui_request", id: "rq-ed", method: "editor", title: "Edit", prefill: "OTHER_PREFILL" } }],
				}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(editor.value).toBe("User custom edit");
	});

	it("anchors optimistic prompt afterSeq to agent.latestSeq before initial attach replay completes", async () => {
		const onCommand = vi.fn(async () => {});
		const agent = makeAgent({ agentId: "ag-1", status: "running", latestSeq: 4 });

		const view = render(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={undefined}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const composer = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(composer, { target: { value: "continue" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1));
		expect(document.querySelectorAll("[data-agent-user-prompt]")).toHaveLength(1);

		// Initial attach replay delivers historical user prompt (seq 2) and reply (seq 4).
		// The newly sent prompt must NOT match historical seq 2; both must remain visible.
		const replayEvents = [
			{ seq: 2, event: { type: "message_start", message: { role: "user", content: "continue" } } },
			{ seq: 4, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Old reply" }] } } },
		];
		view.rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={agent}
				connected
				thread={{ agentId: "ag-1", attached: true, truncated: false, latestSeq: 4, events: replayEvents }}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		expect(document.querySelectorAll("[data-agent-user-prompt]")).toHaveLength(2);
		const streamText = document.querySelector("[data-agent-stream]")!.textContent ?? "";
		expect(streamText.indexOf("Old reply")).toBeGreaterThan(-1);
		expect(streamText.lastIndexOf("continue")).toBeGreaterThan(streamText.indexOf("Old reply"));

		// Once seq 5 arrives for the new command, the optimistic prompt retires cleanly (still 2 user bubbles).
		view.rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac-studio"
				home="/home/me"
				agent={{ ...agent, latestSeq: 5 }}
				connected
				thread={{
					agentId: "ag-1",
					attached: true,
					truncated: false,
					latestSeq: 5,
					events: [...replayEvents, { seq: 5, event: { type: "message_start", message: { role: "user", content: "continue" } } }],
				}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		expect(document.querySelectorAll("[data-agent-user-prompt]")).toHaveLength(2);
	});
});

describe("WorkspacePage RPC spawn gating, dock badge count, and desktop notifications", () => {
	it("gates New Agent (RPC) on 'agent' capability, opens spawn dialog, sets Electron dock badge, and fires/clears desktop notifications", async () => {
		const rpc = makeFakeRpcNode([
			makeAgent({ agentId: "ag-need", name: "Needs Approval", status: "running", pendingRequests: [] }),
			makeAgent({ agentId: "ag-fail", name: "Crashed", status: "exited", exited: { code: 1, signal: null } }),
		]);
		const { node, store } = await rpc.createPairedNode();
		const socketServer = connectFakeSocketServer(node);

		const badgeSpy = vi.fn();
		const notifySpy = vi.fn((_p: DesktopNotificationPayload) => {});
		const closeNotifSpy = vi.fn();
		const pairedConfig = { origin: "https://pika.example.com", basePath: "/", paired: true };
		const bridge: PikaDesktopBridge = {
			platform: "darwin",
			getConfig: async () => pairedConfig,
			setServerUrl: async (url) => ({ ok: true, config: { ...pairedConfig, origin: url } }),
			startPairing: async () => ({ ok: true, config: pairedConfig }),
			cancelPairing: async () => {},
			signOut: async () => ({ ...pairedConfig, paired: false }),
			openExternal: async () => {},
			createWebSocket: () => socketServer.create(),
			setBadgeCount: badgeSpy,
			notify: notifySpy,
			closeNotification: closeNotifSpy,
			onConfigChange: () => () => {},
			onNavigate: () => () => {},
			onToggleWorkspace: () => () => {},
		};
		window.electronAPI = bridge;

		const apiServer = createFakeServer({ features: ["nodes"] });
		const api = new PikaApi("/", apiServer.fetch, false, "https://pika.example.com", true);
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const desktop: DesktopState = {
			bridge,
			config: pairedConfig,
			loading: false,
			setConfig: () => {},
			markUnpaired: () => {},
		};

		function FactoryHarness() {
			const [client] = useState(() => () =>
				new NodesClient({
					socketUrl: "wss://pika.example.com/api/v1/node/connect",
					store,
					label: "test",
					socket: { create: () => socketServer.create() },
				}),
			);
			return (
				<AppProviders api={api} queryClient={qc} desktop={desktop}>
					<NodesClientFactory.Provider value={client}>
						<MemoryRouter initialEntries={["/workspace/node-1"]}>
							<AppRoutes />
						</MemoryRouter>
					</NodesClientFactory.Provider>
				</AppProviders>
			);
		}

		render(<FactoryHarness />);

		const spawnBtn = await screen.findByRole("button", { name: "New Agent (RPC)" }, { timeout: 4000 });
		expect(spawnBtn).toBeTruthy();

		// Initial failed agent gives dock badge count 1.
		await waitFor(() => expect(badgeSpy).toHaveBeenCalledWith(1));

		// Spawn an RPC agent via dialog so the newly spawned agent (`ag-new`) is on screen.
		fireEvent.click(spawnBtn);
		const dialog = await screen.findByRole("dialog", { name: /New Agent \(RPC\)/ });
		fireEvent.change(dialog.querySelector("[data-spawn-name]")!, { target: { value: "My RPC" } });
		fireEvent.click(dialog.querySelector("button[type='submit']")!);
		await waitFor(() => expect(rpc.sentMessages.some((r) => r.type === "agent.spawn")).toBe(true));

		// Now `ag-need` transitions from running -> waiting_approval while `ag-new` is focused.
		const updatedNeed = makeAgent({
			agentId: "ag-need",
			name: "Needs Approval",
			status: "waiting_approval",
			pendingRequests: [{ id: "r1", method: "confirm", title: "Run?", message: "Allow?", createdAt: 100 }],
		});
		rpc.setAgents(rpc.agents().map((a) => (a.agentId === "ag-need" ? updatedNeed : a)));
		await node.send({ type: "agent.status", agent: updatedNeed });
		await settle();

		// Dock badge = needs (1) + failed (1) = 2, and desktop notification fires for background `ag-need`.
		await waitFor(() => expect(badgeSpy).toHaveBeenCalledWith(2));
		await waitFor(() =>
			expect(notifySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					id: "agent:node-1:ag-need",
					route: "/workspace/node-1/agent:ag-need",
				}),
			),
		);

		// Clicking Needs Approval clears its desktop notification when viewed and reveals approval card.
		const row = document.querySelector<HTMLButtonElement>(`[data-sidebar-row="${CSS.escape("node-1\nagent:ag-need")}"]`)!;
		fireEvent.click(row);
		await waitFor(() => expect(closeNotifSpy).toHaveBeenCalledWith("agent:node-1:ag-need"));
		await waitFor(() => expect(document.querySelector("[data-agent-approval='r1']")).not.toBeNull());
	});

	it("sends exactly one agent.attach RPC on agent tab open and isolates composer state across agent tab switches", async () => {
		const rpc = makeFakeRpcNode([
			makeAgent({ agentId: "ag-1", name: "Alpha", status: "waiting_input" }),
			makeAgent({ agentId: "ag-2", name: "Beta", status: "waiting_input" }),
		]);
		const { node, store } = await rpc.createPairedNode();
		const socketServer = connectFakeSocketServer(node);

		const apiServer = createFakeServer({ features: ["nodes"] });
		const api = new PikaApi("/", apiServer.fetch);
		const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		function Harness() {
			const [factory] = useState(() => () =>
				new NodesClient({
					socketUrl: "wss://example.com/api/v1/node/connect",
					store,
					label: "test",
					socket: { create: () => socketServer.create() },
				}),
			);
			return (
				<AppProviders api={api} queryClient={qc}>
					<NodesClientFactory.Provider value={factory}>
						<MemoryRouter initialEntries={["/workspace/node-1/agent:ag-1"]}>
							<AppRoutes />
						</MemoryRouter>
					</NodesClientFactory.Provider>
				</AppProviders>
			);
		}

		render(<Harness />);

		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-1']")).not.toBeNull(), { timeout: 4000 });
		await settle();

		const ag1Attaches = rpc.sentMessages.filter((m) => m.type === "agent.attach" && m.agentId === "ag-1");
		expect(ag1Attaches).toHaveLength(1);

		// Type draft in ag-1 composer, then switch to ag-2 tab -> draft must NOT leak to ag-2.
		const composer1 = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(composer1, { target: { value: "Draft for Alpha" } });

		const ag2Tab = document.querySelector<HTMLButtonElement>(`[data-tab-id="${CSS.escape("agent:ag-2")}"] [role="tab"]`)!;
		fireEvent.click(ag2Tab);

		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-2']")).not.toBeNull());
		const composer2 = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		expect(composer2.value).toBe("");
		await waitFor(() => expect(rpc.sentMessages.filter((m) => m.type === "agent.attach" && m.agentId === "ag-2")).toHaveLength(1));
	});
});
