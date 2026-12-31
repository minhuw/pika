import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AvatarPackSettingsSection } from "../src/nodes/settings/AvatarPackSettingsSection";
import {
	AVATAR_PACK_CHANGE_EVENT,
	AVATAR_PACK_STORAGE_KEY,
	deleteCustomPack,
	listCustomPacks,
	readActiveAvatarPackId,
	readCustomPackSheet,
	saveCustomPack,
	setActiveAvatarPackId,
} from "../src/nodes/avatar-packs/customPackStore";
import {
	type ImageGenTransport,
	buildTilePrompt,
	chooseDefaultImageModel,
	compositeAvatarSheet,
	generateAvatarTile,
	generateAvatarTiles,
	redrawAvatarSheetTile,
	redrawAvatarTile,
	resolveTileSubjects,
} from "../src/nodes/avatar-packs/magpiePackGenerator";
import { toBase64Url } from "../src/nodes/contract";
import type { NodesClient } from "../src/nodes/client";
import { createCanvas2dStub } from "./setup";
import { makeNodeView } from "./support/workspace";

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);

afterEach(async () => {
	for (const pack of await listCustomPacks()) await deleteCustomPack(pack.id);
	vi.unstubAllGlobals();
});

const TILE_BYTES = new Uint8Array([1, 2, 3, 4]);
const TILE_B64 = toBase64Url(TILE_BYTES);

function makeFakeTransport(options: { failPrompt?: (prompt: string) => boolean; readError?: boolean } = {}) {
	const generates: Array<{ jobId: string; prompt: string; model?: string }> = [];
	const releases: string[] = [];
	const transport: ImageGenTransport = {
		async request(type, params) {
			if (type === "images.generate") {
				const jobId = String(params.jobId);
				const prompt = String(params.prompt);
				generates.push({ jobId, prompt, ...(typeof params.model === "string" ? { model: params.model } : {}) });
				if (options.failPrompt?.(prompt)) return { jobId, status: "error", error: "Provider refused" };
				return { jobId, status: "done", totalBytes: TILE_BYTES.length, mimeType: "image/png" };
			}
			if (type === "images.read") {
				if (options.readError) throw new Error("Read failed");
				return { data: TILE_B64, offset: 0, totalBytes: TILE_BYTES.length, eof: true };
			}
			if (type === "images.release") {
				releases.push(String(params.jobId));
				return {};
			}
			throw new Error(`unexpected RPC ${type}`);
		},
	};
	return { transport, generates, releases };
}

function makeFakeCanvas() {
	const calls = {
		arcs: [] as Array<{ x: number; y: number; r: number }>,
		draws: [] as unknown[][],
		rects: [] as Array<{ x: number; y: number; w: number; h: number }>,
		toDataURL: [] as Array<[string, number | undefined]>,
	};
	const ctx = {
		fillStyle: "",
		save() {},
		restore() {},
		beginPath() {},
		closePath() {},
		clip() {},
		arc(x: number, y: number, r: number) {
			calls.arcs.push({ x, y, r });
		},
		drawImage(...args: unknown[]) {
			calls.draws.push(args);
		},
		fillRect() {},
		rect(x: number, y: number, w: number, h: number) {
			calls.rects.push({ x, y, w, h });
		},
	};
	const canvas = {
		width: 0,
		height: 0,
		getContext: (contextId: string) => (contextId === "2d" ? ctx : null),
		toDataURL: (mime?: string, quality?: number) => {
			calls.toDataURL.push([mime ?? "", quality]);
			return `data:${mime || "image/png"};base64,FAKE${calls.toDataURL.length}`;
		},
	};
	return { canvas: canvas as unknown as HTMLCanvasElement, calls };
}

function installDomCanvasMock() {
	const calls = {
		arcs: 0,
		draws: 0,
		toDataURL: [] as Array<[string, number | undefined]>,
	};
	const originalGetContext = HTMLCanvasElement.prototype.getContext;
	const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
	HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement, contextId: string) {
		if (contextId !== "2d") return originalGetContext.call(this, contextId as never);
		const ctx = createCanvas2dStub() as unknown as Record<string, unknown>;
		ctx.drawImage = () => {
			calls.draws += 1;
		};
		ctx.arc = () => {
			calls.arcs += 1;
		};
		return ctx as unknown as CanvasRenderingContext2D;
	} as HTMLCanvasElement["getContext"];
	HTMLCanvasElement.prototype.toDataURL = function toDataURL(this: HTMLCanvasElement, mime?: string, quality?: number) {
		calls.toDataURL.push([mime ?? "", quality]);
		return `data:${mime || "image/png"};base64,SHEET${calls.toDataURL.length}`;
	} as HTMLCanvasElement["toDataURL"];
	return {
		calls,
		restore: () => {
			HTMLCanvasElement.prototype.getContext = originalGetContext;
			HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
		},
	};
}

function installFakeImage() {
	class FakeImage {
		onload: (() => void) | null = null;
		onerror: (() => void) | null = null;
		complete = true;
		naturalWidth = 640;
		naturalHeight = 640;
		width = 640;
		height = 640;
		#src = "";
		set src(value: string) {
			this.#src = value;
			queueMicrotask(() => this.onload?.());
		}
		get src() {
			return this.#src;
		}
		async decode(): Promise<void> {}
	}
	vi.stubGlobal("Image", FakeImage as unknown as typeof Image);
}

function makeFakeIndexedDb(options: { failOpen?: boolean } = {}) {
	const rows = new Map<string, unknown>();
	let failPut = false;
	let failDelete = false;
	const factory = {
		open(name: string, version: number) {
			const request: {
				result?: unknown;
				error?: unknown;
				onupgradeneeded?: (() => void) | null;
				onsuccess?: (() => void) | null;
				onerror?: (() => void) | null;
			} = {};
			const db = {
				name,
				version,
				onversionchange: null as (() => void) | null,
				objectStoreNames: { contains: () => true },
				createObjectStore: () => ({}),
				close: () => {},
				transaction: () => {
					const tx: {
						error?: unknown;
						oncomplete?: (() => void) | null;
						onerror?: (() => void) | null;
						onabort?: (() => void) | null;
						objectStore?: () => unknown;
					} = {};
					const fail = (req: { error?: unknown; onerror?: (() => void) | null }, message: string) => {
						queueMicrotask(() => {
							const error = new Error(message);
							req.error = error;
							tx.error = error;
							req.onerror?.();
							tx.onerror?.();
						});
					};
					const succeed = (req: { onsuccess?: (() => void) | null }) => {
						queueMicrotask(() => {
							req.onsuccess?.();
							tx.oncomplete?.();
						});
					};
					const store = {
						get: (key: string) => {
							const req: { result?: unknown; onsuccess?: (() => void) | null; onerror?: (() => void) | null } = {};
							queueMicrotask(() => {
								req.result = rows.get(key);
								req.onsuccess?.();
							});
							return req;
						},
						getAll: () => {
							const req: { result?: unknown; onsuccess?: (() => void) | null; onerror?: (() => void) | null } = {};
							queueMicrotask(() => {
								req.result = [...rows.values()];
								req.onsuccess?.();
							});
							return req;
						},
						put: (value: { id: string }) => {
							const req: { error?: unknown; onsuccess?: (() => void) | null; onerror?: (() => void) | null } = {};
							if (failPut) fail(req, "Quota exceeded");
							else {
								rows.set(value.id, value);
								succeed(req);
							}
							return req;
						},
						delete: (key: string) => {
							const req: { error?: unknown; onsuccess?: (() => void) | null; onerror?: (() => void) | null } = {};
							if (failDelete) fail(req, "Delete failed");
							else {
								rows.delete(key);
								succeed(req);
							}
							return req;
						},
					};
					tx.objectStore = () => store;
					return tx;
				},
			};
			request.result = db;
			queueMicrotask(() => {
				if (options.failOpen) {
					request.error = new Error("Open failed");
					request.onerror?.();
					return;
				}
				request.onupgradeneeded?.();
				request.onsuccess?.();
			});
			return request;
		},
	} as unknown as IDBFactory;
	return {
		factory,
		rows,
		set failPut(value: boolean) {
			failPut = value;
		},
		set failDelete(value: boolean) {
			failDelete = value;
		},
	};
}

describe("custom avatar pack store", () => {
	it("uses the exact localStorage key and change event, and persists through the in-memory fallback", async () => {
		const events: string[] = [];
		const listener = (event: Event) => events.push((event as CustomEvent<{ packId: string }>).detail.packId);
		window.addEventListener(AVATAR_PACK_CHANGE_EVENT, listener);
		try {
			expect(readActiveAvatarPackId()).toBe("model");
			setActiveAvatarPackId("scientists");
			expect(localStorage.getItem(AVATAR_PACK_STORAGE_KEY)).toBe("scientists");
			expect(events.at(-1)).toBe("scientists");

			const first = await saveCustomPack({
				name: "Store Pack",
				prompt: "Prompt",
				model: "grok/grok-imagine-image",
				sheetDataUrl: "data:image/jpeg;base64,ONE",
				tileSubjects: ["A", "B"],
			});
			expect(first.id).toMatch(/^pack_[a-z0-9]+_[a-z0-9]+$/);
			expect(events.at(-1)).toBe(`custom:${first.id}`);
			expect(await readCustomPackSheet(`custom:${first.id}`)).toBe("data:image/jpeg;base64,ONE");
			expect(await readCustomPackSheet(first.id)).toBe("data:image/jpeg;base64,ONE");
			expect(await readCustomPackSheet("animals")).toBeNull();
			expect((await listCustomPacks()).find((pack) => pack.id === first.id)?.name).toBe("Store Pack");

			const updated = await saveCustomPack({
				id: first.id,
				name: "Store Pack 2",
				prompt: "Prompt 2",
				model: "other/model",
				sheetDataUrl: "data:image/jpeg;base64,TWO",
				tileSubjects: ["C"],
			});
			expect(updated.id).toBe(first.id);
			expect(updated.createdAt).toBe(first.createdAt);
			expect(updated.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);
			expect(await readCustomPackSheet(`custom:${first.id}`)).toBe("data:image/jpeg;base64,TWO");
			expect((await listCustomPacks()).filter((pack) => pack.id === first.id)).toHaveLength(1);

			setActiveAvatarPackId(`custom:${first.id}`);
			await deleteCustomPack(first.id);
			expect(readActiveAvatarPackId()).toBe("model");
			expect(await readCustomPackSheet(first.id)).toBeNull();
			expect((await listCustomPacks()).some((pack) => pack.id === first.id)).toBe(false);
			expect(events.at(-1)).toBe("model");
		} finally {
			window.removeEventListener(AVATAR_PACK_CHANGE_EVENT, listener);
		}
	});
});

describe("custom avatar pack store IndexedDB failures", () => {
	it("rejects failed put/delete transactions without resurrecting old rows", async () => {
		const fake = makeFakeIndexedDb();
		vi.stubGlobal("indexedDB", fake.factory);
		try {
			const saved = await saveCustomPack({
				name: "Old",
				prompt: "Old prompt",
				model: "",
				sheetDataUrl: "data:image/jpeg;base64,OLD",
			});
			expect(await readCustomPackSheet(saved.id)).toBe("data:image/jpeg;base64,OLD");

			fake.failPut = true;
			await expect(
				saveCustomPack({
					id: saved.id,
					name: "New",
					prompt: "New prompt",
					model: "",
					sheetDataUrl: "data:image/jpeg;base64,NEW",
				}),
			).rejects.toThrow(/Quota exceeded/);
			expect(await readCustomPackSheet(saved.id)).toBe("data:image/jpeg;base64,OLD");
			expect((await listCustomPacks()).find((pack) => pack.id === saved.id)?.name).toBe("Old");

			await expect(
				saveCustomPack({
					name: "Ghost",
					prompt: "Ghost prompt",
					model: "",
					sheetDataUrl: "data:image/jpeg;base64,GHOST",
				}),
			).rejects.toThrow(/Quota exceeded/);
			expect((await listCustomPacks()).some((pack) => pack.name === "Ghost")).toBe(false);

			fake.failPut = false;
			fake.failDelete = true;
			await expect(deleteCustomPack(saved.id)).rejects.toThrow(/Delete failed/);
			expect(await readCustomPackSheet(saved.id)).toBe("data:image/jpeg;base64,OLD");
			expect((await listCustomPacks()).some((pack) => pack.id === saved.id)).toBe(true);

			fake.failDelete = false;
			await deleteCustomPack(saved.id);
			expect(await readCustomPackSheet(saved.id)).toBeNull();
			expect((await listCustomPacks()).some((pack) => pack.id === saved.id)).toBe(false);
		} finally {
			fake.failPut = false;
			fake.failDelete = false;
		}
	});

	it("uses the in-memory fallback only when IndexedDB fails to open on initialization", async () => {
		const fake = makeFakeIndexedDb({ failOpen: true });
		vi.stubGlobal("indexedDB", fake.factory);
		const saved = await saveCustomPack({
			name: "Open Failed",
			prompt: "Prompt",
			model: "",
			sheetDataUrl: "data:image/jpeg;base64,MEMORY",
		});
		expect(await readCustomPackSheet(saved.id)).toBe("data:image/jpeg;base64,MEMORY");
		expect(fake.rows.size).toBe(0);
		expect((await listCustomPacks()).some((pack) => pack.id === saved.id)).toBe(true);
	});
});

describe("magpie avatar pack generator", () => {
	it("resolves 25 unique subjects, defaults the model, and bounds tile prompts", () => {
		const subjects = resolveTileSubjects("", "Warm Foxes");
		expect(subjects).toHaveLength(25);
		expect(new Set(subjects).size).toBe(25);
		expect(subjects.every((subject) => subject.length > 0 && !/[\u0000-\u001f]/.test(subject))).toBe(true);

		const partial = resolveTileSubjects("Fox One\nFox Two", "Foxes");
		expect(partial).toHaveLength(25);
		expect(partial.slice(0, 2)).toEqual(["Fox One", "Fox Two"]);

		expect(buildTilePrompt("x".repeat(20_000), "Fox").length).toBeLessThanOrEqual(16_000);
		expect(chooseDefaultImageModel([{ id: "other/model" }, { id: "grok/grok-imagine-image" }])).toBe("grok/grok-imagine-image");
		expect(chooseDefaultImageModel([{ id: "other/model" }])).toBe("other/model");
		expect(chooseDefaultImageModel([])).toBe("");
	});

	it("generates 25 tiles with bounded concurrency, unique job ids, and releases every job", async () => {
		const releases: string[] = [];
		const jobIds: string[] = [];
		let active = 0;
		let maxActive = 0;
		const transport: ImageGenTransport = {
			async request(type, params) {
				if (type === "images.generate") {
					active += 1;
					maxActive = Math.max(maxActive, active);
					const jobId = String(params.jobId);
					jobIds.push(jobId);
					await new Promise((resolve) => setTimeout(resolve, 1));
					active -= 1;
					return { jobId, status: "done", totalBytes: TILE_BYTES.length, mimeType: "image/png" };
				}
				if (type === "images.read") return { data: TILE_B64, offset: 0, totalBytes: TILE_BYTES.length, eof: true };
				if (type === "images.release") {
					releases.push(String(params.jobId));
					return {};
				}
				throw new Error(`unexpected RPC ${type}`);
			},
		};
		const progress: number[] = [];
		const result = await generateAvatarTiles({
			transport,
			name: "Test Pack",
			prompt: "Warm",
			subjects: "",
			concurrency: 8,
			onProgress: (value) => progress.push(value.completed),
		});
		expect(result.cancelled).toBe(false);
		expect(result.tiles).toHaveLength(25);
		expect(result.tiles.every((tile) => tile.status === "done" && tile.dataUrl?.startsWith("data:image/png;base64,"))).toBe(true);
		expect(new Set(jobIds).size).toBe(25);
		expect(jobIds.every((jobId) => /^[A-Za-z0-9_-]{1,64}$/.test(jobId))).toBe(true);
		expect(maxActive).toBeLessThanOrEqual(3);
		expect(maxActive).toBeGreaterThan(1);
		expect(releases.sort()).toEqual([...jobIds].sort());
		expect(progress.at(-1)).toBe(25);
	});

	it("keeps the other 24 tiles when one tile fails and releases every job", async () => {
		const { transport, generates, releases } = makeFakeTransport({
			failPrompt: (prompt) => prompt.includes("Subject: Tile 7."),
		});
		const subjects = Array.from({ length: 25 }, (_, index) => `Tile ${index}`);
		const result = await generateAvatarTiles({ transport, name: "Partial", prompt: "Warm", subjects });
		expect(result.tiles.filter((tile) => tile.status === "done")).toHaveLength(24);
		expect(result.tiles[7]?.status).toBe("error");
		expect(result.tiles[7]?.error).toContain("Provider refused");
		expect(generates).toHaveLength(25);
		expect(releases).toHaveLength(25);
		expect(new Set(releases).size).toBe(25);
	});

	it("always releases the job in finally when reading fails", async () => {
		const { transport, releases } = makeFakeTransport({ readError: true });
		await expect(generateAvatarTile(transport, { jobId: "job_read_error", prompt: "Warm" })).rejects.toThrow("Read failed");
		expect(releases).toEqual(["job_read_error"]);
	});

	it("cancels cleanly and releases queued and in-flight jobs", async () => {
		const releases: string[] = [];
		const transport: ImageGenTransport = {
			request(type, params) {
				if (type === "images.generate") return new Promise(() => {});
				if (type === "images.release") {
					releases.push(String(params.jobId));
					return Promise.resolve({});
				}
				return Promise.reject(new Error(`unexpected RPC ${type}`));
			},
		};
		const controller = new AbortController();
		const pending = generateAvatarTiles({ transport, name: "Cats", prompt: "Warm", signal: controller.signal });
		await new Promise((resolve) => setTimeout(resolve, 5));
		controller.abort();
		const result = await pending;
		expect(result.cancelled).toBe(true);
		expect(new Set(releases).size).toBe(25);
		expect(result.jobIds.every((jobId) => releases.includes(jobId))).toBe(true);
	});

	it("composites 25 circular 128 px tiles onto a 640×640 JPEG sheet and redraws one cell", async () => {
		const { canvas, calls } = makeFakeCanvas();
		const image = { width: 512, height: 512 } as unknown as CanvasImageSource;
		const sheet = await compositeAvatarSheet(
			Array.from({ length: 25 }, (_, index) => `data:image/png;base64,${index}`),
			{ createCanvas: () => canvas, loadImage: async () => image },
		);
		expect(sheet).toMatch(/^data:image\/jpeg;base64,/);
		expect(calls.toDataURL).toEqual([["image/jpeg", 0.86]]);
		expect(calls.arcs).toHaveLength(25);
		expect(calls.draws).toHaveLength(25);

		const redraw = await redrawAvatarSheetTile("data:image/jpeg;base64,OLD", 7, "data:image/png;base64,NEW", {
			createCanvas: () => canvas,
			loadImage: async () => image,
		});
		expect(redraw).toMatch(/^data:image\/jpeg;base64,/);
		expect(calls.toDataURL.at(-1)).toEqual(["image/jpeg", 0.86]);
		expect(calls.arcs).toHaveLength(26);
		expect(calls.draws).toHaveLength(27);
	});

	it("redraws tile 7 at column 2 row 1 (x=256, y=128)", async () => {
		const { canvas, calls } = makeFakeCanvas();
		const image = { width: 512, height: 512 } as unknown as CanvasImageSource;
		await redrawAvatarSheetTile("data:image/jpeg;base64,OLD", 7, "data:image/png;base64,NEW", {
			createCanvas: () => canvas,
			loadImage: async () => image,
		});
		expect(calls.rects).toEqual([{ x: 256, y: 128, w: 128, h: 128 }]);
		const tileDraw = calls.draws.at(-1)!;
		expect(tileDraw.slice(1, 5)).toEqual([256, 128, 128, 128]);
		expect(calls.arcs.at(-1)).toEqual({ x: 320, y: 192, r: 64 });
	});

	it("redraws a single tile with a fresh job id and releases it", async () => {
		const { transport, generates, releases } = makeFakeTransport();
		const { canvas } = makeFakeCanvas();
		const exportOptions = {
			createCanvas: () => canvas,
			loadImage: async () => ({ width: 640, height: 640 }) as unknown as CanvasImageSource,
		};
		const first = await redrawAvatarTile({
			transport,
			prompt: "Warm",
			subject: "Tile 3",
			tileIndex: 3,
			sheetDataUrl: "data:image/jpeg;base64,OLD",
			export: exportOptions,
		});
		const second = await redrawAvatarTile({
			transport,
			prompt: "Warm",
			subject: "Tile 3",
			tileIndex: 3,
			attempt: 2,
			sheetDataUrl: first.sheetDataUrl,
			export: exportOptions,
		});
		expect(generates).toHaveLength(2);
		expect(second.jobId).not.toBe(first.jobId);
		expect(releases.sort()).toEqual(generates.map((entry) => entry.jobId).sort());
		expect(second.sheetDataUrl).toMatch(/^data:image\/jpeg/);
	});

	it("releases the in-flight job when a single-tile redraw is aborted", async () => {
		const releases: string[] = [];
		let jobId = "";
		const transport: ImageGenTransport = {
			request(type, params) {
				if (type === "images.generate") {
					jobId = String(params.jobId);
					return new Promise(() => {});
				}
				if (type === "images.release") {
					releases.push(String(params.jobId));
					return Promise.resolve({});
				}
				return Promise.reject(new Error(`unexpected RPC ${type}`));
			},
		};
		const controller = new AbortController();
		const pending = redrawAvatarTile({
			transport,
			prompt: "Warm",
			subject: "Tile 0",
			tileIndex: 0,
			sheetDataUrl: "data:image/jpeg;base64,OLD",
			signal: controller.signal,
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(jobId).not.toBe("");
		expect(releases).toEqual([jobId]);
	});
});

describe("AvatarPackSettingsSection", () => {
	it("lists the four built-in packs, activates one, and names no third-party game characters", () => {
		render(<AvatarPackSettingsSection />);
		for (const label of ["Model Logos", "Warm-Paper Animals", "Retro Desk-Bots", "Famous Scientists"]) {
			expect(screen.getByText(label)).toBeTruthy();
		}
		expect(screen.getByText("Official model logos per agent")).toBeTruthy();
		expect(document.body.textContent).not.toMatch(new RegExp(["gen", "shin"].join(""), "i"));

		const events: Array<{ packId: string }> = [];
		const listener = (event: Event) => events.push((event as CustomEvent<{ packId: string }>).detail);
		window.addEventListener(AVATAR_PACK_CHANGE_EVENT, listener);
		try {
			fireEvent.click(q("[data-avatar-pack-option='animals']")!);
			expect(localStorage.getItem(AVATAR_PACK_STORAGE_KEY)).toBe("animals");
			expect(events.at(-1)?.packId).toBe("animals");
			expect(q("[data-avatar-pack-option='animals']")?.getAttribute("data-avatar-pack-active")).toBe("true");
		} finally {
			window.removeEventListener(AVATAR_PACK_CHANGE_EVENT, listener);
		}
	});

	it("lists saved custom packs and activates them via custom:<id>", async () => {
		const saved = await saveCustomPack({
			name: "Saved Birds",
			prompt: "Birds",
			model: "",
			sheetDataUrl: "data:image/jpeg;base64,AAAA",
			tileSubjects: Array.from({ length: 25 }, (_, index) => `Bird ${index + 1}`),
		});
		render(<AvatarPackSettingsSection />);
		const row = await waitFor(() => {
			const element = q(`[data-avatar-pack-option='custom:${saved.id}']`);
			if (!element) throw new Error("custom pack row not rendered");
			return element;
		});
		expect(screen.getByText("Saved Birds")).toBeTruthy();
		fireEvent.click(row);
		expect(localStorage.getItem(AVATAR_PACK_STORAGE_KEY)).toBe(`custom:${saved.id}`);
		expect(q(`[data-avatar-pack-option='custom:${saved.id}']`)?.getAttribute("data-avatar-pack-active")).toBe("true");
	});

	it("shows the quiet capability note and hides generator controls without an image-gen node", () => {
		render(<AvatarPackSettingsSection nodes={[makeNodeView("node-1", [], { capabilities: ["terminal", "files", "agent"] })]} />);
		const note = q("[data-avatar-pack-no-imagegen]");
		expect(note?.textContent).toContain("Connect a node with Magpie image generation enabled to create custom avatar packs");
		expect(q("[data-avatar-pack-generate]")).toBeNull();
		expect(q("[data-avatar-pack-name]")).toBeNull();
	});

	it("shows generator controls when a node advertises image-gen and accepts the image-gen alias", () => {
		render(<AvatarPackSettingsSection nodes={[makeNodeView("node-1", [], { capabilities: ["image-gen"] })]} />);
		expect(q("[data-avatar-pack-no-imagegen]")).toBeNull();
		expect(q("[data-avatar-pack-name]")).not.toBeNull();
		expect(q("[data-avatar-pack-prompt]")).not.toBeNull();
		expect(q("[data-avatar-pack-subjects]")).not.toBeNull();
		expect(q("[data-avatar-pack-generate]")).not.toBeNull();
	});

	it("disables Redraw offline when editing a saved pack and explains why", async () => {
		const saved = await saveCustomPack({
			name: "Offline Edit Pack",
			prompt: "Prompt",
			model: "",
			sheetDataUrl: "data:image/jpeg;base64,OFFLINE",
			tileSubjects: Array.from({ length: 25 }, (_, index) => `Offline ${index}`),
		});
		render(<AvatarPackSettingsSection nodes={[makeNodeView("node-1", [], { capabilities: ["terminal", "files", "agent"] })]} />);
		await waitFor(() => expect(q(`[data-avatar-pack-menu="${saved.id}"]`)).not.toBeNull());
		const trigger = q<HTMLButtonElement>(`[data-avatar-pack-menu="${saved.id}"]`)!;
		fireEvent.pointerDown(trigger);
		fireEvent.click(trigger);
		fireEvent.click(await screen.findByRole("menuitem", { name: /Edit \/ Redraw/ }));
		await waitFor(() => expect(q("[data-avatar-pack-redraw='0']")).not.toBeNull());
		expect(q<HTMLButtonElement>("[data-avatar-pack-redraw='0']")!.disabled).toBe(true);
		const hint = q("[data-avatar-pack-redraw-hint]")?.textContent ?? "";
		expect(hint).toContain("image generation");
		expect(hint).toContain("redraw");
	});

	it("disables Retry cleanly when the image-gen node goes offline after a redraw failure", async () => {
		const saved = await saveCustomPack({
			name: "Offline Retry Pack",
			prompt: "Prompt",
			model: "",
			sheetDataUrl: "data:image/jpeg;base64,RETRY",
			tileSubjects: Array.from({ length: 25 }, (_, index) => `Retry ${index}`),
		});
		const releases: string[] = [];
		const channel = {
			request: vi.fn(async (type: string, params: Record<string, unknown>) => {
				if (type === "images.listModels") return { models: [{ id: "grok/grok-imagine-image", name: "Grok Imagine" }] };
				if (type === "images.generate") {
					return { jobId: String(params.jobId), status: "error", error: "Provider refused" };
				}
				if (type === "images.release") {
					releases.push(String(params.jobId));
					return {};
				}
				throw new Error(`unexpected RPC ${type}`);
			}),
		};
		const onlineNode = makeNodeView("node-1", [], { capabilities: ["terminal", "files", "agent", "magpie-images"] });
		const offlineNode = makeNodeView("node-1", [], { ready: false, capabilities: ["terminal", "files", "agent"] });
		const client = {
			hasCapability: (_node: string, capability: string) => capability === "magpie-images",
			channel: () => channel,
			subscribe: () => () => {},
			getSnapshot: () => ({ status: "open", nodes: [onlineNode] }),
		} as unknown as NodesClient;
		const view = render(<AvatarPackSettingsSection client={client} nodes={[onlineNode]} />);
		await waitFor(() => expect(q(`[data-avatar-pack-menu="${saved.id}"]`)).not.toBeNull());
		const trigger = q<HTMLButtonElement>(`[data-avatar-pack-menu="${saved.id}"]`)!;
		fireEvent.pointerDown(trigger);
		fireEvent.click(trigger);
		fireEvent.click(await screen.findByRole("menuitem", { name: /Edit \/ Redraw/ }));
		await waitFor(() => expect(q("[data-avatar-pack-redraw='0']")).not.toBeNull());
		expect(q<HTMLButtonElement>("[data-avatar-pack-redraw='0']")!.disabled).toBe(false);

		fireEvent.click(q("[data-avatar-pack-redraw='0']")!);
		await waitFor(() => expect(q("[data-avatar-pack-retry='0']")).not.toBeNull(), { timeout: 5_000 });
		expect(releases).toHaveLength(1);
		expect(q<HTMLButtonElement>("[data-avatar-pack-retry='0']")!.disabled).toBe(false);

		view.rerender(<AvatarPackSettingsSection client={client} nodes={[offlineNode]} />);
		await waitFor(() => expect(q("[data-avatar-pack-redraw-hint]")).not.toBeNull());
		expect(q<HTMLButtonElement>("[data-avatar-pack-retry='0']")!.disabled).toBe(true);
		expect(q<HTMLButtonElement>("[data-avatar-pack-redraw='1']")!.disabled).toBe(true);
	});

	it("cancels an in-flight redraw on pack A and never overwrites pack B when switching drafts", async () => {
		const domCanvas = installDomCanvasMock();
		installFakeImage();
		try {
			const packA = await saveCustomPack({
				name: "Pack A",
				prompt: "Prompt A",
				model: "",
				sheetDataUrl: "data:image/jpeg;base64,PACK_A",
				tileSubjects: Array.from({ length: 25 }, (_, index) => `A ${index}`),
			});
			const packB = await saveCustomPack({
				name: "Pack B",
				prompt: "Prompt B",
				model: "",
				sheetDataUrl: "data:image/jpeg;base64,PACK_B",
				tileSubjects: Array.from({ length: 25 }, (_, index) => `B ${index}`),
			});
			const generatedJobs: string[] = [];
			const releasedJobs: string[] = [];
			const pending: Array<{ jobId: string; resolve: (value: unknown) => void }> = [];
			const channel = {
				request: vi.fn(async (type: string, params: Record<string, unknown>) => {
					if (type === "images.listModels") return { models: [{ id: "grok/grok-imagine-image", name: "Grok Imagine" }] };
					if (type === "images.generate") {
						const jobId = String(params.jobId);
						generatedJobs.push(jobId);
						return await new Promise((resolve) => {
							pending.push({ jobId, resolve });
						});
					}
					if (type === "images.read") return { data: TILE_B64, offset: 0, totalBytes: TILE_BYTES.length, eof: true };
					if (type === "images.release") {
						releasedJobs.push(String(params.jobId));
						return {};
					}
					throw new Error(`unexpected RPC ${type}`);
				}),
			};
			const node = makeNodeView("node-1", [], { capabilities: ["terminal", "files", "agent", "magpie-images"] });
			const client = {
				hasCapability: (_node: string, capability: string) => capability === "magpie-images",
				channel: () => channel,
				subscribe: () => () => {},
				getSnapshot: () => ({ status: "open", nodes: [node] }),
			} as unknown as NodesClient;
			render(<AvatarPackSettingsSection client={client} nodes={[node]} />);
			await waitFor(() => expect(q(`[data-avatar-pack-menu="${packA.id}"]`)).not.toBeNull());
			const openEdit = async (packId: string) => {
				const trigger = q<HTMLButtonElement>(`[data-avatar-pack-menu="${packId}"]`);
				expect(trigger).not.toBeNull();
				fireEvent.pointerDown(trigger!);
				fireEvent.click(trigger!);
				fireEvent.click(await screen.findByRole("menuitem", { name: /Edit \/ Redraw/ }));
			};

			await openEdit(packA.id);
			await waitFor(() => expect(q<HTMLInputElement>("[data-avatar-pack-name]")?.value).toBe("Pack A"));
			fireEvent.click(q("[data-avatar-pack-redraw='0']")!);
			await waitFor(() => expect(generatedJobs).toHaveLength(1));
			const jobIdA = generatedJobs[0]!;
			await waitFor(() => expect(q("[data-avatar-pack-tile='0']")?.getAttribute("data-tile-status")).toBe("generating"));

			await openEdit(packB.id);
			await waitFor(() => {
				expect(q<HTMLInputElement>("[data-avatar-pack-name]")?.value).toBe("Pack B");
				expect(q<HTMLTextAreaElement>("[data-avatar-pack-prompt]")?.value).toBe("Prompt B");
				expect(q("[data-avatar-pack-tile='0']")?.getAttribute("data-tile-status")).toBe("done");
			});
			await waitFor(() => expect(releasedJobs).toContain(jobIdA));

			await act(async () => {
				pending[0]!.resolve({ jobId: jobIdA, status: "done", totalBytes: TILE_BYTES.length, mimeType: "image/png" });
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(q<HTMLInputElement>("[data-avatar-pack-name]")?.value).toBe("Pack B");
			const tile0 = q("[data-avatar-pack-tile='0']")!;
			expect(tile0.querySelector("img")).toBeNull();
			expect(tile0.innerHTML).toContain("PACK_B");
			expect(tile0.innerHTML).not.toContain("PACK_A");

			fireEvent.click(q("[data-avatar-pack-save]")!);
			await waitFor(() => expect(localStorage.getItem(AVATAR_PACK_STORAGE_KEY)).toBe(`custom:${packB.id}`));
			const packs = await listCustomPacks();
			expect(packs.find((pack) => pack.id === packB.id)?.name).toBe("Pack B");
			expect(packs.find((pack) => pack.id === packB.id)?.sheetDataUrl).toBe("data:image/jpeg;base64,PACK_B");
			expect(packs.find((pack) => pack.id === packA.id)?.sheetDataUrl).toBe("data:image/jpeg;base64,PACK_A");
		} finally {
			domCanvas.restore();
		}
	});

	it("clears busy state and keeps completed tiles retryable across a mid-generation node disconnect and reconnect", async () => {
		const releases: string[] = [];
		const generatedJobs: string[] = [];
		let generateCount = 0;
		let allowGeneration = false;
		const pendingResolvers: Array<(value: unknown) => void> = [];
		const channel = {
			request: vi.fn(async (type: string, params: Record<string, unknown>) => {
				if (type === "images.listModels") return { models: [{ id: "grok/grok-imagine-image", name: "Grok Imagine" }] };
				if (type === "images.generate") {
					generateCount += 1;
					const jobId = String(params.jobId);
					generatedJobs.push(jobId);
					if (generateCount <= 3 || allowGeneration) {
						return { jobId, status: "done", totalBytes: TILE_BYTES.length, mimeType: "image/png" };
					}
					return await new Promise((resolve) => {
						pendingResolvers.push(resolve);
					});
				}
				if (type === "images.read") return { data: TILE_B64, offset: 0, totalBytes: TILE_BYTES.length, eof: true };
				if (type === "images.release") {
					releases.push(String(params.jobId));
					return {};
				}
				throw new Error(`unexpected RPC ${type}`);
			}),
		};
		const onlineNode = makeNodeView("node-1", [], { capabilities: ["terminal", "files", "agent", "magpie-images"] });
		const offlineNode = makeNodeView("node-1", [], { ready: false, capabilities: ["terminal", "files", "agent"] });
		const client = {
			hasCapability: (_node: string, capability: string) => capability === "magpie-images",
			channel: () => channel,
			subscribe: () => () => {},
			getSnapshot: () => ({ status: "open", nodes: [onlineNode] }),
		} as unknown as NodesClient;
		const view = render(<AvatarPackSettingsSection client={client} nodes={[onlineNode]} />);
		await waitFor(() => expect(q("[data-avatar-pack-model-select]")?.getAttribute("data-selected-model")).toBe("grok/grok-imagine-image"));
		fireEvent.change(q("[data-avatar-pack-name]")!, { target: { value: "Disconnect Pack" } });
		fireEvent.change(q("[data-avatar-pack-prompt]")!, { target: { value: "Warm paper portrait" } });
		fireEvent.click(q("[data-avatar-pack-generate]")!);
		await waitFor(
			() => {
				expect(document.querySelectorAll("[data-avatar-pack-tile][data-tile-status='done']")).toHaveLength(3);
				expect(document.querySelectorAll("[data-avatar-pack-tile][data-tile-status='generating']").length).toBeGreaterThan(0);
				expect(pendingResolvers.length).toBeGreaterThan(0);
			},
			{ timeout: 8_000 },
		);
		expect(q("[data-avatar-pack-stop]")).not.toBeNull();
		const completedJobIds = generatedJobs.slice(0, 3);

		view.rerender(<AvatarPackSettingsSection client={client} nodes={[offlineNode]} />);
		await waitFor(() => {
			expect(q("[data-avatar-pack-stop]")).toBeNull();
			expect(document.querySelectorAll("[data-avatar-pack-tile][data-tile-status='done']")).toHaveLength(3);
			expect(document.querySelectorAll("[data-avatar-pack-tile-error]")).toHaveLength(22);
		});
		for (const index of [0, 1, 2]) {
			expect(q(`[data-avatar-pack-tile='${index}'] img`)).not.toBeNull();
		}
		expect(q("[data-avatar-pack-tile-error='3']")?.textContent).toContain("Image node disconnected");
		expect(q<HTMLButtonElement>("[data-avatar-pack-retry='3']")!.disabled).toBe(true);
		expect(releases).toEqual(expect.arrayContaining(completedJobIds));

		allowGeneration = true;
		view.rerender(<AvatarPackSettingsSection client={client} nodes={[onlineNode]} />);
		await waitFor(() => {
			expect(q<HTMLButtonElement>("[data-avatar-pack-generate]")?.disabled).toBe(false);
			expect(q<HTMLButtonElement>("[data-avatar-pack-retry='3']")?.disabled).toBe(false);
			expect(q<HTMLButtonElement>("[data-avatar-pack-redraw='0']")?.disabled).toBe(false);
		});
		const jobsBeforeRetry = generatedJobs.length;
		fireEvent.click(q("[data-avatar-pack-retry='3']")!);
		await waitFor(
			() => {
				expect(q("[data-avatar-pack-tile='3']")?.getAttribute("data-tile-status")).toBe("done");
				expect(q(`[data-avatar-pack-tile='3'] img`)).not.toBeNull();
			},
			{ timeout: 8_000 },
		);
		expect(generatedJobs).toHaveLength(jobsBeforeRetry + 1);
		expect(releases).toContain(generatedJobs.at(-1));
		expect(q("[data-avatar-pack-tile-error='3']")).toBeNull();

		const jobsBeforeRedraw = generatedJobs.length;
		fireEvent.click(q("[data-avatar-pack-redraw='0']")!);
		await waitFor(
			() => {
				expect(generatedJobs).toHaveLength(jobsBeforeRedraw + 1);
				expect(q("[data-avatar-pack-tile='0']")?.getAttribute("data-tile-status")).toBe("done");
			},
			{ timeout: 8_000 },
		);
		expect(releases).toContain(generatedJobs.at(-1));
		expect(new Set(generatedJobs).size).toBe(generatedJobs.length);
	});

	it("clears redrawing state and preserves the sheet across a mid-redraw node disconnect and reconnect", async () => {
		const domCanvas = installDomCanvasMock();
		installFakeImage();
		try {
			const saved = await saveCustomPack({
				name: "Redraw Disconnect Pack",
				prompt: "Prompt",
				model: "",
				sheetDataUrl: "data:image/jpeg;base64,OLD",
				tileSubjects: Array.from({ length: 25 }, (_, index) => `Redraw ${index}`),
			});
			const releases: string[] = [];
			const generatedJobs: string[] = [];
			let allowGeneration = false;
			const channel = {
				request: vi.fn(async (type: string, params: Record<string, unknown>) => {
					if (type === "images.listModels") return { models: [{ id: "grok/grok-imagine-image", name: "Grok Imagine" }] };
					if (type === "images.generate") {
						const jobId = String(params.jobId);
						generatedJobs.push(jobId);
						if (allowGeneration) return { jobId, status: "done", totalBytes: TILE_BYTES.length, mimeType: "image/png" };
						return await new Promise(() => {});
					}
					if (type === "images.read") return { data: TILE_B64, offset: 0, totalBytes: TILE_BYTES.length, eof: true };
					if (type === "images.release") {
						releases.push(String(params.jobId));
						return {};
					}
					throw new Error(`unexpected RPC ${type}`);
				}),
			};
			const onlineNode = makeNodeView("node-1", [], { capabilities: ["terminal", "files", "agent", "magpie-images"] });
			const offlineNode = makeNodeView("node-1", [], { ready: false, capabilities: ["terminal", "files", "agent"] });
			const client = {
				hasCapability: (_node: string, capability: string) => capability === "magpie-images",
				channel: () => channel,
				subscribe: () => () => {},
				getSnapshot: () => ({ status: "open", nodes: [onlineNode] }),
			} as unknown as NodesClient;
			const view = render(<AvatarPackSettingsSection client={client} nodes={[onlineNode]} />);
			await waitFor(() => expect(q(`[data-avatar-pack-menu="${saved.id}"]`)).not.toBeNull());
			const trigger = q<HTMLButtonElement>(`[data-avatar-pack-menu="${saved.id}"]`)!;
			fireEvent.pointerDown(trigger);
			fireEvent.click(trigger);
			fireEvent.click(await screen.findByRole("menuitem", { name: /Edit \/ Redraw/ }));
			await waitFor(() => expect(q("[data-avatar-pack-redraw='0']")).not.toBeNull());
			fireEvent.click(q("[data-avatar-pack-redraw='0']")!);
			await waitFor(() => {
				expect(generatedJobs).toHaveLength(1);
				expect(q("[data-avatar-pack-tile='0']")?.getAttribute("data-tile-status")).toBe("generating");
			});
			const abortedJobId = generatedJobs[0]!;

			view.rerender(<AvatarPackSettingsSection client={client} nodes={[offlineNode]} />);
			await waitFor(() => {
				expect(q("[data-avatar-pack-tile='0']")?.getAttribute("data-tile-status")).toBe("error");
				expect(q("[data-avatar-pack-tile-error='0']")?.textContent).toContain("Image node disconnected");
				expect(document.querySelectorAll("[data-avatar-pack-tile][data-tile-status='done']")).toHaveLength(24);
			});
			expect(releases).toContain(abortedJobId);
			expect(q<HTMLButtonElement>("[data-avatar-pack-retry='0']")!.disabled).toBe(true);
			expect(q<HTMLButtonElement>("[data-avatar-pack-redraw='1']")!.disabled).toBe(true);

			allowGeneration = true;
			view.rerender(<AvatarPackSettingsSection client={client} nodes={[onlineNode]} />);
			await waitFor(() => {
				expect(q<HTMLButtonElement>("[data-avatar-pack-retry='0']")?.disabled).toBe(false);
				expect(q<HTMLButtonElement>("[data-avatar-pack-redraw='1']")?.disabled).toBe(false);
			});
			fireEvent.click(q("[data-avatar-pack-retry='0']")!);
			await waitFor(
				() => {
					expect(q("[data-avatar-pack-tile='0']")?.getAttribute("data-tile-status")).toBe("done");
					expect(q("[data-avatar-pack-tile='0'] img")).not.toBeNull();
					expect(generatedJobs).toHaveLength(2);
				},
				{ timeout: 8_000 },
			);
			expect(releases).toContain(generatedJobs[1]);
			fireEvent.click(q("[data-avatar-pack-save]")!);
			await waitFor(async () => {
				const packs = await listCustomPacks();
				expect(packs.find((pack) => pack.id === saved.id)?.sheetDataUrl).not.toBe("data:image/jpeg;base64,OLD");
			});
		} finally {
			domCanvas.restore();
		}
	});

	it("loads models, generates 25 tiles, saves, redraws one tile, updates the saved sheet, and deletes", async () => {
		const domCanvas = installDomCanvasMock();
		installFakeImage();
		try {
			const requests: Array<{ type: string; params: Record<string, unknown> }> = [];
			const generatedJobs: string[] = [];
			const releasedJobs: string[] = [];
			const channel = {
				request: vi.fn(async (type: string, params: Record<string, unknown>) => {
					requests.push({ type, params });
					if (type === "images.listModels") {
						return { models: [{ id: "other/model" }, { id: "grok/grok-imagine-image", name: "Grok Imagine" }] };
					}
					if (type === "images.generate") {
						const jobId = String(params.jobId);
						generatedJobs.push(jobId);
						return { jobId, status: "done", totalBytes: TILE_BYTES.length, mimeType: "image/png" };
					}
					if (type === "images.read") {
						return { data: TILE_B64, offset: 0, totalBytes: TILE_BYTES.length, eof: true };
					}
					if (type === "images.release") {
						releasedJobs.push(String(params.jobId));
						return {};
					}
					throw new Error(`unexpected RPC ${type}`);
				}),
			};
			const node = makeNodeView("node-1", [], { capabilities: ["terminal", "files", "agent", "magpie-images"] });
			const client = {
				hasCapability: (_node: string, capability: string) => capability === "magpie-images",
				channel: () => channel,
				subscribe: () => () => {},
				getSnapshot: () => ({ status: "open", nodes: [node] }),
			} as unknown as NodesClient;

			render(<AvatarPackSettingsSection client={client} nodes={[node]} />);

			await waitFor(() => {
				expect(requests.some((entry) => entry.type === "images.listModels")).toBe(true);
				expect(q("[data-avatar-pack-model-select]")?.getAttribute("data-selected-model")).toBe("grok/grok-imagine-image");
			});

			fireEvent.change(q("[data-avatar-pack-name]")!, { target: { value: "UI Test Pack" } });
			fireEvent.change(q("[data-avatar-pack-prompt]")!, { target: { value: "Warm paper portrait" } });
			fireEvent.click(q("[data-avatar-pack-generate]")!);

			await waitFor(
				() => {
					expect(document.querySelectorAll("[data-avatar-pack-tile]")).toHaveLength(25);
					const save = q<HTMLButtonElement>("[data-avatar-pack-save]");
					expect(save).not.toBeNull();
					expect(save?.disabled).toBe(false);
				},
				{ timeout: 8_000 },
			);
			expect(generatedJobs).toHaveLength(25);
			expect(new Set(generatedJobs).size).toBe(25);
			expect(releasedJobs.sort()).toEqual([...generatedJobs].sort());
			expect(domCanvas.calls.toDataURL.at(-1)).toEqual(["image/jpeg", 0.86]);

			fireEvent.click(q("[data-avatar-pack-save]")!);
			await waitFor(() => {
				expect(localStorage.getItem(AVATAR_PACK_STORAGE_KEY)).toMatch(/^custom:pack_/);
			});
			const savedPacks = await listCustomPacks();
			const saved = savedPacks.find((pack) => pack.name === "UI Test Pack");
			expect(saved).toBeDefined();
			expect(saved?.tileSubjects).toHaveLength(25);
			expect(saved?.model).toBe("grok/grok-imagine-image");
			const firstSheet = saved?.sheetDataUrl ?? "";
			expect(firstSheet).toMatch(/^data:image\/jpeg;base64,SHEET/);

			const jobsBeforeRedraw = generatedJobs.length;
			fireEvent.click(q("[data-avatar-pack-redraw='0']")!);
			await waitFor(
				() => {
					expect(generatedJobs).toHaveLength(jobsBeforeRedraw + 1);
					expect(q("[data-avatar-pack-tile='0']")?.getAttribute("data-tile-status")).toBe("done");
				},
				{ timeout: 8_000 },
			);
			expect(new Set(generatedJobs).size).toBe(26);
			expect(releasedJobs).toHaveLength(26);
			expect(releasedJobs).toContain(generatedJobs.at(-1));

			fireEvent.click(q("[data-avatar-pack-save]")!);
			await waitFor(async () => {
				const packs = await listCustomPacks();
				const updated = packs.find((pack) => pack.id === saved?.id);
				expect(updated?.sheetDataUrl).not.toBe(firstSheet);
			});
			expect((await listCustomPacks()).filter((pack) => pack.name === "UI Test Pack")).toHaveLength(1);

			const menuTrigger = q<HTMLButtonElement>("[data-avatar-pack-menu]");
			expect(menuTrigger).not.toBeNull();
			fireEvent.pointerDown(menuTrigger!);
			fireEvent.click(menuTrigger!);
			const deleteItem = await screen.findByRole("menuitem", { name: /Delete/ });
			fireEvent.click(deleteItem);
			const dialog = await screen.findByRole("dialog");
			fireEvent.click(screen.getByRole("button", { name: "Delete pack" }));
			await waitFor(() => {
				expect(screen.queryByRole("dialog")).toBeNull();
				expect(q(`[data-avatar-pack-option='custom:${saved?.id}']`)).toBeNull();
			});
			expect((await listCustomPacks()).some((pack) => pack.id === saved?.id)).toBe(false);
			expect(localStorage.getItem(AVATAR_PACK_STORAGE_KEY)).toBe("model");
			expect(dialog).toBeTruthy();
		} finally {
			domCanvas.restore();
		}
	});
});
