import { describe, expect, it } from "vitest";
import { renderAgentNameLabel, resolveAgentColor } from "../src/agent-color.js";

const visibleWidth = (value: string) => value.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").length;
const theme = {
	fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
	bold: (text: string) => `*${text}*`,
	getColorMode: () => "truecolor" as const,
};

describe("resolveAgentColor", () => {
	it.each([
		["purple", "#827DBD"],
		["neon-cyan", "#06B6D4"],
		["slate", "#64748B"],
		[" #8b5cf6 ", "#8B5CF6"],
		["not-a-color", undefined],
		["#123", undefined],
	])("resolveAgentColor(%j) -> %j", (input, expected) => {
		expect(resolveAgentColor(input)).toBe(expected);
	});
});

describe("renderAgentNameLabel", () => {
	it("renders truecolor and 256color badges with WCAG contrast, background reset/restore, and fallback styling", () => {
		const ansiTheme = { ...theme, bold: (text: string) => `\u001b[1m${text}\u001b[22m` };
		const badge = renderAgentNameLabel("Code Reviewer", "purple", ansiTheme, { bold: true });
		expect(badge).toContain("\u001b[48;2;130;125;189m");
		expect(badge).toContain(" Code Reviewer ");
		expect(visibleWidth(badge)).toBe("Code Reviewer".length + 2);
		expect(badge).toContain("\u001b[38;2;0;0;0m");
		expect(renderAgentNameLabel("Tester", "navy", theme)).toContain("\u001b[38;2;255;255;255m");

		const theme256 = { ...theme, getColorMode: () => "256color" as const };
		const label256 = renderAgentNameLabel("Reviewer", "#C430C4", theme256);
		expect(label256).toContain("\u001b[48;5;170m");
		expect(label256).toContain("\u001b[38;5;16m");
		expect(renderAgentNameLabel("Reviewer", "#808080", theme256)).toContain("\u001b[48;5;244m");

		expect(renderAgentNameLabel("Reviewer", "purple", theme, { restoreBackground: "\u001b[48;2;1;2;3m" })).toMatch(
			/\u001b\[39m\u001b\[48;2;1;2;3m$/,
		);
		expect(renderAgentNameLabel("Reviewer", "purple", theme)).toMatch(/\u001b\[39m\u001b\[49m$/);
		expect(renderAgentNameLabel("Agent", undefined, theme, { fallbackColor: "toolTitle", bold: true })).toBe(
			"<toolTitle>*Agent*</toolTitle>",
		);
		expect(renderAgentNameLabel("Agent", "invalid", theme, { fallbackColor: "muted" })).toBe("<muted>Agent</muted>");
	});
});
