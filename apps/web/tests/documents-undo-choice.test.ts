// @vitest-environment jsdom
/**
 * Plain one-step undo and redo around the owner's choices on disk: they give back or take out only the owner's own
 * unsaved words, and never what others wrote. Rich and source view share the history of the session; the code view
 * has that of Monaco.
 */
import { sourceOf } from "@pika/docs-text";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileSession } from "../src/documents/files/session";
import { undoOf } from "../src/documents/modes/text/state";
import { ModelRegistry } from "../src/nodes/CodeEditor";
import { toLf } from "../src/nodes/document-text";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { createMemoryKeptStorage, KeptTexts } from "../src/nodes/kept-text";
import type { monaco } from "../src/nodes/monaco/setup";
import { Disk } from "./support/disk";

const PATH = "/repo/notes.md";
const KEY = `file:${PATH}`;
const TEXT = "# Notes\n\nThe quick brown fox jumps over the lazy dog. It was a sunny day.\n\n- one item\n- two items\n\nLast paragraph.\n";
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

interface View {
	own(from: string, to: string): void;
	undo(): void;
	redo(): void;
	text(): string;
	close(): void;
}
type FileSession = ReturnType<typeof createFileSession>;

function documentView(store: EditorStore): View & { session: FileSession } {
	const session = createFileSession(store, store.tab(KEY) as FileTab);
	const text = sourceOf(session.doc);
	undoOf(session);
	return {
		session,
		own(from, to) {
			const at = text.toString().indexOf(from);
			expect(at, from).toBeGreaterThanOrEqual(0);
			undoOf(session).stopCapturing();
			session.doc.transact(() => {
				text.delete(at, from.length);
				text.insert(at, to);
			}, session.localOrigin);
			undoOf(session).stopCapturing();
		},
		undo: () => void undoOf(session).undo(),
		redo: () => void undoOf(session).redo(),
		text: () => text.toString(),
		close: () => session.close(),
	};
}

/** With a `shared` registry the model outlives the view, as when the owner goes back to the document. */
function codeView(store: EditorStore, shared?: ModelRegistry, scope = "n1"): View {
	const registry = shared ?? new ModelRegistry();
	const follow = () => {
		const tab = store.tab(KEY) as FileTab | undefined;
		return tab?.body.kind === "text" ? registry.modelFor(scope, tab, tab.body.text) : undefined;
	};
	const entry = follow()!;
	const model = entry.model as monaco.editor.ITextModel & { undo(): void; redo(): void };
	const changes = model.onDidChangeContent((event) => {
		if (entry.reloading) return;
		entry.text = model.getValue();
		const step = event.isUndoing ? "undo" : event.isRedoing ? "redo" : undefined;
		store.edit(KEY, entry.text, step);
	});
	// As React: after everything that one event changed.
	let waits = false;
	const stop = store.subscribe(() => {
		if (waits) return;
		waits = true;
		queueMicrotask(() => {
			waits = false;
			follow();
		});
	});
	return {
		own(from, to) {
			const at = model.getValue().indexOf(from);
			expect(at, from).toBeGreaterThanOrEqual(0);
			const [start, end] = [model.getPositionAt(at), model.getPositionAt(at + from.length)];
			model.pushStackElement();
			model.pushEditOperations(
				[],
				[
					{
						range: { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column },
						text: to,
					},
				],
				() => null,
			);
			model.pushStackElement();
		},
		undo: () => model.undo(),
		redo: () => model.redo(),
		text: () => toLf(model.getValue()),
		close() {
			stop();
			changes.dispose();
			if (!shared) registry.pruneModels(scope, new Set());
		},
	};
}

let disk: Disk;
let storage: ReturnType<typeof createMemoryKeptStorage>;
const held = new Set<string>();
const open: { store: EditorStore; texts: KeptTexts; view: View }[] = [];

async function openPage(kind: "document" | "code") {
	const mine = new Set<string>();
	const texts = new KeptTexts(storage, {
		take: async (id) => {
			if (held.has(id)) return undefined;
			held.add(id);
			mine.add(id);
			return () => void held.delete(id);
		},
		taken: async () => new Set(held),
	});
	const store = new EditorStore({ kept: { texts, node: "n1", nodeName: () => "Mac Studio" } });
	await store.setFiles(disk.connect());
	await store.open(PATH);
	store.openDocument(KEY);
	const view = (kind === "code" ? codeView : documentView)(store);
	open.push({ store, texts, view });
	await pass(0);
	return {
		store,
		view,
		tab: () => store.tab(KEY) as FileTab,
		async kill() {
			view.close();
			await store.setFiles(undefined);
			for (const id of mine) held.delete(id);
			vi.clearAllTimers();
		},
	};
}
type Page = Awaited<ReturnType<typeof openPage>>;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
	disk = new Disk();
	disk.put(TEXT);
	storage = createMemoryKeptStorage();
	held.clear();
});
afterEach(() => {
	for (const { store, texts, view } of open.splice(0)) {
		view.close();
		store.dispose();
		texts.dispose();
	}
	vi.useRealTimers();
});

describe.each(["document", "code"] as const)("in the %s view", (kind) => {
	describe.each(["connected", "offline", "after a reload"] as const)("asked %s", (how) => {
		/** Types `from` over to `to`; `others` change the file before that is saved. */
		const asked = async (from: string, to: string, others: () => void, why?: string): Promise<Page> => {
			let page = await openPage(kind);
			if (how !== "connected") await page.store.setFiles(undefined);
			page.view.own(from, to);
			await pass(300);
			if (how === "after a reload") await page.kill();
			others();
			if (how === "after a reload") page = await openPage(kind);
			else if (how === "offline") void page.store.setFiles(disk.connect());
			await pass(3_000);
			expect(page.tab().disk).toMatchObject({ kind: "changed" });
			expect((page.tab().disk as { why?: string }).why).toBe(why);
			return page;
		};
		const holds = async (page: Page, want: string) => {
			await pass(5_000);
			expect(disk.text()).toBe(want);
			expect(page.view.text()).toBe(want);
			expect(page.tab().disk).toBeUndefined();
			expect([...storage.records.values()]).toEqual([]);
		};
		const AGENT = TEXT.replace("lazy", "AGENT").replace("- two items\n", "- two items\n- three items\n");
		const onFix = (now: string) => () => {
			disk.branch = "fix";
			disk.put(now);
		};
		const typed = (text: string) => text.replace("Last paragraph.", "Last paragraph. My words.");
		const LATER = (text: string) => text.replace("sunny", "rainy");

		it("branch, 'Use the file's': undo adds the owner's words to the file as it is, redo takes them out", async () => {
			const page = await asked("Last paragraph.", "Last paragraph. My words.", onFix(AGENT), "branch");
			await page.store.reload(KEY);
			await holds(page, AGENT);
			page.view.undo();
			await holds(page, typed(AGENT));
			page.view.redo();
			await holds(page, AGENT);
			page.view.undo();
			page.view.undo();
			page.view.undo();
			await holds(page, typed(AGENT));
		});

		it("branch, 'Use mine': undo takes only the owner's words out, redo puts them back", async () => {
			const page = await asked("Last paragraph.", "Last paragraph. My words.", onFix(AGENT), "branch");
			await page.store.overwrite(KEY);
			await holds(page, typed(AGENT));
			page.view.undo();
			await holds(page, AGENT);
			page.view.redo();
			await holds(page, typed(AGENT));
			page.view.undo();
			page.view.undo();
			await holds(page, AGENT);
		});

		it.each(["theirs", "mine"] as const)("branch, after another edit of the agent, having taken %s", async (side) => {
			const page = await asked("Last paragraph.", "Last paragraph. My words.", onFix(AGENT), "branch");
			await (side === "mine" ? page.store.overwrite(KEY) : page.store.reload(KEY));
			await pass(2_000);
			disk.put(LATER(disk.text()!));
			await pass(1_000);
			page.view.undo();
			await pass(3_000);
			// The code view gives its steps up when others write; then nothing happens.
			const undone = LATER(side === "mine" ? AGENT : typed(AGENT));
			const stays = LATER(side === "mine" ? typed(AGENT) : AGENT);
			await holds(page, kind === "code" ? stays : undone);
			page.view.redo();
			await holds(page, stays);
		});

		const same = () => disk.put(AGENT);
		const mine = (text: string) => text.replace("AGENT", "tired");
		it("same words, 'Use the file's': undo restores the owner's words in one plain step, redo takes them out", async () => {
			const page = await asked("lazy", "tired", same);
			await page.store.reload(KEY);
			await holds(page, AGENT);
			page.view.undo();
			await holds(page, mine(AGENT));
			page.view.redo();
			await holds(page, AGENT);
		});

		it("same words, 'Use mine': undo gives the file's words back, redo puts the owner's words back", async () => {
			const page = await asked("lazy", "tired", same);
			await page.store.overwrite(KEY);
			await holds(page, mine(AGENT));
			page.view.undo();
			await holds(page, AGENT);
			page.view.redo();
			await holds(page, mine(AGENT));
		});

		it("same words on another branch, 'Use the file's': undo puts the owner's words back in one plain step", async () => {
			const page = await asked("lazy", "tired", onFix(AGENT), "branch");
			await page.store.reload(KEY);
			await holds(page, AGENT);
			page.view.undo();
			await holds(page, mine(AGENT));
			expect(page.tab().document!.branch).toBe("fix");
			page.view.redo();
			await holds(page, AGENT);
		});

		it("keeps the line ends and the byte order mark of the file", async () => {
			const ends = (text: string) => `\uFEFF${text.replace(/\n/g, "\r\n")}`;
			const page = await asked("Last paragraph.", "Last paragraph. My words.\n\nAnd more.", onFix(ends(AGENT)), "branch");
			const both = AGENT.replace("Last paragraph.", "Last paragraph. My words.\n\nAnd more.");
			await page.store.reload(KEY);
			await pass(3_000);
			page.view.undo();
			await pass(3_000);
			expect(disk.text()).toBe(ends(both));
			page.view.redo();
			await pass(3_000);
			expect(disk.text()).toBe(ends(AGENT));
			page.view.undo();
			await pass(3_000);
			expect(disk.text()).toBe(ends(both));
		});
	});

	const settled = async () => {
		await pass(5_000);
		return disk.text();
	};

	it("never brings back text of the old branch with steps from before the choice", async () => {
		const page = await openPage(kind);
		page.view.own("quick ", "");
		page.view.own("sunny", "hot and sunny");
		await pass(2_000);
		page.view.own("Last paragraph.", "Last paragraph. My words.");
		const other = "# Other\n\nThe quick red fox. It was a sunny day.\n\nLast paragraph.\n";
		disk.branch = "fix";
		disk.put(other);
		await pass(3_000);
		await page.store.overwrite(KEY);
		await pass(2_000);
		for (let n = 0; n < 5; n++) page.view.undo();
		expect(await settled()).toBe(other);
		for (let n = 0; n < 5; n++) page.view.redo();
		expect(await settled()).toBe(other.replace("Last paragraph.", "Last paragraph. My words."));
	});

	it("does not undo an edit of others that arrived by itself", async () => {
		const page = await openPage(kind);
		page.view.own("sunny", "rainy");
		await pass(2_000);
		disk.put(disk.text()!.replace("lazy", "AGENT"));
		await pass(2_000);
		for (let n = 0; n < 4; n++) page.view.undo();
		expect(await settled()).toContain("AGENT");
		for (let n = 0; n < 4; n++) page.view.redo();
		expect(await settled()).toContain("AGENT");
	});

	it("does not join words that the owner deleted to those that others wrote there", async () => {
		const page = await openPage(kind);
		page.view.own("quick brown ", "");
		disk.put(TEXT.replace("quick brown ", "slow red "));
		await pass(2_000);
		expect(page.tab().disk?.kind).toBe("changed");
		await page.store.overwrite(KEY);
		await pass(2_000);
		for (let n = 0; n < 4; n++) page.view.undo();
		expect(await settled()).toBe(TEXT.replace("quick brown ", "slow red "));
	});

	it("undoes Revert of a mark, and nothing of others beside it", async () => {
		const page = await openPage(kind);
		disk.put(TEXT.replace("lazy", "AGENT").replace("sunny", "rainy"));
		await pass(2_000);
		page.store.undoMarks(KEY, [page.tab().document!.marks[0]!.id]);
		expect(await settled()).toBe(TEXT.replace("sunny", "rainy"));
		page.view.undo();
		page.view.undo();
		expect(await settled()).toBe(TEXT.replace("lazy", "AGENT").replace("sunny", "rainy"));
	});

	it("undoes a replacement that the owner made elsewhere, as from the search", async () => {
		const page = await openPage(kind);
		page.store.replaceRawText(KEY, TEXT.replace("lazy", "tired"));
		expect(await settled()).toBe(TEXT.replace("lazy", "tired"));
		page.view.undo();
		expect(await settled()).toBe(TEXT);
	});

	it.each(["removed", "moved"])("sent words that others %s: undo of the file's text restores them, redo takes them out", async (what) => {
		const typed = TEXT.replace("Last paragraph.", "My words.\n\nLast paragraph.");
		const now = what === "removed" ? TEXT.replace("lazy", "AGENT") : `My words.\n\n${TEXT}`;
		const page = await openPage(kind);
		disk.silent = true;
		page.view.own("Last paragraph.", "My words.\n\nLast paragraph.");
		await pass(1_300);
		expect(disk.text()).toBe(typed);
		await page.store.setFiles(undefined);
		disk.silent = false;
		disk.put(now);
		void page.store.setFiles(disk.connect());
		await pass(3_000);
		expect(page.tab().disk).toMatchObject({ why: "sent" });
		await page.store.reload(KEY);
		expect(await settled()).toBe(now);
		page.view.undo();
		expect(await settled()).toBe(now.replace("Last paragraph.", "My words.\n\nLast paragraph."));
		page.view.redo();
		expect(await settled()).toBe(now);
	});

	it("text brought back after a reload, and taken out: undo leaves what others wrote", async () => {
		const first = await openPage(kind);
		await first.store.setFiles(undefined);
		first.view.own("sunny", "rainy");
		await pass(300);
		await first.kill();
		disk.put(TEXT.replace("lazy", "AGENT"));
		const page = await openPage(kind);
		const both = TEXT.replace("lazy", "AGENT").replace("sunny", "rainy");
		expect(await settled()).toBe(both);
		page.view.undo();
		page.view.undo();
		expect(await settled()).toBe(TEXT.replace("lazy", "AGENT"));
		page.view.redo();
		expect(await settled()).toBe(both);
		page.store.takeOutRestored(KEY);
		expect(await settled()).toBe(TEXT.replace("lazy", "AGENT"));
		page.view.undo();
		expect(await settled()).toBe(both);
	});
});

let scopes = 0;
/** Monaco beside the document: the model stays, and follows the file only while it is shown. */
function comparison(store: EditorStore) {
	const registry = new ModelRegistry();
	const scope = `comparison${++scopes}`;
	return {
		show() {
			const tab = store.tab(KEY) as FileTab;
			if (tab.body.kind !== "text") return;
			registry.modelFor(scope, tab, tab.body.text);
		},
		openAsCode: () => codeView(store, registry, scope),
		close: () => registry.pruneModels(scope, new Set()),
	};
}

const conflict = async (page: Page, word: string, mine: string, theirs: string) => {
	page.view.own(word, mine);
	disk.put(disk.text()!.replace(word, theirs));
	await pass(3_000);
	expect(page.tab().disk).toMatchObject({ kind: "changed" });
};
const answer = async (page: Page, side: "mine" | "theirs") => {
	await (side === "mine" ? page.store.overwrite(KEY) : page.store.reload(KEY));
	await pass(3_000);
};

describe("opened as code after the comparison", () => {
	const agent = (from: string, to: string) => async () => {
		disk.put(disk.text()!.replace(from, to));
		await pass(3_000);
	};
	it.each([
		["Use the file's", "nothing", undefined],
		["Use the file's", "an edit of others", agent("sunny", "foggy")],
		["Use the file's", "a word of the owner", async (page: Page) => page.view.own("Last paragraph.", "Last paragraph. More.")],
		["Use mine", "an edit of others", agent("sunny", "foggy")],
		["Revert", "an edit of others", agent("sunny", "foggy")],
		["a replacement from the search", "an edit of others", agent("sunny", "foggy")],
	] as const)("after %s and then %s, undo takes nothing else back", async (choice, since, then) => {
		const page = await openPage("document");
		const compare = comparison(page.store);
		if (choice === "Revert" || choice === "a replacement from the search") {
			compare.show();
			disk.put(TEXT.replace("lazy", "AGENT"));
			await pass(3_000);
			if (choice === "Revert") page.store.undoMarks(KEY, [page.tab().document!.marks[0]!.id]);
			else page.store.replaceRawText(KEY, TEXT.replace("lazy", "tired"));
			await pass(3_000);
		} else {
			await conflict(page, "lazy", "tired", "AGENT");
			compare.show();
			await answer(page, choice === "Use mine" ? "mine" : "theirs");
		}
		await then?.(page);
		await pass(3_000);
		const before = disk.text()!;
		expect(page.view.text()).toBe(before);
		page.view.close();
		const code = compare.openAsCode();
		await pass(10);
		code.undo();
		await pass(5_000);
		expect(code.text()).toBe(since === "nothing" ? before.replace("AGENT", "tired") : before);
		expect(disk.text()).toBe(since === "nothing" ? before.replace("AGENT", "tired") : before);
		code.own("Last", "Final");
		await pass(5_000);
		if (since !== "nothing") expect(disk.text()).toBe(before.replace("Last", "Final"));
		code.close();
		compare.close();
	});
});

it("takes only the choice as a step of undo when an edit reaches the document together with it", async () => {
	const page = await openPage("code");
	let edits = 0;
	const stop = page.store.subscribe(() => {
		if (page.tab().document!.step === 1 && edits++ === 0)
			page.store.editDocument(KEY, toLf((page.tab().body as { text: string }).text).replace("sunny", "rainy"));
	});
	const document = documentView(page.store);
	page.view.own("lazy", "tired");
	disk.put(TEXT.replace("lazy", "AGENT"));
	await pass(3_000);
	await answer(page, "theirs");
	const both = TEXT.replace("lazy", "AGENT").replace("sunny", "rainy");
	expect(disk.text()).toBe(both);
	expect(document.text()).toBe(both);
	document.undo();
	await pass(5_000);
	expect(document.text()).toBe(both);
	expect(disk.text()).toBe(both);
	stop();
	document.close();
});

describe("undo in the document never joins words", () => {
	const undoAll = async (page: Page, want: string) => {
		for (let n = 0; n < 5; n++) {
			page.view.undo();
			await pass(2_000);
			expect(page.view.text()).toBe(want);
			expect(disk.text()).toBe(want);
		}
	};

	it("after others replaced a word that the owner had written three times over", async () => {
		const page = await openPage("document");
		page.view.own("lazy", "tired");
		page.view.own("tired", "sleepy");
		page.view.own("sleepy", "weary");
		await pass(3_000);
		disk.put(TEXT.replace("lazy", "AGENT"));
		await pass(3_000);
		await undoAll(page, TEXT.replace("lazy", "AGENT"));
	});

	it.each(["at once", "with undo between"])("after others wrote over one place of a choice about two, typed %s", async (how) => {
		const page = await openPage("document");
		if (how !== "at once") {
			page.view.own("lazy", "tired");
			page.view.own("tired", "sleepy");
			page.view.undo();
		} else page.view.own("lazy", "tired");
		page.view.own("sunny", "rainy");
		disk.put(TEXT.replace("lazy", "AGENT").replace("sunny", "foggy"));
		await pass(3_000);
		await answer(page, "theirs");
		disk.put(TEXT.replace("lazy", "AGENT").replace("sunny", "windy"));
		await pass(3_000);
		await undoAll(page, TEXT.replace("lazy", "AGENT").replace("sunny", "windy"));
	});
});

describe("Keep in the panel removes marks without adding an undo step", () => {
	const BOTH = TEXT.replace("lazy", "AGENT").replace("sunny", "rainy");
	const opened = async (now = BOTH) => {
		const page = await openPage("document");
		disk.put(now);
		await pass(2_000);
		return { page, session: (page.view as ReturnType<typeof documentView>).session };
	};
	const marked = (page: Page) => page.tab().document!.marks.map(({ from, to, old }) => [old, page.view.text().slice(from, to)]);

	it("keeps marks and Cmd-Z after Keep takes back the last text edit as if Keep had not been pressed", async () => {
		const { page, session } = await opened();
		page.view.own("Last", "Final");
		session.keepChange(session.changes.get()[0]!.id);
		expect(marked(page)).toEqual([]);
		expect(session.changes.get()).toEqual([]);

		page.view.undo();
		expect(page.view.text()).toContain("Last");
		expect(marked(page)).toEqual([]);
		page.view.redo();
		expect(page.view.text()).toContain("Final");
		expect(marked(page)).toEqual([]);
	});

	it("Keep all clears every mark and writes nothing", async () => {
		const { page, session } = await opened(BOTH.replace("one item", "1 item"));
		expect(session.changes.get().length).toBeGreaterThan(1);
		const writesBefore = disk.writes.length;
		session.keepMarks();
		expect(marked(page)).toEqual([]);
		await pass(5_000);
		expect(disk.writes.length).toBe(writesBefore);
	});
});

describe("at random", () => {
	const SEEDS = Number(process.env.SEEDS ?? 40);
	const FROM = Number(process.env.FROM ?? 1);
	const random = (seed: number) => () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const words = (text: string) => text.match(/\b(?:base|mine|them)\d+/g) ?? [];
	it.each(Array.from({ length: SEEDS }, (_, n) => FROM + n))("words of others stay unless the owner decided on them (%i)", async (seed) => {
		const next = random(seed);
		const below = (n: number) => Math.floor(next() * n);
		const one = <T>(all: readonly T[]): T => all[below(all.length)]!;
		disk.put(Array.from({ length: 4 }, (_, n) => `The base${10 + 2 * n} is beside the base${11 + 2 * n} here.\n`).join("\n"));
		const page = await openPage("document");
		const compare = comparison(page.store);
		let view = page.view;
		let kind = "document";
		let count = 100;
		const log: string[] = [];
		const decided = new Set<string>();
		const buffer = () => toLf((page.tab().body as { text: string }).text);
		let was = disk.text()!;
		/** To be called after every step: what the page wrote took out only what the owner decided on. */
		const look = () => {
			const now = disk.text()!;
			const left = words(was).filter((word) => word.startsWith("them") && !now.includes(word) && !decided.has(word));
			if (left.length > 0) throw new Error(`${left} left the disk\n${log.join("\n")}\n${was}\n${now}`);
			const strange = now.match(/\S*(?:base|mine|them)\S*/g)!.filter((word) => !/^(?:base|mine|them)\d+$/.test(word));
			if (strange.length > 0) throw new Error(`nobody wrote ${strange}\n${log.join("\n")}\n${was}\n${now}`);
			was = now;
		};
		const taking = (run: () => void) => {
			const before = words(disk.text()! + buffer());
			run();
			for (const word of before) if (!buffer().includes(word)) decided.add(word);
		};
		const moves = (run: () => void) => {
			const had = disk.writes.length;
			taking(run);
			if (disk.writes.length !== had) throw new Error("written at once");
		};
		const steps: Record<string, () => unknown> = {
			keep() {
				if (kind !== "document") return;
				const { session } = view as ReturnType<typeof documentView>;
				const all = session.changes.get();
				if (all.length === 0) return;
				const text = buffer();
				if (below(2) === 0) session.keepMarks();
				else session.keepChange(one(all).id);
				if (buffer() !== text) throw new Error("Keep changed the text");
			},
			own() {
				const from = one(words(view.text()));
				decided.add(from);
				const to = `mine${++count}`;
				log.push(`  ${from} -> ${to}`);
				view.own(from, to);
			},
			agent() {
				look();
				const from = one(words(disk.text()!));
				const to = `them${++count}`;
				log.push(`  ${from} -> ${to}`);
				disk.put(disk.text()!.replace(from, to));
				was = disk.text()!;
			},
			both() {
				const from = one(
					words(view.text())
						.filter((word) => disk.text()!.includes(word))
						.concat("base10"),
				);
				if (!view.text().includes(from) || !disk.text()!.includes(from)) return;
				look();
				const [mine, them] = [`mine${++count}`, `them${++count}`];
				log.push(`  ${from} -> ${mine} | ${them}`);
				view.own(from, mine);
				disk.put(disk.text()!.replace(from, them));
				was = disk.text()!;
			},
			theirs: () => page.tab().disk && void page.store.reload(KEY),
			mine: () => page.tab().disk && taking(() => void page.store.overwrite(KEY)),
			revert() {
				const { marks } = page.tab().document!;
				if (marks.length === 0) return;
				taking(() => page.store.undoMarks(KEY, [one(marks).id]));
				// Undo of it takes the words from before out again.
				for (const word of words(buffer())) if (!disk.text()!.includes(word)) decided.add(word);
			},
			undo: () => moves(() => view.undo()),
			redo: () => moves(() => view.redo()),
			compare: () => kind === "document" && compare.show(),
			view() {
				view.close();
				kind = kind === "code" ? "document" : "code";
				view = kind === "code" ? compare.openAsCode() : documentView(page.store);
			},
			silent: () => void (disk.silent = true),
			async connect() {
				await page.store.setFiles(undefined);
				disk.silent = false;
				void page.store.setFiles(disk.connect());
			},
		};
		const names = [
			...Object.keys(steps),
			"keep",
			"keep",
			"own",
			"agent",
			"both",
			"both",
			"both",
			"undo",
			"undo",
			"undo",
			"redo",
			"theirs",
			"theirs",
			"mine",
		];
		for (let n = 0; n < 30; n++) {
			const name = one(names);
			log.push(name);
			await steps[name]!();
			await pass(one([0, 10, 200, 1_300, 4_000]));
			look();
			log.push(
				`    ${disk.silent ? "silent " : ""}${page.tab().disk ? "asks " : ""}disk ${words(disk.text()!)} | buffer ${words(buffer())}`,
			);
		}
		await steps.connect!();
		await pass(10_000);
		look();
		if (!page.tab().disk && (disk.text() !== view.text() || storage.records.size > 0))
			throw new Error(`not settled\n${log.join("\n")}\n${disk.text()}\n${view.text()}\n${JSON.stringify([...storage.records.values()])}`);
		view.close();
		compare.close();
	});
});
