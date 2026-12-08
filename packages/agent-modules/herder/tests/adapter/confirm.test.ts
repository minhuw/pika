import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { confirmDelivery, confirmLong, reviewGoal, STRUCTURED_UI_KEY, type HerderReviewPayload } from "../../src/adapter/confirm.ts";
import { withGlobalKey, withStructuredUi } from "../support/helpers.ts";

const makeCtx = (confirm = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true), input = vi.fn(async () => undefined as string | undefined)) =>
	({ ctx: { mode: "rpc", hasUI: true, ui: { confirm, input } } as unknown as ExtensionContext, confirm, input });

describe("herder confirmLong / confirmDelivery / reviewGoal", () => {
	it("falls back to ctx.ui.confirm when Symbol.for('pi-pika.structured-ui') is absent", async () => {
		const { ctx, confirm } = makeCtx();
		expect(await Promise.all([confirmLong(ctx, "Approve?", "Long body"), confirmDelivery(ctx, "Deliver?", "Summary text"), reviewGoal(ctx, "Approve goal", "# Goal\n\nShip it.", "Frozen once approved.")]))
			.toEqual([true, true, { choice: "approve" }]);
		expect([confirm.mock.calls.length, confirm.mock.calls[2]?.slice(0, 2)]).toEqual([3, ["Approve goal", "# Goal\n\nShip it.\n\nFrozen once approved."]]);
		await expect(reviewGoal(makeCtx(vi.fn(async () => false)).ctx, "Approve goal", "# Goal")).resolves.toEqual({ choice: "reject" });
	});

	it("routes through Symbol.for('pi-pika.structured-ui') as herder_review and prompts ctx.ui.input for reject_note", async () => {
		const payloads: HerderReviewPayload[] = [];
		const request = vi.fn(async (kind: string, payload: unknown) => {
			expect(kind).toBe("herder_review");
			const p = payload as HerderReviewPayload;
			payloads.push(p);
			return p.variant === "confirm" ? { approved: true } : p.variant === "delivery" ? false : { choice: "reject", note: "Add rollback test" };
		});
		await withGlobalKey(STRUCTURED_UI_KEY, { request }, async () => {
			const { ctx, confirm } = makeCtx();
			expect(await Promise.all([confirmLong(ctx, "Continue?", "Details"), confirmDelivery(ctx, "Deliver?", "2 files changed"), reviewGoal(ctx, "Goal", "# Goal", "Frozen.")]))
				.toEqual([true, false, { choice: "reject", note: "Add rollback test" }]);
			expect(confirm).not.toHaveBeenCalled();
			expect(payloads).toEqual([
				{ variant: "confirm", title: "Continue?", body: "Details" },
				{ variant: "delivery", title: "Deliver?", summary: "2 files changed" },
				{ variant: "goal", title: "Goal", goalMarkdown: "# Goal", footerNote: "Frozen." },
			]);
		});
		await withStructuredUi(vi.fn(async () => "reject_note"), async () => {
			const { ctx, input } = makeCtx(undefined, vi.fn(async () => "  Need benchmarks  "));
			expect([await reviewGoal(ctx, "Goal", "# Goal"), input.mock.calls.length]).toEqual([{ choice: "reject", note: "Need benchmarks" }, 1]);
		});
	});

	it("returns undefined immediately when signal is aborted", async () => {
		const request = vi.fn();
		await withGlobalKey(STRUCTURED_UI_KEY, { request }, async () => {
			const { ctx, confirm } = makeCtx(), c = new AbortController();
			c.abort();
			expect(await Promise.all([confirmLong(ctx, "T", "B", c.signal), confirmDelivery(ctx, "T", "S", c.signal), reviewGoal(ctx, "T", "G", "F", c.signal)])).toEqual([undefined, undefined, undefined]);
			expect([request.mock.calls.length, confirm.mock.calls.length]).toEqual([0, 0]);
		});
	});
});
