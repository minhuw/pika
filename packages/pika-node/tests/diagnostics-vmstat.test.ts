/**
 * macOS `vm_stat` available-memory parsing in `node.diagnostics`:
 * `os.freemem()` counts only free pages, so a healthy Mac with a large file cache in
 * inactive/purgeable pages reads as ~99% used (RED). Real availability is
 * `(free + inactive + speculative + purgeable) * pageSize`, clamped to `[0, totalBytes]`.
 */
import { describe, expect, it } from "vitest";
import { parseDarwinVmStat, resolveHostFreeMemBytes } from "../src/diagnostics.ts";

const TOTAL = 16 * 1024 ** 3;

function vmStat(pageSize: number, pages: Record<string, number>): string {
	const lines = [
		`Mach Virtual Memory Statistics: (page size of ${pageSize} bytes)`,
		...Object.entries(pages).map(([label, value]) => `Pages ${label}:`.padEnd(38, " ") + `${value}.`),
	];
	return lines.join("\n");
}

describe("parseDarwinVmStat", () => {
	it("counts free + inactive + speculative + purgeable on Apple Silicon (16 KiB pages)", () => {
		const stdout = vmStat(16384, { free: 100_000, active: 400_000, inactive: 300_000, speculative: 1_000, purgeable: 4_096 });
		// (100000 + 300000 + 1000 + 4096) * 16384
		expect(parseDarwinVmStat(stdout, TOTAL)).toBe(405_096 * 16_384);
	});

	it("counts the same counters on Intel (4 KiB pages) and treats missing purgeable as zero", () => {
		const stdout = vmStat(4096, { free: 500_000, inactive: 1_000_000, speculative: 2_000 });
		expect(parseDarwinVmStat(stdout, TOTAL)).toBe(1_502_000 * 4_096);
	});

	it("never exceeds totalBytes", () => {
		const stdout = vmStat(16384, { free: 10_000_000, inactive: 10_000_000, speculative: 0, purgeable: 0 });
		expect(parseDarwinVmStat(stdout, TOTAL)).toBe(TOTAL);
	});

	it("returns undefined on malformed output so callers fall back", () => {
		expect(parseDarwinVmStat("", TOTAL)).toBeUndefined();
		expect(parseDarwinVmStat("not vm_stat output at all", TOTAL)).toBeUndefined();
		// Missing page-size header.
		expect(parseDarwinVmStat("Pages free: 10.\nPages inactive: 10.\nPages speculative: 0.", TOTAL)).toBeUndefined();
		// Missing a required counter.
		expect(parseDarwinVmStat(vmStat(16384, { free: 10, inactive: 10 }), TOTAL)).toBeUndefined();
		// Non-finite total.
		expect(parseDarwinVmStat(vmStat(16384, { free: 10, inactive: 10, speculative: 0 }), 0)).toBeUndefined();
		expect(parseDarwinVmStat(vmStat(16384, { free: 10, inactive: 10, speculative: 0 }), Number.NaN)).toBeUndefined();
	});
});

describe("resolveHostFreeMemBytes", () => {
	it("uses vm_stat availability on darwin", () => {
		const stdout = vmStat(16384, { free: 100_000, inactive: 300_000, speculative: 1_000, purgeable: 4_096 });
		expect(resolveHostFreeMemBytes({ platform: "darwin", vmStatStdout: stdout, totalBytes: TOTAL, fallbackFreeBytes: 123 }))
			.toBe(405_096 * 16_384);
	});

	it("falls back to os.freemem() when vm_stat fails or is malformed", () => {
		expect(resolveHostFreeMemBytes({ platform: "darwin", vmStatStdout: null, totalBytes: TOTAL, fallbackFreeBytes: 777 })).toBe(777);
		expect(resolveHostFreeMemBytes({ platform: "darwin", vmStatStdout: "garbage", totalBytes: TOTAL, fallbackFreeBytes: 777 })).toBe(777);
	});

	it("ignores vm_stat on non-darwin platforms", () => {
		const stdout = vmStat(16384, { free: 100_000, inactive: 300_000, speculative: 1_000 });
		expect(resolveHostFreeMemBytes({ platform: "linux", vmStatStdout: stdout, totalBytes: TOTAL, fallbackFreeBytes: 555 })).toBe(555);
		expect(resolveHostFreeMemBytes({ platform: "win32", vmStatStdout: stdout, totalBytes: TOTAL, fallbackFreeBytes: 555 })).toBe(555);
	});
});
