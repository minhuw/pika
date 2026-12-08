import { fireEvent, render, screen } from "@testing-library/react";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal } from "@xterm/xterm";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { countedTitle, paneCounts, PaneAlerts } from "../src/nodes/alerts";
import { NodeChannel, NodeRequestError } from "../src/nodes/channel";
import { paneCwd } from "../src/nodes/client";
import { fromBase64Url, LIMITS, type DirEntry, type PaneView, type Requests, type TerminalInfo } from "../src/nodes/contract";
import { NodeFiles } from "../src/nodes/files";
import { fuzzyScore, rankPaths } from "../src/nodes/fuzzy";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { isFindKey } from "../src/nodes/keys";
import { cellRange, findPaths, PathChecker, resolvePath } from "../src/nodes/links";
import { clipboardImage, pasteText, runsPi, shellQuote } from "../src/nodes/paste";
import { QuickOpen } from "../src/nodes/QuickOpen";
import { Sha256 } from "../src/nodes/sha256";
import { TERMINAL_OPTIONS } from "../src/nodes/TerminalView";
import { UploadCancelled, uploadFiles, uploadName, type UploadRequest } from "../src/nodes/upload";
import { FakeFs } from "./support/fakeFs";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { DEFAULT_HOME, makeNodeView, makeTerminal } from "./support/workspace";

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const UPLOAD_DIR = `${DEFAULT_HOME}/.pika-node/uploads/2026-11-12`;
const term = (id: string, status?: Partial<PaneView>, extra: Partial<TerminalInfo> = {}): TerminalInfo =>
	makeTerminal(id, { title: `title ${id}`, cwd: DEFAULT_HOME, pid: 1, createdAt: 1, argv: [], ...(status ? { status: { state: "idle", bridgeConnected: false, unread: false, ...status } } : {}), ...extra });
const node = (id: string, terminals: TerminalInfo[]) => makeNodeView(id, [], { ready: false, terminals });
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
		if (type === "fs.uploadCancel") return uploads.delete(id), {};
		throw new Error(`unexpected ${type}`);
	}) as unknown as UploadRequest;
	return { request, calls, uploads, finished, setOnChunk: (fn: (o: number) => void) => (onChunk = fn), types: () => calls.map((c) => c.type), offsets: () => calls.filter((c) => c.type === "fs.uploadChunk").map((c) => c.params.offset) };
}

describe("uploadFiles", () => {
	const item = (n: number, name = "x", seed = 1) => ({ ...blobOf(n, seed), name });

	it("sends each file in ordered chunks with its SHA-256, and reports progress", async () => {
		const fake = fakeUploads();
		const [first, second] = [item(2_500, "a.bin", 3), item(10, "b.bin", 5)];
		const progress: { index: number; sent: number }[] = [];
		const done = await uploadFiles(fake.request, [first, second], { chunkBytes: 1_000, onProgress: ({ index, sent }) => progress.push({ index, sent }) });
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
		await expect(uploadFiles(fake.request, [item(50, "first.bin"), item(500, "second.bin")], { chunkBytes: 100, signal: abort.signal })).rejects.toBeInstanceOf(UploadCancelled);
		expect(fake.types()).toEqual(["fs.uploadStart", "fs.uploadChunk", "fs.uploadFinish", "fs.uploadStart", "fs.uploadChunk", "fs.uploadChunk", "fs.uploadCancel"]);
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
		const wrong: UploadRequest = (t, p) => (t === "fs.uploadFinish" ? fake.request(t, { ...p, hash: "0".repeat(64) } as never) : fake.request(t, p)) as never;
		await expect(uploadFiles(wrong, [item(10)])).rejects.toMatchObject({ code: "conflict" });
		expect(fake.types()).not.toContain("fs.uploadCancel");

		const failing = fakeUploads();
		const broken: UploadRequest = (t, p) => (t === "fs.uploadChunk" ? Promise.reject(new NodeRequestError({ code: "io", message: "ENOSPC" })) : failing.request(t, p)) as never;
		await expect(uploadFiles(broken, [item(10)])).rejects.toMatchObject({ code: "io" });
		expect(failing.types()).toEqual(["fs.uploadStart", "fs.uploadCancel"]);
	});
});

describe("uploadName", () => {
	it("makes a base name the node accepts", () => {
		for (const [raw, out] of [["report.pdf", "report.pdf"], ["a/b\x1b[31m.txt", "a_b_[31m.txt"], ["..", "upload"], ["  ", "upload"]] as const) expect(uploadName(raw)).toBe(out);
		const long = uploadName(`${"x".repeat(300)}.tar.gz`);
		expect(long).toHaveLength(255);
		expect(long.endsWith(".gz")).toBe(true);
	});
});

describe("pasteText", () => {
	it("quotes a path for a shell only when it must", () => {
		for (const [raw, out] of [[`${DEFAULT_HOME}/a.png`, `${DEFAULT_HOME}/a.png`], [`${DEFAULT_HOME}/Screen Shot.png`, `'${DEFAULT_HOME}/Screen Shot.png'`], ["/tmp/it's $HOME", `'/tmp/it'\\''s $HOME'`]] as const) expect(shellQuote(raw)).toBe(out);
	});

	it("frames the paste only when the pane turned bracketed paste on", () => {
		const paths = ["/u/a b.png", "/u/c.txt"];
		for (const [list, opts, out] of [
			[paths, { bracketed: true, pi: false }, "\x1b[200~'/u/a b.png' /u/c.txt \x1b[201~"],
			[paths, { bracketed: false, pi: false }, "'/u/a b.png' /u/c.txt "],
			[paths, { bracketed: true, pi: true }, "\x1b[200~/u/a b.png\n/u/c.txt \x1b[201~"],
			[[], { bracketed: true, pi: true }, ""],
		] as const) expect(pasteText([...list], opts)).toBe(out);
	});

	it("refuses a path that could end the paste early", () => {
		expect(() => pasteText(["/u/x\x1b[201~; rm -rf ~"], { bracketed: true, pi: true })).toThrow(/control/);
	});

	it("knows pi from its program status or its bridge", () => {
		const st = (v: Partial<PaneView>): PaneView => ({ state: "idle", bridgeConnected: false, unread: false, ...v });
		const cases: [Pick<TerminalInfo, "status" | "exited">, boolean][] = [
			[{ exited: undefined }, false],
			[{ status: st({ program: { state: "idle", app: "pi", at: 1 } }) }, true],
			[{ status: st({ program: { state: "idle", app: "vim", at: 1 } }) }, false],
			[{ status: st({ bridgeConnected: true }) }, true],
			[{ status: st({ bridgeConnected: true }), exited: { code: 0, signal: null } }, false],
		];
		for (const [info, expected] of cases) expect(runsPi(info)).toBe(expected);
	});
});

describe("clipboardImage", () => {
	const transfer = (items: { kind: string; type: string; file?: File }[]) =>
		({ items: items.map((x) => ({ kind: x.kind, type: x.type, getAsFile: () => x.file ?? null })) }) as unknown as DataTransfer;

	it("takes the first image pi's read tool reads, named by its type", () => {
		const png = new File([new Uint8Array([0x89, 0x50])], "image.png", { type: "image/png" });
		const when = new Date("2026-11-12T09:08:07.123Z");
		expect(clipboardImage(transfer([{ kind: "string", type: "text/html" }, { kind: "file", type: "image/png", file: png }]), when)).toEqual({ blob: png, name: "pasted-2026-11-12-09-08-07.png" });
		expect(clipboardImage(transfer([{ kind: "file", type: "image/jpeg", file: png }]), when)?.name).toMatch(/\.jpg$/);
		for (const type of ["image/svg+xml", "application/pdf"]) expect(clipboardImage(transfer([{ kind: "file", type, file: png }]))).toBeUndefined();
		expect(clipboardImage(null)).toBeUndefined();
	});
});

describe("findPaths", () => {
	const paths = (line: string) => findPaths(line).map(({ path, line: at, column }) => [path, at, column].filter((p) => p !== undefined).join(":"));

	it("finds paths with grep's and compilers' line and column", () => {
		for (const [line, out] of [
			["src/a.ts:12:const x = 1", ["src/a.ts:12", "x", "1"]],
			[`error at ${DEFAULT_HOME}/b.rs:3:7: expected ;`, ["error", "at", `${DEFAULT_HOME}/b.rs:3:7`, "expected"]],
			["see ~/notes.md, then ./run.sh.", ["see", "~/notes.md", "then", "./run.sh"]],
		] as const) expect(paths(line)).toEqual(out);
	});

	it("reads ls output, skipping flags, URLs, and marks", () => {
		for (const [line, out] of [
			["package.json  src/  bin*  link@", ["package.json", "src/", "bin", "link"]],
			["ls -la https://example.com/a.ts .. ~", ["ls", "~"]],
			["(a.ts) 'b.ts' [c.ts]", ["a.ts", "b.ts", "c.ts"]],
			["--- +++ :: ", []],
		] as const) expect(paths(line)).toEqual(out);
	});

	it("gives each match's range in the line, the location included", () => {
		const line = "M  src/a.ts:12:3 done";
		const [match] = findPaths(line).filter((x) => x.path === "src/a.ts");
		expect(line.slice(match!.start, match!.end)).toBe("src/a.ts:12:3");
		expect(findPaths("a ".repeat(100), 5)).toHaveLength(5);
	});

	it("maps a match to buffer cells, wide characters taking two", () => {
		const line = { text: "文 a.ts", cells: [0, 2, 3, 4, 5, 6], widths: [2, 1, 1, 1, 1, 1] };
		const [, match] = findPaths(line.text);
		expect(cellRange(line, match!.start, match!.end)).toEqual({ first: 4, last: 7 });
		expect(cellRange(line, 0, 1)).toEqual({ first: 1, last: 2 });
	});
});

describe("resolvePath", () => {
	it("resolves against the pane's cwd and the node's home", () => {
		for (const [raw, cwd, out] of [
			["src/a.ts", `${DEFAULT_HOME}/code`, `${DEFAULT_HOME}/code/src/a.ts`], ["../b/./c.ts", `${DEFAULT_HOME}/code`, `${DEFAULT_HOME}/b/c.ts`],
			["~/x.md", "/tmp", `${DEFAULT_HOME}/x.md`], ["~", "/tmp", DEFAULT_HOME], ["/etc//hosts", "/tmp", "/etc/hosts"], ["../../..", "/a", "/"], ["~root/.profile", "/tmp", undefined],
		] as const) expect(resolvePath(raw, cwd, DEFAULT_HOME)).toBe(out);
	});
});

describe("PathChecker", () => {
	it("lists each directory once per window, and answers what it holds", async () => {
		let now = 0;
		const listed: string[] = [];
		const listing: Record<string, DirEntry[]> = { "/p": [{ name: "a.ts", kind: "file", size: 1, mtimeMs: 1 }, { name: "src", kind: "dir", size: 1, mtimeMs: 1 }] };
		const checker = new PathChecker(async (dir) => {
			listed.push(dir);
			if (!listing[dir]) throw new NodeRequestError({ code: "not_found", message: dir });
			return listing[dir]!;
		}, { ttlMs: 1_000, now: () => now });
		expect(await Promise.all([checker.kind("/p/a.ts"), checker.kind("/p/src"), checker.kind("/p/nope")])).toEqual(["file", "dir", undefined]);
		expect(await checker.kind("/missing/x")).toBeUndefined();
		expect(listed).toEqual(["/p", "/missing"]);
		now = 2_000;
		await checker.kind("/p/a.ts");
		expect(listed).toEqual(["/p", "/missing", "/p"]);
		expect(await checker.kind("/")).toBe("dir");
	});
});

describe("quick open ranking", () => {
	const PATHS = ["docs/api/parser.md", "src/nodes/paste.ts", "src/pages/Nodes.tsx", "src/nodes/TerminalView.tsx", "tests/node-paste.test.ts", "src/parse/a/s/t/e.ts", "README.md"];

	it("needs the query's characters in order, ignoring case and spaces", () => {
		expect(fuzzyScore("pst", "src/nodes/paste.ts")).toBeDefined();
		expect(fuzzyScore("tsp", "src/nodes/paste.ts")).toBeUndefined();
		expect(fuzzyScore("NODES tsx", "src/pages/Nodes.tsx")).toBeDefined();
		expect(fuzzyScore("", "x")).toBe(0);
	});

	it("ranks a base-name match first, then segment starts over scattered letters", () => {
		expect(rankPaths("paste", PATHS).map((x) => x.path)).toEqual(["src/nodes/paste.ts", "tests/node-paste.test.ts", "src/parse/a/s/t/e.ts"]);
		for (const [q, top] of [["tv", "src/nodes/TerminalView.tsx"], ["readme", "README.md"], ["nodes", "src/pages/Nodes.tsx"]] as const) expect(rankPaths(q, PATHS)[0]!.path).toBe(top);
	});

	it("keeps the listing's order for an empty query, and cuts at the limit", () => {
		expect(rankPaths("", PATHS, 2).map((x) => x.path)).toEqual(PATHS.slice(0, 2));
		expect(rankPaths("s", PATHS, 3)).toHaveLength(3);
	});
});

describe("PaneAlerts", () => {
	const feed = (a: PaneAlerts, list: TerminalInfo[], ctx: { node?: string; terminalId?: string; visible: boolean }) => a.update([node("n1", list)], ctx);

	it("alerts when a pane starts waiting or finishes, never for the state it first had", () => {
		const alerts = new PaneAlerts();
		const away = { node: "n1", terminalId: "t9", visible: true };
		expect(feed(alerts, [term("t1", { state: "waiting" }), term("t2", { state: "busy" })], away)).toEqual([]);
		const waiting = { state: "waiting" as const, program: { state: "blocked" as const, app: "pi", kind: "permission" as const, message: "Allow \x1b[31mwrite?", at: 2 } };
		expect(feed(alerts, [term("t1", { state: "waiting" }), term("t2", waiting)], away)).toEqual([{ node: "n1", terminalId: "t2", kind: "waiting", title: "title t2", body: "Allow write?" }]);
		const done = [term("t1", { state: "waiting" }), term("t2", { state: "idle", unread: true })];
		expect(feed(alerts, done, away)).toEqual([{ node: "n1", terminalId: "t2", kind: "done", title: "title t2", body: "Finished on n1" }]);
		expect(feed(alerts, done, away)).toEqual([]);
	});

	it("stays quiet for the pane on screen in a visible page, and alerts for it in a hidden one", () => {
		const alerts = new PaneAlerts();
		feed(alerts, [term("t1", { state: "busy" })], { visible: true });
		expect(feed(alerts, [term("t1", { state: "waiting" })], { node: "n1", terminalId: "t1", visible: true })).toEqual([]);
		feed(alerts, [term("t1", { state: "busy" })], { visible: true });
		expect(feed(alerts, [term("t1", { state: "waiting" })], { node: "n1", terminalId: "t1", visible: false })).toHaveLength(1);
	});

	it("remembers panes across a reconnect, and ignores exited ones", () => {
		const alerts = new PaneAlerts();
		const hidden = { visible: false };
		feed(alerts, [term("t1", { state: "busy" })], hidden);
		feed(alerts, [], hidden);
		expect(feed(alerts, [term("t1", { state: "idle", unread: true })], hidden)).toHaveLength(1);
		feed(alerts, [term("t2", { state: "busy" })], hidden);
		expect(feed(alerts, [term("t2", { state: "waiting" }, { exited: { code: 0, signal: null } })], hidden)).toEqual([]);
	});

	it("counts waiting and finished panes for the tab's title", () => {
		const nodes = [node("n1", [term("t1", { state: "waiting" }), term("t2", { state: "idle", unread: true })]), node("n2", [term("t3", { state: "waiting" }), term("t4")])];
		expect(paneCounts(nodes)).toEqual({ waiting: 2, done: 1 });
		for (const [counts, title] of [[{ waiting: 2, done: 1 }, "(2 waiting, 1 done) pika"], [{ waiting: 0, done: 3 }, "(3 done) pika"], [{ waiting: 0, done: 0 }, "pika"]] as const) expect(countedTitle("pika", counts)).toBe(title);
	});
});

describe("shortcuts", () => {
	const key = (letter: string, mods: Partial<KeyboardEvent> = {}) => ({ key: letter, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });

	it("use Cmd on macOS and Ctrl+Shift elsewhere, leaving readline's Ctrl-F alone", () => {
		for (const [k, mac, out] of [[key("f", { metaKey: true }), true, true], [key("f", { ctrlKey: true }), true, false], [key("F", { ctrlKey: true, shiftKey: true }), false, true], [key("f", { ctrlKey: true }), false, false]] as const) expect(isFindKey(k, mac)).toBe(out);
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
		for (const p of [`${DEFAULT_HOME}/pika/src/nodes/paste.ts`, `${DEFAULT_HOME}/pika/src/pages/Nodes.tsx`, `${DEFAULT_HOME}/other/paste.ts`]) fs.put(p, "x", { silent: true });
		const onPick = vi.fn();
		render(<QuickOpen files={files} terminal={term("t1", undefined, { cwd: `${DEFAULT_HOME}/pika/src` })} roots={[`${DEFAULT_HOME}/other`, `${DEFAULT_HOME}/pika`]} home={DEFAULT_HOME} onPick={onPick} onClose={() => {}} />);
		await screen.findByText("Nodes.tsx");
		expect(fakeNode.received.find((m) => m.type === "fs.list")).toMatchObject({ root: `${DEFAULT_HOME}/pika` });
		const input = screen.getByRole("combobox");
		fireEvent.change(input, { target: { value: "nodes" } });
		expect(screen.getAllByRole("option")[0]!.dataset.path).toBe("src/pages/Nodes.tsx");
		fireEvent.keyDown(input, { key: "ArrowDown" });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onPick).toHaveBeenCalledWith(`${DEFAULT_HOME}/pika/src/nodes/paste.ts`);
	});

	it("says so when the node has no fs.list", async () => {
		const { files, fs } = await connected();
		fs.unsupported.add("fs.list");
		render(<QuickOpen files={files} home={DEFAULT_HOME} onPick={() => {}} onClose={() => {}} />);
		expect(await screen.findByText(/update it to use quick open/)).toBeTruthy();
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
				conversations={[
					{ key: "node-1\nconv-1", id: "conv-1", label: "Kernel Architecture Notes", pinned: true },
				]}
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

describe("terminal search", () => {
	const decorations = { matchOverviewRuler: "#000", activeMatchColorOverviewRuler: "#111" };
	async function openSearch(text: string, allowProposedApi = true) {
		const t = new Terminal({ ...TERMINAL_OPTIONS, allowProposedApi, cols: 40, rows: 5 });
		t.open(document.body.appendChild(document.createElement("div")));
		const search = new SearchAddon();
		t.loadAddon(search);
		const results: { resultIndex: number; resultCount: number }[] = [];
		search.onDidChangeResults((e) => results.push(e));
		await new Promise<void>((resolve) => t.write(text, resolve));
		return { t, search, results };
	}

	it("highlights every match and counts them with the terminal's options", async () => {
		const { t, search, results } = await openSearch("paste one\r\nno match\r\npaste two");
		expect(search.findNext("paste", { decorations })).toBe(true);
		expect(results.at(-1)).toEqual({ resultIndex: 0, resultCount: 2 });
		expect(search.findNext("paste", { decorations })).toBe(true);
		expect(results.at(-1)).toEqual({ resultIndex: 1, resultCount: 2 });
		t.dispose();
	});

	it("needs the proposed API for its highlights (the control)", async () => {
		const { t, search } = await openSearch("paste", false);
		expect(() => search.findNext("paste", { decorations })).toThrow(/allowProposedApi/);
		t.dispose();
	});
});

describe("paneCwd", () => {
	it("asks the shell's directory, unless pi's bridge names its session's", async () => {
		const asked: string[] = [];
		const request = (async (type: string, params: { terminalId: string }) => (asked.push(`${type} ${params.terminalId}`), { cwd: "/srv/after-cd" })) as never;
		expect(await paneCwd(request, term("t1"))).toBe("/srv/after-cd");
		const session = { state: "idle" as const, activities: [], activityCount: 0, session: { id: "s", cwd: `${DEFAULT_HOME}/pi-here` }, updatedAt: 1 };
		expect(await paneCwd(request, term("t2", { bridge: session, bridgeConnected: true }))).toBe(`${DEFAULT_HOME}/pi-here`);
		expect(await paneCwd(request, term("t3", undefined, { exited: { code: 0, signal: null } }))).toBe(DEFAULT_HOME);
		expect(asked).toEqual(["term.cwd t1"]);
		const old = (async () => { throw new NodeRequestError({ code: "unsupported", message: "unknown request term.cwd" }); }) as never;
		expect(await paneCwd(old, term("t4"))).toBe(DEFAULT_HOME);
	});
});
