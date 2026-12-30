import { createHash } from "node:crypto";
import { addSourceFile, latexModule, setLatexMain } from "@pika/docs-source";
import { createStore } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import type { LatexCompileResult } from "@pika/protocol";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { FolderSession } from "../src/documents/files/folder";
import { LatexController, pickMachine } from "../src/documents/modes/latex/controller";
import { describeStatus, shortStatus } from "../src/documents/modes/latex/status";
import { exportsUnopened } from "../src/documents/transfer";

vi.mock("../src/documents/modes/latex/engine/pdf", () => ({
	createPdfReader: () => ({
		async open(bytes: Uint8Array) {
			const hash = new TextDecoder().decode(bytes);
			return {
				pages: [{ width: 612, height: 792, hash }],
				draw: async () => null,
				link: async () => null,
				close() {},
			};
		},
		dispose() {},
	}),
}));

const machine = (id: string, canCompileLatex = true) => ({ id, name: id, canCompileLatex });

function createDeferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((r, j) => {
		resolve = r;
		reject = j;
	});
	return { promise, resolve, reject };
}

function createFakeMachine() {
	const blobs = new Map<string, string>();
	const compiles: {
		main: string;
		text: string;
		quick: boolean;
		resolve: (res: LatexCompileResult) => void;
		reject: (error: Error) => void;
	}[] = [];
	const listeners = new Set<(event: never) => void>();
	const outputs = new Map<string, Uint8Array>();

	const finish = (index: number, opts: { ok?: boolean; provisional?: boolean; label?: string } = {}) => {
		const item = compiles[index]!;
		const ok = opts.ok ?? true;
		const label = opts.label ?? `${item.text}${opts.provisional ? ":prov" : ""}`;
		const bytes = new TextEncoder().encode(label);
		const hash = createHash("sha256").update(bytes).digest("hex");
		outputs.set(hash, bytes);
		item.resolve({
			state: "done",
			ok,
			milliseconds: 2_000,
			log: "",
			diagnostics: ok ? [] : [{ severity: "error", message: "boom", hints: [] }],
			...(ok && { pdf: { hash, size: bytes.length } }),
			...(opts.provisional && { provisional: true }),
		});
	};

	const transport = {
		id: "m1",
		name: "Mac",
		request: async (type: string, params: Record<string, unknown>) => {
			if (type === "latex.status") return { state: "ready", engine: "Tectonic test" };
			if (type === "latex.put") {
				blobs.set(params.hash as string, Buffer.from(params.data as string, "base64url").toString("utf8"));
				return { received: params.size };
			}
			if (type === "latex.read") {
				const bytes = outputs.get(params.hash as string) ?? new Uint8Array();
				return { data: Buffer.from(bytes).toString("base64url"), eof: true };
			}
			if (type === "latex.compile" || type === "latex.compileFolder") {
				const files = (params.files as { path: string; hash: string }[] | undefined) ?? [];
				const missing = files.map((f) => f.hash).filter((h) => !blobs.has(h));
				if (missing.length > 0) return { state: "missing", hashes: missing };
				const main = params.main as string;
				const mainHash = files.find((f) => f.path === main)?.hash;
				const text = mainHash
					? (blobs.get(mainHash) ?? "")
					: ((params.overlays as { path: string; text: string }[] | undefined)?.find((o) => o.path === main)?.text ?? main);
				const deferred = createDeferred<LatexCompileResult>();
				compiles.push({ main, text, quick: Boolean(params.quick), resolve: deferred.resolve, reject: deferred.reject });
				return await deferred.promise;
			}
			throw new Error(`unexpected request ${type}`);
		},
		onProgress: (listener: (event: never) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	return {
		compiles,
		finish,
		machines: {
			list: [{ id: "m1", name: "Mac", canCompileLatex: true, canCompileLatexFolder: true }],
			connect: () => transport,
		} as never,
	};
}

function mainTextOf(doc: Y.Doc): Y.Text {
	for (const entry of doc.getMap("files").values()) {
		const map = entry as Y.Map<unknown>;
		if (map.get("path") === "main.tex") return map.get("text") as Y.Text;
	}
	throw new Error("missing main.tex");
}

describe("LaTeX mode", () => {
	it("starts on the docked agent's machine, and then stays", () => {
		const list = [machine("a"), machine("b"), machine("old", false)];
		expect(pickMachine({ list, preferredId: "b" }, undefined)).toBe("b");
		expect(pickMachine({ list, preferredId: "b" }, "a")).toBe("a");
		expect(pickMachine({ list, preferredId: "old" }, undefined)).toBe("a");
		expect(pickMachine({ list, preferredId: "b" }, "gone")).toBe("b");
		expect(pickMachine({ list: [machine("old", false)] }, undefined)).toBeUndefined();
	});
	it("says when the preview is out of date, and shows the progress of the installation", () => {
		expect(describeStatus({ phase: "offline", stale: true, savedAt: 0 }, true, false)).toMatch(/^Out of date: .*online/);
		expect(describeStatus({ phase: "idle", stale: false }, true, true)).toBeUndefined();
		expect(
			describeStatus(
				{ phase: "installing", step: "packages", done: 120, total: 401, stale: false, machine: { id: "a", name: "Mac" } },
				false,
				true,
			),
		).toBe("Setting up LaTeX on Mac, once: downloading packages (120 of 401)");
		// The source has an error, so nothing happens and the last good preview is shown.
		expect(describeStatus({ phase: "idle", stale: true }, true, true)).toMatch(/^Out of date/);
		expect(describeStatus({ phase: "compiling", step: "references", stale: true }, true, true)).toBe("Updating references…");
		expect(shortStatus({ phase: "compiling", step: "references", stale: true }, true)).toBe("Updating references…");
		expect(shortStatus({ phase: "installing", done: 120, total: 401, stale: false }, false)).toBe("Setting up LaTeX, 29%");
		expect(shortStatus({ phase: "offline", stale: false }, false)).toBe("Compiler offline");
		expect(shortStatus({ phase: "offline", stale: true }, true)).toBe("Compiler offline · out of date");
	});
	it("offers its sources without being open, and the PDF only from the open document", async () => {
		const { default: mode } = await import("../src/documents/modes/latex/index");
		expect(exportsUnopened(mode.exports).map(({ id }) => id)).toEqual(["zip", "tex"]);
	});
	it("has the outline before any machine has compiled", async () => {
		const source = "\\documentclass{article}\\begin{document}\\section{Start}\\end{document}";
		const session = createMemoryDocuments({
			modules: [latexModule],
			seed: [{ id: "doc", type: "latex", title: "Paper", source }],
		}).client.open("doc");
		await vi.waitFor(() => expect(session.doc.getMap("files").size).toBe(1));
		const controller = new LatexController(session);
		await controller.typeset();
		expect(controller.state.get().outline).toMatchObject([{ title: "Start" }]);
		session.close();
	});

	it("lets an in-flight compile finish and show its page while typing continues, shows Updating…, and runs one follow-up immediately", async () => {
		const fake = createFakeMachine();
		const session = createMemoryDocuments({
			modules: [latexModule],
			seed: [{ id: "doc-queue", type: "latex", title: "Paper", source: "v0" }],
		}).client.open("doc-queue");
		await vi.waitFor(() => expect(session.doc.getMap("files").size).toBe(1));
		const controller = new LatexController(session);
		const stop = controller.use();
		controller.setMachines(fake.machines);

		// Initial compile v0 completes
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(1));
		fake.finish(0);
		await vi.waitFor(() => expect(controller.state.get().pages[0]?.hash).toBe("v0"));

		// Edit to v1 and wait past typing pause so v1 compile starts
		const text = mainTextOf(session.doc);
		const setText = (next: string) =>
			session.doc.transact(() => {
				text.delete(0, text.length);
				text.insert(0, next);
			}, session.localOrigin);

		setText("v1");
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(2));
		expect(fake.compiles[1]!.text).toBe("v1");

		// While v1 is still compiling, user types v2 then v3 with pauses longer than the 300ms typing pause:
		// v1 must NOT be cancelled or superseded by a second concurrent RPC!
		setText("v2");
		await new Promise((r) => setTimeout(r, 360));
		setText("v3");
		await new Promise((r) => setTimeout(r, 360));
		expect(fake.compiles).toHaveLength(2);
		expect(describeStatus(controller.status.get(), true, true)).toBe("Updating…");
		expect(shortStatus(controller.status.get(), true)).toBe("Updating…");

		// v1 finishes: its page MUST be shown, and ONE next run for v3 MUST begin at once!
		fake.finish(1);
		await vi.waitFor(() => expect(controller.state.get().pages[0]?.hash).toBe("v1"));
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(3), { timeout: 200 });
		expect(fake.compiles[2]!.text).toBe("v3");
		expect(describeStatus(controller.status.get(), true, true)).toBe("Updating…");

		// v3 finishes: page updates to v3 and status settles
		fake.finish(2);
		await vi.waitFor(() => expect(controller.state.get().pages[0]?.hash).toBe("v3"));
		await vi.waitFor(() => expect(controller.status.get()).toMatchObject({ phase: "idle", stale: false }));
		stop();
		session.close();
	});

	it("cancels an in-flight compile early ONLY for reference follow-up, main file change, branch change, or close", async () => {
		const fake = createFakeMachine();
		const session = createMemoryDocuments({
			modules: [latexModule],
			seed: [{ id: "doc-cancel", type: "latex", title: "Paper", source: "v0" }],
		}).client.open("doc-cancel");
		await vi.waitFor(() => expect(session.doc.getMap("files").size).toBe(1));
		// Attach a minimal FolderSession branch store so we can test branch-switch abort too
		const branch = createStore<string | null | undefined>("main");
		const folderSession = Object.assign(session, {
			kind: "folder" as const,
			root: "/repo",
			modeType: "latex" as const,
			branch,
			openedFileId: undefined,
			activeTab: createStore(undefined),
			attentionTabs: createStore([]),
			setActiveFileId() {},
			undo: controllerUndoStub(),
			compile: {
				compileId: "folder-cancel",
				root: "/repo",
				dirty: createStore(false),
				overlays: () => {
					const files: { path: string; text: string }[] = [];
					for (const entry of session.doc.getMap("files").values()) {
						const map = entry as Y.Map<unknown>;
						const p = map.get("path");
						const t = map.get("text") as Y.Text | undefined;
						if (typeof p === "string" && t) files.push({ path: p, text: t.toString() });
					}
					return { overlays: files, warnings: [] };
				},
				hasUnsavedOverlays: () => false,
				folderWarnings: () => [],
			},
		}) as unknown as FolderSession;

		const controller = new LatexController(folderSession);
		const stop = controller.use();
		controller.setMachines(fake.machines);

		await vi.waitFor(() => expect(fake.compiles).toHaveLength(1));
		fake.finish(0);
		await vi.waitFor(() => expect(controller.state.get().pages[0]?.hash).toBe("v0"));

		const text = mainTextOf(session.doc);
		const setText = (next: string) =>
			session.doc.transact(() => {
				text.delete(0, text.length);
				text.insert(0, next);
			}, session.localOrigin);

		// 1. Reference follow-up pass IS ended early when new words arrive
		setText("v1-prov");
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(2));
		fake.finish(1, { provisional: true });
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(3));
		expect(controller.status.get()).toMatchObject({ phase: "compiling", step: "references" });
		setText("v2-interrupt-ref");
		// After typing pause, v2 starts immediately without waiting for the stuck reference pass (compile #2) to finish!
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(4), { timeout: 1_000 });
		expect(fake.compiles[3]!.text).toBe("v2-interrupt-ref");

		// 2. Main file change cancels the running pass immediately and starts compiling the new main file
		let altId = "";
		session.doc.transact(() => {
			altId = addSourceFile(session.doc, "alt.tex", "alt-body");
			setLatexMain(session.doc, altId);
		}, session.localOrigin);
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(5), { timeout: 1_000 });
		expect(fake.compiles[4]!.main).toBe("alt.tex");

		// 3. Branch change cancels the running pass immediately and starts compiling the new branch state
		branch.set("feature");
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(6), { timeout: 1_000 });

		stop();
		session.close();
	});

	it("clears Compiling… when the only .tex file is deleted during a compilation", async () => {
		const fake = createFakeMachine();
		const session = createMemoryDocuments({
			modules: [latexModule],
			seed: [{ id: "doc-no-main", type: "latex", title: "Paper", source: "v0" }],
		}).client.open("doc-no-main");
		await vi.waitFor(() => expect(session.doc.getMap("files").size).toBe(1));
		const controller = new LatexController(session);
		const stop = controller.use();
		controller.setMachines(fake.machines);

		await vi.waitFor(() => expect(fake.compiles).toHaveLength(1));
		fake.finish(0);
		await vi.waitFor(() => expect(controller.state.get().pages[0]?.hash).toBe("v0"));

		// Start a second compile, then delete the only .tex file while it is still compiling.
		const text = mainTextOf(session.doc);
		session.doc.transact(() => text.insert(text.length, " edit"), session.localOrigin);
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(2));
		expect(controller.status.get().phase).toBe("compiling");

		session.doc.transact(() => {
			const files = session.doc.getMap("files");
			for (const key of [...files.keys()]) files.delete(key);
		}, session.localOrigin);

		await vi.waitFor(() => expect(controller.state.get().problems.some((p) => p.message.includes("no .tex file"))).toBe(true), {
			timeout: 1_000,
		});
		expect(controller.state.get().phase).toBe("ready");
		expect(controller.status.get().phase).toBe("idle");
		expect(describeStatus(controller.status.get(), true, true)).not.toBe("Compiling…");
		expect(shortStatus(controller.status.get(), true)).toBeUndefined();

		stop();
		session.close();
	});

	async function openPaper(id: string) {
		const fake = createFakeMachine();
		const session = createMemoryDocuments({
			modules: [latexModule],
			seed: [{ id, type: "latex", title: "Paper", source: "v0" }],
		}).client.open(id);
		await vi.waitFor(() => expect(session.doc.getMap("files").size).toBe(1));
		const controller = new LatexController(session);
		const stop = controller.use();
		controller.setMachines(fake.machines);
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(1));
		fake.finish(0);
		await vi.waitFor(() => expect(controller.status.get()).toMatchObject({ phase: "idle", stale: false }));
		const text = mainTextOf(session.doc);
		const setText = (next: string) =>
			session.doc.transact(() => {
				text.delete(0, text.length);
				text.insert(0, next);
			}, session.localOrigin);
		const close = () => {
			stop();
			session.close();
		};
		return { fake, session, controller, setText, close };
	}

	it("tries the newest text once after a run that failed, and again when a machine is back", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const { fake, controller, setText, close } = await openPaper("doc-fail");
		setText("v1");
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(2));
		setText("v2");
		fake.compiles[1]!.reject(new Error("closed"));
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(3));
		expect(fake.compiles[2]!.text).toBe("v2");
		fake.compiles[2]!.reject(new Error("closed"));
		await vi.waitFor(() => expect(controller.state.get().phase).toBe("failed"));
		await new Promise((r) => setTimeout(r, 400));
		expect(fake.compiles).toHaveLength(3);

		controller.setMachines(undefined);
		await vi.waitFor(() => expect(controller.status.get()).toMatchObject({ phase: "offline", stale: true }));
		const back = createFakeMachine();
		controller.setMachines(back.machines);
		await vi.waitFor(() => expect(back.compiles).toHaveLength(1));
		expect(back.compiles[0]!.text).toBe("v2");
		back.finish(0);
		await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "ready", current: true, pages: [{ hash: "v2" }] }));
		close();
		errors.mockRestore();
	});

	it("runs no reference pass for a text that changed while a figure was loaded", async () => {
		const { fake, session, controller, setText, close } = await openPaper("doc-figure");
		const bytes = new TextEncoder().encode("figure");
		let give!: () => void;
		session.assets.get = () => new Promise((resolve) => (give = () => resolve({ bytes, mimeType: "image/png" } as never)));
		session.doc.transact(() => {
			const file = new Y.Map<unknown>();
			file.set("path", "z.png");
			file.set("asset", { id: createHash("sha256").update(bytes).digest("hex"), type: "image/png", size: bytes.length });
			session.doc.getMap("files").set("figure", file);
		}, session.localOrigin);
		await vi.waitFor(() => expect(give).toBeTypeOf("function"));
		setText("v1");
		give();
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(2));
		expect(fake.compiles[1]!.text).toBe("v0");
		fake.finish(1, { provisional: true });
		await vi.waitFor(() => expect(fake.compiles).toHaveLength(3));
		expect(fake.compiles[2]!.text).toBe("v1");
		expect(controller.state.get()).toMatchObject({ phase: "working", current: false });
		fake.finish(2);
		await vi.waitFor(() => expect(controller.state.get()).toMatchObject({ phase: "ready", current: true, pages: [{ hash: "v1" }] }));
		close();
	});
});

function controllerUndoStub() {
	return { stopCapturing() {} } as unknown as FolderSession["undo"];
}
