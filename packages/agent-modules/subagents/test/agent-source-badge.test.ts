import { describe, expect, it } from "vitest";
import { rowDescription, sourceIndicator, sourceLegend } from "../src/agent-source-badge.js";
import type { AgentConfig } from "../src/types.js";

const cfg = (partial: Partial<AgentConfig>) => ({ description: "d", prompt: "p", ...partial }) as AgentConfig;

describe("agent-source-badge", () => {
	it.each([
		[cfg({ source: "project" }), "•  "],
		[cfg({ source: "global" }), "◦  "],
		[cfg({ source: "package" }), "▪  "],
		[cfg({ isDefault: true }), "   "],
		[undefined, "   "],
		[cfg({ source: "project", enabled: false }), "✕• "],
		[cfg({ source: "global", enabled: false }), "✕◦ "],
		[cfg({ source: "package", enabled: false }), "✕▪ "],
		[cfg({ isDefault: true, enabled: false }), "✕  "],
	] as const)("sourceIndicator(%j) -> %j", (input, expected) => {
		expect(sourceIndicator(input)).toBe(expected);
	});

	it.each([
		[[cfg({ source: "package" })], "▪ = package"],
		[[cfg({ source: "global" })], "◦ = global"],
		[[cfg({ source: "project" })], "• = project"],
		[[cfg({ isDefault: true }), cfg({ isDefault: true }), undefined], ""],
		[
			[cfg({ isDefault: true }), cfg({ source: "package" }), cfg({ source: "global", enabled: false }), cfg({ source: "project" })],
			"• = project  ◦ = global  ▪ = package  ✕ = disabled",
		],
		[[cfg({ isDefault: true, enabled: false })], "✕ = disabled"],
	] as const)("sourceLegend(%#) -> %j", (roster, expected) => {
		expect(sourceLegend([...roster])).toBe(expected);
	});

	it.each([
		["reviewer", cfg({ source: "package", description: "Reviews a diff" }), "@acme/tools", "@acme/tools · Reviews a diff"],
		["reviewer", cfg({ source: "project", description: "Reviews a diff" }), undefined, "Reviews a diff"],
		["reviewer", cfg({ source: "package", enabled: false }), "@acme/tools", "@acme/tools · (disabled)"],
		["reviewer", cfg({ source: "package", enabled: false }), undefined, "(disabled)"],
		["reviewer", { prompt: "p" } as unknown as AgentConfig, undefined, "reviewer"],
		["reviewer", undefined, undefined, "reviewer"],
	] as const)("rowDescription(%s, %#) -> %j", (name, config, pkg, expected) => {
		expect(rowDescription(name, config, pkg)).toBe(expected);
	});
});
