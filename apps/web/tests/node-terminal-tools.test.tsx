import { createHash } from "node:crypto";
import { type ILink, type SearchResults, Terminal } from "@gkoreli/ghostty-vt-js";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { countedTitle, PaneAlerts, type PaneScreen, paneCounts } from "../src/nodes/alerts";
import { NodeChannel, NodeRequestError } from "../src/nodes/channel";
import { paneCwd } from "../src/nodes/client";
import {
	type AgentInfo,
	type DirEntry,
	fromBase64Url,
	LIMITS,
	type PendingAgentUIRequest,
	type Requests,
	type TerminalInfo,
} from "../src/nodes/contract";
import { NodeFiles } from "../src/nodes/files";
import { fuzzyScore, rankPaths } from "../src/nodes/fuzzy";
import { ensureGhostty } from "../src/nodes/ghostty";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { isFindKey } from "../src/nodes/keys";
import { findPaths, PathChecker, resolvePath } from "../src/nodes/links";
import { clipboardImage, pasteText, shellQuote } from "../src/nodes/paste";
import { QuickOpen } from "../src/nodes/QuickOpen";
import { Sha256 } from "../src/nodes/sha256";
import { TERMINAL_OPTIONS, TerminalView } from "../src/nodes/TerminalView";
import { UploadCancelled, type UploadRequest, uploadFiles, uploadName } from "../src/nodes/upload";
import { FakeFs } from "./support/fakeFs";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { DEFAULT_HOME, makeAgent, makeNodeView, makeTerminal } from "./support/workspace";

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const UPLOAD_DIR = `${DEFAULT_HOME}/.pika-node/uploads/2026-11-12`;
const term = (id: string, extra: Partial<TerminalInfo> = {}): TerminalInfo =>
	makeTerminal(id, { title: `title ${id}`, cwd: DEFAULT_HOME, pid: 1, createdAt: 1, argv: [], ...extra });
const node = (id: string, terminals: TerminalInfo[], agents: AgentInfo[] = []) => makeNodeView(id, agents, { ready: false, terminals });
const blobOf = (length: number, seed = 1) => {
	const bytes = Uint8Array.from({ length }, (_, i) => (i * seed + 13) & 0xff);
	return { blob: new Blob([bytes]), bytes };
};

describe("Sha256", () => {
	it("matches node's SHA-256 for any length and any way of splitting the input", () => {
		const data = Uint8Array.from({ length: 1_000 }, (_, i) => (i * 31 + 7) & 0xff);
		for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 999, 1_000]) {
			const input = data.subarray(0, length);
			expect(new Sha256().update(input).hex(), `length ${length}`).toBe(sha(input));
			for (const step of [1, 3, 64, 100]) {
				const hash = new Sha256();
				for (let at = 0; at < length; at += step) hash.update(input.subarray(at, at + step));
				expect(hash.hex(), `length ${length} in steps of ${step}`).toBe(sha(input));
			}
		}
	});

	it("takes no input after its digest", () => {
		const hash = new Sha256();
		hash.hex();
		expect(() => hash.update(new Uint8Array(1))).toThrow();
		expect(() => hash.hex()).toThrow();
	});
});

function fakeUploads() {
	const calls: { type: string; params: Record<string, unknown> }[] = [];
	const uploads = new Map<string, { name: string; size: number; data: Uint8Array }>();
	const finished = new Map<string, Uint8Array>();
	let ids = 0;
	let onChunk: (offset: number) => void = () => {};
	const request = (async (type: keyof Requests, params: Record<string, unknown>) => {
		calls.push({ type, params });
		const id = params.upload as string;
		if (type === "fs.uploadStart") {
			const upload = `u${++ids}`;
			uploads.set(upload, { name: params.name as string, size: params.size as number, data: new Uint8Array(0) });
			return { upload, path: `${UPLOAD_DIR}/${params.name as string}` };
		}
		if (type === "fs.uploadChunk") {
			const entry = uploads.get(id)!;
			if (params.offset !== entry.data.length) throw new NodeRequestError({ code: "invalid", message: "out of order" });
			const bytes = fromBase64Url(params.data as string)!;
			expect(bytes.length).toBeLessThanOrEqual(LIMITS.maxUploadChunkBytes);
			const joined = new Uint8Array(entry.data.length + bytes.length);
			joined.set(entry.data);
			joined.set(bytes, entry.data.length);
			entry.data = joined;
			if (entry.data.length > entry.size) throw new NodeRequestError({ code: "too_large", message: "over the size" });
			onChunk(params.offset as number);
			return { received: entry.data.length };
		}
		if (type === "fs.uploadFinish") {
			const entry = uploads.get(id)!;
			uploads.delete(id);
			if (sha(entry.data) !== params.hash) throw new NodeRequestError({ code: "conflict", message: "hash mismatch" });
			const path = `${UPLOAD_DIR}/${entry.name}`;
			finished.set(path, entry.data);
			return { path, stat: { size: entry.data.length, mtimeMs: 1, hash: params.hash as string } };
		}
		if (type === "fs.uploadCancel") return (uploads.delete(id), {});
		throw new Error(`unexpected ${type}`);
	}) as unknown as UploadRequest;
	return {
		request,
		calls,
		uploads,
		finished,
		setOnChunk: (fn: (o: number) => void) => (onChunk = fn),
		types: () => calls.map((c) => c.type),
		offsets: () => calls.filter((c) => c.type === "fs.uploadChunk").map((c) => c.params.offset),
	};
}

describe("uploadFiles", () => {
	const item = (n: number, name = "x", seed = 1) => ({ ...blobOf(n, seed), name });

	it("sends each file in ordered chunks with its SHA-256, and reports progress", async () => {
		const fake = fakeUploads();
		const [first, second] = [item(2_500, "a.bin", 3), item(10, "b.bin", 5)];
		const progress: { index: number; sent: number }[] = [];
		const done = await uploadFiles(fake.request, [first, second], {
			chunkBytes: 1_000,
			onProgress: ({ index, sent }) => progress.push({ index, sent }),
		});
		expect(done.map((x) => x.path)).toEqual([`${UPLOAD_DIR}/a.bin`, `${UPLOAD_DIR}/b.bin`]);
		expect([...fake.finished.values()]).toEqual([first.bytes, second.bytes]);
		expect(fake.offsets()).toEqual([0, 1_000, 2_000, 0]);
		expect(fake.calls.find((c) => c.type === "fs.uploadFinish")!.params.hash).toBe(sha(first.bytes));
		expect(progress.at(-1)).toEqual({ index: 1, sent: 2_510 });
		expect(progress.map((x) => x.sent)).toEqual([0, 1_000, 2_000, 2_500, 2_500, 2_510]);
	});

	it("never sends a chunk over the node's limit", async () => {
		const fake = fakeUploads();
		await uploadFiles(fake.request, [item(LIMITS.maxUploadChunkBytes + 1, "big.bin")], { chunkBytes: LIMITS.maxUploadChunkBytes * 4 });
		expect(fake.offsets()).toEqual([0, LIMITS.maxUploadChunkBytes]);
	});

	it("uploads an empty file with no chunks", async () => {
		const fake = fakeUploads();
		await uploadFiles(fake.request, [{ blob: new Blob([]), name: "empty" }]);
		expect(fake.types()).toEqual(["fs.uploadStart", "fs.uploadFinish"]);
		expect(fake.calls[1]!.params.hash).toBe(sha(""));
	});

	it("cancels between chunks: the node deletes the file in flight, and finished ones stay", async () => {
		const fake = fakeUploads();
		const abort = new AbortController();
		fake.setOnChunk((o) => void (o === 100 && abort.abort()));
		await expect(
			uploadFiles(fake.request, [item(50, "first.bin"), item(500, "second.bin")], { chunkBytes: 100, signal: abort.signal }),
		).rejects.toBeInstanceOf(UploadCancelled);
		expect(fake.types()).toEqual([
			"fs.uploadStart",
			"fs.uploadChunk",
			"fs.uploadFinish",
			"fs.uploadStart",
			"fs.uploadChunk",
			"fs.uploadChunk",
			"fs.uploadCancel",
		]);
		expect(fake.uploads.size).toBe(0);
		expect([...fake.finished.keys()]).toEqual([`${UPLOAD_DIR}/first.bin`]);
	});

	it("does not start once cancelled, and refuses files over the upload limit before sending", async () => {
		const fake = fakeUploads();
		const abort = new AbortController();
		abort.abort();
		await expect(uploadFiles(fake.request, [item(1)], { signal: abort.signal })).rejects.toBeInstanceOf(UploadCancelled);
		const huge = { size: LIMITS.maxUploadBytes + 1, slice: () => new Blob([]) } as unknown as Blob;
		await expect(uploadFiles(fake.request, [{ blob: huge, name: "huge.iso" }])).rejects.toThrow(/256 MiB/);
		expect(fake.calls).toEqual([]);
	});

	it("leaves a refused hash to the node, and cancels after any other failure", async () => {
		const fake = fakeUploads();
		const wrong: UploadRequest = (t, p) =>
			(t === "fs.uploadFinish" ? fake.request(t, { ...p, hash: "0".repeat(64) } as never) : fake.request(t, p)) as never;
		await expect(uploadFiles(wrong, [item(10)])).rejects.toMatchObject({ code: "conflict" });
		expect(fake.types()).not.toContain("fs.uploadCancel");

		const failing = fakeUploads();
		const broken: UploadRequest = (t, p) =>
			(t === "fs.uploadChunk" ? Promise.reject(new NodeRequestError({ code: "io", message: "ENOSPC" })) : failing.request(t, p)) as never;
		await expect(uploadFiles(broken, [item(10)])).rejects.toMatchObject({ code: "io" });
		expect(failing.types()).toEqual(["fs.uploadStart", "fs.uploadCancel"]);
	});
});

describe("uploadName", () => {
	it("makes a base name the node accepts", () => {
		for (const [raw, out] of [
			["report.pdf", "report.pdf"],
			["a/b\x1b[31m.txt", "a_b_[31m.txt"],
			["..", "upload"],
			["  ", "upload"],
		] as const)
			expect(uploadName(raw)).toBe(out);
		const long = uploadName(`${"x".repeat(300)}.tar.gz`);
		expect(long).toHaveLength(255);
		expect(long.endsWith(".gz")).toBe(true);
	});
});

describe("pasteText", () => {
	it("quotes a path for a shell only when it must", () => {
		for (const [raw, out] of [
			[`${DEFAULT_HOME}/a.png`, `${DEFAULT_HOME}/a.png`],
			[`${DEFAULT_HOME}/Screen Shot.png`, `'${DEFAULT_HOME}/Screen Shot.png'`],
			["/tmp/it's $HOME", `'/tmp/it'\\''s $HOME'`],
		] as const)
			expect(shellQuote(raw)).toBe(out);
	});

	it("quotes shell paths and leaves pi paths on separate lines", () => {
		const paths = ["/u/a b.png", "/u/c.txt"];
		expect(pasteText(paths, { pi: false })).toBe("'/u/a b.png' /u/c.txt ");
		expect(pasteText(paths, { pi: true })).toBe("/u/a b.png\n/u/c.txt ");
		expect(pasteText([], { pi: true })).toBe("");
	});

	it("refuses a path that could end the paste early", () => {
		expect(() => pasteText(["/u/x\x1b[201~; rm -rf ~"], { pi: true })).toThrow(/control/);
	});
});

describe("clipboardImage", () => {
	const transfer = (items: { kind: string; type: string; file?: File }[]) =>
		({ items: items.map((x) => ({ kind: x.kind, type: x.type, getAsFile: () => x.file ?? null })) }) as unknown as DataTransfer;

	it("takes the first image pi's read tool reads, named by its type", () => {
		const png = new File([new Uint8Array([0x89, 0x50])], "image.png", { type: "image/png" });
		const when = new Date("2026-11-12T09:08:07.123Z");
		expect(
			clipboardImage(
				transfer([
					{ kind: "string", type: "text/html" },
					{ kind: "file", type: "image/png", file: png },
				]),
				when,
			),
		).toEqual({ blob: png, name: "pasted-2026-11-12-09-08-07.png" });
		expect(clipboardImage(transfer([{ kind: "file", type: "image/jpeg", file: png }]), when)?.name).toMatch(/\.jpg$/);
		for (const type of ["image/svg+xml", "application/pdf"])
			expect(clipboardImage(transfer([{ kind: "file", type, file: png }]))).toBeUndefined();
		expect(clipboardImage(null)).toBeUndefined();
	});
});

describe("findPaths", () => {
	const paths = (line: string) =>
		findPaths(line).map(({ path, line: at, column }) => [path, at, column].filter((p) => p !== undefined).join(":"));

	it("finds paths with grep's and compilers' line and column", () => {
		for (const [line, out] of [
			["src/a.ts:12:const x = 1", ["src/a.ts:12", "x", "1"]],
			[`error at ${DEFAULT_HOME}/b.rs:3:7: expected ;`, ["error", "at", `${DEFAULT_HOME}/b.rs:3:7`, "expected"]],
			["see ~/notes.md, then ./run.sh.", ["see", "~/notes.md", "then", "./run.sh"]],
		] as const)
			expect(paths(line)).toEqual(out);
	});

	it("reads ls output, skipping flags, URLs, and marks", () => {
		for (const [line, out] of [
			["package.json  src/  bin*  link@", ["package.json", "src/", "bin", "link"]],
			["ls -la https://example.com/a.ts .. ~", ["ls", "~"]],
			["(a.ts) 'b.ts' [c.ts]", ["a.ts", "b.ts", "c.ts"]],
			["--- +++ :: ", []],
		] as const)
			expect(paths(line)).toEqual(out);
	});

	it("gives each match's range in the line, the location included", () => {
		const line = "M  src/a.ts:12:3 done";
		const [match] = findPaths(line).filter((x) => x.path === "src/a.ts");
		expect(line.slice(match!.start, match!.end)).toBe("src/a.ts:12:3");
		expect(findPaths("a ".repeat(100), 5)).toHaveLength(5);
	});
});

describe("resolvePath", () => {
	it("resolves against the pane's cwd and the node's home", () => {
		for (const [raw, cwd, out] of [
			["src/a.ts", `${DEFAULT_HOME}/code`, `${DEFAULT_HOME}/code/src/a.ts`],
			["../b/./c.ts", `${DEFAULT_HOME}/code`, `${DEFAULT_HOME}/b/c.ts`],
			["~/x.md", "/tmp", `${DEFAULT_HOME}/x.md`],
			["~", "/tmp", DEFAULT_HOME],
			["/etc//hosts", "/tmp", "/etc/hosts"],
			["../../..", "/a", "/"],
			["~root/.profile", "/tmp", undefined],
		] as const)
			expect(resolvePath(raw, cwd, DEFAULT_HOME)).toBe(out);
	});
});

describe("PathChecker", () => {
	it("lists each directory once per window, and answers what it holds", async () => {
		let now = 0;
		const listed: string[] = [];
		const listing: Record<string, DirEntry[]> = {
			"/p": [
				{ name: "a.ts", kind: "file", size: 1, mtimeMs: 1 },
				{ name: "src", kind: "dir", size: 1, mtimeMs: 1 },
			],
		};
		const checker = new PathChecker(
			async (dir) => {
				listed.push(dir);
				if (!listing[dir]) throw new NodeRequestError({ code: "not_found", message: dir });
				return listing[dir]!;
			},
			{ ttlMs: 1_000, now: () => now },
		);
		expect(await Promise.all([checker.kind("/p/a.ts"), checker.kind("/p/src"), checker.kind("/p/nope")])).toEqual([
			"file",
			"dir",
			undefined,
		]);
		expect(await checker.kind("/missing/x")).toBeUndefined();
		expect(listed).toEqual(["/p", "/missing"]);
		now = 2_000;
		await checker.kind("/p/a.ts");
		expect(listed).toEqual(["/p", "/missing", "/p"]);
		expect(await checker.kind("/")).toBe("dir");
	});
});

describe("quick open ranking", () => {
	const PATHS = [
		"docs/api/parser.md",
		"src/nodes/paste.ts",
		"src/pages/Nodes.tsx",
		"src/nodes/TerminalView.tsx",
		"tests/node-paste.test.ts",
		"src/parse/a/s/t/e.ts",
		"README.md",
	];

	it("needs the query's characters in order, ignoring case and spaces", () => {
		expect(fuzzyScore("pst", "src/nodes/paste.ts")).toBeDefined();
		expect(fuzzyScore("tsp", "src/nodes/paste.ts")).toBeUndefined();
		expect(fuzzyScore("NODES tsx", "src/pages/Nodes.tsx")).toBeDefined();
		expect(fuzzyScore("", "x")).toBe(0);
	});

	it("ranks a base-name match first, then segment starts over scattered letters", () => {
		expect(rankPaths("paste", PATHS).map((x) => x.path)).toEqual([
			"src/nodes/paste.ts",
			"tests/node-paste.test.ts",
			"src/parse/a/s/t/e.ts",
		]);
		for (const [q, top] of [
			["tv", "src/nodes/TerminalView.tsx"],
			["readme", "README.md"],
			["nodes", "src/pages/Nodes.tsx"],
		] as const)
			expect(rankPaths(q, PATHS)[0]!.path).toBe(top);
	});

	it("keeps the listing's order for an empty query, and cuts at the limit", () => {
		expect(rankPaths("", PATHS, 2).map((x) => x.path)).toEqual(PATHS.slice(0, 2));
		expect(rankPaths("s", PATHS, 3)).toHaveLength(3);
	});
});

describe("PaneAlerts", () => {
	const feed = (a: PaneAlerts, agents: AgentInfo[], ctx: PaneScreen, list: TerminalInfo[] = []) =>
		a.update([node("n1", list, agents)], ctx);
	const on = (...ids: string[]): PaneScreen => ({ shown: new Set(ids.map((id) => `n1\nagent:${id}`)) });
	const req = (title: string): PendingAgentUIRequest => ({ id: "req-1", method: "confirm", title, message: title, createdAt: 2 });

	it("alerts when an agent starts waiting or finishes, never for the state it first had", () => {
		const alerts = new PaneAlerts();
		const away = on("a9");
		const ag1 = makeAgent("a1", { name: "Worker 1", runState: "waiting_approval", pendingRequests: [req("Old")] });
		const ag2Running = makeAgent("a2", { name: "Worker 2", runState: "running" });
		const ag2Waiting = makeAgent("a2", { name: "Worker 2", runState: "waiting_approval", pendingRequests: [req("Allow \x1b[31mwrite?")] });
		const ag2Done = makeAgent("a2", { name: "Worker 2", runState: "idle" });
		expect(feed(alerts, [ag1, ag2Running], away)).toEqual([]);
		expect(feed(alerts, [ag1, ag2Waiting], away)).toEqual([
			{ node: "n1", agentId: "a2", kind: "waiting", title: "Worker 2", body: "Allow write?" },
		]);
		expect(feed(alerts, [ag1, ag2Running], away)).toEqual([]);
		expect(feed(alerts, [ag1, ag2Done], away)).toEqual([
			{ node: "n1", agentId: "a2", kind: "done", title: "Worker 2", body: "Finished on n1" },
		]);
		expect(feed(alerts, [ag1, ag2Done], away)).toEqual([]);
	});

	it("stays quiet for an agent whose thread is on screen, one of several too, and alerts for it otherwise", () => {
		const alerts = new PaneAlerts();
		const running = makeAgent("a1", { name: "Worker 1", runState: "running" });
		const done = makeAgent("a1", { name: "Worker 1", runState: "waiting_input" });
		feed(alerts, [running], on());
		expect(feed(alerts, [done], on("a9", "a1"))).toEqual([]);
		feed(alerts, [running], on());
		expect(feed(alerts, [done], on())).toEqual([{ node: "n1", agentId: "a1", kind: "done", title: "Worker 1", body: "Finished on n1" }]);
	});

	it("counts a turn that ends on screen as told although it is unread, and asks the read position for the others", () => {
		const alerts = new PaneAlerts();
		const running = node("n1", [], [makeAgent("a1", { runState: "running" })]);
		const done = node("n1", [], [makeAgent("a1", { runState: "idle" })]);
		const focus = on("a1");
		alerts.update([running], focus);
		const unread = new Set(["n1\nagent:a1"]);
		expect(alerts.update([done], focus, unread)).toEqual([]);
		expect(alerts.update([done], on(), unread)).toEqual([]);
		alerts.update([running], on());
		expect(alerts.update([done], on(), unread)).toMatchObject([{ kind: "done" }]);
		alerts.update([running], focus);
		expect(alerts.update([done], on(), new Set())).toEqual([]);
	});

	it("alerts once when a whole turn completed during a disconnect and is still unread", () => {
		const alerts = new PaneAlerts();
		const done = (completedTurn: number) => node("n1", [], [makeAgent("a1", { runState: "idle", completedTurn })]);
		const unread = new Set(["n1\nagent:a1"]);
		const away = on();
		expect(alerts.update([done(1)], away, unread)).toEqual([]);
		alerts.update([], away, unread);
		expect(alerts.update([done(2)], away, unread)).toMatchObject([{ kind: "done" }]);
		expect(alerts.update([done(2)], away, unread)).toEqual([]);
		expect(alerts.update([done(3)], away, new Set())).toEqual([]);
	});

	it("remembers agents across a reconnect, and ignores archived ones", () => {
		const alerts = new PaneAlerts();
		const hidden = on();
		feed(alerts, [makeAgent("a1", { name: "Worker 1", runState: "running" })], hidden);
		feed(alerts, [], hidden);
		expect(feed(alerts, [makeAgent("a1", { name: "Worker 1", runState: "idle" })], hidden)).toEqual([
			{ node: "n1", agentId: "a1", kind: "done", title: "Worker 1", body: "Finished on n1" },
		]);
		feed(alerts, [makeAgent("a2", { name: "Worker 2", runState: "running" })], hidden);
		expect(feed(alerts, [makeAgent("a2", { name: "Worker 2", runState: "idle", archived: true })], hidden)).toEqual([]);
	});

	describe("of an agent that a restart cut off", () => {
		beforeEach(() => localStorage.clear());
		const cut = (at: number, id = "a1") =>
			makeAgent(id, { name: "Worker 1", runState: "interrupted", interruptedByRestart: { at, doing: "Running bash" } });
		const told = {
			node: "n1",
			agentId: "a1",
			kind: "interrupted",
			title: "Worker 1",
			body: "Interrupted by a restart on n1: Running bash",
		};
		const hidden = on();

		it("comes once: for a page that saw it run, for one that opens later, and not after a reload or in a second window", () => {
			const open = new PaneAlerts();
			feed(open, [makeAgent("a1", { runState: "running" })], hidden);
			feed(open, [], hidden);
			expect(feed(open, [cut(100)], hidden)).toEqual([told]);
			expect(feed(open, [cut(100)], hidden)).toEqual([]);
			expect(feed(new PaneAlerts(), [cut(100)], hidden)).toEqual([]);
			// Continued, and cut off once more.
			expect(feed(open, [makeAgent("a1", { runState: "running" })], hidden)).toEqual([]);
			expect(feed(new PaneAlerts(), [cut(200)], hidden)).toEqual([told]);
			expect(feed(open, [cut(200)], hidden)).toEqual([]);
		});

		it("counts as told on screen, and waits while the browser may not show it", () => {
			expect(feed(new PaneAlerts(), [cut(100)], on("a1"))).toEqual([]);
			expect(feed(new PaneAlerts(), [cut(100)], hidden)).toEqual([]);
			const later = new PaneAlerts();
			expect(later.update([node("n1", [], [cut(200)])], { ...on(), canAlert: false })).toEqual([]);
			expect(feed(later, [cut(200)], hidden)).toEqual([told]);
		});

		it("does not come from an older node, which says no more than that it is interrupted or asleep", () => {
			const alerts = new PaneAlerts();
			feed(alerts, [makeAgent("a1", { runState: "running" }), makeAgent("a2", { runState: "running" })], hidden);
			expect(feed(alerts, [makeAgent("a1", { runState: "hibernated" }), makeAgent("a2", { runState: "interrupted" })], hidden)).toEqual([]);
		});
	});

	it("counts waiting agents for the tab's title", () => {
		const agWait = makeAgent("a1", { runState: "waiting_approval", pendingRequests: [req("Confirm?")] });
		const agWait2 = makeAgent("a2", { runState: "waiting_approval", pendingRequests: [req("Confirm?")] });
		const nodes = [node("n1", [term("t1")], [agWait]), node("n2", [term("t4")], [agWait2])];
		expect(paneCounts(nodes)).toEqual({ waiting: 2 });
		for (const [counts, working, title] of [
			[{ waiting: 2 }, 0, "(2 waiting) pika"],
			[{ waiting: 0 }, 3, "(3 working) pika"],
			[{ waiting: 0 }, 0, "pika"],
		] as const)
			expect(countedTitle("pika", counts, working)).toBe(title);
	});
});

describe("shortcuts", () => {
	const key = (letter: string, mods: Partial<KeyboardEvent> = {}) => ({
		key: letter,
		metaKey: false,
		ctrlKey: false,
		shiftKey: false,
		altKey: false,
		...mods,
	});

	it("use Cmd on macOS and Ctrl+Shift elsewhere, leaving readline's Ctrl-F alone", () => {
		for (const [k, mac, out] of [
			[key("f", { metaKey: true }), true, true],
			[key("f", { ctrlKey: true }), true, false],
			[key("F", { ctrlKey: true, shiftKey: true }), false, true],
			[key("f", { ctrlKey: true }), false, false],
		] as const)
			expect(isFindKey(k, mac)).toBe(out);
	});
});

describe("QuickOpen", () => {
	beforeAll(() => void vi.stubGlobal("crypto", nodeCrypto));

	async function connected() {
		const fakeNode = await FakeNode.create("node-1");
		const fs = new FakeFs(fakeNode);
		const identity = await clientIdentity(new MemoryKeyStore());
		fakeNode.allowed.add(identity.fingerprint);
		const channel = new NodeChannel(fakeNode.route(), { identity, pinned: fakeNode.identity.fingerprint });
		await channel.start();
		await settle();
		return { files: new NodeFiles(channel), fs, node: fakeNode };
	}

	it("lists the worktree holding the pane with fs.list and opens the best match", async () => {
		const { files, fs, node: fakeNode } = await connected();
		for (const p of [
			`${DEFAULT_HOME}/pika/src/nodes/paste.ts`,
			`${DEFAULT_HOME}/pika/src/pages/Nodes.tsx`,
			`${DEFAULT_HOME}/other/paste.ts`,
		])
			fs.put(p, "x", { silent: true });
		const onPick = vi.fn();
		render(
			<QuickOpen
				files={files}
				terminal={term("t1", { cwd: `${DEFAULT_HOME}/pika/src` })}
				roots={[`${DEFAULT_HOME}/other`, `${DEFAULT_HOME}/pika`]}
				home={DEFAULT_HOME}
				onPick={onPick}
				onClose={() => {}}
			/>,
		);
		await screen.findByText("Nodes.tsx");
		expect(fakeNode.received.find((m) => m.type === "fs.list")).toMatchObject({ root: `${DEFAULT_HOME}/pika` });
		const input = screen.getByRole("combobox");
		fireEvent.change(input, { target: { value: "nodes" } });
		expect(screen.getAllByRole("option")[0]!.dataset.path).toBe("src/pages/Nodes.tsx");
		fireEvent.keyDown(input, { key: "ArrowDown" });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onPick).toHaveBeenCalledWith(`${DEFAULT_HOME}/pika/src/nodes/paste.ts`);
	});

	it("searches threads, conversations, and files in unified Quick Switcher with scope filtering", async () => {
		const { files, fs } = await connected();
		fs.put(`${DEFAULT_HOME}/pika/src/orchestration/kernel.ts`, "export {};", { silent: true });
		const onPick = vi.fn();
		const onPickThread = vi.fn();
		const onPickConversation = vi.fn();
		render(
			<QuickOpen
				files={files}
				root={`${DEFAULT_HOME}/pika`}
				home={DEFAULT_HOME}
				threads={[
					{ key: "node-1\nagent:ag-1", id: "ag-1", label: "Refactor Kernel", subtitle: "main · pika", mark: "working" },
					{ key: "node-1\nagent:ag-2", id: "ag-2", label: "Fix Dark Mode", subtitle: "main · pika", mark: "idle" },
				]}
				conversations={[{ key: "node-1\nconv-1", id: "conv-1", label: "Kernel Architecture Notes", pinned: true }]}
				onPick={onPick}
				onPickThread={onPickThread}
				onPickConversation={onPickConversation}
				onClose={() => {}}
			/>,
		);
		await screen.findByText("kernel.ts");
		const input = screen.getByRole("combobox");
		fireEvent.change(input, { target: { value: "kernel" } });

		const options = screen.getAllByRole("option");
		expect(options.map((el) => el.dataset.kind)).toEqual(["thread", "conversation", "file"]);

		// Pick first match (thread)
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onPickThread).toHaveBeenCalledWith("node-1\nagent:ag-1");

		// Switch scope to Conversations and pick
		fireEvent.click(screen.getByRole("tab", { name: "Conversations" }));
		const convOptions = screen.getAllByRole("option");
		expect(convOptions.map((el) => el.dataset.kind)).toEqual(["conversation"]);
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onPickConversation).toHaveBeenCalledWith("node-1\nconv-1");

		// Tab cycles to Files and picks the file
		fireEvent.keyDown(input, { key: "Tab" });
		const fileOptions = screen.getAllByRole("option");
		expect(fileOptions.map((el) => el.dataset.kind)).toEqual(["file"]);
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onPick).toHaveBeenCalledWith(`${DEFAULT_HOME}/pika/src/orchestration/kernel.ts`);
	});
});

describe("terminal search and file links", () => {
	async function openSearch(text: string) {
		await ensureGhostty();
		const t = new Terminal({ ...TERMINAL_OPTIONS, cols: 40, rows: 5, renderer: "canvas" });
		const host = document.body.appendChild(document.createElement("div"));
		t.open(host);
		const results: SearchResults[] = [];
		t.onSearchResults((e) => results.push(e));
		await new Promise<void>((resolve) => t.write(text, resolve));
		return { t, host, results };
	}

	it("opens relative files against the current report and falls back after the program clears it", async () => {
		const terminal = term("cwd");
		let cwd = "/fallback";
		const registered = vi.spyOn(Terminal.prototype, "registerLinkProvider");
		const onOpenFile = vi.fn();
		const channel = {
			request: async (type: string) => {
				if (type === "term.attach") return { terminal, snapshot: { data: "", cols: 40, rows: 5, outputSequence: 0 } };
				if (type === "term.cwd") return { cwd };
				if (type === "fs.readDir") return { entries: [{ name: "file.ts", kind: "file" }] };
				throw new Error(type);
			},
			notify: async () => {},
			onEvent: () => () => {},
		} as unknown as NodeChannel;
		const view = render(
			<TerminalView channel={channel} terminal={terminal} home={DEFAULT_HOME} theme="dark" onKill={() => {}} onOpenFile={onOpenFile} />,
		);
		try {
			await waitFor(() => expect(registered).toHaveBeenCalledOnce());
			const t = registered.mock.contexts[0] as Terminal;
			const provider = registered.mock.calls[0]![0];
			const click = async (report: string) => {
				await new Promise<void>((done) => t.write(report + "\rfile.ts:2:3", done));
				await waitFor(() => expect(t.lineText(0)?.text.trimEnd()).toBe("file.ts:2:3"));
				const links = await new Promise<ILink[] | undefined>((done) => provider.provideLinks(0, done));
				links?.[0]?.activate(new MouseEvent("click", { ctrlKey: true }));
			};
			await click("\x1b]7;file:///a%20b\x07");
			await click("\x1b]7;\x07");
			await click("\x1b]9;9;/elsewhere\x07");
			cwd = "/after-reset";
			await click("\x1bc");
			const at = { line: 2, column: 3 };
			expect(onOpenFile.mock.calls).toEqual([
				["/a b/file.ts", at],
				["/fallback/file.ts", at],
				["/elsewhere/file.ts", at],
				["/after-reset/file.ts", at],
			]);
		} finally {
			view.unmount();
			registered.mockRestore();
		}
	});

	it("maps a file path and its location after a grapheme to the painted columns", async () => {
		const { t, host } = await openSearch("🐝 e\u0301 src/文.ts:12:3");
		try {
			const line = t.lineText(0)!;
			const match = findPaths(line.text).find((m) => m.path === "src/文.ts")!;
			expect(line.range(match.start, match.end)).toMatchObject({ start: { x: 5, y: 0 }, end: { x: 18, y: 0 } });
			expect(line.range(match.start + 4, match.start + 5)).toMatchObject({ start: { x: 9 }, end: { x: 10 } });
		} finally {
			t.dispose();
			host.remove();
		}
	});

	it("finds, steps, selects, and clears matches natively in WASM with the terminal's options", async () => {
		const { t, host, results } = await openSearch("paste one\r\nno match\r\npaste two");
		expect(t.findNext("paste")).toBe(true);
		expect(results.at(-1)).toEqual({ index: 0, total: 2, complete: true });
		expect(t.getSelection()).toBe("paste");
		expect(t.findNext("paste")).toBe(true);
		expect(results.at(-1)).toEqual({ index: 1, total: 2, complete: true });
		expect(t.findPrevious("paste")).toBe(true);
		expect(results.at(-1)).toEqual({ index: 0, total: 2, complete: true });
		expect(t.findNext("nonexistent")).toBe(false);
		expect(results.at(-1)).toEqual({ index: null, total: 0, complete: true });
		t.clearSearch();
		expect(results.at(-1)).toEqual({ index: null, total: 0, complete: true });
		t.dispose();
		host.remove();
	});
});

describe("paneCwd", () => {
	it("asks the shell's directory unless exited or term.cwd fails", async () => {
		const asked: string[] = [];
		const request = (async (type: string, params: { terminalId: string }) => (
			asked.push(`${type} ${params.terminalId}`), { cwd: "/srv/after-cd" }
		)) as never;
		expect(await paneCwd(request, term("t1"))).toBe("/srv/after-cd");
		expect(await paneCwd(request, term("t3", { exited: { code: 0, signal: null } }))).toBe(DEFAULT_HOME);
		expect(asked).toEqual(["term.cwd t1"]);
		const old = (async () => {
			throw new NodeRequestError({ code: "unsupported", message: "unknown request term.cwd" });
		}) as never;
		expect(await paneCwd(old, term("t4"))).toBe(DEFAULT_HOME);
	});
});
