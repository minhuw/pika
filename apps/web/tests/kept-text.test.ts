/** Unsaved text of files outlives its tab and its page: kept, told of, and brought back through the usual merge. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileSession } from "../src/documents/files/session";
import { EditorStore, type FileTab, isDirty } from "../src/nodes/editor";
import { createMemoryKeptStorage, createWebLocks, type KeptLocks, type KeptText, KeptTexts } from "../src/nodes/kept-text";
import { Disk } from "./support/disk";

const PATH = "/repo/notes.md";
const KEY = `file:${PATH}`;
const TEXT = "# Notes\n\nThe quick brown fox jumps over the lazy dog. It was a sunny day.\n\nLast paragraph.\n";
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** The locks of one browser, which every window asks. */
class Locks {
	held = new Set<string>();
	window(): KeptLocks & { close(): void } {
		const mine = new Set<string>();
		return {
			take: async (id) => {
				if (this.held.has(id)) return undefined;
				this.held.add(id);
				mine.add(id);
				return () => {
					this.held.delete(id);
					mine.delete(id);
				};
			},
			taken: async () => new Set(this.held),
			close: () => {
				for (const id of mine) this.held.delete(id);
			},
		};
	}
}

let disk: Disk;
let storage: ReturnType<typeof createMemoryKeptStorage>;
let locks: Locks;
const windows: { texts: KeptTexts; store: EditorStore }[] = [];

function openWindow(node = "n1") {
	const lock = locks.window();
	const texts = new KeptTexts(storage, lock);
	const store = new EditorStore({ kept: { texts, node, nodeName: () => "Mac Studio" } });
	const made = {
		texts,
		store,
		tab: () => store.tab(KEY) as FileTab,
		text: () => (store.tab(KEY) as FileTab & { body: { text: string } }).body.text,
		async open(connected = true) {
			await store.setFiles(connected ? disk.connect() : undefined);
			await store.open(PATH);
			store.openDocument(KEY);
			await pass(0);
			return made;
		},
		type: (from: string, to: string) => {
			expect(made.text()).toContain(from);
			store.editDocument(KEY, made.text().replace(from, to));
		},
		/** The browser ends the page: nothing of it runs any more. */
		async kill() {
			await store.setFiles(undefined);
			lock.close();
			vi.clearAllTimers();
		},
	};
	windows.push(made);
	return made;
}
const kept = () => [...storage.records.values()];

beforeEach(() => {
	vi.useFakeTimers();
	disk = new Disk();
	disk.put(TEXT);
	storage = createMemoryKeptStorage();
	locks = new Locks();
});
afterEach(() => {
	for (const { store, texts } of windows.splice(0)) {
		store.dispose();
		texts.dispose();
	}
	vi.useRealTimers();
});

describe("keeping", () => {
	it("stores an edit at once, and drops it when the write of it was confirmed", async () => {
		const page = await openWindow().open();
		page.type("sunny", "rainy");
		await pass(0);
		expect(kept()).toMatchObject([
			{
				node: "n1",
				nodeName: "Mac Studio",
				path: PATH,
				text: TEXT.replace("sunny", "rainy"),
				base: TEXT,
				branch: "main",
				hash: disk.stat(PATH)!.hash,
			},
		]);
		await pass(2_000);
		expect(disk.text()).toContain("rainy");
		expect(kept()).toEqual([]);
	});

	it("keeps what was typed during a write that took the text before it", async () => {
		const page = await openWindow().open();
		page.type("sunny", "rainy");
		disk.beforeWrite = () => page.type("rainy", "rainy, cold");
		await pass(1_050);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
		expect(kept()).toHaveLength(1);
		await pass(30);
		expect(kept()).toMatchObject([{ text: TEXT.replace("sunny", "rainy, cold") }]);
		await pass(1_500);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy, cold"));
		expect(kept()).toEqual([]);
	});

	it("drops it at once after the write, also right behind another store: a browser that ends then must not bring it back", async () => {
		const page = await openWindow().open();
		page.type("sunny", "rainy");
		await pass(0);
		page.type("rainy", "rainy and cold");
		await page.store.save(KEY);
		await pass(0);
		expect(disk.text()).toContain("rainy and cold");
		expect(kept()).toEqual([]);
	});

	it("drops it when the owner takes the edit back or takes the file's", async () => {
		const page = await openWindow().open();
		page.type("sunny", "rainy");
		await pass(10);
		page.type("rainy", "sunny");
		await pass(300);
		expect(kept()).toEqual([]);
		page.type("lazy", "tired");
		disk.put(TEXT.replace("lazy", "sleepy"));
		await pass(2_000);
		expect(kept()).toHaveLength(1);
		await page.store.reload(KEY);
		await pass(300);
		expect(kept()).toEqual([]);
	});

	it("says that it cannot keep the text, tries again, and takes that back", async () => {
		const page = await openWindow().open();
		await page.store.setFiles(undefined);
		const { put } = storage;
		storage.put = async () => {
			throw Object.assign(new Error("x"), { name: "QuotaExceededError" });
		};
		vi.spyOn(console, "warn").mockImplementation(() => {});
		page.type("sunny", "rainy");
		await pass(10);
		expect(page.tab().document!.unkept).toMatch(/full/);
		storage.put = put;
		await pass(6_000);
		expect(page.tab().document!.unkept).toBeUndefined();
		expect(kept()).toHaveLength(1);
	});

	it("stores what is written in the moment the page goes, before anything that waits", async () => {
		const listeners = new Map<string, () => void>();
		vi.stubGlobal("window", { addEventListener: (name: string, run: () => void) => listeners.set(name, run), removeEventListener() {} });
		vi.stubGlobal("document", { addEventListener() {}, removeEventListener() {} });
		try {
			const page = await openWindow().open();
			await page.store.setFiles(undefined);
			page.type("sunny", "rainy");
			await pass(0);
			page.type("rainy", "rainy and");
			listeners.get("pagehide")!();
			expect(kept()[0]!.text).toContain("rainy and");
			// An input method's text is written by a listener that runs later.
			page.type("rainy and", "rainy and cold");
			expect(kept()[0]!.text).toContain("rainy and cold");
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("bringing back", () => {
	const leaveUnsaved = async (from = "sunny", to = "rainy") => {
		const page = await openWindow().open();
		await page.store.setFiles(undefined);
		page.type(from, to);
		await pass(300);
		await page.kill();
	};

	it("merges it with what others wrote since, saves it, and drops it", async () => {
		await leaveUnsaved();
		disk.put(TEXT.replace("Last", "Final"));
		const page = await openWindow().open();
		await pass(3_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("Last", "Final"));
		expect(page.tab().document!.restored).toBeGreaterThan(0);
		expect(kept()).toEqual([]);
	});

	it("asks when others changed the same words, saves nothing until then, and still keeps it", async () => {
		await leaveUnsaved("lazy", "tired");
		const theirs = TEXT.replace("lazy", "sleepy");
		disk.put(theirs);
		const page = await openWindow().open();
		await pass(20_000);
		expect(page.tab().disk).toMatchObject({ kind: "changed", text: theirs });
		expect(page.text()).toBe(TEXT.replace("lazy", "tired"));
		expect(disk.text()).toBe(theirs);
		expect(kept()).toMatchObject([{ base: TEXT }]);
		await page.store.overwrite(KEY);
		await pass(2_000);
		expect(disk.text()).toBe(TEXT.replace("lazy", "tired"));
		expect(kept()).toEqual([]);
	});

	it("asks on another branch, where the file is different", async () => {
		await leaveUnsaved();
		disk.branch = "feature";
		disk.put(TEXT.replace("# Notes", "# Other"));
		const page = await openWindow().open();
		await pass(5_000);
		expect(page.tab().disk).toMatchObject({ kind: "changed", branch: "feature" });
		expect(disk.text()).toBe(TEXT.replace("# Notes", "# Other"));
	});

	it("does so in the code view too", async () => {
		await leaveUnsaved();
		const page = openWindow();
		await page.store.setFiles(disk.connect());
		await page.store.open(PATH);
		await pass(3_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
	});

	it("waits for what is typed first in the new tab", async () => {
		await leaveUnsaved();
		const page = openWindow();
		await page.store.setFiles(disk.connect());
		await page.store.open(PATH);
		page.store.openDocument(KEY);
		page.type("Last", "Final");
		await pass(5_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("Last", "Final"));
		expect(kept()).toEqual([]);
	});

	it("brings back the text of two windows, one after the other", async () => {
		const [one, two] = [await openWindow().open(), await openWindow().open()];
		await one.store.setFiles(undefined);
		await two.store.setFiles(undefined);
		one.type("sunny", "rainy");
		two.type("Last", "Final");
		await pass(300);
		expect(kept()).toHaveLength(2);
		await one.kill();
		await two.kill();
		await openWindow().open();
		await pass(8_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("Last", "Final"));
		expect(kept()).toEqual([]);
	});

	it("leaves the text of a window alone that is still there", async () => {
		const one = await openWindow().open();
		await one.store.setFiles(undefined);
		one.type("sunny", "rainy");
		await pass(300);
		const two = await openWindow().open();
		two.type("Last", "Final");
		await pass(5_000);
		expect(disk.text()).toBe(TEXT.replace("Last", "Final"));
		expect(kept()).toMatchObject([{ text: TEXT.replace("sunny", "rainy") }]);
		expect(two.texts.getSnapshot().left).toEqual([]);
		// The other window ends: this one has the file open, and takes it over.
		await one.store.setFiles(undefined);
		locks.held.clear();
		await pass(12_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("Last", "Final"));
	});

	it("knows the file behind a link", async () => {
		await leaveUnsaved();
		const [record] = kept();
		storage.records.set(record!.id, { ...record!, path: "/repo/link.md", realPath: PATH });
		await openWindow().open();
		await pass(3_000);
		expect(disk.text()).toContain("rainy");
	});

	it("shows nothing of another node", async () => {
		await leaveUnsaved();
		await openWindow("n2").open();
		await pass(5_000);
		expect(disk.text()).toBe(TEXT);
		expect(kept()).toHaveLength(1);
	});
});

describe("a tab that is closed", () => {
	it("writes its last words", async () => {
		const page = await openWindow().open();
		page.type("sunny", "rainy");
		page.store.close(KEY);
		await pass(300);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
		expect(kept()).toEqual([]);
	});

	it("does so behind a write that is on its way", async () => {
		const page = await openWindow().open();
		page.type("sunny", "rainy");
		void page.store.save(KEY);
		page.type("rainy", "rainy and cold");
		page.store.close(KEY);
		await pass(300);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy and cold"));
		expect(kept()).toEqual([]);
	});

	it.each([
		["offline", async (page: Awaited<ReturnType<typeof openWindow>>) => void (await page.store.setFiles(undefined))],
		["with the bar open", async () => disk.put(TEXT.replace("sunny", "cloudy"))],
		["while writes fail", async () => void (disk.broken = "io")],
		["when others were faster", async () => void disk.files.set(PATH, Buffer.from(TEXT.replace("sunny", "cloudy")))],
	])("tells the workspace of its text %s, and brings it back", async (_name, trouble) => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const page = await openWindow().open();
		page.type("sunny", "rainy");
		await trouble(page);
		await pass(_name === "when others were faster" ? 0 : 900);
		page.store.close(KEY);
		await pass(500);
		expect(page.texts.getSnapshot().left).toMatchObject([{ path: PATH, text: TEXT.replace("sunny", "rainy") }]);
		disk.broken = undefined;
		await page.store.setFiles(disk.connect());
		await page.store.open(PATH);
		page.store.openDocument(KEY);
		await pass(1_500);
		expect(page.text()).toBe(TEXT.replace("sunny", "rainy"));
	});
});

/** The same, whether the page was killed or only the connection was gone meanwhile. */
describe.each(["after a reload", "after a reconnection"] as const)("text whose file changed while nobody looked, %s", (how) => {
	const SENT = TEXT.replace("Last paragraph.", "Typed words.\n\nLast paragraph.");
	const LATER = SENT.replace("Typed words.", "Typed words. And more.");
	type Page = Awaited<ReturnType<ReturnType<typeof openWindow>["open"]>>;
	/** Runs `meanwhile` while nobody is connected, and returns the page that shows the file afterwards. */
	const gap = async (page: Page, meanwhile: () => void): Promise<Page> => {
		if (how === "after a reload") await page.kill();
		else await page.store.setFiles(undefined);
		disk.silent = false;
		meanwhile();
		if (how === "after a reload") return openWindow().open();
		void page.store.setFiles(disk.connect());
		await pass(0);
		return page;
	};
	/** The words reach the disk, and the page never hears of it. */
	const landed = async (later = false) => {
		const page = await openWindow().open();
		disk.silent = true;
		page.type("Last paragraph.", "Typed words.\n\nLast paragraph.");
		await pass(1_100);
		expect(disk.text()).toBe(SENT);
		if (later) page.type("Typed words.", "Typed words. And more.");
		await pass(300);
		return page;
	};
	const asked = async (page: Page, why: string, onDisk: string, mine: string) => {
		await pass(20_000);
		expect(disk.text()).toBe(onDisk);
		expect(page.tab().disk).toMatchObject({ kind: "changed", why, text: onDisk });
		expect(page.text()).toBe(mine);
		expect(kept()).toHaveLength(1);
	};
	const decided = async (page: Page, want: string) => {
		await pass(3_000);
		expect(disk.text()).toBe(want);
		expect(page.text()).toBe(want);
		expect(page.tab().disk).toBeUndefined();
		expect(kept()).toEqual([]);
		expect(page.texts.getSnapshot().left).toEqual([]);
	};

	it("takes sent text that is on the disk for saved, and saves only what was typed after it", async () => {
		const page = await gap(await landed(true), () => {});
		await decided(page, LATER);
	});

	it.each([
		["removed", TEXT.replace("quick", "slow")],
		["moved", `Typed words.\n\n${TEXT}`],
		["put back exactly as the file was before", TEXT],
	])("asks when sent text was %s", async (_name, now) => {
		const page = await gap(await landed(), () => disk.put(now));
		await asked(page, "sent", now, SENT);
		// Another change of the file, and one more reload, do not answer the question.
		disk.put(now.replace("sunny", "rainy"));
		await asked(page, "sent", now.replace("sunny", "rainy"), SENT);
		const again = await gap(page, () => {});
		await asked(again, "sent", now.replace("sunny", "rainy"), SENT);
		await again.store.reload(KEY);
		await decided(again, now.replace("sunny", "rainy"));
	});

	it("asks when a backup was put back with the time it had", async () => {
		const before = disk.mtimes.get(PATH)!;
		const page = await gap(await landed(), () => {
			disk.put(TEXT);
			disk.mtimes.set(PATH, before);
		});
		await asked(page, "sent", TEXT, SENT);
	});

	it("puts sent text back when the owner says so, beside what others wrote", async () => {
		const page = await gap(await landed(), () => disk.put(TEXT.replace("quick", "slow")));
		await pass(3_000);
		await page.store.overwrite(KEY);
		await decided(page, SENT.replace("quick", "slow"));
	});

	it("asks when a write that was not answered may be older than the file", async () => {
		const page = await gap(await landed(true), () => {
			disk.remove();
			disk.put(TEXT);
		});
		await asked(page, "sent", TEXT, LATER);
	});

	it("does not double sent words that are still in the file, where others wrote beside them", async () => {
		const now = SENT.replace("lazy", "AGENT");
		const page = await gap(await landed(true), () => disk.put(now));
		await asked(page, "sent", now, LATER);
		await page.store.overwrite(KEY);
		await decided(page, LATER.replace("lazy", "AGENT"));
	});

	it("takes out what the owner deleted right after it was sent", async () => {
		const page = await landed();
		page.type("Typed words.\n\n", "");
		await pass(300);
		expect(page.text()).toBe(TEXT);
		expect(disk.text()).toBe(SENT);
		await decided(await gap(page, () => {}), TEXT);
	});

	it.each([
		["mine", TEXT],
		["theirs", SENT],
	] as const)("asks before it takes them out on another branch, and then takes %s", async (side, want) => {
		const page = await landed();
		page.type("Typed words.\n\n", "");
		await pass(300);
		const now = await gap(page, () => void (disk.branch = "feature"));
		await asked(now, "branch", SENT, TEXT);
		await (side === "mine" ? now.store.overwrite(KEY) : now.store.reload(KEY));
		await decided(now, want);
		expect(now.tab().document!.branch).toBe("feature");
	});

	it("leaves the file alone when others changed it after the owner deleted what was sent", async () => {
		const page = await landed();
		page.type("Typed words.\n\n", "");
		await pass(300);
		const now = SENT.replace("lazy", "AGENT");
		await decided(await gap(page, () => disk.put(now)), now);
	});

	it("asks when the node does not tell whether a backup was put back with the time it had", async () => {
		disk.noCtime = true;
		const before = disk.mtimes.get(PATH)!;
		const page = await gap(await landed(), () => {
			disk.put(TEXT);
			disk.mtimes.set(PATH, before);
		});
		await asked(page, "sent", TEXT, SENT);
	});

	it("saves without a question when the write never reached the disk", async () => {
		const page = await openWindow().open();
		disk.swallow = true;
		page.type("Last paragraph.", "Typed words.\n\nLast paragraph.");
		await pass(1_300);
		expect(disk.text()).toBe(TEXT);
		const now = await gap(page, () => void (disk.swallow = false));
		await decided(now, SENT);
	});

	const unsaved = async () => {
		const page = await openWindow().open();
		await page.store.setFiles(undefined);
		page.type("Last paragraph.", "Typed words.\n\nLast paragraph.");
		await pass(300);
		return page;
	};
	it.each([
		["another branch", () => void (disk.branch = "feature"), "feature"],
		["another commit without a branch", () => void (disk.detached = "b".repeat(40)), `HEAD ${"b".repeat(40)}`],
		["a branch that git does not tell", () => void (disk.noGit = true), undefined],
	])("asks on %s where the file is the same", async (_name, change, branch) => {
		const page = await gap(await unsaved(), change);
		await asked(page, "branch", TEXT, SENT);
		expect((page.tab().disk as { branch?: string }).branch).toBe(branch);
		const again = await gap(page, () => {});
		await asked(again, "branch", TEXT, SENT);
		await again.store.overwrite(KEY);
		await decided(again, SENT);
	});

	it("drops it on another branch when the owner takes the file's", async () => {
		const page = await gap(await unsaved(), () => void (disk.branch = "feature"));
		await pass(3_000);
		await page.store.reload(KEY);
		await decided(page, TEXT);
		page.type("sunny", "rainy");
		await decided(page, TEXT.replace("sunny", "rainy"));
	});

	it("saves after all when the branch is back", async () => {
		const page = await gap(await unsaved(), () => void (disk.branch = "feature"));
		await pass(3_000);
		await decided(await gap(page, () => void (disk.branch = "main")), SENT);
	});

	it("says nothing of another branch when the text is in the file there", async () => {
		const page = await gap(await unsaved(), () => {
			disk.branch = "feature";
			disk.put(SENT);
		});
		await decided(page, SENT);
	});
});

describe.each(["connected", "offline", "after a reload"] as const)("'Use mine' on another branch, %s", (how) => {
	type Page = Awaited<ReturnType<ReturnType<typeof openWindow>["open"]>>;
	const MINE = TEXT.replace("Last paragraph.", "Typed words.\n\nLast paragraph.");
	const raw = (body: FileTab["body"]) => (body as { text: string }).text;
	/** Types, and has others change the branch and the file before anything is saved. */
	const asked = async (
		meanwhile: () => void,
		{ start = TEXT, from = "Last paragraph.", to = "Typed words.\n\nLast paragraph.", sent = false } = {},
	): Promise<Page> => {
		disk.put(start);
		let page = await openWindow().open();
		if (sent) disk.silent = true;
		else if (how !== "connected") await page.store.setFiles(undefined);
		page.store.editDocument(KEY, page.text().replace(/\r\n?/g, "\n").replace(from, to));
		await pass(sent ? 1_300 : 300);
		if (sent && how !== "after a reload") await page.store.setFiles(undefined);
		if (how === "after a reload") await page.kill();
		disk.silent = false;
		meanwhile();
		if (how === "after a reload") page = await openWindow().open();
		else if (sent || how === "offline") void page.store.setFiles(disk.connect());
		await pass(3_000);
		expect(page.tab().disk).toMatchObject({ kind: "changed", why: "branch" });
		return page;
	};
	const others =
		(now: string, branch = "fix") =>
		() => {
			disk.branch = branch;
			disk.put(now);
		};
	const done = async (page: Page, want: string) => {
		await pass(3_000);
		expect(disk.text()).toBe(want);
		expect(page.tab().disk).toBeUndefined();
		expect(isDirty(page.tab())).toBe(false);
		expect(kept()).toEqual([]);
		expect(page.texts.getSnapshot().left).toEqual([]);
	};
	const AGENT = TEXT.replace("lazy", "AGENT");
	const BOTH = MINE.replace("lazy", "AGENT");

	it("adds the owner's words to the file as it is now, and stays on the new branch", async () => {
		const page = await asked(others(AGENT));
		expect(disk.text()).toBe(AGENT);
		await page.store.overwrite(KEY);
		await done(page, BOTH);
		expect(page.tab().document!.branch).toBe("fix");
		expect(page.tab().document!.marks.map(({ old, from, to }) => [old, page.text().slice(from, to)])).toEqual([["lazy", "AGENT"]]);
		page.type("sunny", "rainy");
		await done(page, BOTH.replace("sunny", "rainy"));
	});

	it("does so without a branch, after a commit", async () => {
		disk.detached = "a".repeat(40);
		const page = await asked(() => {
			disk.detached = "b".repeat(40);
			disk.put(AGENT);
		});
		await page.store.overwrite(KEY);
		await done(page, BOTH);
	});

	it("keeps the line ends and the byte order mark that the file has now", async () => {
		const now = `\uFEFF${AGENT.replace(/\n/g, "\r\n")}`;
		const page = await asked(others(now));
		await page.store.overwrite(KEY);
		await done(page, `\uFEFF${BOTH.replace(/\n/g, "\r\n")}`);
	});

	it.each(["mine", "theirs"] as const)("asks about the same words as on one branch, and then takes %s", async (side) => {
		const now = TEXT.replace("lazy", "AGENT").replace("Last", "Final");
		const page = await asked(others(now), { from: "lazy", to: "tired" });
		await page.store.overwrite(KEY);
		await pass(10_000);
		expect(disk.text()).toBe(now);
		expect(page.tab().disk).toMatchObject({ kind: "changed", text: now });
		expect(page.tab().disk).not.toHaveProperty("why");
		expect(page.tab().document!.branch).toBe("fix");
		expect(page.text()).toBe(TEXT.replace("lazy", "tired"));
		expect(kept()).toMatchObject([{ branch: "fix", base: TEXT }]);
		// Another change of the file does not bring the question of the branch back.
		disk.put(now.replace("sunny", "rainy"));
		await pass(5_000);
		expect(page.tab().disk).not.toHaveProperty("why");
		await (side === "mine" ? page.store.overwrite(KEY) : page.store.reload(KEY));
		await done(page, now.replace("sunny", "rainy").replace("AGENT", side === "mine" ? "tired" : "AGENT"));
	});

	it("takes in what changed between the question and the click, and between the click and the write", async () => {
		const page = await asked(others(AGENT));
		disk.put(AGENT.replace("sunny", "rainy"));
		await pass(3_000);
		disk.beforeWrite = () => void disk.files.set(PATH, Buffer.from(AGENT.replace("sunny", "rainy").replace("# Notes", "# Our notes")));
		void page.store.overwrite(KEY);
		await done(page, BOTH.replace("sunny", "rainy").replace("# Notes", "# Our notes"));
	});

	it("works while git does not tell the branch", async () => {
		const page = await asked(() => {
			disk.noGit = true;
			disk.put(AGENT);
		});
		expect(page.tab().disk).not.toHaveProperty("branch");
		await page.store.overwrite(KEY);
		await done(page, BOTH);
		disk.noGit = false;
		page.type("sunny", "rainy");
		await done(page, BOTH.replace("sunny", "rainy"));
	});

	it.each([
		["alone", MINE, MINE],
		["beside what others wrote", BOTH, BOTH],
	])("does not double words that were sent and are in the file %s", async (_name, now, want) => {
		const later = (text: string) => text.replace("Typed words.", "Typed words. And more.");
		disk.put(TEXT);
		let page = await openWindow().open();
		disk.silent = true;
		page.type("Last paragraph.", "Typed words.\n\nLast paragraph.");
		await pass(1_100);
		expect(disk.text()).toBe(MINE);
		page.type("Typed words.", "Typed words. And more.");
		await pass(300);
		if (how === "after a reload") await page.kill();
		else await page.store.setFiles(undefined);
		disk.silent = false;
		others(now)();
		if (how === "after a reload") page = await openWindow().open();
		else void page.store.setFiles(disk.connect());
		await pass(3_000);
		expect(page.tab().disk).toMatchObject({ why: "branch" });
		await page.store.overwrite(KEY);
		await done(page, later(want));
	});

	it.each([
		["took out again", AGENT],
		["moved", `Typed words.\n\n${AGENT}`],
	])("asks about words that were sent and that others %s", async (_name, now) => {
		const page = await asked(others(now), { sent: true });
		await page.store.overwrite(KEY);
		await pass(5_000);
		expect(disk.text()).toBe(now);
		expect(page.tab().disk).toMatchObject({ why: "sent", text: now });
		expect(page.tab().document!.branch).toBe("fix");
		await page.store.reload(KEY);
		await done(page, now);
	});

	it("still drops the words with 'Use the file's'", async () => {
		const page = await asked(others(AGENT));
		await page.store.reload(KEY);
		await done(page, AGENT);
		expect(raw(page.tab().body)).toBe(AGENT);
	});
});

/** What the page shows may be older than the file: an answer to it must not overwrite what it has not heard of. */
describe("an answer to a question that is older than the file", () => {
	const at = (words: string) => TEXT.replace("lazy", words);
	/** Written by somebody, and nobody tells the page. */
	const unheard = (text: string) => void disk.files.set(PATH, Buffer.from(text));
	const asked = async () => {
		const page = await openWindow().open();
		page.type("lazy", "tired");
		disk.put(at("AGENT"));
		await pass(3_000);
		expect(page.tab().disk).toMatchObject({ kind: "changed", text: at("AGENT") });
		return page;
	};

	it.each(["before the click", "between the click and the write"])("'Use mine' asks about the new words that came %s", async (when) => {
		const page = await asked();
		if (when === "before the click") unheard(at("AGENT2"));
		else disk.beforeWrite = () => unheard(at("AGENT2"));
		void page.store.overwrite(KEY);
		await pass(3_000);
		expect(disk.text()).toBe(at("AGENT2"));
		expect(page.tab().disk).toMatchObject({ kind: "changed", text: at("AGENT2") });
		expect(page.text()).toBe(at("tired"));
		expect(kept()).toMatchObject([{ text: at("tired") }]);
		await page.store.overwrite(KEY);
		await pass(3_000);
		expect(disk.text()).toBe(at("tired"));
		expect(kept()).toEqual([]);
	});

	it("'Use the file's' writes nothing and follows the new words when it hears of them", async () => {
		const page = openWindow();
		await page.open();
		const session = createFileSession(page.store, page.tab());
		page.type("lazy", "tired");
		disk.put(at("AGENT"));
		await pass(3_000);
		unheard(at("AGENT2"));
		void page.store.reload(KEY);
		await pass(3_000);
		expect(disk.text()).toBe(at("AGENT2"));
		disk.put(at("AGENT2"));
		await pass(3_000);
		expect(page.text()).toBe(at("AGENT2"));
		expect(disk.text()).toBe(at("AGENT2"));
		session.close();
	});

	it("'Use the file's', and then typing before it hears of the new words, keeps both", async () => {
		const page = await asked();
		unheard(at("AGENT2"));
		void page.store.reload(KEY);
		await pass(1_000);
		page.type("sunny", "rainy");
		await pass(4_000);
		expect(disk.text()).toBe(at("AGENT2").replace("sunny", "rainy"));
	});

	it.each([
		["at the same words", at("AGENT2"), true],
		["elsewhere", TEXT.replace("sunny", "rainy"), false],
	])("'Write it again' does not replace a file that came back with other text %s", async (_where, now, asks) => {
		const page = await openWindow().open();
		page.type("lazy", "tired");
		disk.remove();
		await pass(3_000);
		expect(page.tab().disk).toEqual({ kind: "deleted" });
		unheard(now);
		void page.store.overwrite(KEY);
		await pass(4_000);
		if (asks) {
			expect(disk.text()).toBe(now);
			expect(page.tab().disk).toMatchObject({ kind: "changed", text: now });
			expect(page.text()).toBe(at("tired"));
			expect(kept()).toMatchObject([{ text: at("tired") }]);
		} else {
			expect(disk.text()).toBe(now.replace("lazy", "tired"));
			expect(page.tab().disk).toBeUndefined();
		}
	});

	it("Revert of a mark asks when others have changed its words again", async () => {
		const page = await openWindow().open();
		disk.put(at("AGENT"));
		await pass(2_000);
		const [mark] = page.tab().document!.marks;
		unheard(at("AGENT2"));
		page.store.undoMarks(KEY, [mark!.id]);
		await pass(4_000);
		expect(disk.text()).toBe(at("AGENT2"));
		expect(page.tab().disk).toMatchObject({ kind: "changed", text: at("AGENT2") });
		await page.store.reload(KEY);
		await pass(3_000);
		expect(disk.text()).toBe(at("AGENT2"));
		expect(page.text()).toBe(at("AGENT2"));
	});
});

it("marks what is sent before it is sent, and sends it also when the browser cannot store", async () => {
	const page = await openWindow().open();
	let marked: unknown;
	disk.beforeWrite = () => (marked = kept()[0]?.sent);
	page.type("sunny", "rainy");
	await pass(1_100);
	expect(marked).toMatchObject({ text: TEXT.replace("sunny", "rainy") });
	vi.spyOn(console, "warn").mockImplementation(() => {});
	for (const broken of [async () => Promise.reject(new Error("closed")), () => new Promise<void>(() => {})]) {
		storage.put = broken;
		page.type("rainy", "rainy, cold");
		await pass(3_000);
		expect(disk.text()).toBe(page.text());
		page.type("rainy, cold", "rainy");
		await pass(3_000);
	}
});

it("asks for text whose write failed when the branch changed before the next try", async () => {
	const page = await openWindow().open();
	disk.broken = "io";
	page.type("sunny", "rainy");
	await pass(1_500);
	disk.broken = undefined;
	disk.branch = "feature";
	await pass(10_000);
	expect(disk.text()).toBe(TEXT);
	expect(page.tab().disk).toMatchObject({ why: "branch", branch: "feature" });
});

it("knows the branch that is there when somebody begins to type", async () => {
	const page = await openWindow().open();
	disk.branch = "feature";
	await pass(60_000);
	page.type("sunny", "rainy");
	await pass(100);
	await page.store.setFiles(undefined);
	await pass(1_000);
	void page.store.setFiles(disk.connect());
	await pass(3_000);
	expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
});

it("keeps for a closed tab whether its last words were sent", async () => {
	const page = await openWindow().open();
	page.type("sunny", "rainy");
	disk.silent = true;
	page.store.close(KEY);
	await pass(300);
	expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
	await page.kill();
	disk.silent = false;
	disk.put(TEXT);
	const next = await openWindow().open();
	await pass(5_000);
	expect(disk.text()).toBe(TEXT);
	expect(next.tab().disk).toMatchObject({ why: "sent" });
});

it.each(["answered", "lost"])("takes out what the owner deleted when the tab is closed before the answer, which is %s", async (answer) => {
	const page = await openWindow().open();
	page.type("sunny", "rainy");
	if (answer === "lost") disk.silent = true;
	disk.beforeWrite = () => {
		page.type("rainy", "sunny");
		page.store.close(KEY);
	};
	await pass(3_000);
	if (answer === "lost") {
		expect(disk.text()).toContain("rainy");
		await page.kill();
		disk.silent = false;
		await openWindow().open();
		await pass(3_000);
	}
	expect(disk.text()).toBe(TEXT);
	expect(kept()).toEqual([]);
});

it("leaves nothing behind when everything ends while the node answers", async () => {
	const page = await openWindow().open();
	page.type("sunny", "rainy");
	page.store.dispose();
	page.texts.dispose();
	await pass(1_000);
	expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
	expect(kept()).toEqual([]);
});

describe("a node that was downgraded", () => {
	const old = async () => {
		const page = await openWindow().open();
		await page.store.setFiles(undefined);
		page.type("sunny", "rainy");
		await pass(300);
		await page.store.setFiles(disk.connect({ safeWrite: false }));
		await pass(300);
		expect(kept()).toHaveLength(1);
		return page;
	};
	const updated = async (page: Awaited<ReturnType<typeof old>>) => {
		await page.store.setFiles(undefined);
		void page.store.setFiles(disk.connect());
		await pass(100);
		page.store.openDocument(KEY);
		await pass(10_000);
	};

	it.each([
		["as it was", "rainy"],
		["changed further", "stormy"],
	])("does not bring back text that was saved by hand %s and taken out later", async (_name, word) => {
		const page = await old();
		page.store.edit(KEY, page.text().replace("rainy", word));
		expect(await page.store.save(KEY)).toBe("saved");
		await pass(5_000);
		expect(kept()).toEqual([]);
		disk.put(TEXT);
		await pass(5_000);
		await updated(page);
		expect(disk.text()).toBe(TEXT);
		expect(page.tab().disk).toBeUndefined();
	});

	it("drops a record of an earlier page when a save by hand has all of it", async () => {
		const first = await openWindow().open();
		await first.store.setFiles(undefined);
		first.type("sunny", "rainy");
		await pass(300);
		await first.kill();
		const page = openWindow();
		await page.store.setFiles(disk.connect({ safeWrite: false }));
		await page.store.open(PATH);
		page.store.edit(KEY, TEXT.replace("Last", "Final"));
		await page.store.save(KEY);
		await pass(300);
		expect(kept()).toHaveLength(1);
		page.store.edit(KEY, TEXT.replace("Last", "Final").replace("sunny", "rainy"));
		await page.store.save(KEY);
		await pass(300);
		expect(kept()).toEqual([]);
	});

	it("drops the text when the owner takes the file's or closes without saving", async () => {
		const page = await old();
		await page.store.reload(KEY);
		await pass(300);
		expect(kept()).toEqual([]);
		await updated(page);
		await page.store.setFiles(undefined);
		page.type("sunny", "rainy");
		await pass(300);
		await page.store.setFiles(disk.connect({ safeWrite: false }));
		await pass(300);
		page.store.discardUnsaved(KEY);
		page.store.close(KEY);
		await pass(300);
		expect(kept()).toEqual([]);
	});

	it("asks for text that is still not saved when the node is updated, and keeps it once", async () => {
		const page = await old();
		page.store.edit(KEY, page.text().replace("Last", "Final"));
		await updated(page);
		const mine = TEXT.replace("sunny", "rainy").replace("Last", "Final");
		expect(disk.text()).toBe(TEXT);
		expect(page.tab().disk).toMatchObject({ why: "branch" });
		expect(kept()).toMatchObject([{ text: mine }]);
		await page.store.overwrite(KEY);
		await pass(3_000);
		expect(disk.text()).toBe(mine);
		expect(kept()).toEqual([]);
	});
});

it("takes text out again that was brought back, and leaves what was typed since", async () => {
	const first = await openWindow().open();
	await first.store.setFiles(undefined);
	first.type("sunny", "rainy");
	await pass(300);
	await first.kill();
	const page = await openWindow().open();
	await pass(3_000);
	page.type("Last", "Final");
	page.store.takeOutRestored(KEY);
	await pass(2_000);
	expect(disk.text()).toBe(TEXT.replace("Last", "Final"));
	expect(page.tab().document!.restored).toBeUndefined();
	expect(kept()).toEqual([]);
});

it("keeps nothing of what the owner closed without saving while an answer was missing", async () => {
	const page = await openWindow().open();
	disk.silent = true;
	page.type("sunny", "rainy");
	await pass(1_300);
	await page.store.setFiles(undefined);
	page.store.discardUnsaved(KEY);
	page.store.close(KEY);
	await pass(5_000);
	expect(kept()).toEqual([]);
	expect(page.texts.getSnapshot().left).toEqual([]);
});

it("says no more that it is not saved when text is taken out that cannot be saved", async () => {
	const first = await openWindow().open();
	await first.store.setFiles(undefined);
	first.type("sunny", "rainy");
	await pass(300);
	await first.kill();
	disk.broken = "io";
	const page = await openWindow().open();
	await pass(3_000);
	expect(page.tab().saveError).toBe("io");
	page.store.takeOutRestored(KEY);
	await pass(100_000);
	expect(page.text()).toBe(TEXT);
	expect(page.tab().saveError).toBeUndefined();
	expect(kept()).toEqual([]);
});

it("neither writes nor keeps what the owner closed without saving", async () => {
	const page = await openWindow().open();
	page.type("sunny", "rainy");
	page.store.discardUnsaved(KEY);
	page.store.close(KEY);
	await pass(5_000);
	expect(disk.writes).toHaveLength(0);
	expect(kept()).toEqual([]);
});

it("goes only when the owner discards it", async () => {
	const page = await openWindow().open();
	await page.store.setFiles(undefined);
	page.type("sunny", "rainy");
	page.store.close(KEY);
	await pass(500);
	const [left] = page.texts.getSnapshot().left as KeptText[];
	await page.texts.discard(left!.id);
	expect(page.texts.getSnapshot().left).toEqual([]);
	expect(kept()).toEqual([]);
});

it("opens as code on a node without safe writes, and does not save by itself there", async () => {
	const store = new EditorStore();
	await store.setFiles(disk.connect({ safeWrite: false }));
	await store.open(PATH);
	store.openDocument(KEY);
	store.edit(KEY, "typed");
	await pass(10_000);
	expect(store.getSnapshot().codeOnly).toBe(true);
	expect(disk.text()).toBe(TEXT);
	expect(isDirty(store.tab(KEY)!)).toBe(true);
	store.dispose();
});

it("asks the browser's locks by the scope, and says when somebody else has one", async () => {
	vi.useRealTimers();
	const held = new Set<string>();
	const manager = {
		request: async (name: string, _options: unknown, run: (lock: unknown) => unknown) => {
			if (held.has(name)) return run(null);
			held.add(name);
			await run({ name });
			held.delete(name);
		},
		query: async () => ({ held: [...held].map((name) => ({ name })) }),
	} as unknown as LockManager;
	const [one, two, other] = [createWebLocks("a", manager), createWebLocks("a", manager), createWebLocks("b", manager)];
	const free = await one.take("x");
	expect(await two.take("x")).toBeUndefined();
	expect([...(await two.taken())]).toEqual(["x"]);
	expect([...(await other.taken())]).toEqual([]);
	free!();
	await new Promise((resolve) => setTimeout(resolve, 5));
	expect(await two.take("x")).toBeTypeOf("function");
});
