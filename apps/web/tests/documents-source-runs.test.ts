/** Which text the pages of a folder come from while runs of the engine, edits and a waiting choice overlap. */
import { deleteLatexFile, latexMain, latexModule, setLatexMain, sourceFiles } from "@pika/docs-source";
import { createStore } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { FolderSession } from "../src/documents/files/folder";
import { FilesController, type FilesControllerOptions } from "../src/documents/modes/source/controller";
import type { EngineHeading, EngineInput, EngineResult, TypesetEngine } from "../src/documents/modes/typst/engine/engine";
import { createTypstEngine } from "../src/documents/modes/typst/engine/typst";
import type { WorkerRequest, WorkerResponse } from "../src/documents/modes/typst/engine/worker";
import { connectionIsBack, LateError } from "../src/lib/late";

const PAUSE_MS = 10;
const WORDS = "typed words";
const DISK = "the other text on the disk";
let ids = 0;
let stopAll: (() => void)[] = [];
afterEach(() => {
	for (const stop of stopAll) stop();
	stopAll = [];
	vi.restoreAllMocks();
});

interface Run {
	text: string;
	paths: string[];
	finish(): void;
	fail(error: string | Error): void;
}

/** An engine whose runs end when the test says so. Typst cannot stop a run, so it answers also after an abort. */
function fakeEngine(stoppable: boolean) {
	const runs: Run[] = [];
	const outline = { read: async (): Promise<readonly EngineHeading[]> => [] };
	let stop: (() => void) | undefined;
	const engine = {
		compile: ({ files }: EngineInput) =>
			new Promise<EngineResult | null>((resolve, reject) => {
				const content = files[0]?.content;
				const text = content && "text" in content ? content.text : "";
				const paths = files.map((file) => file.path);
				stop = () => resolve(null);
				runs.push({
					text,
					paths,
					finish: () => resolve({ ok: true, pages: [{ width: 1, height: 1, hash: text }], diagnostics: [], milliseconds: 1 }),
					fail: (error) => reject(typeof error === "string" ? new Error(error) : error),
				});
			}),
		...(stoppable && {
			cancel(reason: "abort" | "references" = "abort") {
				if (reason === "references" || !stop) return false;
				stop();
				stop = undefined;
				return true;
			},
		}),
		outline: () => outline.read(),
		dispose: () => stop?.(),
	} as unknown as TypesetEngine;
	return { engine, runs, outline };
}

async function mount(stoppable: boolean, { engine, runs, outline } = fakeEngine(stoppable)) {
	const id = `runs-${++ids}`;
	const session = createMemoryDocuments({
		modules: [latexModule],
		seed: [{ id, type: "latex", title: "Paper", source: "first" }],
	}).client.open(id);
	await vi.waitFor(() => expect(session.doc.getMap("files").size).toBe(1));
	const diskVersion = createStore(0);
	let disk: string | undefined;
	const folder = Object.assign(session, {
		kind: "folder" as const,
		root: "/repo",
		modeType: "typst" as const,
		branch: createStore<string | null | undefined>("main"),
		openedFileId: undefined,
		setActiveFileId() {},
		undo: { stopCapturing() {} },
		compile: { diskVersion, diskOverride: () => disk, folderWarnings: () => [] },
	}) as unknown as FolderSession;
	const controller = new FilesController(folder, {
		words: { noMain: "No main file." },
		files: { settingsRoot: "latex", mainOf: latexMain, remove: deleteLatexFile, setMain: setLatexMain },
		typingPauseMs: PAUSE_MS,
		createEngine: () => engine,
	} as unknown as FilesControllerOptions);
	const shown: string[] = [];
	controller.state.subscribe(() => {
		const hash = controller.state.get().pages[0]?.hash;
		if (hash !== undefined && shown.at(-1) !== hash) shown.push(hash);
	});
	const release = controller.use();
	stopAll.push(() => {
		if (controller.engine) release();
		session.close();
	});
	const text = sourceFiles(session.doc)[0]!.text!;
	const type = (next: string) =>
		session.doc.transact(() => {
			text.delete(0, text.length);
			text.insert(0, next);
		}, session.localOrigin);
	/** A choice begins (the pages come from the disk) or ends (from the owner's text), on the same branch. */
	const wait = (next: string | undefined) => {
		disk = next;
		diskVersion.set(diskVersion.get() + 1);
	};
	const begun = (count: number) => vi.waitFor(() => expect(runs).toHaveLength(count), { timeout: 1_000 });
	await begun(1);
	runs[0]!.finish();
	await vi.waitFor(() => expect(shown).toEqual(["first"]));
	/** Adds a figure that loads until the test gives it. */
	const addSlowFigure = () => {
		let give = () => {};
		session.assets.get = () =>
			new Promise((resolve) => (give = () => resolve({ bytes: new Uint8Array(1), mimeType: "image/png" } as never)));
		session.doc.transact(() => {
			const file = new Y.Map<unknown>();
			file.set("path", "z.png");
			file.set("asset", { id: "a".repeat(64), type: "image/png", size: 1 });
			session.doc.getMap("files").set("figure", file);
		}, session.localOrigin);
		return () => give();
	};
	const remove = (path: string) =>
		session.doc.transact(
			() => session.doc.getMap("files").delete(sourceFiles(session.doc).find((file) => file.path === path)!.id),
			session.localOrigin,
		);
	const close = async () => {
		release();
		await vi.waitFor(() => expect(controller.engine).toBeUndefined(), { timeout: 1_000 });
	};
	const open = () => void stopAll.push(controller.use());
	const switchBranch = (name: string) => (folder.branch as ReturnType<typeof createStore<string | null | undefined>>).set(name);
	return { controller, runs, outline, shown, type, wait, begun, addSlowFigure, remove, close, open, switchBranch };
}

describe.each([
	["that can stop a run", true],
	["that cannot stop a run", false],
])("an engine %s", (_name, stoppable) => {
	it("shows no page of the typed words after a choice began, and none of the disk after it ended", async () => {
		const { controller, runs, shown, type, wait, begun } = await mount(stoppable);
		type(WORDS);
		await begun(2);
		expect(runs[1]!.text).toBe(WORDS);

		wait(DISK);
		runs[1]!.finish();
		await begun(3);
		expect(runs[2]!.text).toBe(DISK);
		expect(shown).toEqual(["first"]);

		wait(undefined);
		runs[2]!.finish();
		await begun(4);
		expect(runs[3]!.text).toBe(WORDS);
		expect(shown).toEqual(["first"]);

		runs[3]!.finish();
		await vi.waitFor(() => expect(shown).toEqual(["first", WORDS]));
		await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "ready", current: true }));
		expect(runs).toHaveLength(4);
	});

	it("shows the disk while typing goes on during a choice, and comes to rest", async () => {
		const { controller, runs, shown, type, wait, begun } = await mount(stoppable);
		wait(DISK);
		await begun(2);
		type(WORDS);
		runs[1]!.finish();
		await vi.waitFor(() => expect(shown).toEqual(["first", DISK]));
		await begun(3);
		expect(runs[2]!.text).toBe(DISK);
		runs[2]!.finish();
		await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "ready", current: true }));
		expect(shown).toEqual(["first", DISK]);
	});

	it("does not wait for a figure, and never compiles the old words, when a choice begins while it loads", async () => {
		const { controller, runs, shown, type, wait, begun, addSlowFigure } = await mount(stoppable);
		type(WORDS);
		const give = addSlowFigure();
		await vi.waitFor(() => expect(controller.state.get().phase).toBe("working"));
		wait(DISK);
		give();
		await begun(2);
		expect(runs[1]!.text).toBe(DISK);
		runs[1]!.finish();
		await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "ready", current: true }));
		expect(shown).toEqual(["first", DISK]);
	});

	it("says at once that the main file is gone when it is deleted while a figure loads", async () => {
		const { controller, runs, addSlowFigure, remove } = await mount(stoppable);
		const give = addSlowFigure();
		await vi.waitFor(() => expect(controller.state.get().phase).toBe("working"));
		remove("main.tex");
		await vi.waitFor(() =>
			expect(controller.state.get()).toMatchObject({ phase: "ready", current: false, problems: [{ message: "No main file." }] }),
		);
		give();
		await new Promise((resolve) => setTimeout(resolve, 5 * PAUSE_MS));
		expect(runs).toHaveLength(1);
		expect(controller.state.get().current).toBe(false);
	});

	it("does not wait for the run of a view that was closed", async () => {
		const { controller, runs, begun, addSlowFigure, remove, close, open } = await mount(stoppable);
		addSlowFigure();
		await vi.waitFor(() => expect(controller.state.get().phase).toBe("working"));
		await close();
		remove("z.png");
		open();
		await begun(2);
		runs[1]!.finish();
		await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "ready", current: true }));
	});
});

it("typesets when it is opened right after a call that found it closed", async () => {
	const { controller, begun, close, open } = await mount(false);
	await close();
	void controller.typeset();
	open();
	await begun(2);
});

it("tries once more when the connection came back during a run that could not load a part", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const { controller, runs, type, begun } = await mount(false);
	type("second");
	await begun(2);
	connectionIsBack();
	runs[1]!.fail(new LateError("offline"));
	await begun(3);
	runs[2]!.fail(new LateError("offline"));
	await vi.waitFor(() => expect(controller.state.get().phase).toBe("failed"));
	await new Promise((resolve) => setTimeout(resolve, 5 * PAUSE_MS));
	expect(runs).toHaveLength(3);
	connectionIsBack();
	await begun(4);
	expect(runs[3]!.text).toBe("second");
});

it("says that the outline could not be read", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const { controller, runs, outline, type, begun } = await mount(false);
	outline.read = () => Promise.reject(new Error("no outline"));
	type("second");
	await begun(2);
	runs[1]!.finish();
	await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "failed", failure: "no outline" }));
});

it("compiles words that were typed while a run was ending", async () => {
	const { runs, outline, shown, type, begun } = await mount(false);
	type("second");
	await begun(2);
	let read = () => {};
	outline.read = () => new Promise((resolve) => (read = () => resolve([])));
	runs[1]!.finish();
	await vi.waitFor(() => expect(shown).toEqual(["first", "second"]));

	// The pages are there and the outline is still being read: longer than the pause after typing.
	type("third");
	await new Promise((resolve) => setTimeout(resolve, 5 * PAUSE_MS));
	read();
	await begun(3);
	expect(runs[2]!.text).toBe("third");
});

it("compiles words that were typed during a run that failed", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const { controller, runs, shown, type, begun } = await mount(false);
	type("second");
	await begun(2);
	type("third");
	runs[1]!.fail("the engine stopped");
	await begun(3);
	expect(runs[2]!.text).toBe("third");
	runs[2]!.finish();
	await vi.waitFor(() => expect(shown).toEqual(["first", "third"]));
	expect(controller.state.get()).toMatchObject({ phase: "ready", failure: undefined });
});

describe("while the outline of a run is read", () => {
	/** A run whose pages are shown and whose outline waits for `answer`. */
	async function reading() {
		const mounted = await mount(false);
		const { controller, runs, outline, shown, type, begun } = mounted;
		await vi.waitFor(() => expect(controller.state.get().phase).toBe("ready"));
		type("second");
		await begun(2);
		let answer!: () => void;
		let refuse!: () => void;
		outline.read = () =>
			new Promise((resolve, reject) => {
				outline.read = async () => [];
				answer = () => resolve([]);
				refuse = () => reject(new Error("no outline"));
			});
		return {
			...mounted,
			/** Ends the run; the outline is asked for once the pages are shown. */
			async end() {
				runs[1]!.finish();
				await vi.waitFor(() => expect(shown).toEqual(["first", "second"]));
				await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
			},
			answer: () => answer(),
			refuse: () => refuse(),
		};
	}
	const pause = () => new Promise((resolve) => setTimeout(resolve, 5 * PAUSE_MS));
	/** Ends every run that begins: the last one has this text, no other one has, and its pages stay. */
	async function restsWith({ controller, runs }: Awaited<ReturnType<typeof reading>>, text: string) {
		await vi.waitFor(() => expect(runs.at(-1)!.text).toBe(text), { timeout: 1_000 });
		for (const run of runs) run.finish();
		await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "ready", current: true, pages: [{ hash: text }] }));
		await pause();
		expect(runs.filter((run) => run.text === text)).toHaveLength(1);
		expect(runs.at(-1)!.text).toBe(text);
	}

	it("changes during the run and during the outline: one run with the newest text", async () => {
		const view = await reading();
		view.type("third");
		await view.end();
		view.type("fourth");
		await view.begun(3);
		view.runs[2]!.finish();
		view.answer();
		await restsWith(view, "fourth");
	});

	it("a change during the outline alone: one run with it", async () => {
		const view = await reading();
		await view.end();
		view.type("third");
		await pause();
		view.answer();
		await restsWith(view, "third");
	});

	it("a branch switch: the run it replaces shows nothing, and one more follows", async () => {
		const view = await reading();
		await view.end();
		view.switchBranch("other");
		view.type("third");
		view.answer();
		await view.begun(3);
		view.runs[2]!.finish();
		await restsWith(view, "third");
	});

	it("closing it: nothing starts, and opening it again leads to one run", async () => {
		const view = await reading();
		await view.end();
		view.type("third");
		await view.close();
		const before = view.runs.length;
		view.answer();
		await pause();
		expect(view.runs).toHaveLength(before);
		view.open();
		await view.begun(before + 1);
		expect(view.runs.at(-1)!.text).toBe("third");
		view.runs.at(-1)!.finish();
		await vi.waitFor(() =>
			expect(view.controller.state.get()).toMatchObject({ phase: "ready", current: true, pages: [{ hash: "third" }] }),
		);
		await pause();
		expect(view.runs).toHaveLength(before + 1);
	});

	it.each(["fails", "never answers"])("an outline that %s does not lose the newest text", async (how) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const view = await reading();
		view.type("third");
		await view.end();
		if (how === "fails") view.refuse();
		await restsWith(view, "third");
	});
});

it("Typst draws the page of each run before the next compile, with a change during every run", async () => {
	/** Handles requests in order, like the real worker; a compile ends when the test says so. */
	const order: string[] = [];
	const queue: WorkerRequest[] = [];
	const texts = new Map<string, string>();
	let layout = "";
	const worker = {
		onmessage: null as ((event: { data: WorkerResponse }) => void) | null,
		onerror: null,
		postMessage(request: WorkerRequest) {
			queue.push(request);
			setTimeout(work);
		},
		terminate() {},
	};
	const answer = () => {
		const request = queue.shift()!;
		if (request.op === "source") texts.set(request.path, request.text);
		if (request.op === "compile") layout = texts.get(request.path)!;
		if (["compile", "outline", "svg"].includes(request.op)) order.push(`${request.op} ${layout}`);
		const value =
			request.op === "compile"
				? { ok: true, pages: [{ width: 1, height: 1, hash: layout }], diagnostics: [], milliseconds: 1 }
				: request.op === "outline"
					? []
					: request.op === "svg"
						? new Uint8Array()
						: null;
		worker.onmessage?.({ data: { id: request.id, value } as WorkerResponse });
	};
	const work = () => {
		while (queue[0] && queue[0].op !== "compile") answer();
	};
	const compiling = () => vi.waitFor(() => expect(queue[0]?.op).toBe("compile"));
	const finish = () => {
		answer();
		setTimeout(work);
	};

	const engine = createTypstEngine(() => worker as unknown as Worker);
	const runs: Run[] = [];
	const compile = engine.compile.bind(engine);
	engine.compile = (input) => {
		const content = input.files[0]!.content;
		runs.push({
			text: "text" in content ? content.text : "",
			paths: input.files.map((file) => file.path),
			finish: () => void compiling().then(finish),
			fail() {},
		});
		return compile(input);
	};
	const { controller, type } = await mount(false, { engine, runs, outline: { read: async () => [] } });
	// As the preview does: an image for each new page, a moment after its layout.
	let asked = "first";
	controller.state.subscribe(() => {
		const hash = controller.state.get().pages[0]?.hash;
		if (hash === undefined || hash === asked) return;
		asked = hash;
		queueMicrotask(() => void engine.pageImage(0, new AbortController().signal));
	});
	await vi.waitFor(() => expect(order).toEqual(["compile first", "outline first"]));

	order.length = 0;
	type("a");
	for (const [now, next] of [
		["a", "b"],
		["b", "c"],
		["c", "d"],
	] as const) {
		await compiling();
		type(next);
		finish();
		await vi.waitFor(() => expect(controller.state.get().pages[0]?.hash).toBe(now));
	}
	await compiling();
	expect(order).toEqual(["a", "b", "c"].flatMap((text) => [`compile ${text}`, `outline ${text}`, `svg ${text}`]));
});

describe("a figure that never loads", () => {
	afterEach(() => vi.useRealTimers());

	async function mountWithAssets(stoppable: boolean, getAsset: (id: string) => Promise<{ bytes: Uint8Array; mimeType: string }>) {
		const engineState = fakeEngine(stoppable);
		const id = `runs-asset-${++ids}`;
		const session = createMemoryDocuments({
			modules: [latexModule],
			seed: [{ id, type: "latex", title: "Paper", source: "first" }],
		}).client.open(id);
		for (let i = 0; i < 50 && !session.doc.getMap("files").size; i++) await vi.advanceTimersByTimeAsync(20);
		session.assets.get = getAsset as never;
		const folder = Object.assign(session, {
			kind: "folder" as const,
			root: "/repo",
			modeType: "typst" as const,
			branch: createStore<string | null | undefined>("main"),
			openedFileId: undefined,
			setActiveFileId() {},
			undo: { stopCapturing() {} },
			compile: { diskVersion: createStore(0), diskOverride: () => undefined, folderWarnings: () => [] },
		}) as unknown as FolderSession;
		const controller = new FilesController(folder, {
			words: { noMain: "No main file." },
			files: { settingsRoot: "latex", mainOf: latexMain, remove: deleteLatexFile, setMain: setLatexMain },
			typingPauseMs: PAUSE_MS,
			createEngine: () => engineState.engine,
		} as unknown as FilesControllerOptions);
		const release = controller.use();
		stopAll.push(() => {
			if (controller.engine) release();
			session.close();
		});
		await vi.advanceTimersByTimeAsync(50);
		expect(engineState.runs).toHaveLength(1);
		engineState.runs[0]!.finish();
		await vi.advanceTimersByTimeAsync(20);
		const text = sourceFiles(session.doc)[0]!.text!;
		const type = (next: string) =>
			session.doc.transact(() => {
				text.delete(0, text.length);
				text.insert(0, next);
			}, session.localOrigin);
		const putFigure = (key: string, path: string, assetId: string) =>
			session.doc.transact(() => {
				const file = new Y.Map<unknown>();
				file.set("path", path);
				file.set("asset", { id: assetId, type: "image/png", size: 1 });
				session.doc.getMap("files").set(key, file);
			}, session.localOrigin);
		const removeKey = (key: string) => session.doc.transact(() => session.doc.getMap("files").delete(key), session.localOrigin);
		return { controller, runs: engineState.runs, type, putFigure, removeKey };
	}

	it.each([
		["stoppable", true],
		["non-stoppable", false],
	])(
		"times out, names the figure in problems, compiles the rest, and lets later edits compile immediately (%s)",
		async (_label, stoppable) => {
			vi.useFakeTimers();
			const stuckId = "b".repeat(64);
			const goodId = "c".repeat(64);
			let deliverStuck: (() => void) | undefined;
			const { controller, runs, type, putFigure } = await mountWithAssets(stoppable, (id) => {
				if (id === goodId) return Promise.resolve({ bytes: new Uint8Array([1, 2]), mimeType: "image/png" });
				return new Promise((resolve) => {
					deliverStuck = () => resolve({ bytes: new Uint8Array([3, 4]), mimeType: "image/png" });
				});
			});

			putFigure("good", "ok.png", goodId);
			putFigure("stuck", "stuck.png", stuckId);
			type("second");
			// Wait past the asset time limit: stuck.png times out, ok.png + main.tex still compile.
			await vi.advanceTimersByTimeAsync(20_000);
			expect(runs).toHaveLength(2);
			expect(runs[1]!.text).toBe("second");
			expect(runs[1]!.paths).toEqual(expect.arrayContaining(["main.tex", "ok.png"]));
			expect(runs[1]!.paths).not.toContain("stuck.png");
			runs[1]!.finish();
			await vi.advanceTimersByTimeAsync(20);
			expect(controller.state.get().phase).toBe("ready");
			expect(controller.state.get().pages[0]?.hash).toBe("second");
			expect(controller.state.get().problems.some((p) => p.severity === "error" && p.message.includes("stuck.png"))).toBe(true);

			// A later edit compiles right away without waiting another timeout.
			type("third");
			await vi.advanceTimersByTimeAsync(100);
			expect(runs).toHaveLength(3);
			expect(runs[2]!.text).toBe("third");
			runs[2]!.finish();
			await vi.advanceTimersByTimeAsync(20);
			expect(controller.state.get().pages[0]?.hash).toBe("third");
			expect(controller.state.get().problems.some((p) => p.severity === "error" && p.message.includes("stuck.png"))).toBe(true);

			// If the stuck figure finally arrives late, it is compiled in and the problem clears.
			deliverStuck!();
			await vi.advanceTimersByTimeAsync(100);
			expect(runs).toHaveLength(4);
			expect(runs[3]!.paths).toContain("stuck.png");
			runs[3]!.finish();
			await vi.advanceTimersByTimeAsync(20);
			expect(controller.state.get().problems).toEqual([]);
		},
	);

	it("stops waiting immediately when a hung figure is deleted or replaced, and retries timed-out figures when connection returns", async () => {
		vi.useFakeTimers();
		const stuck1 = "d".repeat(64);
		const stuck2 = "e".repeat(64);
		let attempts = 0;
		const { controller, runs, type, putFigure, removeKey } = await mountWithAssets(false, (id) => {
			if (id === stuck1) return new Promise(() => {});
			attempts++;
			if (attempts === 1) return new Promise(() => {});
			return Promise.resolve({ bytes: new Uint8Array([9]), mimeType: "image/png" });
		});

		putFigure("f1", "gone.png", stuck1);
		type("while-stuck");
		await vi.advanceTimersByTimeAsync(100);
		expect(runs).toHaveLength(1);
		// Delete gone.png long before the timeout expires: compilation proceeds immediately.
		removeKey("f1");
		await vi.advanceTimersByTimeAsync(100);
		expect(runs).toHaveLength(2);
		expect(runs[1]!.text).toBe("while-stuck");
		runs[1]!.finish();
		await vi.advanceTimersByTimeAsync(20);
		expect(controller.state.get().problems).toEqual([]);

		// Add stuck2 which hangs on first try, times out, then succeeds when connection returns.
		putFigure("f2", "retry.png", stuck2);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(runs).toHaveLength(3);
		runs[2]!.finish();
		await vi.advanceTimersByTimeAsync(20);
		expect(controller.state.get().problems.some((p) => p.message.includes("retry.png"))).toBe(true);

		connectionIsBack();
		await vi.advanceTimersByTimeAsync(100);
		expect(runs).toHaveLength(4);
		expect(runs[3]!.paths).toContain("retry.png");
		runs[3]!.finish();
		await vi.advanceTimersByTimeAsync(20);
		expect(controller.state.get().problems).toEqual([]);
	});
});
