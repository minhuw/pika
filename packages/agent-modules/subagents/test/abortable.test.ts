import { describe, expect, it, vi } from "vitest";
import { abortable } from "../src/abortable.js";

async function withUnhandledRejectionSpy(fn: () => Promise<void>): Promise<unknown[]> {
	const seen: unknown[] = [];
	const prior = process.listeners("unhandledRejection");
	process.removeAllListeners("unhandledRejection");
	const capture = (reason: unknown) => {
		seen.push(reason);
	};
	process.on("unhandledRejection", capture);
	try {
		await fn();
		await new Promise((r) => setTimeout(r, 20));
	} finally {
		process.off("unhandledRejection", capture);
		for (const l of prior) process.on("unhandledRejection", l as never);
	}
	return seen;
}

describe("abortable", () => {
	it("passes through without signal, resolves/rejects normally, and rejects on pre- or mid-wait abort", async () => {
		const orig = Promise.resolve("value");
		expect(abortable(orig)).toBe(orig);
		await expect(orig).resolves.toBe("value");

		const pre = new AbortController();
		pre.abort(new Error("gone before we started"));
		await expect(abortable(new Promise(() => {}), pre.signal)).rejects.toThrow("gone before we started");

		const live = new AbortController();
		await expect(abortable(Promise.resolve(42), live.signal)).resolves.toBe(42);
		await expect(abortable(Promise.reject(new Error("work failed")), live.signal)).rejects.toThrow("work failed");

		const pending = abortable(new Promise(() => {}), live.signal);
		live.abort(new Error("user pressed Esc"));
		await expect(pending).rejects.toThrow("user pressed Esc");
	});

	it("absorbs late child rejection/resolution after abort and ignores late aborts after settlement (#159)", async () => {
		const unhandled = await withUnhandledRejectionSpy(async () => {
			const c1 = new AbortController();
			let failChild!: (e: unknown) => void;
			const p1 = abortable(
				new Promise((_r, rej) => {
					failChild = rej;
				}),
				c1.signal,
			);
			c1.abort(new Error("stopped waiting"));
			await expect(p1).rejects.toThrow("stopped waiting");
			failChild(new Error("child died later"));

			const c2 = new AbortController();
			let finishChild!: (v: string) => void;
			const childWork = new Promise<string>((res) => {
				finishChild = res;
			});
			const p2 = abortable(childWork, c2.signal);
			c2.abort(new Error("stopped waiting"));
			await expect(p2).rejects.toThrow("stopped waiting");
			finishChild("child finished anyway");
			await expect(childWork).resolves.toBe("child finished anyway");

			const c3 = new AbortController();
			await expect(abortable(Promise.resolve("done"), c3.signal)).resolves.toBe("done");
			c3.abort(new Error("much later"));
			await new Promise((r) => setTimeout(r, 5));
		});
		expect(unhandled).toEqual([]);
	});

	it("removes abort listeners on resolve, reject, and repeated waits on a shared signal", async () => {
		const c1 = new AbortController();
		const r1 = vi.spyOn(c1.signal, "removeEventListener");
		await abortable(Promise.resolve("done"), c1.signal);
		expect(r1).toHaveBeenCalledWith("abort", expect.any(Function));

		const c2 = new AbortController();
		const r2 = vi.spyOn(c2.signal, "removeEventListener");
		await expect(abortable(Promise.reject(new Error("nope")), c2.signal)).rejects.toThrow();
		expect(r2).toHaveBeenCalledWith("abort", expect.any(Function));

		const shared = new AbortController();
		const rShared = vi.spyOn(shared.signal, "removeEventListener");
		for (let i = 0; i < 20; i++) await abortable(Promise.resolve(i), shared.signal);
		expect(rShared).toHaveBeenCalledTimes(20);
	});
});
