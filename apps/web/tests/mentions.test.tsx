import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/components/Markdown";
import { buildMentionCandidates, detectActiveMention } from "../src/components/messenger/helpers";
import { findMentions } from "../src/lib/mentions";
import type { RelayRoom, RelayRoomMember } from "../src/lib/types";

const tokens = (text: string) => findMentions(text).map((mention) => mention.token);

const chips = (text: string) => {
	const { container, unmount } = render(<Markdown text={text} highlightMentions />);
	const found = [...container.querySelectorAll("[data-mention]")].map((node) => node.textContent);
	unmount();
	return found;
};

describe("the @token rule", () => {
	const RULE: [text: string, tokens: string[]][] = [
		["@Milo", ["Milo"]],
		["请@Milo", ["Milo"]],
		["好的，@Milo 看一下", ["Milo"]],
		["**@Milo**", ["Milo"]],
		["(@Milo)", ["Milo"]],
		[">@Milo", ["Milo"]],
		["thanks @Milo.", ["Milo"]],
		["@Milo, @Nora: ready?", ["Milo", "Nora"]],
		["@Milo-2 and @pi-extensions", ["Milo-2", "pi-extensions"]],
		["@Milo-", ["Milo"]],
		["me@milo.dev", []],
		["me@milo", []],
		["https://x.dev/@milo", []],
		["`@Milo`", []],
		["`x`@Milo", []],
		["_@Milo_", []],
		["-@Milo", []],
		["+@Milo", []],
		["=@Milo", []],
		["@@Milo", []],
		["@Milo.@Nora", ["Milo"]],
		["@ and @. and @-_", []],
		[`@${"a".repeat(130)}`, ["a".repeat(128)]],
	];

	it.each(RULE)("%s", (text, expected) => {
		expect(tokens(text)).toEqual(expected);
		// The highlighted message shows the same mentions, though Markdown cuts its text at marks.
		expect(chips(text)).toEqual(expected.map((token) => `@${token}`));
	});

	it("keeps the text around a mention", () => {
		const { container } = render(<Markdown text="请@Milo. Then **@Nora**, not me@milo.dev." highlightMentions />);
		expect(container.textContent?.trim()).toBe("请@Milo. Then @Nora, not me@milo.dev.");
	});

	it("opens the menu under the same rule, with what is typed so far as the query", () => {
		const typed = (text: string, dismissed: number | null = null) => detectActiveMention(text, text.length, dismissed);
		expect(typed("请@")).toEqual({ query: "", atIndex: 1 });
		expect(typed("**@Mi")).toEqual({ query: "Mi", atIndex: 2 });
		expect(typed("@Milo and (@No")).toEqual({ query: "No", atIndex: 11 });
		expect(typed("@api.v2")).toEqual({ query: "api.v2", atIndex: 0 });
		expect(typed("@Milo ")).toBeNull();
		expect(typed("me@milo")).toBeNull();
		expect(typed("https://x.dev/@mi")).toBeNull();
		expect(typed("`@mi")).toBeNull();
		expect(typed("@Mi", 0)).toBeNull();
		// Only what is before the cursor counts.
		expect(detectActiveMention("@Milo", 3, null)).toEqual({ query: "Mi", atIndex: 0 });
	});
});

describe("mention candidates", () => {
	const member = (sessionId: string, extra: Partial<RelayRoomMember>): RelayRoomMember => ({
		sessionId,
		device: "mini",
		state: "idle",
		online: true,
		joinedAt: "2026-12-01T00:00:00.000Z",
		...extra,
	});
	const room: RelayRoom = {
		name: "ops",
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-01T00:00:00.000Z",
		messageCount: 0,
		members: [
			member("s-1", { handle: "Milo", title: "修复中继重连", project: "pika-server" }),
			member("s-2", { handle: "Rosa", name: "Frontend", project: "pika-web" }),
			member("s-3", { name: "Older", project: "notes" }),
		],
		representative: "s-1",
	};
	const matching = (query: string) => buildMentionCandidates(room, query).map((item) => item.token);

	it("offers members by handle, else by session id, with title and project as detail", () => {
		expect(buildMentionCandidates(room, "").slice(1)).toEqual([
			{ token: "Milo", label: "修复中继重连", detail: "pika-server · mini", representative: true },
			{ token: "Rosa", label: "Frontend", detail: "pika-web · mini", representative: false },
			{ token: "s-3", label: "Older", detail: "notes · mini", representative: false },
		]);
	});

	it("matches the query against handle, title, and project", () => {
		expect(matching("mil")).toEqual(["Milo"]);
		expect(matching("front")).toEqual(["Rosa"]);
		expect(matching("pika-s")).toEqual(["Milo"]);
		expect(matching("s-3")).toEqual(["s-3"]);
		expect(matching("zzz")).toEqual([]);
	});

	it("puts a handle that starts with the query before @all, whose detail says room", () => {
		expect(matching("ro")).toEqual(["Rosa", "all"]);
	});
});
