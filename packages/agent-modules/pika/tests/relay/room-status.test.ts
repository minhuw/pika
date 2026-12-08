import { expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Notes, type OpenOptions, relaySuite, setModes, waitFor, waitOnline } from "./support/runtime.ts";

const s = relaySuite();

async function onlineWithStatus(options: OpenOptions = {}) {
	const notes = new Notes(); const ui = notes.context(); const publish = vi.spyOn(ui, "setStatus");
	return { h: await s.online({ ui, ...options }), notes, publish, joined: () => notes.statuses.get("relay-rooms"), role: () => notes.statuses.get("representative") };
}

it("shows joins and leaves without a representative and clears the last membership", async () => {
	const { h, joined, role } = await onlineWithStatus();
	expect(joined()).toBeUndefined();
	const before = h.session.sessionManager.getBranch();
	for (const [cmd, expected] of [["/relay join ops", "#ops"], ["/relay join dev", "#dev #ops"], ["/relay leave ops", "#dev"], ["/relay leave dev", undefined]] as const) {
		await h.ask(cmd);
		await waitFor(() => joined() === expected);
		if (expected === "#dev #ops") expect(role()).toBeUndefined();
	}
	const branch = h.session.sessionManager.getBranch();
	expect([branch.slice(0, before.length), branch.slice(before.length).map((e) => e.type === "custom" ? [e.customType, e.data] : e.type)]).toEqual([before, Array(4).fill(["pi-extensions.command", { command: "relay", kind: "extension", extension: "pika" }])]);
});

it("learns all joined rooms from full lists, sanitizes and sorts them stably, and follows server membership changes", async () => {
	const manager = SessionManager.create(s.workspace.cwd, s.workspace.sessionDir);
	const id = manager.getSessionId();
	for (const name of ["zeta", "ops", "infra", "docs", "dev", "build", "api", '\u001b[31malpha\u001b[0m\n\t"\u202e\u200b']) s.relay.addRoom(name, [id]);
	s.relay.addRoom("unjoined", ["other-session"]);
	const { h, joined, role, publish } = await onlineWithStatus({ sessionManager: manager });
	const expected = "#alpha #api #build #dev #docs #infra #ops #zeta";
	await waitFor(() => joined() === expected);
	expect(role()).toBeUndefined();
	const reversed = [...s.relay.rooms].reverse();
	s.relay.rooms.clear();
	for (const [name, room] of reversed) s.relay.rooms.set(name, room);
	publish.mockClear();
	await h.ask("/relay rooms");
	expect([joined(), publish.mock.calls.length]).toEqual([expected, 0]);
	s.relay.addRoom("new", [id]);
	s.relay.send(id, { type: "room", room: "new" });
	await waitFor(() => joined() === "#alpha #api #build #dev #docs #infra #new #ops #zeta");
	s.relay.rooms.get("new")!.members.delete(id);
	s.relay.send(id, { type: "room", room: "new" });
	await waitFor(() => joined() === expected && role() === undefined);
});

it("publishes memberships and representative changes independently and clears both on shutdown", async () => {
	const { h, joined, role, publish, notes } = await onlineWithStatus();
	setModes(h.id, "swarm");
	await h.ask("/relay represent dev");
	await waitFor(() => joined() === "#dev" && role() === "📣 rep #dev");
	publish.mockClear();
	await h.ask("/relay join ops");
	await waitFor(() => joined() === "#dev #ops");
	expect([role(), publish.mock.calls]).toEqual(["📣 rep #dev", [["relay-rooms", "#dev #ops"]]]);
	publish.mockClear();
	await h.ask("/relay represent off dev");
	await waitFor(() => role() === undefined);
	expect([joined(), publish.mock.calls]).toEqual(["#dev #ops", [["representative", undefined]]]);
	await h.ask("/relay represent dev");
	await waitFor(() => role() === "📣 rep #dev");
	await h.shutdown();
	expect([notes.statuses.has("relay-rooms"), notes.statuses.has("representative")]).toEqual([false, false]);
});

it("clears joined rooms when switching to an empty session, restores them on resume and reload, and clears on shutdown", async () => {
	const { h, joined, notes } = await onlineWithStatus();
	const first = h.id;
	await h.ask("/relay join dev");
	await waitFor(() => joined() === "#dev");
	await h.ask("save this session", "saved");
	const file = h.session.sessionFile!;
	await h.runtime.newSession();
	await waitOnline(s.relay, h.id);
	expect(joined()).toBeUndefined();
	await h.ask("/relay rooms");
	expect(joined()).toBeUndefined();
	for (const step of [() => h.runtime.switchSession(file), () => h.session.reload()]) {
		await step();
		expect(h.id).toBe(first);
		await waitOnline(s.relay, first);
		await waitFor(() => joined() === "#dev");
	}
	await h.shutdown();
	expect(notes.statuses.has("relay-rooms")).toBe(false);
});
