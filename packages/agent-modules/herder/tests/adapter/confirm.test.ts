import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	confirmDelivery,
	confirmLong,
	reviewGoal,
	STRUCTURED_UI_KEY,
	type HerderReviewPayload,
} from "../../src/adapter/confirm.ts";

afterEach(() => {
	delete (globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY];
});

function makeCtx(overrides: {
	confirm?: ReturnType<typeof vi.fn>;
	input?: ReturnType<typeof vi.fn>;
} = {}) {
	const confirm = overrides.confirm ?? vi.fn(async () => true);
	const input = overrides.input ?? vi.fn(async () => undefined);
	const ctx = {
		mode: "rpc",
		hasUI: true,
		ui: { confirm, input },
	} as unknown as ExtensionContext;
	return { ctx, confirm, input };
}

describe("herder confirmLong / confirmDelivery / reviewGoal", () => {
	it("falls back to ctx.ui.confirm when Symbol.for('pi-pika.structured-ui') is absent", async () => {
		const confirm = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
		const { ctx } = makeCtx({ confirm });

		await expect(confirmLong(ctx, "Approve?", "Long body")).resolves.toBe(true);
		await expect(confirmDelivery(ctx, "Deliver?", "Summary text")).resolves.toBe(true);
		await expect(reviewGoal(ctx, "Approve goal", "# Goal\n\nShip it.", "Frozen once approved.")).resolves.toEqual({
			choice: "approve",
		});

		expect(confirm).toHaveBeenCalledTimes(3);
		expect(confirm.mock.calls[2]?.[0]).toBe("Approve goal");
		expect(confirm.mock.calls[2]?.[1]).toBe("# Goal\n\nShip it.\n\nFrozen once approved.");
	});

	it("returns reject when headless ctx.ui.confirm declines goal review", async () => {
		const { ctx } = makeCtx({ confirm: vi.fn(async () => false) });
		await expect(reviewGoal(ctx, "Approve goal", "# Goal")).resolves.toEqual({ choice: "reject" });
	});

	it("routes confirmLong, confirmDelivery, and reviewGoal through Symbol.for('pi-pika.structured-ui') as herder_review", async () => {
		const payloads: HerderReviewPayload[] = [];
		const request = vi.fn(async (kind: string, payload: unknown) => {
			expect(kind).toBe("herder_review");
			payloads.push(payload as HerderReviewPayload);
			const p = payload as HerderReviewPayload;
			if (p.variant === "confirm") return { approved: true };
			if (p.variant === "delivery") return false;
			return { choice: "reject", note: "Add rollback test" };
		});
		(globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] = { request };
		const { ctx, confirm } = makeCtx();

		await expect(confirmLong(ctx, "Continue?", "Details")).resolves.toBe(true);
		await expect(confirmDelivery(ctx, "Deliver?", "2 files changed")).resolves.toBe(false);
		await expect(reviewGoal(ctx, "Goal", "# Goal", "Frozen.")).resolves.toEqual({
			choice: "reject",
			note: "Add rollback test",
		});

		expect(confirm).not.toHaveBeenCalled();
		expect(payloads).toEqual([
			{ variant: "confirm", title: "Continue?", body: "Details" },
			{ variant: "delivery", title: "Deliver?", summary: "2 files changed" },
			{ variant: "goal", title: "Goal", goalMarkdown: "# Goal", footerNote: "Frozen." },
		]);
	});

	it("prompts ctx.ui.input when herder_review returns reject_note without an inline note", async () => {
		(globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] = vi.fn(async () => "reject_note");
		const input = vi.fn(async () => "  Need benchmarks  ");
		const { ctx } = makeCtx({ input });

		await expect(reviewGoal(ctx, "Goal", "# Goal")).resolves.toEqual({
			choice: "reject",
			note: "Need benchmarks",
		});
		expect(input).toHaveBeenCalledTimes(1);
	});

	it("returns undefined immediately when signal is aborted", async () => {
		const request = vi.fn();
		(globalThis as Record<symbol, unknown>)[STRUCTURED_UI_KEY] = { request };
		const { ctx, confirm } = makeCtx();
		const controller = new AbortController();
		controller.abort();

		await expect(confirmLong(ctx, "T", "B", controller.signal)).resolves.toBeUndefined();
		await expect(confirmDelivery(ctx, "T", "S", controller.signal)).resolves.toBeUndefined();
		await expect(reviewGoal(ctx, "T", "G", "F", controller.signal)).resolves.toBeUndefined();
		expect(request).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
	});
});
