import { beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIONS, CLEAR, processLabel, registerPsCommand } from "../../src/commands.ts";
import { COALESCE_MS } from "../../src/notify.ts";
import { sharedState } from "../../src/state.ts";
import { createCtx, createPi, FakeManager, info, resetShared, trackUserStops, withFakeTimers } from "./fakes.ts";

beforeEach(resetShared);
function setup(ctxOverrides: Record<string, unknown> = {}) {
	const [pi, manager, ctx] = [createPi(), new FakeManager(), createCtx("session-a", ctxOverrides)];
	manager.processes = [info()];
	registerPsCommand(pi.api, () => manager);
	const pick = (...vals: (string | undefined)[]) => { for (const v of vals) ctx.ui.select.mockResolvedValueOnce(v); };
	return { pi, manager, ctx, pick, run: () => pi.commands.get("ps")!.handler("", ctx) };
}

describe("/ps", () => {
	it("prints the table without a UI", async () => {
		const { ctx, run } = setup({ hasUI: false });
		await run();
		expect(ctx.ui.notify.mock.calls[0]![0]).toMatch(/^NAME\s+ID/);
		expect(ctx.ui.select).not.toHaveBeenCalled();
	});
	it.each([true, false])("shows an attached run only once it is detached (UI: %s)", async (hasUI) => {
		const { manager, ctx, run } = setup({ hasUI });
		const shown = () => (hasUI ? ctx.ui.select.mock.lastCall![1].join("\n") : ctx.ui.notify.mock.lastCall![0]);
		manager.processes = [info(), info({ id: "p_2", name: "build", attached: true })];
		await run();
		expect(shown()).toContain("p_1");
		expect(shown()).not.toContain("p_2");
		manager.detach("p_2");
		await run();
		expect(shown()).toContain("p_2");
	});
	it("offers Clear finished only when something finished", async () => {
		const { manager, ctx, pick, run } = setup();
		pick(undefined);
		await run();
		expect(ctx.ui.select.mock.calls[0]![1]).toEqual([processLabel(manager.processes[0]!)]);
		manager.processes.push(info({ id: "p_2", status: "exited", exitCode: 0 }));
		pick(CLEAR);
		await run();
		expect([ctx.ui.select.mock.calls[1]![1].at(-1), ctx.ui.notify.mock.calls.at(-1)]).toEqual([CLEAR, ["Cleared 0 finished processes.", "info"]]);
	});
	it.each([["stop", ACTIONS.stop, "dev: terminated.", true], ["restart", ACTIONS.restart, "Restarted dev (pid 4242).", false]] as const)(
		"%s via /ps emits stopped by the user without a turn",
		async (_label, action, expectedNotify, needsConfirm) =>
			withFakeTimers(async () => {
				const { pi, manager, ctx, pick, run } = setup();
				const [seen, label] = [trackUserStops(manager, pi, ctx), processLabel(manager.processes[0]!)];
				if (needsConfirm) {
					pick(label, action);
					ctx.ui.confirm.mockResolvedValueOnce(false);
					await run();
					vi.advanceTimersByTime(COALESCE_MS);
					expect([seen, pi.sent]).toEqual([[], []]);
					ctx.ui.confirm.mockResolvedValueOnce(true);
				}
				pick(label, action);
				await run();
				vi.advanceTimersByTime(COALESCE_MS);
				expect([seen, sharedState().userStops.size, ctx.ui.notify.mock.calls.at(-1)]).toEqual([[1], 0, [expectedNotify, "info"]]);
				expect(pi.sent).toEqual([{ message: expect.objectContaining({ content: "[process dev] stopped by the user (signal SIGTERM)" }), options: { deliverAs: "steer", triggerTurn: false } }]);
			}),
	);
	it("labels processes", () => {
		expect([processLabel(info({ status: "ready", urls: ["http://127.0.0.1:3000"] })), processLabel(info({ status: "exited", exitCode: 1, pid: undefined }))]).toEqual(["dev  p_1  ready  pid 4242  http://127.0.0.1:3000", "dev  p_1  exited (code 1)"]);
	});
	it("strips terminal sequences from shown logs", async () => {
		const { manager, ctx, pick, run } = setup({ mode: "rpc" });
		manager.logs = async () => ({ lines: ["\x1b[32mok\x1b[0m\x07 done\r", "\x1b]0;title\x07next\tline"], nextCursor: 0, truncated: false, more: false });
		pick(processLabel(manager.processes[0]!), ACTIONS.logs);
		await run();
		expect(ctx.ui.notify).toHaveBeenLastCalledWith("dev · /logs/p_1.log\nok done\nnext\tline", "info");
	});
});
