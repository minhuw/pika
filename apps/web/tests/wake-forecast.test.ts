/** The forecast against the rules of `match_room_mention` and of the Bots in `ws_hub/delivery.rs`, one by one. */
import { describe, expect, it } from "vitest";
import { forecastWake, matchRoomMention, mentionTokens } from "../src/components/messenger/wakeForecast";
import type { CloudBotRecord } from "../src/lib/api";
import type { RelayRoom, RelayRoomMember } from "../src/lib/types";

const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const member = (sessionId: string, extra: Partial<RelayRoomMember> = {}): RelayRoomMember => ({
	sessionId,
	device: "mini",
	state: "idle",
	online: true,
	joinedAt: at(1),
	...extra,
});
const bot = (slug: string, name: string, extra: Partial<CloudBotRecord> = {}): CloudBotRecord => ({
	id: `bot_${slug}`,
	slug,
	name,
	enabled: true,
	createdAt: 1,
	updatedAt: 1,
	...extra,
});

const ATLAS = "0199aa00-1111-7222-8333-444455556666";
const JUNO = "0199aa00-2222-7222-8333-444455556666";
const members = [
	member(ATLAS, { handle: "Atlas", project: "pika" }),
	member(JUNO, { handle: "Juno", project: "Release Notes", joinedAt: at(2) }),
	member("s-old", { project: "pika", joinedAt: at(3) }),
	member("s-new", { project: "Pika", joinedAt: at(4) }),
];
const room: RelayRoom = { name: "ops", createdAt: at(1), updatedAt: at(1), messageCount: 0, members };
const bots = [
	bot("triage", "Triage Bot"),
	bot("deploy", "Deploy Bot", { paused: true }),
	bot("legacy", "Legacy Bot", { enabled: false }),
	bot("atlas", "Atlas Bot"),
];

/** What one token names: a session id, "everyone", "nobody", or the ids it could be. */
const names = (token: string, among: readonly RelayRoomMember[] = members) => {
	const match = matchRoomMention(token, among);
	if (match.kind === "member") return match.member.sessionId;
	return match.kind === "ambiguous" ? match.members.map((item) => item.sessionId) : match.kind;
};
const forecast = (text: string, selected: string[] = [], among = bots) => {
	const { wakes, notifies, resting } = forecastWake(text, selected, room, among);
	return { wakes: wakes.map((item) => item.name), notifies: notifies.map((item) => item.sessionId), resting };
};

describe("what a token names in a room", () => {
	it("is everyone for all, everyone, and *", () => {
		for (const token of ["all", "ALL", "everyone", "Everyone", "*"]) expect(names(token)).toBe("everyone");
	});

	it("is a handle in any case, before an id, a project, and a prefix", () => {
		expect(names("atlas")).toBe(ATLAS);
		expect(names("s-old", [member("s-old"), member("s-x", { handle: "S-Old" })])).toBe("s-x");
		expect(names("pika", [...members, member("s-named", { handle: "Pika" })])).toBe("s-named");
	});

	it("is an exact session id before a project", () => {
		expect(names("S-OLD")).toBe("s-old");
		expect(names("web", [member("s-1", { project: "web" }), member("web")])).toBe("web");
	});

	it("is the newest member of a project, and the greater id when two joined together", () => {
		expect(names("pika")).toBe("s-new");
		expect(names("pika", [member("s-b", { project: "pika" }), member("s-a", { project: "pika" })])).toBe("s-b");
	});

	it("knows a project with spaces by its three spellings, and the one with _ only as written", () => {
		expect(names("release-notes")).toBe(JUNO);
		expect(names("Release-Notes")).toBe(JUNO);
		expect(names("Release_Notes")).toBe(JUNO);
		expect(names("release_notes")).toBe("nobody");
		expect(names("Release Notes")).toBe(JUNO);
	});

	it("is a prefix of 8 or more characters, when only one member has it", () => {
		expect(names("0199aa00-1")).toBe(ATLAS);
		expect(names("0199AA00-2222")).toBe(JUNO);
		expect(names("0199aa00")).toEqual([ATLAS, JUNO]);
		expect(names("0199aa0")).toBe("nobody");
		expect(names("0199ab00")).toBe("nobody");
	});

	it("folds ASCII letters only, as the server does", () => {
		expect(names("Élan", [member("s-1", { handle: "élan" })])).toBe("nobody");
	});
});

describe("the forecast of a draft", () => {
	it("takes the selected tokens and those of the text, each once", () => {
		expect(mentionTokens("@atlas and @Juno, not me@juno.dev", ["Atlas"])).toEqual(["Atlas", "Juno"]);
		expect(forecast("@Juno look", [ATLAS]).notifies).toEqual([ATLAS, JUNO]);
	});

	it("reaches every agent with @all, and never a Bot", () => {
		expect(forecast("@all @everyone ship it")).toEqual({ wakes: [], notifies: members.map((item) => item.sessionId), resting: [] });
		expect(forecast("ship it", ["all"], [...bots, bot("all", "All Bot")]).wakes).toEqual([]);
	});

	it("wakes a Bot by its slug, once", () => {
		expect(forecast("@Triage and @triage again")).toEqual({ wakes: ["Triage Bot"], notifies: [], resting: [] });
	});

	it("says which Bots are paused or disabled instead of waking them", () => {
		expect(forecast("@deploy @legacy").resting).toEqual([
			{ name: "Deploy Bot", why: "paused" },
			{ name: "Legacy Bot", why: "disabled" },
		]);
		// The server looks at `paused` first.
		expect(forecast("@both", [], [bot("both", "Both", { paused: true, enabled: false })]).resting[0]!.why).toBe("paused");
	});

	it("reaches an agent and a Bot with one token", () => {
		expect(forecast("@atlas")).toEqual({ wakes: ["Atlas Bot"], notifies: [ATLAS], resting: [] });
	});

	it("reaches nobody with an ambiguous prefix, an unknown name, or no name", () => {
		for (const text of ["@0199aa00", "@bob", "hello", "`@atlas`"]) {
			expect(forecast(text)).toEqual({ wakes: [], notifies: [], resting: [] });
		}
	});
});
