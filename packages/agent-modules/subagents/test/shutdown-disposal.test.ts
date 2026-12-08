import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupJoinManager } from "../src/group-join.js";
import subagentsExtension from "../src/index.js";
import { AgentWidget } from "../src/ui/agent-widget.js";
import * as fx from "./helpers/suite-b-fixtures.js";

describe("session_shutdown disposes activation-owned resources (#256)", () => {
	let env: fx.Hermetic;
	beforeEach(() => void (env = fx.hermeticDir({ settings: { schedulingEnabled: false } })));
	afterEach(() => {
		env.restore();
		vi.restoreAllMocks();
	});

	it("disposes widget and group-join manager on shutdown, not on session_before_switch", async () => {
		const { pi, lifecycle } = fx.makePi();
		const widgetDispose = vi.spyOn(AgentWidget.prototype, "dispose");
		const groupJoinDispose = vi.spyOn(GroupJoinManager.prototype, "dispose");
		subagentsExtension(pi);
		await lifecycle.get("session_before_switch")?.();
		expect(widgetDispose).not.toHaveBeenCalled();
		expect(groupJoinDispose).not.toHaveBeenCalled();
		await lifecycle.get("session_shutdown")?.({}, fx.ctx());
		expect(widgetDispose).toHaveBeenCalledTimes(1);
		expect(groupJoinDispose).toHaveBeenCalledTimes(1);
	});
});
