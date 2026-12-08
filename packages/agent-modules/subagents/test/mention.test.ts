import { describe, expect, it } from "vitest";
import {
	agentMentionReminder,
	assignHandle,
	describeMention,
	handleBase,
	isReservedHandle,
	MENTION_TRIGGER,
	parseMention,
	resolveHandleToType,
	stripAgentPrefix,
} from "../src/mention.js";

describe("mention grammar", () => {
	it("handleBase normalizes, caps at 64 without trailing hyphen, and always matches MENTION_TRIGGER", () => {
		for (const [inp, exp] of [
			["recon", "recon"],
			["worker", "worker"],
			["Code Review!", "code-review"],
			["  spaced  out  ", "spaced-out"],
			["!!!", "agent"],
			["", "agent"],
		] as const) {
			expect(handleBase(inp)).toBe(exp);
		}
		expect(handleBase("x".repeat(200))).toHaveLength(64);
		expect(handleBase(`${"x".repeat(63)}   tail`).endsWith("-")).toBe(false);
		for (const type of ["recon", "worker", "Code Review!", "!!!", "デバッグ"])
			expect(MENTION_TRIGGER.test(`@${handleBase(type)}`)).toBe(true);
	});

	it("assignHandle allocates free bases, suffixes collisions, avoids reserved main, and reuses gaps", () => {
		for (const [type, taken, exp] of [
			["recon", [], "recon"],
			["recon", ["recon"], "recon-2"],
			["recon", ["recon", "recon-2"], "recon-3"],
			["main", [], "main-2"],
			["recon", ["recon", "recon-3"], "recon-2"],
		] as const)
			expect(assignHandle(type, new Set(taken))).toBe(exp);
	});

	it("resolveHandleToType matches exact slugs case-insensitively, rejects partials/reserved, and round-trips", () => {
		const TYPES = ["worker", "recon", "Code Review!"];
		for (const [h, types, exp] of [
			["recon", TYPES, "recon"],
			["RECON", TYPES, "recon"],
			["code-review", TYPES, "Code Review!"],
			["re", TYPES, undefined],
			["recon-2", TYPES, undefined],
			["main", ["main", ...TYPES], undefined],
		] as const)
			expect(resolveHandleToType(h, [...types])).toBe(exp);
		for (const type of TYPES) expect(resolveHandleToType(handleBase(type), TYPES)).toBe(type);
	});

	it("isReservedHandle and stripAgentPrefix enforce exact prefix/reserved rules", () => {
		for (const [h, exp] of [
			["main", true],
			["MAIN", true],
			["recon", false],
			["mainframe", false],
			["main-2", false],
			["ma", false],
		] as const) {
			expect(isReservedHandle(h)).toBe(exp);
		}
		for (const [inp, exp] of [
			["agent-recon", "recon"],
			["agent-agent-foo", "agent-foo"],
			["recon", undefined],
			["agent-", undefined],
			["agentrecon", undefined],
			["sub-agent-recon", undefined],
		] as const) {
			expect(stripAgentPrefix(inp)).toBe(exp);
		}
	});

	it("describeMention collapses first line and clips at 40 chars", () => {
		expect(describeMention("find every retry marker")).toBe("find every retry marker");
		expect(describeMention("  audit   the RPC path\nthen report back  ")).toBe("audit the RPC path");
		const clipped = describeMention("x".repeat(200));
		expect(clipped).toHaveLength(40);
		expect(clipped.endsWith("…")).toBe(true);
	});

	it.each([
		["@recon check the RPC path", { handle: "recon", message: "check the RPC path" }],
		["@recon   spaced   ", { handle: "recon", message: "spaced" }],
		["@recon\nline1\nline2", { handle: "recon", message: "line1\nline2" }],
		["@recon", null],
		["@recon ", null],
		["@recon \t ", null],
		["@src/index.ts summarize this", null],
		["@README.md what changed", null],
		["hey @recon look at this", null],
		[" @recon look at this", null],
	] as const)("parseMention(%j)", (input, expected) => {
		expect(parseMention(input)).toEqual(expected);
	});

	it("agentMentionReminder matches Claude Code's string byte for byte and interpolates the name", () => {
		expect(agentMentionReminder("code-review")).toBe(
			'<system-reminder>\nThe user has expressed a desire to invoke the agent "code-review". Please invoke the agent appropriately, passing in the required context to it. \n</system-reminder>',
		);
		expect(agentMentionReminder("reviewer")).toContain('invoke the agent "reviewer"');
	});
});
