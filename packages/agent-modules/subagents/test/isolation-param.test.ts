import { describe, expect, it } from "vitest";
import { isolationParam } from "../src/invocation-config.js";

describe("isolationParam", () => {
	const schema = (enabled: boolean) => isolationParam(enabled).isolation as { anyOf?: { const?: string }[] } | undefined;

	it("offers 'off' first alongside 'worktree' and warns about uncommitted/staged work", () => {
		const built = schema(true);
		const values = built?.anyOf?.map((v) => v.const);
		expect(values).toContain("off");
		expect(values).toContain("worktree");
		expect(values?.[0]).toBe("off");
		expect(JSON.stringify(built)).toMatch(/uncommitted or staged/);
	});

	it("omits the parameter entirely when worktrees are disabled", () => {
		expect(isolationParam(false)).toEqual({});
	});
});
