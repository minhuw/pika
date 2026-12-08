import { expect, it } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { MESSAGE_TYPE, timing } from "../../relay/protocol.ts";
import { SENT_TYPE } from "../../relay/viewer.ts";
import { busyTurn, customEntries, FOLLOW_UP, gate, PEER, relayMsgs, relaySuite, sentOf, setReplies, sleep, STEER, toolResults, waitReply, type Harness } from "./support/runtime.ts";

let requests: string[];
const s = relaySuite({ beforeEach: (e) => { requests = []; e.relay.recorded.add("peer"); } });
const rec = (ctx: { messages: unknown }) => { requests.push(JSON.stringify(ctx.messages)); };
const answer = (msg: AssistantMessage | string): FauxResponseFactory => (ctx) => (rec(ctx), typeof msg === "string" ? fauxAssistantMessage(msg) : msg);
const send = (args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage([fauxToolCall("relay_send", args)], { stopReason: "toolUse" });
const deliveries = (h: Harness) => sentOf(h, MESSAGE_TYPE).map((x) => [(x.message.details as { id: string }).id, x.options]);
const sentTexts = (h: Harness) => s.relay.frames(h.id, "send").map((f) => f.text);

it("steers into a busy turn the messages of a session it sent to, and queues a stranger's after the turn", async () => {
	const h = await s.online();
	await h.ask("ask the peer", send({ to: "peer", text: "Can you check the build?" }), "asked");
	const turn = await busyTurn(h, "first answer", [answer("second answer"), answer("third answer")], "work on something", rec);
	const fromPeer = s.relay.push(h.id, { from: PEER, text: "the build is green" });
	const fromStranger = await s.relay.pushAck(h.id, { text: "unrelated news" });
	expect(deliveries(h)).toEqual([[fromPeer, STEER], [fromStranger, FOLLOW_UP]]);
	await turn.finish("third answer");
	const [, second, third] = requests.slice(-3);
	expect([second!.includes(`[relay] Message ${fromPeer}`), second!.includes(`[relay] Message ${fromStranger}`), third!.includes(`[relay] Message ${fromStranger}`)]).toEqual([true, false, true]);
});

it("talks with a session or room whose message the model read, until timing.conversationMs passes", async () => {
	const h = await s.online();
	setReplies(h, "read the peer", "read the room");
	const direct = s.relay.push(h.id, { from: PEER, text: "hello" });
	await waitReply(h, "read the peer");
	await h.session.waitForIdle();
	const room = s.relay.push(h.id, { room: "ops", from: { ...PEER, sessionId: "first-member" }, text: "standup" });
	await waitReply(h, "read the room");
	await h.session.waitForIdle();
	const turn1 = await busyTurn(h, "busy", ["after the steers", "after the second steer"], "work on something", rec);
	const again = s.relay.push(h.id, { from: PEER, text: "one more thing" });
	const inRoom = await s.relay.pushAck(h.id, { room: "ops", from: { ...PEER, sessionId: "second-member" }, text: "blocked on review" });
	await turn1.finish();
	await h.session.waitForIdle();
	timing.conversationMs = 100;
	await sleep(150);
	const turn2 = await busyTurn(h, "busy again", ["after the queue"], "more work", rec);
	const stale = await s.relay.pushAck(h.id, { from: PEER, text: "much later" });
	await turn2.finish("after the queue");
	expect(deliveries(h)).toEqual([[direct, { triggerTurn: true }], [room, { triggerTurn: true }], [again, STEER], [inRoom, STEER], [stale, FOLLOW_UP]]);
});

it("refuses once a send that would cross the peer's steered message, which the model reads right after the refusal", async () => {
	const h = await s.online();
	await h.ask("ask the peer", send({ to: "peer", text: "Can you check the build?" }), "asked");
	const turn = await busyTurn(h, send({ to: "peer", text: "Still waiting on the build." }), [answer(send({ to: "peer", text: "Thanks, merging now." })), "done"], "follow up with the peer", rec);
	const reply = await s.relay.pushAck(h.id, { from: PEER, text: "the build is green" });
	await turn.finish();
	const after = requests.at(-1)!;
	expect([deliveries(h), toolResults(h, "relay_send").slice(1).map((r) => ({ ...r, text: r.text.split(". Any answer")[0] })), after.indexOf("Not sent:") > -1, after.indexOf(`[relay] Message ${reply}`) > after.indexOf("Not sent:"), sentTexts(h), customEntries(h, SENT_TYPE).map((e) => (e as { data?: { text?: string } }).data?.text)]).toEqual([
		[[reply, STEER]],
		[{ text: `Not sent: message ${reply} from pi session peer ("Peer") on desktop arrived while you were writing yours, and you have not read it yet. It follows this result: read it, then send again if your message still adds something.`, isError: true }, { text: expect.stringMatching(/^Queued message msg-\d+ for pi session peer: /), isError: false }],
		true, true, ["Can you check the build?", "Thanks, merging now."], ["Can you check the build?", "Thanks, merging now."],
	]);
});

it("refuses once per message a send to a peer whose message waits for the turn's end, and keeps later messages behind it", async () => {
	const h = await s.online();
	const second = gate(send({ to: "peer", text: "second try" }), rec);
	const turn = await busyTurn(h, send({ to: "peer", text: "first try" }), [second.step, send({ to: "peer", text: "third try" }), "done", answer("read them"), answer("read the rest")], "message the peer", rec);
	const early = await s.relay.pushAck(h.id, { from: PEER, text: "early news" });
	turn.release();
	await second.started;
	const later = await s.relay.pushAck(h.id, { from: PEER, text: "later news" });
	second.release();
	await turn.prompt;
	await waitReply(h, "read them");
	await h.session.waitForIdle();
	const waits = (msgId: string) => `Not sent: message ${msgId} from pi session peer ("Peer") on desktop waits for you until your current turn ends. End your turn now to read it, then reply if your message still adds something.`;
	expect([deliveries(h), toolResults(h, "relay_send"), sentTexts(h), relayMsgs(h).map((m) => (m as { details?: { id?: string } }).details?.id)]).toEqual([
		[[early, FOLLOW_UP], [later, FOLLOW_UP]],
		[{ text: waits(early), isError: true }, { text: waits(later), isError: true }, { text: expect.stringMatching(/^Queued message msg-\d+ for pi session peer: /), isError: false }],
		["third try"], [early, later],
	]);
});

it("forgets the unread messages a cleared queue dropped, so the next send goes through", async () => {
	const h = await s.online();
	const turn = await busyTurn(h, "first answer", [], "work on something", rec);
	await s.relay.pushAck(h.id, { from: PEER, text: "lost in the queue" });
	h.session.clearQueue();
	await turn.finish();
	await h.session.waitForIdle();
	await h.ask("ask the peer", send({ to: "peer", text: "anything new?" }), "asked");
	expect([toolResults(h, "relay_send"), sentTexts(h)]).toEqual([[{ text: expect.stringMatching(/^Queued message msg-\d+ for pi session peer: /), isError: false }], ["anything new?"]]);
});
