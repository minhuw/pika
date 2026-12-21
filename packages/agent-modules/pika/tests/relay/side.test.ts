import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type AgentHostConfig, createAgentHostContext } from "../../../host-context.ts";
import { loadRelaySettings } from "../../config.ts";
import type { RelayConnection } from "../../relay/connection.ts";
import { createMessaging } from "../../relay/messaging.ts";
import { MESSAGE_TYPE, type MessageFrame, type SentFrame, timing } from "../../relay/protocol.ts";
import { parseSide, SIDE_TYPE, Transcript } from "../../relay/side.ts";
import { BoundedSet, createRelayState, NOTIFIED_KEPT, SEEN_KEPT } from "../../relay/state.ts";
import relayExtension from "../../relay/index.ts";
import { busyTurn, FOLLOW_UP, gate, PEER, relaySuite, sentOf, sleep, STEER, textOf, texts, waitFor, waitOnline, waitReply, type Harness, type ReplySpec } from "./support/runtime.ts";

let requests: { messages: Message[]; options: Record<string, unknown> | undefined }[];
const s = relaySuite({ beforeEach: (e) => { requests = []; e.relay.recorded.add("sender-session"); e.relay.recorded.add("peer"); } });
const settings = (relay: Record<string, unknown>) => s.workspace.enable({ serverUrl: s.relay.url, relay: s.relay.createBridge(), config: { relay } });
const rec = (ctx: { messages: Message[] }, options?: Record<string, unknown>) => { requests.push({ messages: structuredClone(ctx.messages), options }); };
const reply = (msg: AssistantMessage | string): FauxResponseFactory => (ctx, opts) => (rec(ctx, opts as Record<string, unknown> | undefined), typeof msg === "string" ? fauxAssistantMessage(msg) : msg);
const held = (msg: AssistantMessage | string) => gate(msg, rec);
const noted = (h: Harness) => () => sentOf(h, SIDE_TYPE).length > 0;
const sideRequests = () => requests.filter((r) => JSON.stringify(r.messages.at(-1)).includes("[relay side request]"));
const routedFor = (replyTo: string) => s.relay.routed.find((r) => r.replyTo === replyTo);
const waitRouted = (replyTo: string) => waitFor(() => routedFor(replyTo) !== undefined, 5_000, "routed");
const regTool = (name: string, fn: () => Promise<string>): ExtensionFactory => (pi: ExtensionAPI) => pi.registerTool({ name, label: name, description: name, parameters: Type.Object({}), async execute() { return { content: [{ type: "text", text: await fn() }], details: undefined }; } });

async function startBusy(rest: ReplySpec[], opts: { seconds?: number; first?: string; prompt?: string; extensions?: ExtensionFactory[] } = {}) {
	await settings({ sideAnswerSeconds: opts.seconds ?? 0.05 });
	const h = await s.online(opts.extensions ? { extensions: opts.extensions } : undefined);
	return { h, ...(await busyTurn(h, opts.first ?? "first answer", rest, opts.prompt ?? "work on something", rec)) };
}
async function pushIntercepted(h: Harness, text: string) {
	let started!: () => void; let release = () => {}; let msgId = "";
	const begun = new Promise<void>((r) => { started = r; });
	s.relay.onSend = (f) => f.replyTo !== msgId ? undefined : (started(), release = () => s.relay.send(h.id, { type: "sent", clientId: f.clientId, status: "delivered", id: s.relay.nextId(), to: { sessionId: "peer" } }), "none");
	msgId = s.relay.push(h.id, { from: PEER, text });
	await begun;
	return () => release();
}

it("answers a message a busy turn leaves unread from the turn's last request, and steers the answer into the turn", async () => {
	const { h, finish } = await startBusy([reply("The build went green at 10:02."), reply("after the note"), reply("after the message")]);
	const message = s.relay.push(h.id, { text: "Is the build green?" });
	await waitFor(noted(h), 5_000, "side answer");
	const [main, side] = requests;
	const [question, routed] = [textOf(side!.messages.at(-1)), routedFor(message)!];
	expect([side!.options, side!.options?.toolChoice, main!.options?.toolChoice, side!.messages.length, side!.messages.slice(0, main!.messages.length), routed, routed.text, routed.text.endsWith("\n\nThe build went green at 10:02.")]).toEqual([
		expect.objectContaining({ sessionId: h.id, disableContinuation: true }), undefined, undefined, main!.messages.length + 1, main!.messages,
		expect.objectContaining({ to: "sender-session", hops: 2 }), expect.stringMatching(/^\[side answer\] This session's current turn is still running, /), true,
	]);
	for (const part of ["[relay side request] Your current turn is still working.", `Message ${message} from pi session sender-session ("Sender") on desktop, project elsewhere, received`, "Is the build green?"]) expect(question).toContain(part);
	await finish("after the message");
	const noteReq = JSON.stringify(requests.at(-2)!.messages);
	for (const part of [`[relay] While this turn ran, a side request answered message ${message} from pi session sender-session (\\"Sender\\") on desktop for you`, "Is the build green?", "The build went green at 10:02."]) expect(noteReq).toContain(part);
	expect([h.sent.map((x) => [x.message.customType, x.options]), noteReq.includes(`[relay] Message ${message}`), JSON.stringify(requests.at(-1)!.messages)]).toEqual([[[MESSAGE_TYPE, FOLLOW_UP], [SIDE_TYPE, STEER]], false, expect.stringContaining(`[relay] Message ${message}`)]);
});

it("gives a running tool call a placeholder result, and sends a busy notice when the side request defers", async () => {
	await settings({ sideAnswerSeconds: 0.05 });
	let release!: () => void; let started!: () => void;
	const [released, running] = [new Promise<void>((r) => { release = r; }), new Promise<void>((r) => { started = r; })];
	const h = await s.online({ extensions: [regTool("slow", async () => (started(), await released, "slow done"))] });
	const prompt = h.ask("run the slow tool", reply(fauxAssistantMessage([fauxToolCall("slow", {}, { id: "call-slow" })], { stopReason: "toolUse" })), reply("DEFER: the answer needs the result of the slow tool"), reply("finished"), reply("read the message"));
	await running;
	const message = s.relay.push(h.id, { text: "What did the slow tool find?" });
	await waitRouted(message);
	const side = sideRequests()[0]!.messages;
	expect([side.at(-3), side.at(-2), textOf(side.at(-2)), routedFor(message)!.text]).toEqual([
		expect.objectContaining({ role: "assistant", content: [expect.objectContaining({ type: "toolCall", id: "call-slow" })] }),
		expect.objectContaining({ role: "toolResult", toolCallId: "call-slow", toolName: "slow", isError: false }),
		expect.stringMatching(/^This tool call is still running \(for \d+s\); its result is not available yet\.$/),
		expect.stringMatching(new RegExp(`^\\[busy notice\\] This session has not read your message ${message} yet: its current turn has run for \\d+s, and it has been running slow for \\d+s\\. It reads your message when that turn ends\\. It could not answer from its conversation so far: the answer needs the result of the slow tool$`)),
	]);
	release();
	await prompt;
	await waitReply(h, "read the message");
	expect(h.sent.map((x) => x.message.customType)).toEqual([MESSAGE_TYPE]);
});

it("never runs a tool call the side request returns, and sends a busy notice for it", async () => {
	let calls = 0;
	const { h, finish } = await startBusy([reply(fauxAssistantMessage([fauxToolCall("probe", {})], { stopReason: "toolUse" })), reply("after the message")], { extensions: [regTool("probe", async () => (calls++, "probed"))] });
	const message = s.relay.push(h.id, { from: PEER, text: "probe it" });
	await waitRouted(message);
	await finish("after the message");
	expect([routedFor(message)!.text, calls]).toEqual([expect.stringMatching(/^\[busy notice\] .* It could not answer from its conversation so far: the answer needs tool calls$/), 0]);
});

it("sends nothing for NO_REPLY, and never side-answers a side answer, a busy notice, or the web UI", async () => {
	const { h, finish } = await startBusy([reply("NO_REPLY"), reply("after the messages")]);
	for (const m of [{ from: PEER, text: "[side answer] The build is green." }, { from: PEER, text: "[busy notice] This session has not read your message yet." }, { from: { kind: "web" }, text: "from your user" }]) s.relay.push(h.id, m);
	const thanks = s.relay.push(h.id, { from: PEER, text: "thanks, nothing else" });
	await waitFor(() => sideRequests().length === 1, 5_000, "side request");
	await sleep(200);
	expect([sideRequests().length, JSON.stringify(sideRequests()[0]!.messages.at(-1)), s.relay.frames(h.id, "send")]).toEqual([1, expect.stringContaining(`Message ${thanks}`), []]);
	await finish("after the messages");
});

it("drops a side answer once the turn read the message, and needs none for a message read in time", async () => {
	const side = held("too late");
	const { h, finish } = await startBusy([side.step, reply("read it")], { seconds: 0.3 });
	const message = s.relay.push(h.id, { from: PEER, text: "status?" });
	await side.started;
	await finish("read it");
	side.release();
	await sleep(200);
	expect(s.relay.frames(h.id, "send")).toEqual([]);
	const next = await busyTurn(h, "short", [reply("read the second")], "short work", rec);
	s.relay.push(h.id, { from: PEER, text: "another question" });
	await next.finish("read the second");
	await sleep(400);
	expect([sideRequests().length, JSON.stringify(sideRequests()[0]!.messages.at(-1)), s.relay.frames(h.id, "send")]).toEqual([1, expect.stringContaining(`Message ${message}`), []]);
});

it("answers in the room, mentioning the sender", async () => {
	const { h, finish } = await startBusy([reply("Deploy is at step 3 of 5."), reply("after the note"), reply("after the room")]);
	s.relay.addRoom("ops", [h.id, "peer"]);
	const message = s.relay.push(h.id, { room: "ops", from: PEER, text: "@me where is the deploy?" });
	await waitFor(noted(h), 5_000, "side answer");
	await finish("after the room");
	expect([s.relay.frames(h.id, "send")[0], JSON.stringify(requests.at(-1)!.messages)]).toEqual([
		expect.objectContaining({ room: "ops", mentions: ["peer"], replyTo: message, hops: 2 }),
		expect.stringContaining(`side request answered message ${message} from room #ops`),
	]);
});

it("follows relay.sideAnswers in host config, which /relay side on|off overrides for the session", async () => {
	await settings({ sideAnswers: false, sideAnswerSeconds: 0.05 });
	const h = await s.noted();
	expect((await h.note("/relay side")).message).toBe("Side answers are off.");
	const first = await busyTurn(h, "first answer", [reply("after the first")], "work on something", rec);
	s.relay.push(h.id, { from: PEER, text: "first question" });
	await sleep(300);
	await first.finish("after the first");
	expect([sideRequests(), (await h.note("/relay side on")).message]).toEqual([[], "Side answers are on: while this session is busy, another session's message that stays unread for 0.05 s is answered beside the turn. This holds for this session; relay.sideAnswers in host config sets the default."]);
	const second = await busyTurn(h, "second answer", [reply("Second answer."), reply("after the note"), reply("after the second")], "more work", rec);
	const message = s.relay.push(h.id, { from: PEER, text: "second question" });
	await waitFor(noted(h), 5_000, "side answer");
	await second.finish("after the second");
	expect(routedFor(message)?.text).toMatch(/^\[side answer\] /);
});

it("sends a busy notice when the side request fails or times out", async () => {
	timing.sideTimeoutMs = 100;
	const side = held("never used");
	const { h, finish } = await startBusy([side.step, reply("after the message")]);
	const message = s.relay.push(h.id, { from: PEER, text: "status?" });
	await waitRouted(message);
	side.release();
	await finish("after the message");
	expect(routedFor(message)!.text).toMatch(/^\[busy notice\] .* It reads your message when that turn ends\.$/);
});

it("drops post-send side-answer state and note when the turn settles while send() is in flight", async () => {
	const busy2 = held("second turn answer");
	const { h, release, prompt } = await startBusy([reply("First turn side answer."), reply("after the first message"), busy2.step, reply("Second turn side answer."), reply("after the second note"), reply("after the second message")], { first: "first turn answer", prompt: "first work" });
	let settled = false;
	const unsub = h.session.subscribe((e) => { if (e.type === "agent_settled") settled = true; });
	try {
		const releaseSend = await pushIntercepted(h, "first question");
		release();
		await prompt;
		await waitFor(() => settled && texts(h.session, "assistant").includes("after the first message"), 5_000, "settled");
		releaseSend();
		await sleep(150);
		expect(sentOf(h, SIDE_TYPE)).toEqual([]);
		const prompt2 = h.ask("second work");
		await busy2.started;
		const message2 = s.relay.push(h.id, { from: PEER, text: "second question" });
		await waitFor(noted(h), 5_000, "second side answer");
		const secondPrompt = textOf(sideRequests().at(-1)!.messages.at(-1));
		expect([secondPrompt.includes(`Message ${message2}`), secondPrompt.includes("First turn side answer."), secondPrompt.includes("side requests already answered")]).toEqual([true, false, false]);
		busy2.release();
		await prompt2;
		await waitReply(h, "after the second message");
	} finally { unsub(); }
});

it("does not post a stale side note when the session switches while send() is in flight", async () => {
	const { h, release, prompt } = await startBusy([reply("Side answer before switch.")], { prompt: "work before switch" });
	await pushIntercepted(h, "question before switch");
	const switched = h.runtime.newSession();
	release();
	await Promise.all([prompt, switched]);
	await waitOnline(s.relay, h.id);
	await sleep(150);
	expect(sentOf(h, SIDE_TYPE)).toEqual([]);
});

describe("answerSide post-send guards", () => {
	async function startInFlight() {
		settings({ sideAnswerSeconds: 0.01 });
		const state = createRelayState(s.host); const sent: { customType: string }[] = [];
		const pi = { getThinkingLevel: () => "off", sendMessage: (m: { customType: string }) => sent.push(m), appendEntry: () => undefined } as unknown as ExtensionAPI;
		const makeCtx = (id: string) => ({ mode: "tui", cwd: s.workspace.cwd, isIdle: () => false, model: { provider: "test", id: "model" }, sessionManager: { getSessionId: () => id, getCwd: () => s.workspace.cwd }, modelRegistry: { streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Side answer text." }] }) }) } }) as unknown as ExtensionContext;
		let resolveReq!: (f: SentFrame) => void; let started!: () => void;
		const begun = new Promise<void>((r) => { started = r; });
		const connection = { state: { kind: "online", welcome: { device: "laptop", limits: {} } }, send: () => true, request: () => (started(), new Promise<SentFrame>((r) => { resolveReq = r; })) } as unknown as RelayConnection;
		Object.assign(state, { ctx: makeCtx("sess-1"), sessionId: "sess-1", started: true, decided: true, connection });
		state.transcript.onRequest([{ role: "user", content: "working", timestamp: Date.now() }]);
		const frame: MessageFrame = { type: "message", id: "msg-in-flight", from: PEER, text: "Status?", urgent: false, hops: 1, sentAt: new Date().toISOString() };
		createMessaging(pi, state, { refreshRooms: () => undefined, evaluate: () => undefined }).receive(frame);
		await begun;
		return { state, makeCtx, finishSend: async () => { resolveReq({ type: "sent", clientId: "c1", status: "delivered", id: "reply-1", to: { sessionId: "peer" } }); await sleep(30); }, sideMessages: () => sent.filter((x) => x.customType === SIDE_TYPE), msgId: frame.id };
	}
	type Ctx = Awaited<ReturnType<typeof startInFlight>>;
	it.each<[string, (x: Ctx) => void, boolean]>([
		["the session shut down (!started)", (x) => { x.state.started = false; }, true],
		["the session started leaving", (x) => { x.state.leaving = true; }, true],
		["the session context switched", (x) => { x.state.ctx = x.makeCtx("sess-2"); }, true],
		["turn-settlement state changed", (x) => { x.state.sideGeneration++; x.state.unread.clear(); x.state.sideAnswers.length = 0; }, false],
	])("skips post-send mutations when %s while send() was in flight", async (_label, mutate, checkTold) => {
		const ctx = await startInFlight();
		mutate(ctx);
		await ctx.finishSend();
		expect([ctx.state.sideAnswers, ctx.sideMessages()]).toEqual([[], []]);
		if (checkTold) expect(ctx.state.unread.get(ctx.msgId)?.told).toBe(false);
	});
	it("records side answer and posts side note when lifecycle and turn state remain valid after send()", async () => {
		const { state, finishSend, sideMessages, msgId } = await startInFlight();
		await finishSend();
		expect([state.sideAnswers, state.unread.get(msgId)?.told, sideMessages().length]).toEqual([[expect.objectContaining({ id: msgId, text: "Side answer text." })], true, 1]);
	});
});

it.each([["NO_REPLY", { kind: "none" }], ["  NO_REPLY\n", { kind: "none" }], ["DEFER: needs the user", { kind: "defer", reason: "needs the user" }], ["DEFER", { kind: "defer", reason: "" }], ["", { kind: "defer", reason: "" }], ["The build is green.", { kind: "answer", text: "The build is green." }]])("parseSide(%j)", (text, outcome) => { expect(parseSide(text)).toEqual(outcome); });

it("loadRelaySettings defaults to side answers after 60 s, and reads valid values from AgentHostContext", () => {
	expect(loadRelaySettings(undefined)).toEqual({ sideAnswers: true, sideAnswerSeconds: 60 });
	for (const [val, expected] of [
		[{}, { sideAnswers: true, sideAnswerSeconds: 60 }],
		[{ relay: { sideAnswers: false, sideAnswerSeconds: 0.5 } }, { sideAnswers: false, sideAnswerSeconds: 0.5 }],
		[{ relay: { sideAnswers: "no", sideAnswerSeconds: 0 } }, { sideAnswers: true, sideAnswerSeconds: 60 }],
	] as const) {
		const host = createAgentHostContext({ config: val as unknown as AgentHostConfig });
		expect(loadRelaySettings(host)).toEqual(expected);
	}
	const bigHost = createAgentHostContext({ config: { relay: { sideAnswerSeconds: 1e12 } } });
	expect(loadRelaySettings(bigHost).sideAnswerSeconds * 1000).toBeLessThanOrEqual(2 ** 31 - 1);
});

describe("relay memory bounds (BoundedSet & transcript cleanup)", () => {
	it("bounds seen and notified Sets with FIFO/recency eviction", () => {
		const bounded = new BoundedSet<string>(3);
		bounded.add("a").add("b").add("c");
		expect([...bounded]).toEqual(["a", "b", "c"]);
		// Re-adding "a" refreshes its recency so "b" is evicted next.
		bounded.add("a").add("d");
		expect([...bounded]).toEqual(["c", "a", "d"]);

		const state = createRelayState(createAgentHostContext());
		for (let i = 0; i < SEEN_KEPT + 25; i++) state.seen.add(`seen-${i}`);
		expect(state.seen.size).toBe(SEEN_KEPT);
		expect(state.seen.has("seen-0")).toBe(false);
		expect(state.seen.has(`seen-${SEEN_KEPT + 24}`)).toBe(true);

		for (let i = 0; i < NOTIFIED_KEPT + 25; i++) state.notified.add(`notif-${i}`);
		expect(state.notified.size).toBe(NOTIFIED_KEPT);
		expect(state.notified.has("notif-0")).toBe(false);
		expect(state.notified.has(`notif-${NOTIFIED_KEPT + 24}`)).toBe(true);
	});

	it("clears transcript on agent_settled and session_compact and clears seen/notified on session reset", () => {
		const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
		const pi = {
			on: (event: string, fn: (event: unknown, ctx?: unknown) => unknown) => {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
			registerTool: () => undefined,
			registerCommand: () => undefined,
			getSessionName: () => undefined,
			getThinkingLevel: () => "off",
			sendMessage: () => undefined,
			appendEntry: () => undefined,
		} as unknown as ExtensionAPI;

		const clearTranscriptSpy = vi.spyOn(Transcript.prototype, "clear");
		const clearSetSpy = vi.spyOn(BoundedSet.prototype, "clear");
		try {
			const host = createAgentHostContext();
			relayExtension(pi, host);
			const emit = (event: string, payload: unknown = {}, ctx?: unknown) => {
				for (const fn of handlers.get(event) ?? []) fn(payload, ctx);
			};

			const messages = [{ role: "user", content: "heavy payload", timestamp: Date.now() }];
			emit("context_with_system", { messages });
			emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } });
			expect(clearTranscriptSpy).toHaveBeenCalledTimes(0);

			emit("agent_settled", {});
			expect(clearTranscriptSpy).toHaveBeenCalledTimes(1);

			emit("context_with_system", { messages });
			emit("session_compact", {});
			expect(clearTranscriptSpy).toHaveBeenCalledTimes(2);

			emit("session_shutdown", {});
			// resetSessionState clears both seen and notified BoundedSets and clears transcript.
			expect(clearSetSpy).toHaveBeenCalledTimes(2);
			expect(clearTranscriptSpy).toHaveBeenCalledTimes(3);
		} finally {
			clearTranscriptSpy.mockRestore();
			clearSetSpy.mockRestore();
		}
	});
});
