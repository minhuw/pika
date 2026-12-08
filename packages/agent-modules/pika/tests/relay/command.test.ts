import { expect, it } from "vitest";
import { relaySuite, setCredentials, setReplies, sleep, texts, waitOffline, waitOnline, waitReply } from "./support/runtime.ts";

const s = relaySuite();

it("/relay shows the connection, the server, this session, and the other online sessions", async () => {
	const [a, b] = [await s.noted(), await s.online()];
	const lines = (await a.note()).message.split("\n");
	expect([lines.length, lines.slice(0, 4), lines[4]]).toEqual([
		5, ["Relay is online as device laptop.", `Server: ${s.relay.url}`, `This session: ${a.id}`, "Online sessions:"],
		expect.stringMatching(new RegExp(`^  ${b.id} · laptop · project project · untitled · idle · relay-test/test · online \\d+s$`)),
	]);
	await b.shutdown();
	await waitOffline(s.relay, b.id);
	expect((await a.note("/relay status")).message.split("\n").at(-1)).toBe("No other pi session is online.");
});

it("/relay shows the device name, and the id when an older server sends no name", async () => {
	s.relay.device = "7f9c2ba4-e88f-4a1b-9a3c-0d2f6e1b5c47";
	s.relay.deviceName = "Work laptop";
	const [a, b] = [await s.noted(), await s.online()];
	const lines = (await a.note()).message.split("\n");
	expect([lines[0], lines[4]]).toEqual(["Relay is online as device Work laptop.", expect.stringMatching(new RegExp(`^  ${b.id} · Work laptop · project`))]);
	s.relay.deviceName = undefined;
	expect((await (await s.noted()).note()).message.split("\n")[0]).toBe("Relay is online as device 7f9c2ba4-e88f-4a1b-9a3c-0d2f6e1b5c47.");
});

it("/relay send sends as the user and reports the outcome", async () => {
	const [a, b] = [await s.noted(), await s.online()];
	setReplies(b, "received");
	expect([await a.note(`/relay send ${b.id} Please   look at\nthe logs`), s.relay.frames(a.id, "send")]).toEqual([
		{ type: "info", message: `Delivered message msg-1 to pi session ${b.id} on laptop.` },
		[expect.objectContaining({ to: b.id, text: "Please   look at\nthe logs", hops: 1 })],
	]);
	await waitReply(b, "received");
	expect([await a.note("/relay send nobody hi"), await a.note("/relay send onlyanid"), texts(a.session, "assistant")]).toEqual([
		{ type: "error", message: "relay rejected the message (unknown_session): no online or recorded pi session has that id; call relay_list for the online sessions." },
		{ type: "error", message: "Usage: /relay send <sessionId> <text>" }, [],
	]);
});

it("/relay off disconnects for the session's lifetime and /relay on reconnects", async () => {
	const a = await s.noted();
	expect(await a.note("/relay off")).toEqual({ type: "info", message: "Relay is off for this session: it is offline and receives no messages. /relay on reconnects it." });
	await waitOffline(s.relay, a.id);
	setCredentials(s.relay.url, { token: "relay-test-token" });
	s.relay.tokens.add("another");
	setCredentials(s.relay.url, { token: "another" });
	await sleep(300);
	expect([s.relay.upgrades.length, (await a.note()).message, await a.note("/relay on")]).toEqual([
		1, `Relay is offline: relay is off for this session (/relay off); /relay on reconnects it.\nServer: ${s.relay.url}\nThis session: ${a.id}`,
		{ type: "info", message: "Relay is on for this session; /relay shows the connection." },
	]);
	await waitOnline(s.relay, a.id);
	await a.ask("/relay on");
	await sleep(200);
	expect([s.relay.upgrades.at(-1)!.authorization, s.relay.upgrades.length]).toEqual(["Bearer another", 2]);
});

it("/relay on says why a session stays offline, and unknown subcommands show the usage", async () => {
	setCredentials(undefined);
	const h = await s.noted({ waitOnline: false });
	expect(await h.note("/relay on")).toEqual({ type: "warning", message: "Relay stays offline: pika is not logged in or is disabled; run /pika login." });
	const usage = { type: "error", message: "Usage: /relay [status|send <sessionId> <text>|rooms|join <room> [topic]|leave <room>|represent <room>|represent off [<room>]|log|side [on|off]|off|on]" };
	for (const text of ["/relay bogus", "/relay off now", "/relay status now", "/relay log now", "/relay represent", "/relay represent a b"]) expect(await h.note(text)).toEqual(usage);
	const cmd = h.session.extensionRunner.getCommand("relay")!;
	expect([await cmd.getArgumentCompletions!("o"), await cmd.getArgumentCompletions!("l"), (await cmd.getArgumentCompletions!(""))!.map((i) => i.value), await cmd.getArgumentCompletions!("off")]).toEqual([
		[{ value: "off", label: "off" }, { value: "on", label: "on" }], [{ value: "leave", label: "leave" }, { value: "log", label: "log" }],
		["status", "send", "join", "leave", "represent", "rooms", "log", "side", "off", "on"], null,
	]);
});
