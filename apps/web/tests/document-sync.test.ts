import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SAVE_LATEST_MS, SAVE_PAUSE_MS } from "../src/nodes/document-sync";
import { EditorStore, type FileTab, isDirty } from "../src/nodes/editor";
import { Disk } from "./support/disk";

const PATH = "/repo/notes.md";
const KEY = `file:${PATH}`;
const EN = "The quick brown fox jumps over the lazy dog. It was a sunny day.\n";
const TEXT = `# Notes\n\n${EN}\nLast paragraph.\n`;

let disk: Disk;
let store: EditorStore;
const tab = () => store.tab(KEY) as FileTab;
const text = () => (tab().body as Extract<FileTab["body"], { kind: "text" }>).text;
const marks = () => tab().document!.marks.map((mark) => [mark.old, text().replace(/\r\n/g, "\n").slice(mark.from, mark.to)]);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const type = (from: string, to: string) => {
	expect(text()).toContain(from);
	store.editDocument(KEY, text().replace(/\r\n/g, "\n").replace(from, to));
};
const open = async (content: string | Buffer = TEXT) => {
	disk.put(content);
	await store.setFiles(disk.connect());
	await store.open(PATH);
	store.openDocument(KEY);
	await pass(0);
};

beforeEach(() => {
	vi.useFakeTimers();
	disk = new Disk();
	store = new EditorStore();
});
afterEach(() => {
	store.dispose();
	vi.useRealTimers();
});

describe("saving", () => {
	it("saves once, a pause after the last edit", async () => {
		await open();
		type("sunny", "rain");
		await pass(SAVE_PAUSE_MS - 100);
		type("rain", "rainy");
		await pass(SAVE_PAUSE_MS - 100);
		expect(disk.writes).toHaveLength(0);
		await pass(200);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
		expect(disk.writes).toHaveLength(1);
		expect(isDirty(tab())).toBe(false);
		expect(marks()).toEqual([]);
	});

	it("saves now and then while the owner types without a pause, but never during a composition", async () => {
		await open();
		const typing = async (seconds: number) => {
			for (let at = 0; at < seconds * 1_000; at += 800) {
				type("sunny", "sunny.");
				await pass(800);
			}
		};
		await typing(60);
		expect(disk.writes.length).toBeGreaterThanOrEqual(60_000 / (SAVE_LATEST_MS + 1_000));
		expect(disk.writes.length).toBeLessThanOrEqual(60_000 / SAVE_LATEST_MS + 1);
		await pass(2_000);
		const done = disk.writes.length;
		store.holdDocument(KEY, true);
		await typing(20);
		expect(disk.writes).toHaveLength(done);
		store.holdDocument(KEY, false);
		await pass(2_000);
		expect(disk.text()).toBe(text());
	});

	it("tries a failed write again, less and less often, and says that it is not saved meanwhile", async () => {
		await open();
		disk.broken = "io";
		type("sunny", "rainy");
		await pass(60_000);
		expect(disk.writes.length).toBeGreaterThanOrEqual(4);
		expect(disk.writes.length).toBeLessThanOrEqual(8);
		expect(tab().saveError).toBe("io");
		type("rainy", "rainy and cold");
		expect(tab().saveError).toBe("io");
		disk.broken = undefined;
		await pass(60_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy and cold"));
		expect(tab().saveError).toBeUndefined();
		const done = disk.writes.length;
		await pass(200_000);
		expect(disk.writes).toHaveLength(done);
	});

	it.each(["typing", "Revert"])("says no more that it is not saved when %s takes out what could not be saved", async (how) => {
		await open();
		if (how === "Revert") {
			disk.put(TEXT.replace("sunny", "rainy"));
			await pass(1_000);
			disk.broken = "io";
			store.undoMarks(KEY, [tab().document!.marks[0]!.id]);
		} else {
			disk.broken = "io";
			type("sunny", "rainy");
		}
		await pass(1_500);
		expect(tab().saveError).toBe("io");
		if (how === "Revert") type("sunny", "rainy");
		else type("rainy", "sunny");
		expect(isDirty(tab())).toBe(false);
		expect(tab().saveError).toBeUndefined();
		const done = disk.writes.length;
		await pass(100_000);
		expect(disk.writes).toHaveLength(done);
		expect(tab().saveError).toBeUndefined();
	});

	it("tries a failed write again at once on a new connection", async () => {
		await open();
		disk.broken = "io";
		type("sunny", "rainy");
		await pass(100_000);
		disk.broken = undefined;
		await store.setFiles(undefined);
		void store.setFiles(disk.connect());
		await pass(500);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
	});

	it("leaves a file without a document view alone", async () => {
		disk.put(TEXT);
		await store.setFiles(disk.connect());
		await store.open(PATH);
		store.edit(KEY, "code");
		await pass(10_000);
		expect(disk.text()).toBe(TEXT);
	});

	it("keeps line ends and the byte order mark", async () => {
		const raw = `\uFEFF${TEXT.replace(/\n/g, "\r\n")}mixed\n`;
		await open(raw);
		type("sunny", "rainy");
		type("Last paragraph.", "Last paragraph.\n\nNew one.");
		await pass(2_000);
		expect(disk.text()).toBe(raw.replace("sunny", "rainy").replace("Last paragraph.", "Last paragraph.\r\n\r\nNew one."));
	});

	it("leaves mixed line ends alone when one letter is typed in the code view, which shows them all alike", async () => {
		const raw = "one\r\ntwo\nthree\rfour\r\nfive\r\n";
		await open(raw);
		store.edit(KEY, raw.replace(/\r\n|\r|\n/g, "\r\n").replace("four", "fours"));
		await pass(2_000);
		expect(disk.text()).toBe(raw.replace("four", "fours"));
	});

	it("saves a byte order mark that a replacement of the whole text brings", async () => {
		await open();
		store.replaceRawText(KEY, `\uFEFF${TEXT.replace("sunny", "rainy")}`);
		await pass(2_000);
		expect(disk.text()).toBe(`\uFEFF${TEXT.replace("sunny", "rainy")}`);
	});

	it("does not take its own text for another's when the answer was lost", async () => {
		await open();
		type("sunny", "rainy");
		disk.loseAnswer = true;
		await pass(1_100);
		expect(disk.text()).toContain("rainy");
		type("rainy", "rainy and cold");
		await pass(3_000);
		expect(tab().disk).toBeUndefined();
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy and cold"));
		expect(marks()).toEqual([]);
	});

	it("keeps what was typed offline and merges it afterwards", async () => {
		await open();
		await store.setFiles(undefined);
		type("sunny", "rainy");
		await pass(5_000);
		expect(isDirty(tab())).toBe(true);
		disk.put(TEXT.replace("quick", "slow"));
		void store.setFiles(disk.connect());
		await pass(3_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("quick", "slow"));
		expect(marks()).toEqual([["quick", "slow"]]);
	});
});

describe("others write the file", () => {
	it("shows it at once in a clean buffer, and marks it", async () => {
		await open();
		disk.put(TEXT.replace("lazy", "sleepy"));
		await pass(10);
		expect(text()).toContain("sleepy");
		expect(marks()).toEqual([["lazy", "sleepy"]]);
		await pass(5_000);
		expect(disk.writes).toHaveLength(0);
		expect(marks()).toHaveLength(1);
	});

	it("shows it while the owner types and saves", async () => {
		await open();
		type("sunny", "rainy");
		await pass(1_050);
		disk.put(disk.text()!.replace("lazy", "sleepy"));
		await pass(50);
		expect(text()).toBe(TEXT.replace("sunny", "rainy").replace("lazy", "sleepy"));
	});

	it("merges another sentence of the same paragraph", async () => {
		await open();
		type("sunny", "rainy");
		disk.put(TEXT.replace("quick brown", "slow red"));
		await pass(3_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("quick brown", "slow red"));
		expect(marks()).toEqual([
			["quick", "slow"],
			["brown", "red"],
		]);
		expect(tab().disk).toBeUndefined();
	});

	it("merges after a refused save, as with a second window", async () => {
		await open();
		type("sunny", "rainy");
		disk.beforeWrite = () => disk.files.set(PATH, Buffer.from(TEXT.replace("Last", "Final")));
		await pass(4_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("Last", "Final"));
	});

	it.each([
		["theirs", "sleepy"],
		["mine", "tired"],
	] as const)("asks about the same words, saves nothing until then, and takes %s", async (side, word) => {
		await open();
		type("lazy", "tired");
		type("sunny", "rainy");
		const theirs = TEXT.replace("lazy", "sleepy").replace("Last", "Final");
		disk.put(theirs);
		await pass(1_000);
		expect(tab().disk).toMatchObject({ kind: "changed", text: theirs });
		type("# Notes", "# My notes");
		await pass(10_000);
		expect(disk.text()).toBe(theirs);
		expect(await store.save(KEY)).toBe("conflict");
		await (side === "mine" ? store.overwrite(KEY) : store.reload(KEY));
		await pass(2_000);
		expect(disk.text()).toBe(
			TEXT.replace("lazy", word).replace("sunny", "rainy").replace("Last", "Final").replace("# Notes", "# My notes"),
		);
		expect(tab().disk).toBeUndefined();
	});

	it("shows what a rewrite from old content took out, and undoes it", async () => {
		await open();
		type("Last paragraph.", "Last paragraph. My words.");
		await pass(1_100);
		disk.put(TEXT.replace("quick", "slow"));
		await pass(20);
		expect(marks()).toEqual([
			["quick", "slow"],
			[" My words.", ""],
		]);
		store.undoMarks(KEY, [tab().document!.marks[1]!.id]);
		await pass(1_000);
		expect(disk.text()).toBe(TEXT.replace("quick", "slow").replace("Last paragraph.", "Last paragraph. My words."));
		store.keepMarks(KEY, [tab().document!.marks[0]!.id]);
		expect(marks()).toEqual([]);
	});

	it("does not believe a file that a program has only emptied", async () => {
		await open();
		type("sunny", "rainy");
		disk.put("");
		setTimeout(() => disk.put(TEXT.replace("Last", "Final")), 60);
		await pass(3_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("Last", "Final"));
	});
});

describe("a switch of the branch", () => {
	const other = `# Other\n\n${EN}`;
	beforeEach(() => disk.head.set(PATH, other));

	it("shows the other text without marks", async () => {
		await open();
		disk.put(other);
		disk.branch = "feature";
		await pass(1_000);
		expect(text()).toBe(other);
		expect(marks()).toEqual([]);
		expect(tab().document!.generation).toBe(1);
	});

	it("merges nothing into a buffer with edits", async () => {
		await open();
		type("sunny", "rainy");
		disk.put(other);
		// Git names the branch after it has written the files.
		setTimeout(() => (disk.branch = "feature"), 100);
		await pass(5_000);
		expect(tab().disk).toMatchObject({ kind: "changed", branch: "feature" });
		expect(disk.text()).toBe(other);
		await store.reload(KEY);
		expect(text()).toBe(other);
		expect(isDirty(tab())).toBe(false);
	});

	it("writes the owner's text into it only when asked", async () => {
		await open();
		type("sunny", "rainy");
		disk.branch = "feature";
		disk.put(other);
		await pass(5_000);
		expect(disk.text()).toBe(other);
		await store.overwrite(KEY);
		expect(disk.text()).toBe(other.replace("sunny", "rainy"));
	});

	it("takes an edit after a switch that left the file alone for an edit", async () => {
		await open();
		disk.branch = "feature";
		disk.head.set(PATH, TEXT);
		disk.put(TEXT.replace("lazy", "sleepy"));
		await pass(2_000);
		expect(marks()).toEqual([["lazy", "sleepy"]]);
	});

	it("restarts the delayed branch check when syncBranches returns early before git names the new branch", async () => {
		await open();
		// Git writes the file of the new branch before HEAD switches from main to feature.
		disk.head.set(PATH, other);
		disk.put(other);
		await pass(50);
		expect(text()).toBe(other);
		expect(marks().length).toBeGreaterThan(0);

		// syncBranches runs while git.status still reports "main" (same branch early return).
		await store.syncBranches([KEY]);

		// Now git finishes updating HEAD to "feature"; the restarted delayed check must clear marks and bump generation.
		disk.branch = "feature";
		await pass(1_000);
		expect(tab().document!.branch).toBe("feature");
		expect(marks()).toEqual([]);
		expect(tab().document!.generation).toBe(1);
	});
});

describe("files that cannot be saved over", () => {
	it("does not write a deleted file again by itself, and goes on when it is back", async () => {
		await open();
		type("sunny", "rainy");
		disk.remove();
		await pass(10_000);
		expect(tab().disk).toEqual({ kind: "deleted" });
		expect(disk.text()).toBeUndefined();
		expect(await store.save(KEY)).toBe("conflict");
		disk.put(TEXT.replace("Last", "Final"));
		await pass(3_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("Last", "Final"));
		expect(tab().watched).toBe(true);
	});

	it("writes a deleted file when asked", async () => {
		await open();
		disk.remove();
		await pass(1_000);
		await store.overwrite(KEY);
		expect(disk.text()).toBe(TEXT);
		expect(tab().disk).toBeUndefined();
	});

	it("asks instead of auto-saving when a deleted dirty file returns on disk with its original saved content", async () => {
		await open();
		type("sunny", "rainy");
		disk.remove();
		await pass(10_000);
		expect(tab().disk).toEqual({ kind: "deleted" });
		expect(disk.text()).toBeUndefined();
		expect(disk.writes).toHaveLength(0);

		// File returns on disk with its original saved content (e.g. branch switches back).
		disk.put(TEXT);
		await pass(5_000);
		expect(disk.writes).toHaveLength(0);
		expect(disk.text()).toBe(TEXT);
		expect(tab().disk).toMatchObject({ kind: "changed", text: TEXT });

		// Repeated disk checks must keep the question open and never silently overwrite.
		await store.checkFiles([KEY]);
		await pass(5_000);
		expect(disk.writes).toHaveLength(0);
		expect(disk.text()).toBe(TEXT);
		expect(tab().disk).toMatchObject({ kind: "changed", text: TEXT });

		// Explicit "Use mine" writes the owner's words cleanly.
		await store.overwrite(KEY);
		await pass(2_000);
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
		expect(tab().disk).toBeUndefined();
	});

	it("discards unsaved words when choosing Use the file's after a deleted dirty file returns unchanged on the same branch", async () => {
		await open();
		type("sunny", "rainy");
		disk.remove();
		await pass(5_000);
		expect(tab().disk).toEqual({ kind: "deleted" });

		// File returns unchanged on the same branch -> must ask, not overwrite.
		disk.put(TEXT);
		await pass(5_000);
		expect(disk.writes).toHaveLength(0);
		expect(tab().disk).toMatchObject({ kind: "changed", text: TEXT });

		// Choosing "Use the file's" (reload -> settle("theirs")) must adopt disk text and NEVER save the owner's words.
		await store.reload(KEY);
		await pass(2_000);
		expect(disk.writes).toHaveLength(0);
		expect(disk.text()).toBe(TEXT);
		expect(text()).toBe(TEXT);
		expect(tab().disk).toBeUndefined();
	});

	it("asks about the branch when a deleted dirty file returns with original content on another branch", async () => {
		await open();
		type("sunny", "rainy");
		disk.remove();
		await pass(5_000);
		expect(tab().disk).toEqual({ kind: "deleted" });

		disk.branch = "feature";
		disk.put(TEXT);
		await pass(5_000);
		expect(disk.writes).toHaveLength(0);
		expect(disk.text()).toBe(TEXT);
		expect(tab().disk).toMatchObject({ kind: "changed", text: TEXT, why: "branch", branch: "feature" });

		// Explicit "Use the file's" drops unsaved words and leaves disk untouched.
		await store.reload(KEY);
		await pass(2_000);
		expect(disk.writes).toHaveLength(0);
		expect(text()).toBe(TEXT);
		expect(tab().disk).toBeUndefined();
	});

	it("resumes saving without asking when a dirty file disappears on another branch and returns unchanged on its original branch", async () => {
		await open();
		type("sunny", "rainy");

		// Switch to a branch where this file does not exist.
		disk.branch = "bare";
		disk.remove();
		await pass(5_000);
		expect(tab().disk).toEqual({ kind: "deleted" });
		expect(disk.writes).toHaveLength(0);

		// Switch back to main with the exact original bytes -> saving simply goes on.
		disk.branch = "main";
		disk.put(TEXT);
		await pass(5_000);
		expect(tab().disk).toBeUndefined();
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
		expect(disk.writes).toHaveLength(1);
	});

	it("still asks about the branch when a dirty file disappears on another branch and returns unchanged on a third branch", async () => {
		await open();
		type("sunny", "rainy");

		disk.branch = "bare";
		disk.remove();
		await pass(5_000);
		expect(tab().disk).toEqual({ kind: "deleted" });

		disk.branch = "feature";
		disk.put(TEXT);
		await pass(5_000);
		expect(disk.writes).toHaveLength(0);
		expect(tab().disk).toMatchObject({ kind: "changed", text: TEXT, why: "branch", branch: "feature" });
	});

	it.each([
		["over the limit", Buffer.alloc(512 * 1024 + 1, 97), /512/],
		["not UTF-8", Buffer.from([0x23, 0xff, 0xfe, 0x0a]), /UTF-8/],
	])("stops when it is %s", async (_name, content, reason) => {
		await open();
		type("sunny", "rainy");
		disk.put(content);
		await pass(10_000);
		expect(tab().document!.unreadable).toMatch(reason);
		expect(disk.files.get(PATH)).toEqual(content);
		disk.put(TEXT);
		await pass(3_000);
		expect(tab().document!.unreadable).toBeUndefined();
		expect(disk.text()).toBe(TEXT.replace("sunny", "rainy"));
	});
});

it("neither saves nor merges while an input method composes", async () => {
	await open();
	type("sunny", "rainy");
	store.holdDocument(KEY, true);
	disk.put(TEXT.replace("Last", "Final"));
	await pass(10_000);
	expect(text()).not.toContain("Final");
	expect(disk.text()).not.toContain("rainy");
	store.holdDocument(KEY, false);
	await pass(3_000);
	expect(disk.text()).toBe(TEXT.replace("sunny", "rainy").replace("Last", "Final"));
});
