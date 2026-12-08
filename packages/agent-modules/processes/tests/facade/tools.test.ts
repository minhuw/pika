import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COALESCE_MS } from "../../src/notify.ts";
import { sharedState } from "../../src/state.ts";
import { registerTools, resolveProcessCwd } from "../../src/tools.ts";
import { createCtx, createPi, FakeManager, type FakePi, info, resetShared, trackUserStops, withFakeTimers } from "./fakes.ts";

let project: string;
let outside: string;
let pi: FakePi;
let manager: FakeManager;
let ctx: ReturnType<typeof createCtx>;
const run = (name: string, params: unknown) => pi.tools.get(name)!.execute("call", params, undefined, undefined, ctx);

beforeEach(() => {
	resetShared();
	const root = join(process.cwd(), ".pi", "scratch");
	mkdirSync(root, { recursive: true });
	[project, outside] = [mkdtempSync(join(root, "processes-test-")), mkdtempSync(join(root, "processes-outside-"))];
	mkdirSync(join(project, "app"));
	[pi, manager, ctx] = [createPi(), new FakeManager(), createCtx("session-a", { cwd: project })];
	registerTools(pi.api, () => manager);
});
afterEach(() => { rmSync(project, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });

describe("resolveProcessCwd", () => {
	it("accepts the session dir, its subdirectories, and the temp dir", () => {
		expect([undefined, "app", "@app", tmpdir()].map((p) => resolveProcessCwd(project, p))).toEqual([realpathSync(project), realpathSync(join(project, "app")), realpathSync(join(project, "app")), realpathSync(tmpdir())]);
	});
	it("accepts ..-prefixed subdirectories inside the session dir", () => {
		const [sub, inner] = [join(project, "..sub"), join(project, "..sub", "inner")];
		mkdirSync(inner, { recursive: true });
		expect([resolveProcessCwd(project, "..sub"), resolveProcessCwd(project, "..sub/inner")]).toEqual([realpathSync(sub), realpathSync(inner)]);
	});
	it("rejects missing directories and escapes, symlinked ones included", () => {
		expect(() => resolveProcessCwd(project, "missing")).toThrow(/does not exist/);
		symlinkSync(outside, join(project, "link"));
		for (const bad of [outside, "..", "../", `../${basename(outside)}`, "link"]) expect(() => resolveProcessCwd(project, bad)).toThrow(/outside/);
	});
	it("rejects regular files and symlinks to files", () => {
		const file = join(project, "file.txt");
		writeFileSync(file, "hello");
		symlinkSync(file, join(project, "file-link"));
		for (const bad of ["file.txt", "file-link"]) expect(() => resolveProcessCwd(project, bad)).toThrow(/not a directory/);
	});
});

describe("process_start", () => {
	it("passes the owner, the resolved cwd, and service readiness", async () => {
		const text = (await run("process_start", { command: "npm run dev", cwd: "app", ready: { port: 5173 }, errorPattern: "ERROR" })).content[0].text;
		expect(manager.starts).toEqual([{ command: "npm run dev", cwd: realpathSync(join(project, "app")), owner: "session-a", errorPattern: "ERROR", ready: { port: 5173 } }]);
		for (const s of ["Started dev.", "Log: /logs/p_1.log", "Do not sleep or poll"]) expect(text).toContain(s);
	});
	it('starts kind "task" with readiness disabled and rejects ready for it', async () => {
		await run("process_start", { command: "npm run build", name: "build", kind: "task" });
		expect(manager.starts[0]).toMatchObject({ name: "build", ready: false });
		await expect(run("process_start", { command: "x", kind: "task", ready: { port: 1 } })).rejects.toThrow(/only to kind "service"/);
	});
	it("leaves readiness to the manager's default when omitted", async () => {
		await run("process_start", { command: "vite" });
		expect(manager.starts[0]).not.toHaveProperty("ready");
	});
	it("says when it reused a live process", async () => {
		manager.reused = true;
		expect((await run("process_start", { command: "npm run dev" })).content[0].text).toContain("dev was already running; reused it.");
	});
	it("throws on a cwd outside the session dir", async () => {
		await expect(run("process_start", { command: "x", cwd: outside })).rejects.toThrow(/outside/);
		expect(manager.starts).toEqual([]);
	});
});

describe("other tools", () => {
	it("lists processes as a table", async () => {
		manager.processes = [info({ status: "exited", exitCode: 1, endedAt: 35_000, urls: ["http://127.0.0.1:5173"] })];
		const text = (await run("process_list", {})).content[0].text;
		expect(text).toMatch(/^NAME\s+ID\s+STATUS\s+PID\s+UPTIME\s+URLS\s+EXIT/);
		expect(text).toMatch(/dev\s+p_1\s+exited\s+4242\s+34s\s+http:\/\/127\.0\.0\.1:5173\s+code 1/);
		manager.processes = [];
		expect((await run("process_list", {})).content[0].text).toBe("No processes.");
	});
	it("reads logs with the cursor and paging notes", async () => {
		expect((await run("process_logs", { name: "dev", cursor: 0 })).content[0].text).toBe("one\ntwo\n\nnextCursor: 8\nMore output follows; read again with nextCursor.");
	});
	it("keeps agent process_stop and process_restart exits silent without marking userStops", async () =>
		withFakeTimers(async () => {
			manager.processes = [info()];
			const seen = trackUserStops(manager, pi, ctx);
			await run("process_stop", { name: "dev" });
			await run("process_restart", { name: "dev" });
			vi.advanceTimersByTime(COALESCE_MS);
			expect([seen, sharedState().userStops.size, pi.sent]).toEqual([[undefined, undefined], 0, []]);
		}),
	);
	it("registers waits for the calling session", async () => {
		manager.processes = [info()];
		const res = await run("process_wait", { name: "dev", until: "match", pattern: "compiled", timeoutSeconds: 30 });
		expect([manager.waits, sharedState().waits.get("w_1"), res.content[0].text.includes("end your turn")]).toEqual([[{ idOrName: "p_1", options: { until: "match", pattern: "compiled", timeoutSeconds: 30 } }], "session-a", true]);
		await expect(run("process_wait", { name: "dev", until: "match" })).rejects.toThrow(/requires pattern/);
		await expect(run("process_wait", { name: "nope", until: "exit" })).rejects.toThrow(/Unknown process/);
	});
});
