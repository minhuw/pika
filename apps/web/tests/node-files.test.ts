import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeChannel } from "../src/nodes/channel";
import { EditorStore, type FileTab, isDirty } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import { languageFor } from "../src/nodes/language";
import { LAYOUT_DEFAULTS, LAYOUT_KEY, loadLayout, saveLayout } from "../src/nodes/layout";
import { FileTree, rootFor, TREE_WATCH_BUDGET, visibleEntries } from "../src/nodes/tree";
import { FakeFs } from "./support/fakeFs";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { pinFakeNode } from "./support/workspace";

const A = "/repo/a.ts", KA = `file:${A}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const disposers: (() => void)[] = [];
let node: FakeNode, fs: FakeFs, files: NodeFiles;

const track = <T extends { dispose(): void }>(x: T): T => (disposers.push(() => x.dispose()), x);
const step = async (fn: () => unknown) => { await fn(); await settle(); };
const makeTree = (root: string) => track(new FileTree(files, root));
const settledTree = async (root: string) => { const t = makeTree(root); await settle(); return t; };
const makeStore = (opts?: { echoWindowMs?: number }) => { const s = track(new EditorStore(opts)); s.setFiles(files); return s; };
const fileTab = (store: EditorStore, path = A): FileTab => { const t = store.tab(`file:${path}`); if (t?.kind !== "file") throw new Error(`no file tab for ${path}`); return t; };
const dirOf = (tree: FileTree, path: string) => tree.getSnapshot().dirs.get(path)!;
const dirNames = (tree: FileTree, path: string) => dirOf(tree, path).entries.map((e) => e.name);
const editSave = (store: EditorStore, text: string) => { store.edit(KA, text); return store.save(KA); };
const openA = async (content: string, opts?: { echoWindowMs?: number }) => { fs.put(A, content); const s = makeStore(opts); await step(() => s.open(A)); return s; };
async function connect(): Promise<NodeFiles> {
	const { identity } = await pinFakeNode(node);
	const channel = new NodeChannel(node.route(), { identity, pinned: node.identity.fingerprint });
	await step(() => channel.start());
	expect(channel.state.kind).toBe("ready");
	return track(new NodeFiles(channel));
}
async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 2_000; i++) { if (check()) return; await settle(1); }
	throw new Error(`timed out waiting for ${what}`);
}

beforeAll(() => vi.stubGlobal("crypto", nodeCrypto));
beforeEach(async () => { node = await FakeNode.create("node-1"); fs = new FakeFs(node); files = await connect(); });
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); });

describe("the file tree", () => {
	it("lists the root, loads directories when expanded, and refreshes on fs.changed", async () => {
		for (const [p, d] of [["/repo/README.md", "# hi"], ["/repo/src/a.ts", "a"], ["/repo/.env", "SECRET=1"]] as const) fs.put(p, d);
		const tree = await settledTree("/repo");
		const root = dirOf(tree, "/repo");
		expect(root).toMatchObject({ status: "ready", watched: true });
		expect([visibleEntries(root.entries, false).map((e) => e.name), visibleEntries(root.entries, true).map((e) => e.name)]).toEqual([["src", "README.md"], ["src", ".env", "README.md"]]);
		expect(node.received.filter((m) => m.type === "fs.readDir").map((m) => "path" in m && m.path)).toEqual(["/repo"]);

		await step(() => tree.expand("/repo/src"));
		expect(dirNames(tree, "/repo/src")).toEqual(["a.ts"]);
		await step(() => fs.put("/repo/src/b.ts", "b"));
		expect(dirNames(tree, "/repo/src")).toEqual(["a.ts", "b.ts"]);
		await step(() => tree.collapse("/repo/src"));
		expect([tree.getSnapshot().dirs.has("/repo/src"), [...fs.watches.values()]]).toEqual([false, ["/repo"]]);
	});

	it("shows that the node cut a long listing short", async () => {
		fs.maxEntries = 3;
		for (const name of ["a", "b", "c", "d", "e"]) fs.put(`/big/${name}`, name);
		const view = dirOf(await settledTree("/big"), "/big");
		expect([view.truncated, view.entries.length]).toEqual([true, 3]);
	});

	it("reports a directory it cannot list, and keeps its watches within budget", async () => {
		fs.put("/repo/file.txt", "x");
		expect(dirOf(await settledTree("/repo/missing"), "/repo/missing")).toMatchObject({ status: "failed", error: expect.stringMatching(/^not_found/), watched: false });

		const names = Array.from({ length: TREE_WATCH_BUDGET + 5 }, (_, i) => `/many/d${String(i).padStart(2, "0")}`);
		for (const dir of names) fs.put(`${dir}/f`, "x");
		const many = makeTree("/many");
		for (const dir of names) many.expand(dir);
		await step(() => until(() => [...many.getSnapshot().dirs.values()].every((d) => d.status === "ready"), "every listing"));
		expect(fs.watches.size).toBeLessThanOrEqual(TREE_WATCH_BUDGET + 1);
		expect(dirOf(many, "/many/d44")).toMatchObject({ status: "ready", watched: false });
	});
});

describe("editor tabs", () => {
	it("opens text, and says why it does not open binary, large, or missing files", async () => {
		fs.put(A, "const a = 1;\n");
		fs.put("/repo/logo.png", "", { binary: true });
		fs.put("/repo/big.log", "x".repeat(512 * 1024 + 1));
		const store = makeStore();
		const paths = [A, "/repo/logo.png", "/repo/big.log", "/repo/gone.txt"];
		for (const p of paths) await store.open(p);
		expect(store.getSnapshot().tabs.map((t) => [t.key, t.kind === "file" ? t.body.kind : t.kind])).toEqual([
			[KA, "text"], ["file:/repo/logo.png", "binary"], ["file:/repo/big.log", "too_large"], ["file:/repo/gone.txt", "missing"],
		]);
		await settle();
		expect(fileTab(store).watched).toBe(true);
		store.close("file:/repo/gone.txt");
		expect(store.getSnapshot().tabs.map((t) => t.key)).toEqual(paths.slice(0, 3).map((p) => `file:${p}`));
	});

	it("saves with the mtime and size it read, marks the tab dirty until then, and swallows the save's echo", async () => {
		const store = await openA("one", { echoWindowMs: 200 });
		const before = fs.stat(A)!;
		store.edit(KA, "two");
		expect(isDirty(fileTab(store))).toBe(true);
		expect([await store.save(KA), fs.writes, fs.files.get(A)!.data, isDirty(fileTab(store))]).toEqual([
			"saved", [{ path: A, expected: { mtimeMs: before.mtimeMs, size: before.size } }], "two", false,
		]);
		await settle();
		const reads = () => node.received.filter((m) => m.type === "fs.read").length;
		const readsAfterSave = reads();
		await step(() => fs.changed(A));
		expect(reads()).toBe(readsAfterSave);
		await step(() => wait(250));
		expect([reads(), fileTab(store).disk]).toEqual([readsAfterSave + 1, undefined]);
		expect([await editSave(store, "three"), fs.writes[1]!.expected]).toEqual(["saved", { mtimeMs: fs.stat(A)!.mtimeMs - 10, size: 3 }]);
	});

	it("still sees a real change hidden behind the save's echo", async () => {
		const store = await openA("one", { echoWindowMs: 150 });
		await editSave(store, "two");
		await step(() => fs.put(A, "from the shell"));
		expect(fileTab(store).body).toMatchObject({ text: "two" });
		await step(() => wait(200));
		expect(fileTab(store).body).toMatchObject({ kind: "text", text: "from the shell", saved: "from the shell" });
	});

	it("reloads a clean buffer on an external change, and keeps a dirty one with the change beside it", async () => {
		const store = await openA("one", { echoWindowMs: 50 });
		await step(() => fs.put(A, "two"));
		expect(fileTab(store).body).toMatchObject({ text: "two", saved: "two" });
		store.edit(KA, "mine");
		await step(() => fs.put(A, "theirs"));
		expect(fileTab(store)).toMatchObject({ body: { text: "mine" }, disk: { kind: "changed", text: "theirs" } });
		await step(() => store.reload(KA));
		const before = fileTab(store).body;
		const mtime = before.kind === "text" ? before.stat.mtimeMs : 0;
		await step(() => fs.put(A, "theirs"));
		const touched = fileTab(store);
		expect(touched.disk).toBeUndefined();
		expect(touched.body.kind === "text" && touched.body.stat.mtimeMs).toBeGreaterThan(mtime);
	});

	it("turns a refused save into a conflict: compare reads the disk, overwrite writes over its stat, reload drops the edits", async () => {
		const store = await openA("base", { echoWindowMs: 50 });
		fs.put(A, "theirs", { silent: true });
		expect([await editSave(store, "mine"), fs.files.get(A)!.data]).toEqual(["conflict", "theirs"]);
		expect(fileTab(store).disk).toMatchObject({ kind: "conflict", stat: { size: 6 } });

		await step(() => fs.put(A, "theirs!"));
		expect(fileTab(store).disk).toMatchObject({ kind: "conflict", stat: { size: 7 }, text: "theirs!" });
		await store.compare(KA, true);
		expect(fileTab(store)).toMatchObject({ compare: true, disk: { kind: "conflict", text: "theirs!" } });

		expect([await store.overwrite(KA), fs.files.get(A)!.data, fileTab(store).disk, fileTab(store).compare]).toEqual(["saved", "mine", undefined, false]);
		expect(fs.writes.at(-1)!.expected).toMatchObject({ size: 7 });

		fs.put(A, "again", { silent: true });
		expect(await editSave(store, "mine 2")).toBe("conflict");
		await store.reload(KA);
		expect(fileTab(store).body).toMatchObject({ text: "again", saved: "again" });
		expect(fileTab(store).disk).toBeUndefined();
	});

	it("keeps a deleted file's buffer and saves it as a new file", async () => {
		const store = await openA("one", { echoWindowMs: 50 });
		store.edit(KA, "keep me");
		await step(() => fs.remove(A));
		expect(fileTab(store).disk).toEqual({ kind: "deleted" });
		expect([await store.save(KA), fs.writes.at(-1)!.expected, fs.files.get(A)!.data]).toEqual(["saved", { absent: true }, "keep me"]);
		await settle();
		expect(fileTab(store).watched).toBe(true);
	});

	it("checks open files again on a new channel", async () => {
		const store = await openA("one");
		await step(() => store.setFiles(undefined));
		fs.watches.clear();
		fs.put(A, "changed while away");
		await step(async () => store.setFiles(await connect()));
		expect(fileTab(store)).toMatchObject({ watched: true, body: { text: "changed while away" } });
	});

	it("diffs the working file against the index, and the index against HEAD", async () => {
		fs.put(A, "working");
		fs.index.set(A, "staged");
		fs.head.set(A, "committed");
		fs.put("/repo/new.ts", "brand new");
		const store = makeStore();
		for (const [p, kind] of [[A, "worktree"], [A, "staged"], ["/repo/new.ts", "worktree"]] as const) await store.openDiff(p, kind);
		expect(store.getSnapshot().tabs.map((t) => t.kind === "diff" && [t.key, t.labels.join(" → "), t.original, t.modified])).toEqual([
			["diff:worktree:/repo/a.ts", "Index → Working tree", "staged", "working"],
			["diff:staged:/repo/a.ts", "HEAD → Index", "committed", "staged"],
			["diff:worktree:/repo/new.ts", "Index → Working tree", "", "brand new"],
		]);
		fs.unsupported.add("fs.gitShow");
		await store.refreshDiff("diff:worktree:/repo/a.ts");
		expect(store.tab("diff:worktree:/repo/a.ts")).toMatchObject({ status: "failed", error: expect.stringMatching(/update it/) });
	});

	it("reveals a requested line and column, and bumps the reveal serial when reopened at the same place", async () => {
		fs.put("/repo/src/a.ts", "one\ntwo\nthree\n");
		const store = makeStore();
		await store.open("/repo/src/a.ts", { line: 3, column: 2 });
		const first = fileTab(store, "/repo/src/a.ts");
		expect(first).toMatchObject({ body: { kind: "text", text: "one\ntwo\nthree\n" }, reveal: { line: 3, column: 2 } });
		await store.open("/repo/src/a.ts", { line: 3, column: 2 });
		expect(store.getSnapshot().tabs).toHaveLength(1);
		expect(fileTab(store, "/repo/src/a.ts").reveal!.serial).toBeGreaterThan(first.reveal!.serial);
	});
});

describe("the tree's root", () => {
	const projects = [{ path: "/home/me/code" }, { path: "/home/me/code/pika" }, { path: "/srv/site" }];
	it("is the innermost project holding the pane's cwd, else the cwd, else the first project or home", () => {
		for (const [list, cwd, want] of [
			[projects, "/home/me/code/pika/web/src", "/home/me/code/pika"], [projects, "/home/me/code/other", "/home/me/code"],
			[projects, "/home/me/code/pikachu", "/home/me/code"], [projects, "/tmp/scratch", "/tmp/scratch"],
			[projects, undefined, "/home/me/code"], [[], undefined, "/home/me"],
		] as const) expect(rootFor(list, cwd, "/home/me")).toBe(want);
	});
});

describe("languageFor", () => {
	const languages = [
		{ id: "typescript", extensions: [".ts", ".tsx"] }, { id: "dockerfile", extensions: [".dockerfile"], filenames: ["Dockerfile"] },
		{ id: "markdown", extensions: [".md"] }, { id: "declarations", extensions: [".d.ts"] },
	];
	it("matches file names, then the longest extension, case-insensitively", () => {
		for (const [path, want] of [
			["/r/src/App.TSX", "typescript"], ["/r/Dockerfile", "dockerfile"], ["/r/types.d.ts", "declarations"],
			["/r/README.md", "markdown"], ["/r/.md", "plaintext"], ["/r/Makefile", "plaintext"],
		] as const) expect(languageFor(path, languages)).toBe(want);
	});
});

describe("the page's layout", () => {
	it("keeps widths within bounds and falls back to defaults", () => {
		const store = new Map<string, string>();
		const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
		expect(loadLayout(storage)).toEqual(LAYOUT_DEFAULTS);
		saveLayout({ ...LAYOUT_DEFAULTS, rail: 300, filesOpen: false }, storage);
		expect(loadLayout(storage)).toMatchObject({ rail: 300, filesOpen: false });
		store.set(LAYOUT_KEY, JSON.stringify({ rail: 5, files: 1e9, tree: "wide", hidden: true }));
		expect(loadLayout(storage)).toEqual({ ...LAYOUT_DEFAULTS, rail: 220, files: 720, hidden: true });
		store.set(LAYOUT_KEY, "{not json");
		expect(loadLayout(storage)).toEqual(LAYOUT_DEFAULTS);
	});
});
