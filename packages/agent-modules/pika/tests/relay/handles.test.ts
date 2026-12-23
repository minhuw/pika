import { expect, it } from "vitest";
import { ROLE_TYPE } from "../../relay/roles.ts";
import { ROOMS_STATUS } from "../../relay/state.ts";
import { branchCustom, busyTurn, gate, relaySuite, runTool, setModes, setReplies, waitFor, waitReply } from "./support/runtime.ts";

const s = relaySuite();

it("shows handles in /relay join, /relay status, /relay represent, footer status, relay_list, and compact room history", async () => {
	const [a, b] = [await s.noted(), await s.noted()];
	s.relay.handles.set(a.id, "Milo");
	s.relay.handles.set(b.id, "Nora");
	await b.ask("Fix the parser", "ready");

	expect(await a.note("/relay join ops Ship v2")).toEqual({ type: "info", message: "Joined room #ops as Milo." });
	expect(await b.note("/relay join ops")).toEqual({ type: "info", message: "Joined room #ops as Nora." });
	await waitFor(() => a.notes.status(ROOMS_STATUS) === "Milo #ops", 5_000, "footer handle");

	setModes(a.id, "swarm");
	expect(await a.note("/relay represent ops")).toEqual({
		type: "info",
		message: "This session (Milo) now represents you in #ops: the room's other members report to it.",
	});

	const status = (await a.note("/relay status")).message;
	expect(status).toContain(`This session: Milo (${a.id})`);
	expect(status).toContain(`Nora · ${b.id}`);

	const listed = await runTool(a, "relay_list", { query: "nora" }, "find nora");
	expect(listed.isError).toBe(false);
	expect(listed.text).toContain(`Nora · ${b.id}`);

	setReplies(b, "nora saw it");
	const sent = await runTool(a, "relay_send", { room: "ops", text: "hi @Nora", mentions: ["Nora"] }, "ping nora");
	expect(sent.isError).toBe(false);
	expect(sent.text).toContain("Posted message msg-1 to room #ops (notified Nora).");
	await waitReply(b, "nora saw it");

	// Incoming room message names sender by handle and tells receiver its own handle.
	const delivered = String(b.sent[0]!.message.content);
	expect(delivered).toContain(`from Milo (pi session ${a.id}`);
	expect(delivered).toContain('You (Nora) were @mentioned in room #ops.');
	expect(delivered).toContain('mentions ["Milo"]');

	// History header omits title & id for members that have handles, and uses handles in message lines.
	const hist = await runTool(b, "relay_room", { action: "history", room: "ops" }, "read history");
	expect(hist.isError).toBe(false);
	const [header] = hist.text.split("\n");
	expect(header).toContain("Milo (project, idle)");
	expect(header).toContain("Nora (project, busy)");
	expect(header).not.toContain(a.id);
	expect(header).not.toContain("Fix the parser");
	expect(hist.text).toContain("Milo (project) [notified: Nora]: hi @Nora");
});

it("announces the session's handle once per visible context via hidden relay-role, and again after compaction", async () => {
	const a = await s.noted();
	s.relay.handles.set(a.id, "Milo");
	await a.note("/relay join ops");
	await waitFor(() => a.notes.status(ROOMS_STATUS) === "Milo #ops", 5_000, "joined");

	await a.ask("turn 1", "reply 1");
	await a.ask("turn 2", "reply 2");
	const roleMsgs = () => branchCustom(a, "custom_message", ROLE_TYPE);
	expect(roleMsgs()).toHaveLength(1);
	expect((roleMsgs()[0] as { content: string; details: { handle?: string } }).content).toContain("You are Milo in your user's chatrooms");
	expect((roleMsgs()[0] as { details: { handle?: string } }).details.handle).toBe("Milo");

	// Compact context -> next turn announces handle again.
	for (const i of [1, 2, 3]) await a.ask(`big ${i}${" x".repeat(30_000)}`, `ok ${i}`);
	const summary = gate("summary");
	setReplies(a, summary.step);
	const compacting = a.session.compact();
	await summary.started;
	summary.release();
	await compacting;

	await a.ask("turn after compact", "reply after compact");
	expect(roleMsgs()).toHaveLength(2);
});

it("resolves a handle in 1:1 relay_send before checking unread messages, and reports ambiguous room mentions", async () => {
	const [a, b] = [await s.online(), await s.online()];
	s.relay.handles.set(a.id, "Milo");
	s.relay.handles.set(b.id, "Nora");
	await a.ask("/relay join ops");
	await b.ask("/relay join ops");

	// Busy turn on A receives a direct message from B (with handle Nora) so it sits unread under B's sessionId.
	const turn = await busyTurn(a, "still working", ["after unread"]);
	await s.relay.pushAck(a.id, {
		from: { kind: "session", sessionId: b.id, handle: "Nora", device: "laptop", project: "project" },
		text: "Wait before sending!",
	});
	// Calling relay_send with to: "nora" (case-insensitive handle) MUST hit the unread guard for B's sessionId!
	const blocked = await a.session.extensionRunner.getToolDefinition("relay_send")!.execute(
		"c-unread",
		{ to: "nora", text: "sending anyway" } as never,
		undefined,
		undefined,
		undefined as never,
	).catch((err: unknown) => err);
	expect(blocked).toBeInstanceOf(Error);
	expect((blocked as Error).message).toContain("Not sent: message");
	await turn.finish("after unread");

	// Direct send by handle succeeds once read and updates target record with resolved sessionId.
	setReplies(b, "nora got dm");
	const dm = await runTool(a, "relay_send", { to: "nora", text: "direct by handle" }, "dm nora");
	expect(dm.isError).toBe(false);
	expect(dm.text).toMatch(new RegExp(`^Delivered message msg-\\d+ to Nora \\(pi session ${b.id}\\) on laptop\\.`));
	await waitReply(b, "nora got dm");

	// Ambiguous mention feedback from server is formatted distinctly from unmatched mentions.
	s.relay.onSend = () => ({
		status: "delivered",
		id: "msg-ambig",
		room: "ops",
		to: { sessionId: "#ops" },
		notified: [],
		unmatched: ["abcd1234", "ghost"],
		ambiguous: [{ token: "abcd1234", members: [{ sessionId: a.id, handle: "Milo" }, { sessionId: b.id, handle: "Nora" }] }],
	});
	const ambig = await runTool(a, "relay_send", { room: "ops", text: "ping @abcd1234 @ghost" }, "ambig");
	s.relay.onSend = undefined;
	expect(ambig.isError).toBe(false);
	expect(ambig.text).toContain("Mentions that reached nobody (not members): ghost.");
	expect(ambig.text).toContain("Mentions that reached nobody (several members match; name the one you mean): abcd1234 (Milo, Nora).");
});
