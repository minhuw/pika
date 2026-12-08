import { beforeEach, describe, expect, it } from "vitest";
import { getDefaultMaxTurns, getGraceTurns, normalizeMaxTurns, setDefaultMaxTurns, setGraceTurns } from "../src/agent-runner.js";

describe("agent-runner turn limit settings", () => {
	beforeEach(() => {
		setDefaultMaxTurns(undefined);
		setGraceTurns(5);
	});

	it.each([
		[undefined, undefined],
		[30, 30],
		[1, 1],
		[0, undefined],
		[-10, 1],
	])("setDefaultMaxTurns(%j) -> %j", (input, expected) => {
		setDefaultMaxTurns(input);
		expect(getDefaultMaxTurns()).toBe(expected);
	});

	it("resets defaultMaxTurns to undefined after being set", () => {
		setDefaultMaxTurns(50);
		expect(getDefaultMaxTurns()).toBe(50);
		setDefaultMaxTurns(undefined);
		expect(getDefaultMaxTurns()).toBeUndefined();
	});

	it.each([
		[undefined, undefined],
		[0, undefined],
		[7, 7],
		[-3, 1],
	])("normalizeMaxTurns(%j) -> %j", (input, expected) => {
		expect(normalizeMaxTurns(input)).toBe(expected);
	});

	it.each([
		[undefined, 5],
		[10, 10],
		[1, 1],
		[0, 1],
		[-5, 1],
	])("setGraceTurns(%j) -> %j", (input, expected) => {
		if (input !== undefined) setGraceTurns(input);
		expect(getGraceTurns()).toBe(expected);
	});
});
