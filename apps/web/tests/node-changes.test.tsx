import { fireEvent, render } from "@testing-library/react";
import { StrictMode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangesStore, changeMode, diffSpec, groupChanges } from "../src/nodes/changes";
import { NodeChannel } from "../src/nodes/channel";
import type { GitStatus, GitStatusEntry } from "../src/nodes/contract";
import { type DiffTab, EditorStore } from "../src/nodes/editor";
import { ChangesPanel, EditorTabBody, Explorer, useChanges } from "../src/nodes/FilePanel";
import { NodeFiles } from "../src/nodes/files";
import { loadLayout } from "../src/nodes/layout";
import { EMPTY_EDITORS_SNAPSHOT, usePlaceChanges } from "../src/pages/workspace/useNodeWorkspaceHooks";
import { FakeFs } from "./support/fakeFs";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { DEFAULT_HOME, pinFakeNode, waitUntil } from "./support/workspace";

vi.mock("../src/nodes/CodeEditor", () => ({ default: () => <div data-stub-editor="" /> }));
beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

let node: FakeNode;
let fs: FakeFs;
let files: NodeFiles;
const disposers: (() => void)[] = [];
const A = "/repo/a.ts";
const own = <T extends { dispose(): void }>(x: T) => {
	disposers.push(() => x.dispose());
	return x;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const entry = (path: string, x: string, y: string, extra: Partial<GitStatusEntry> = {}): GitStatusEntry => ({ path, x, y, ...extra });
const status = (entries: GitStatusEntry[], extra: Partial<GitStatus> = {}): GitStatus => ({
	top: "/repo",
	branch: "main",
	entries,
	truncated: false,
	...extra,
});
const statusRequests = () => node.received.filter((m) => m.type === "git.status").length;
const D = (s: EditorStore, mode: "worktree" | "staged" | "untracked", p = A): DiffTab => {
	const t = s.tab(`diff:${mode}:${p}`);
	if (t?.kind !== "diff") throw new Error(`no diff tab diff:${mode}:${p}`);
	return t;
};
const seed = (p: string, o: { disk?: string; index?: string; head?: string; binary?: boolean }) => {
	if (o.disk !== undefined) fs.put(p, o.disk, o.binary ? { binary: true } : {});
	if (o.index !== undefined) fs.index.set(p, o.index);
	if (o.head !== undefined) fs.head.set(p, o.head);
};
const openStore = (opts?: { echoWindowMs?: number }) => {
	const s = own(new EditorStore(opts));
	s.setFiles(files);
	return s;
};
const openChanges = (root = "/repo", opts?: { pollMs?: number; onChanged?: (paths: string[]) => void }) =>
	own(new ChangesStore(files, root, opts));
const activeChanges = async (root: string, want: string, opts?: { pollMs?: number; onChanged?: (paths: string[]) => void }) => {
	const c = openChanges(root, opts);
	c.setActive(true);
	await waitUntil(() => c.getSnapshot().status === want, want);
	return c;
};

beforeEach(async () => {
	node = await FakeNode.create("node-1");
	fs = new FakeFs(node);
	const { identity } = await pinFakeNode(node);
	const channel = new NodeChannel(node.route(), { identity, pinned: node.identity.fingerprint });
	await channel.start();
	await settle();
	expect(channel.state.kind).toBe("ready");
	files = own(new NodeFiles(channel));
});
afterEach(() => {
	for (const d of disposers.splice(0)) d();
	vi.useRealTimers();
});

describe("grouping a status", () => {
	it("puts each path where git status shows it: conflicts alone, staged and changed both, untracked last", () => {
		const groups = groupChanges(
			status([
				entry("both.ts", "M", "M", { indexHash: "1" }),
				entry("src/new name.ts", "R", ".", { from: "old name.ts" }),
				entry("gone.ts", ".", "D"),
				entry("added.ts", "A", "."),
				entry("clash.ts", "U", "U", { conflict: true }),
				entry("vendor/lib", ".", "M", { submodule: true }),
				entry("fresh.ts", "?", "?"),
			]),
		);
		const sum = (g: keyof typeof groups) => groups[g].map((c) => `${c.code} ${c.path}${c.from ? ` <- ${c.from}` : ""}`);
		expect([sum("conflicts"), sum("staged"), sum("unstaged"), sum("untracked")]).toEqual([
			["U /repo/clash.ts"],
			["M /repo/both.ts", "R /repo/src/new name.ts <- /repo/old name.ts", "A /repo/added.ts"],
			["M /repo/both.ts", "D /repo/gone.ts", "M /repo/vendor/lib"],
			["? /repo/fresh.ts"],
		]);
		expect(groups.unstaged[2]).toMatchObject({ submodule: true, relative: "vendor/lib" });
		expect([
			groups.staged.map(changeMode),
			changeMode(groups.unstaged[0]!),
			changeMode(groups.untracked[0]!),
			changeMode(groups.conflicts[0]!),
		]).toEqual([["staged", "staged", "staged"], "worktree", "untracked", undefined]);
	});
	it("joins paths onto a top level at the root of the file system", () => {
		expect(groupChanges(status([entry("etc/x", ".", "M")], { top: "/" })).unstaged[0]!.path).toBe("/etc/x");
	});
});

describe("choosing a diff's sides", () => {
	it("compares HEAD (at a rename's source) with the index, the index with the disk, and nothing with a new file", () => {
		expect([
			diffSpec("staged", "/repo/new.ts", "/repo/old.ts"),
			diffSpec("staged", A).original,
			diffSpec("worktree", A),
			diffSpec("untracked", A),
		]).toEqual([
			{ original: { ref: "HEAD", path: "/repo/old.ts" }, modified: { ref: "index", path: "/repo/new.ts" }, labels: ["HEAD", "Index"] },
			{ ref: "HEAD", path: A },
			{ original: { ref: "index", path: A }, modified: { ref: "working", path: A }, labels: ["Index", "Working tree"] },
			{ original: { ref: "none" }, modified: { ref: "working", path: A }, labels: ["Nothing", "Working tree"] },
		]);
	});
	it("reads each side from where the spec says, and shows a new file as all added", async () => {
		seed("/repo/new.ts", { disk: "fresh\n", index: "after\n" });
		seed("/repo/old.ts", { head: "before\n" });
		const store = openStore();
		await store.openDiff("/repo/new.ts", "untracked");
		expect(D(store, "untracked", "/repo/new.ts")).toMatchObject({
			status: "ready",
			original: "",
			modified: "fresh\n",
			labels: ["Nothing", "Working tree"],
		});
		expect(node.received.filter((m) => m.type === "fs.gitShow")).toHaveLength(0);
		await store.openDiff("/repo/new.ts", "staged", "/repo/old.ts");
		expect(D(store, "staged", "/repo/new.ts")).toMatchObject({
			status: "ready",
			original: "before\n",
			modified: "after\n",
			from: "/repo/old.ts",
		});
		seed("/repo/deleted.ts", { head: "was here\n" });
		await store.openDiff("/repo/deleted.ts", "staged");
		expect(D(store, "staged", "/repo/deleted.ts")).toMatchObject({ status: "ready", original: "was here\n", modified: "" });
	});
	it("names a binary or too large side instead of diffing it", async () => {
		seed("/repo/logo.png", { disk: "x", index: "y", binary: true });
		seed("/repo/big.txt", { disk: "small now", index: "z".repeat(512 * 1024 + 1) });
		const store = openStore();
		await store.openDiff("/repo/logo.png", "worktree");
		expect(D(store, "worktree", "/repo/logo.png")).toMatchObject({
			status: "ready",
			blocked: { side: "modified", reason: "binary" },
			original: "",
			modified: "",
		});
		fs.binaryRefs.add("index:/repo/logo.png");
		await store.refreshDiff("diff:worktree:/repo/logo.png");
		expect(D(store, "worktree", "/repo/logo.png").blocked).toEqual({ side: "original", reason: "binary" });
		await store.openDiff("/repo/big.txt", "worktree");
		expect(D(store, "worktree", "/repo/big.txt")).toMatchObject({ blocked: { side: "original", reason: "too_large" } });
		fs.binaryRefs.clear();
		fs.index.set("/repo/big.txt", "small");
		await store.refreshDiff("diff:worktree:/repo/big.txt");
		const fixed = D(store, "worktree", "/repo/big.txt");
		expect([fixed.blocked, fixed.original, fixed.modified]).toEqual([undefined, "small", "small now"]);
	});
});

describe("live diffs", () => {
	it("follow the file on disk through its watch, saves included, and share the watch with its file tab", async () => {
		seed(A, { disk: "one\n", index: "zero\n" });
		const store = openStore({ echoWindowMs: 50 });
		await store.openDiff(A, "worktree");
		await waitUntil(() => fs.watches.size === 1, "the diff's watch");
		fs.put(A, "two\n");
		await waitUntil(() => D(store, "worktree").modified === "two\n", "the diff to follow the change");
		await store.open(A);
		expect(fs.watches.size).toBe(1);
		store.edit(`file:${A}`, "three\n");
		expect(await store.save(`file:${A}`)).toBe("saved");
		await waitUntil(() => D(store, "worktree").modified === "three\n", "the diff to follow the save");
		store.close(`file:${A}`);
		await settle();
		expect(fs.watches.size).toBe(1);
		store.close(`diff:worktree:${A}`);
		await waitUntil(() => fs.watches.size === 0, "the watch to end");
	});
	it("refresh the diffs a new status names, which staging changes without touching the file", async () => {
		seed(A, { disk: "work\n", index: "old\n", head: "old\n" });
		fs.status = status([entry("a.ts", ".", "M", { indexHash: "h1" })]);
		const store = openStore();
		await Promise.all([store.openDiff(A, "worktree"), store.openDiff(A, "staged")]);
		await activeChanges("/repo", "ready", { pollMs: 10, onChanged: (paths) => store.refreshDiffs(paths) });
		fs.index.set(A, "work\n");
		fs.status = status([entry("a.ts", "M", ".", { indexHash: "h2" })]);
		await waitUntil(() => D(store, "staged").modified === "work\n", "the staged diff to refresh");
		expect(D(store, "worktree")).toMatchObject({ original: "work\n", modified: "work\n" });
	});
	it("keep the newest refresh when two overlap", async () => {
		fs.put(A, "first\n");
		const store = openStore();
		await store.openDiff(A, "untracked");
		const older = store.refreshDiff(`diff:untracked:${A}`);
		fs.put(A, "second\n", { silent: true });
		await Promise.all([older, store.refreshDiff(`diff:untracked:${A}`)]);
		expect(D(store, "untracked").modified).toBe("second\n");
	});
});

describe("the changes store", () => {
	it("polls only while active, one request at a time, and reports which paths changed", async () => {
		fs.status = status([entry("a.ts", ".", "M", { indexHash: "1" }), entry("b.ts", "?", "?")]);
		const changed: string[][] = [];
		const changes = openChanges("/repo/src", { pollMs: 20, onChanged: (paths) => changed.push(paths) });
		await settle();
		expect(statusRequests()).toBe(0);
		changes.setActive(true);
		await waitUntil(() => changes.getSnapshot().status === "ready", "the first status");
		expect(node.received.find((m) => m.type === "git.status")).toMatchObject({ root: "/repo/src" });
		expect(changes.getSnapshot()).toMatchObject({ status: "ready", top: "/repo", branch: "main", count: 2, truncated: false });
		fs.status = status([entry("a.ts", "M", ".", { indexHash: "2" }), entry("c.ts", "?", "?")]);
		await waitUntil(() => changed.length > 0, "a change report");
		expect(changed[0]!.sort()).toEqual([A, "/repo/b.ts", "/repo/c.ts"]);
		changes.setActive(false);
		await settle(5);
		const stopped = statusRequests();
		await wait(80);
		expect(statusRequests()).toBe(stopped);
		void changes.refresh();
		void changes.refresh();
		await changes.refresh();
		await waitUntil(() => statusRequests() === stopped + 2, "the second request");
		await wait(60);
		expect(statusRequests()).toBe(stopped + 2);
	});
	it("says when the root is in no work tree and stops polling when deactivated", async () => {
		const changes = await activeChanges("/plain", "not_repo", { pollMs: 10 });
		changes.setActive(false);
		await settle(5);
		const asked = statusRequests();
		await wait(60);
		expect(statusRequests()).toBe(asked);
	});
	it("handles malformed git.status responses cleanly without throwing unhandled rejections", async () => {
		const malformedFiles = {
			request: async () => ({ top: "/repo", branch: "main", changes: [], truncated: false }),
		} as unknown as NodeFiles;
		expect(groupChanges({ top: "/repo", entries: undefined as unknown as [] })).toEqual({
			conflicts: [],
			staged: [],
			unstaged: [],
			untracked: [],
		});
		const changes = own(new ChangesStore(malformedFiles, "/repo", { pollMs: 100 }));
		await changes.refresh();
		expect(changes.getSnapshot()).toEqual({ status: "failed", error: "Malformed git.status response" });
	});
});

function ChangesHarness({ store, onStore }: { store: EditorStore; onStore?: (changes: ChangesStore) => void }) {
	const changes = useMemo(() => new ChangesStore(files, "/repo", { onChanged: (paths) => store.refreshDiffs(paths) }), [store]);
	useEffect(() => {
		changes.setActive(true);
		onStore?.(changes);
		return () => changes.dispose();
	}, [changes, onStore]);
	const [view, snapshot] = [useChanges(changes), useSyncExternalStore(store.subscribe, store.getSnapshot)];
	const [activeKey, setActiveKey] = useState<string | undefined>();
	const active = snapshot.tabs.find((t) => t.key === activeKey);
	return (
		<>
			<ChangesPanel
				connected
				root="/repo"
				view={view}
				home={DEFAULT_HOME}
				{...(active ? { activeKey: active.key } : {})}
				onRefresh={() => void changes.refresh()}
				onOpen={(c) => {
					if (c.submodule) return;
					const m = changeMode(c);
					setActiveKey(m ? `diff:${m}:${c.path}` : `file:${c.path}`);
					void (m ? store.openDiff(c.path, m, c.from) : store.open(c.path));
				}}
			/>
			{active && (
				<EditorTabBody
					node="node-1"
					nodeName="node01"
					home={DEFAULT_HOME}
					store={store}
					tab={active}
					keys={snapshot.tabs.map((t) => t.key)}
					theme="light"
					diffInline={false}
					onDiffInline={() => {}}
				/>
			)}
		</>
	);
}

describe("the Changes list", () => {
	const mountPanel = (store: EditorStore, onStore?: (changes: ChangesStore) => void) => {
		const r = render(<ChangesHarness store={store} {...(onStore ? { onStore } : {})} />);
		const q = <T extends Element = HTMLElement>(sel: string) => r.container.querySelector<T>(sel);
		return { ...r, q, waitSel: (sel: string, what: string) => waitUntil(() => q(sel) !== null, what) };
	};
	it("lists the groups, and opens a diff, a new file, or a conflicted file from them", async () => {
		seed("/repo/src/a.ts", { disk: "work\n", index: "base\n" });
		fs.put("/repo/notes.md", "new\n");
		fs.put("/repo/clash.ts", "<<<<<<<\n");
		fs.status = status([
			entry("src/a.ts", ".", "M", { indexHash: "1" }),
			entry("clash.ts", "U", "U", { conflict: true }),
			entry("vendor/lib", "M", ".", { submodule: true, indexHash: "2" }),
			entry("notes.md", "?", "?"),
		]);
		const store = openStore();
		let changes: ChangesStore | undefined;
		const { container, q, waitSel } = mountPanel(store, (made) => {
			changes = made;
		});
		await waitSel("[data-change]", "the list");
		expect([...container.querySelectorAll("[data-change-group]")].map((g) => g.getAttribute("data-change-group"))).toEqual([
			"conflicts",
			"staged",
			"unstaged",
			"untracked",
		]);
		expect(changes!.getSnapshot()).toMatchObject({ status: "ready", count: 4 });
		expect([
			q("[data-changes-branch]")!.textContent?.includes("main"),
			q<HTMLButtonElement>("[data-change='/repo/vendor/lib']")!.disabled,
		]).toEqual([true, true]);

		fireEvent.click(q("[data-change-group='unstaged'] [data-change='/repo/src/a.ts']")!);
		await waitUntil(
			() => store.tab("diff:worktree:/repo/src/a.ts")?.kind === "diff" && D(store, "worktree", "/repo/src/a.ts").status === "ready",
			"the diff",
		);
		await waitSel("[data-diff-view]", "the diff view");
		expect([q("[data-diff-labels]")!.textContent, q("[data-change='/repo/src/a.ts']")!.getAttribute("aria-current")]).toEqual([
			"Index → Working tree",
			"true",
		]);

		fireEvent.click(q("[data-change='/repo/notes.md']")!);
		await waitUntil(
			() =>
				store.tab("diff:untracked:/repo/notes.md") !== undefined && q("[data-diff-labels]")?.textContent === "Untracked: every line is new",
			"new file diff",
		);

		fireEvent.click(q("[data-change='/repo/clash.ts']")!);
		await waitUntil(() => store.tab("file:/repo/clash.ts") !== undefined, "the conflicted file");
		expect([store.getSnapshot().tabs.map((t) => t.key), q("[data-change='/repo/clash.ts']")!.getAttribute("aria-current")]).toEqual([
			["diff:worktree:/repo/src/a.ts", "diff:untracked:/repo/notes.md", "file:/repo/clash.ts"],
			"true",
		]);
	});
	it("says why there is no list, and shows a blocked diff's reason", async () => {
		const store = openStore();
		for (const [nextStatus, state] of [
			[undefined, "not_repo"],
			[status([]), "clean"],
		] as const) {
			fs.status = nextStatus;
			const p = mountPanel(store);
			await p.waitSel(`[data-changes-state='${state}']`, state);
			p.unmount();
		}
		const openFirst = async (sel: string, what: string) => {
			const p = mountPanel(store);
			await p.waitSel("[data-change]", "the list");
			fireEvent.click(p.q("[data-change]")!);
			await p.waitSel(sel, what);
			return p;
		};
		fs.status = status([entry("logo.png", ".", "M", { indexHash: "1" })]);
		seed("/repo/logo.png", { disk: "x", index: "y", binary: true });
		const binary = await openFirst("[data-diff-blocked='binary']", "the binary message");
		expect([binary.q("[data-diff-blocked]")!.textContent, binary.q("[data-stub-editor]")]).toEqual([
			expect.stringMatching(/logo\.png is binary in the working tree/),
			null,
		]);
		binary.unmount();
		fs.status = status([entry("src/new.ts", "R", ".", { from: "old.ts", indexHash: "1" })]);
		seed("/repo/old.ts", { head: "same\n" });
		seed("/repo/src/new.ts", { index: "same\n" });
		const renamed = await openFirst("[data-diff-empty]", "the rename message");
		expect([renamed.q("[data-diff-empty]")!.textContent, renamed.q("[data-diff-labels]")!.textContent]).toEqual([
			"Renamed from /repo/old.ts, with the same content.",
			"HEAD → Index, renamed from /repo/old.ts",
		]);
	});

	it("loads Explorer and usePlaceChanges under React StrictMode without getting stuck on Loading", async () => {
		fs.put("/repo/README.md", "# hello\n");
		fs.put("/repo/src/index.ts", "export const x = 1;\n");
		fs.status = status([entry("README.md", ".", "M", { indexHash: "1" })]);
		const store = openStore();

		function PlaceChangesProbe() {
			const layout = {
				...loadLayout(),
				domain: "agents" as const,
				majorMode: "code" as const,
				railOpen: true,
				sidebar: "changes" as const,
			};
			const { changesView } = usePlaceChanges({
				readyFiles: files,
				editors: store,
				root: "/repo",
				domain: "agents",
				layout,
				editorSnapshot: EMPTY_EDITORS_SNAPSHOT,
				resolvedBoundAgentId: undefined,
			});
			return <ChangesPanel connected root="/repo" view={changesView} home={DEFAULT_HOME} onOpen={() => {}} onRefresh={() => {}} />;
		}

		const { container } = render(
			<StrictMode>
				<Explorer
					files={files}
					home={DEFAULT_HOME}
					root="/repo"
					roots={[{ path: "/repo", label: "repo" }]}
					onRoot={() => {}}
					hidden={false}
					onHidden={() => {}}
					onOpenFile={() => {}}
				/>
				<PlaceChangesProbe />
			</StrictMode>,
		);

		await waitUntil(() => container.querySelector("[data-tree-entry='/repo/README.md']") !== null, "Explorer loaded in StrictMode");
		await waitUntil(() => container.querySelector("[data-change='/repo/README.md']") !== null, "Changes loaded in StrictMode");
	});
});
