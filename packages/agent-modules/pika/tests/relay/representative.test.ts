import { expect, it } from "vitest";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { timing, UNANSWERED } from "../../relay/protocol.ts";
import { endedText, memberText, representativeText, ROLE_TYPE } from "../../relay/roles.ts";
import type { PushedMessage } from "./support/relay-server.ts";
import { branchCustom, type NotedHarness, type OpenOptions, relayStatus, relaySuite, setModes, setReplies, sleep, texts, waitFor } from "./support/runtime.ts";

const s = relaySuite();
const repOf = (rm = "auth") => s.relay.rooms.get(rm)!.representative;
const repStatus = (h: NotedHarness) => h.notes.statuses.get("representative");
const roleEntries = (h: NotedHarness) => branchCustom(h, "custom_message", ROLE_TYPE) as { content: string; display: boolean }[];
const roleTexts = (h: NotedHarness) => roleEntries(h).map((e) => e.content);
const contentOf = (h: NotedHarness, id: string) => h.sent.find((x) => (x.message.details as { id?: string } | undefined)?.id === id)?.message.content as string;

async function room(options: OpenOptions = {}): Promise<[NotedHarness, NotedHarness]> {
	const [lead, other] = [await s.noted(options), await s.noted(options)];
	for (const h of [lead, other]) setReplies(h, ...Array<string>(30).fill("ok"));
	lead.session.setSessionName("Lead");
	await waitFor(() => s.relay.online(lead.id)?.session?.name === "Lead", 5_000, "name");
	for (const h of [lead, other]) await h.ask("/relay join auth");
	return [lead, other];
}
const represent = async (h: NotedHarness, name = "auth") => { setModes(h.id, "swarm"); expect((await h.note(`/relay represent ${name}`)).message).toBe(`This session now represents you in #${name}: the room's other members report to it.`); };

it("refuses a representative without swarm mode, then tells every member which session represents the room", async () => {
	const [lead, other] = await room();
	expect([await lead.note("/relay represent auth"), repOf()]).toEqual([{ type: "warning", message: "Turn on /swarm first: a representative must stay responsive." }, undefined]);
	s.relay.send(other.id, { type: "future-frame", room: "auth" });
	await represent(lead);
	await waitFor(() => repStatus(lead) === "📣 rep #auth" && repStatus(other) === "→ rep Lead #auth", 5_000, "statuses");
	expect([repOf(), s.relay.roomFrames.map(({ sessionId, frame }) => [sessionId, frame.room, frame.representative]), relayStatus(other.id), (await lead.note()).message.split("\n"), (await other.note()).message.split("\n")]).toEqual([
		lead.id, expect.arrayContaining([[lead.id, "auth", lead.id], [other.id, "auth", lead.id]]), "online",
		expect.arrayContaining(["This session represents you in #auth."]), expect.arrayContaining([`#auth is represented by pi session ${lead.id} ("Lead").`]),
	]);
});

it("tells each model its role once, again after a compaction drops it or /tree leaves it off the branch, and once that it ended", async () => {
	const [lead, other] = await room({ keepRecentTokens: 1 });
	const check = async (h: NotedHarness, prompt: string, expected: string[]) => { await h.ask(prompt); expect(roleTexts(h)).toEqual(expected); };
	await check(other, "zero", []);
	const beforeRole = other.session.sessionManager.getLeafId()!;
	await represent(lead);
	await waitFor(() => repStatus(other) === "→ rep Lead #auth", 5_000, "member status");
	const [told, member] = [representativeText("auth"), memberText("auth", `pi session ${lead.id} ("Lead")`)];
	for (const p of ["one", "two"]) await check(lead, p, [told]);
	await lead.session.compact();
	for (const p of ["three", "four"]) await check(lead, p, [told, told]);
	for (const p of ["one", "two"]) await check(other, p, [member]);
	await other.session.navigateTree(beforeRole);
	expect(roleTexts(other)).toEqual([]);
	await check(other, "other branch", [member]);
	for (const text of [told, member]) expect(Buffer.byteLength(text)).toBeLessThan(400);
	setModes(lead.id);
	await waitFor(() => repOf() === undefined && repStatus(lead) === undefined && repStatus(other) === undefined && lead.notes.messages.includes("Swarm mode is off, so this session no longer represents you in #auth."), 5_000, "unrepresent");
	for (const [h, ps] of [[lead, ["five", "six"]], [other, ["three", "four"]]] as const) for (const p of ps) await h.ask(p);
	expect([roleTexts(lead), roleTexts(other), roleEntries(lead).map((e) => e.display)]).toEqual([[told, told, endedText("auth", "representative")], [member, "You no longer report to a representative in #auth: your user reads this session again."], [false, false, false]]);
});

it("leaves the unanswered paragraph out of room messages for a member that reports to a representative", async () => {
	const [lead, other] = await room();
	let answers = 0;
	const deliver = async (to: NotedHarness, msg: PushedMessage) => {
		const [id, want] = [await s.relay.pushAck(to.id, msg), to === other ? ++answers : 1];
		await waitFor(() => texts(to.session, "assistant").length >= want, 5_000, "turn");
		return contentOf(to, id);
	};
	expect(await deliver(other, { room: "auth", text: "status?" })).toContain(UNANSWERED);
	await represent(lead);
	await waitFor(() => repStatus(other) === "→ rep Lead #auth", 5_000, "member status");
	const reported = await deliver(other, { room: "auth", text: "status?" });
	expect([reported, reported.includes(UNANSWERED)]).toEqual([expect.stringContaining("You were @mentioned in room #auth."), false]);
	for (const [to, msg] of [[other, { text: "a direct message" }], [other, { room: "misc", text: "another room" }], [lead, { room: "auth", text: "my report" }]] as const) expect(await deliver(to, msg)).toContain(UNANSWERED);
});

it("/relay represent off stops representing one room or all of them", async () => {
	const [lead, other] = await room();
	await lead.ask("/relay join ops");
	for (const rm of ["auth", "ops"]) await represent(lead, rm);
	await waitFor(() => repStatus(lead) === "📣 rep #auth #ops" || repStatus(lead) === "📣 rep #ops #auth", 5_000, "status");
	for (const [h, cmd, expectedNote, rm, rep] of [
		[other, "/relay represent off auth", "This session does not represent you in #auth.", "auth", lead.id],
		[lead, "/relay represent off auth", "This session no longer represents you in #auth.", "auth", undefined],
		[lead, "/relay represent off #auth", "This session does not represent you in #auth."],
		[lead, "/relay represent off", "This session no longer represents you in #ops.", "ops", undefined],
		[lead, "/relay represent off", "This session represents you in no room."],
	] as [NotedHarness, string, string, string?, string?][]) { expect((await h.note(cmd)).message).toBe(expectedNote); if (rm) expect(repOf(rm)).toBe(rep); }
	await waitFor(() => repStatus(lead) === undefined, 5_000, "cleared status");
	setModes(other.id, "swarm");
	await other.ask("/relay represent fresh");
	expect([...s.relay.rooms.get("fresh")!.members]).toEqual([other.id]);
	await other.ask("/relay leave fresh");
	await waitFor(() => repOf("fresh") === undefined && repStatus(other) === undefined, 5_000, "member cleared");
});

it("keeps representing through /reload and a quick return of swarm mode, and checks the mode again after the next start", async () => {
	let on = true;
	const swarm: ExtensionFactory = (pi) => { pi.on("session_start", (_e, ctx) => { if (on) setModes(ctx.sessionManager.getSessionId(), "swarm"); }); pi.on("session_shutdown", (_e, ctx) => { setModes(ctx.sessionManager.getSessionId()); }); };
	const [lead, other] = await room({ extensionsBefore: [swarm] });
	await represent(lead);
	timing.modesGraceMs = 200;
	setModes(lead.id);
	setModes(lead.id, "swarm");
	await sleep(400);
	expect(repOf()).toBe(lead.id);
	const conns = s.relay.connections.length;
	await lead.session.reload();
	await waitFor(() => s.relay.connections.length > conns && s.relay.online(lead.id) !== undefined, 5_000, "reconnect");
	await sleep(400);
	await waitFor(() => repOf() === lead.id && repStatus(lead) === "📣 rep #auth", 5_000, "status after reload");
	on = false;
	await lead.session.reload();
	await waitFor(() => repOf() === undefined && lead.notes.messages.includes("Swarm mode is off, so this session no longer represents you in #auth."), 5_000, "unrepresent");
	setModes(other.id);
	s.relay.setRepresentative("auth", other.id);
	await waitFor(() => repOf() === undefined && repStatus(other) === undefined, 5_000, "member unrepresent");
});

it("keeps the representative on the server when its session quits", async () => {
	const [lead, other] = await room();
	await represent(lead);
	await waitFor(() => repStatus(other) === "→ rep Lead #auth", 5_000, "member status");
	await lead.shutdown();
	await sleep(timing.modesGraceMs + 200);
	expect([repOf(), repStatus(other)]).toEqual([lead.id, "→ rep Lead #auth"]);
});
