import { afterEach, describe, expect, it, vi } from "vitest";
import { groupAlive, pidAlive } from "../../src/core/group.ts";
import { isLive } from "../../src/format.ts";
import { isLiveStatus, type ProcessStatus } from "../../src/types.ts";
import { info } from "../facade/fakes.ts";

afterEach(() => vi.restoreAllMocks());
const errno = (code: string) => Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

describe("pidAlive and groupAlive", () => {
	it("probes pid and -pgid with signal 0", () => {
		const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
		expect([pidAlive(1234), groupAlive(5678)]).toEqual([true, true]);
		expect(killSpy.mock.calls).toEqual([[1234, 0], [-5678, 0]]);
	});
	it("preserves ESRCH, EPERM, and rethrow semantics for both helpers", () => {
		const killSpy = vi.spyOn(process, "kill");
		killSpy.mockImplementation(() => { throw errno("ESRCH"); });
		expect([pidAlive(42), groupAlive(42)]).toEqual([false, false]);
		killSpy.mockImplementation(() => { throw errno("EPERM"); });
		expect([pidAlive(42), groupAlive(42)]).toEqual([true, true]);
		const unexpected = errno("EINVAL");
		killSpy.mockImplementation(() => { throw unexpected; });
		expect(() => pidAlive(42)).toThrow(unexpected);
		expect(() => groupAlive(42)).toThrow(unexpected);
	});
});

describe("isLiveStatus", () => {
	it.each<[ProcessStatus, boolean]>([
		["starting", true], ["running", true], ["ready", true], ["stopping", true], ["exited", false], ["stopped", false],
	])("classifies %s as live=%s consistently with format.isLive", (status, expected) => {
		expect([isLiveStatus(status), isLive(info({ status, pid: 1 }))]).toEqual([expected, expected]);
	});
});
