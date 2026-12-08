import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MESSAGE_TYPE, timing } from "../../relay/protocol.ts";
import { busyTurn, RELAY_TOOLS, relaySuite, sentOf, setReplies, sleep, waitFor, waitOffline, waitOnline, waitReply, type Harness } from "./support/runtime.ts";

const s = relaySuite();
const states = (id: string) => s.relay.frames(id, "state").map(({ type: _type, ...rest }) => rest);
const relayTexts = (h: Harness) => sentOf(h, MESSAGE_TYPE).map((x) => (x.message.details as { text: string }).text);
const waitSwitch = (next: string, prev: string) => waitFor(() => s.relay.online(next) !== undefined && s.relay.online(prev) === undefined, 5_000, "switch");

async function expectFailedReplaceReconnects(h: Harness, failAction: () => Promise<unknown>, errMsg: string, text: string, expired?: string) {
	const id = h.id;
	await expect(failAction()).rejects.toThrow(errMsg);
	expect(h.id).toBe(id);
	await waitOffline(s.relay, id);
	setReplies(h, "relay answer");
	const queued = s.relay.queue(id, { text });
	if (expired) s.relay.expire(s.relay.queue(id, { text: expired }));
	const waited = await waitFor(() => s.welcomed(id).length === 2, 5_000, "reconnect");
	await s.relay.waitForAck(id, queued);
	return { id, queued, waited };
}

it("sends state on agent_start and agent_end, and when the session name or model changes", async () => {
	let api: ExtensionAPI | undefined;
	const h = await s.online({ extensions: [(pi) => { api = pi; }] });
	await h.ask("Fix the flaky upload test", "done");
	await waitFor(() => states(h.id).some((st) => st.state === "idle"), 5_000, "idle");
	expect(states(h.id)).toEqual([{ state: "busy", title: "Fix the flaky upload test" }, { state: "idle" }]);
	api!.setSessionName("Upload fixes");
	await waitFor(() => states(h.id).length === 3, 5_000, "name");
	await h.session.setModel(h.faux.getModel("other")!);
	await waitFor(() => states(h.id).length === 4, 5_000, "model");
	expect([states(h.id).slice(2), s.relay.online(h.id)!.session]).toEqual([[{ name: "Upload fixes", title: "Upload fixes" }, { model: "relay-test/other" }], expect.objectContaining({ state: "idle", name: "Upload fixes", model: "relay-test/other" })]);
});

it("closes the old connection and connects the new session on /new, fork, and /resume, and closes on shutdown", async () => {
	const h = await s.online();
	const first = h.id;
	await h.ask("first prompt", "one");
	const firstFile = h.session.sessionFile!;
	await h.runtime.newSession();
	const second = h.id;
	await waitSwitch(second, first);
	await h.runtime.switchSession(firstFile);
	await waitSwitch(first, second);
	await h.runtime.fork(h.session.sessionManager.getEntries().find((e) => e.type === "message")!.id, { position: "at" });
	const forked = h.id;
	await waitSwitch(forked, first);
	await h.shutdown();
	await waitOffline(s.relay, forked);
	await sleep(300);
	expect([second !== first, forked !== first, s.relay.connections.every((c) => c.closed), s.relay.hellos().map((x) => x.id)]).toEqual([true, true, true, [first, second, first, forked]]);
});

it("goes offline while it is being replaced, so a message for it stays queued on the server and never reaches the outgoing session", async () => {
	timing.leaveTimeoutMs = 400;
	let switching = false; let forking: (() => void) | undefined;
	const h = await s.online({ extensions: [(pi) => { pi.on("session_before_switch", () => { switching = true; }); pi.on("session_before_fork", async () => { await new Promise<void>((r) => { forking = r; }); }); }] });
	const verifyLeft = async (oldId: string, text: string, finish: () => Promise<void>) => {
		const msg = s.relay.queue(oldId, { text });
		await finish();
		await waitOnline(s.relay, h.id);
		await sleep(700);
		expect([s.welcomed(oldId).length, s.relay.mailbox.has(msg), sentOf(h, MESSAGE_TYPE)]).toEqual([1, true, []]);
	};
	const first = h.id;
	const turn = await busyTurn(h, "first answer");
	const replaced = h.runtime.newSession();
	await waitFor(() => switching && s.welcomed(first)[0]!.closed !== undefined, 5_000, "closed before switch");
	expect(s.welcomed(first)[0]!.closed!.code).toBe(1000);
	await verifyLeft(first, "arrived while leaving", async () => { await turn.finish(); await replaced; });
	const second = h.id;
	await h.ask("second prompt", "two");
	const forked = h.runtime.fork(h.session.sessionManager.getEntries().find((e) => e.type === "message")!.id, { position: "at" });
	await waitFor(() => forking !== undefined, 5_000, "session_before_fork");
	await waitOffline(s.relay, second);
	await verifyLeft(second, "arrived while forking", async () => { forking!(); await forked; });
}, 20_000);

it("reconnects within the leave timeout after a fork fails on an unsaved session, then delivers what is still queued", async () => {
	timing.leaveTimeoutMs = 500;
	const h = await s.online();
	const { id, queued, waited } = await expectFailedReplaceReconnects(h, () => h.runtime.fork(h.session.sessionManager.getLeafId()!, { position: "at" }), "This session has not been saved yet", "sent while it was leaving", "expired while it was leaving");
	await waitReply(h, "relay answer");
	await sleep(200);
	expect([waited < 2_000, relayTexts(h), s.relay.acks(id)]).toEqual([true, ["sent while it was leaving"], [queued]]);
});

it("reconnects after a /resume fails because the session's cwd is gone", async () => {
	timing.leaveTimeoutMs = 500;
	const gone = join(s.workspace.root, "gone");
	await mkdir(gone);
	const other = await s.open({ cwd: gone, noRelay: true });
	await other.ask("save this session", "saved");
	const file = other.session.sessionFile!;
	await other.shutdown();
	await rm(gone, { recursive: true });
	const h = await s.online();
	await expectFailedReplaceReconnects(h, () => h.runtime.switchSession(file), "Stored session working directory does not exist", "still here?");
	expect(relayTexts(h)).toEqual(["still here?"]);
});

it("reconnects after a cancelled replacement at the next user prompt, at /relay, or after the leave timeout", async () => {
	const h = await s.online({ extensions: [(pi) => { pi.on("session_before_switch", () => ({ cancel: true })); }] });
	for (const [count, text, replies, trigger] of [
		[1, "held", ["prompt answer", "relay answer"], async () => { await sleep(300); expect(s.welcomed(h.id)).toHaveLength(1); await h.ask("still here"); }],
		[2, "held again", ["second relay answer"], () => h.ask("/relay")],
		[3, "held a third time", ["third relay answer"], async () => {}],
	] as [number, string, string[], () => Promise<void>][]) {
		if (count === 3) timing.leaveTimeoutMs = 300;
		expect(await h.runtime.newSession()).toEqual({ cancelled: true });
		await waitFor(() => s.welcomed(h.id).length === count && s.welcomed(h.id)[count - 1]!.closed !== undefined, 5_000, "closed");
		const msgId = s.relay.queue(h.id, { text });
		setReplies(h, ...replies);
		await trigger();
		await s.relay.waitForAck(h.id, msgId);
		await waitReply(h, replies.at(-1)!);
	}
	expect(relayTexts(h)).toEqual(["held", "held again", "held a third time"]);
});

it("keeps relay working after /reload", async () => {
	const h = await s.online();
	await h.session.reload();
	await waitFor(() => s.relay.connections.length === 2 && s.relay.connections[1]!.welcomed && s.relay.connections[0]!.closed !== undefined, 5_000, "reconnect");
	await s.pushReply(h, { text: "still there?" }, "after reload");
	expect([s.relay.online(h.id), s.relay.hellos(h.id).length, h.session.getActiveToolNames()]).toEqual([s.relay.connections[1], 2, expect.arrayContaining(RELAY_TOOLS)]);
});
