import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	ipcHandle: vi.fn(),
	ipcOn: vi.fn(),
	showOpenDialog: vi.fn(async (): Promise<OpenDialogReturnValue> => ({ canceled: true, filePaths: [] })),
	ipcInvoke: vi.fn(),
	ipcRendererOn: vi.fn(),
	ipcRemoveListener: vi.fn(),
	ipcSend: vi.fn(),
	executeJs: vi.fn(),
}));

vi.mock("electron", () => ({
	dialog: { showOpenDialog: mocks.showOpenDialog },
	ipcMain: { handle: mocks.ipcHandle, on: mocks.ipcOn },
	shell: { openExternal: vi.fn(async () => {}) },
	ipcRenderer: {
		invoke: mocks.ipcInvoke,
		on: mocks.ipcRendererOn,
		removeListener: mocks.ipcRemoveListener,
		send: mocks.ipcSend,
	},
	webFrame: { executeJavaScript: mocks.executeJs },
}));

import { type OpenDialogAdapter, resolveSafeDefaultDirectory } from "../../src/main/ipc";
import {
	IPC_CHANNELS,
	type PickDirectoryOptions,
	type PickDirectoryResult,
	sanitizeDialogLabel,
	sanitizePickDirectoryOptions,
} from "../../src/shared/ipc";
import { createDesktopHarness, createTempDirTracker, waitUntil } from "./support";

const { makeTempDir, cleanupTempDirs } = createTempDirTracker();

function makeController(opts: { mainWindow?: BrowserWindow | null; dialog?: OpenDialogAdapter; homeDir?: () => string }) {
	return createDesktopHarness({
		userDataDir: makeTempDir("pika-pick-store-"),
		mainWindow: opts.mainWindow,
		controllerOptions: {
			...(opts.dialog ? { dialog: opts.dialog } : {}),
			...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
		},
	}).stateCtrl;
}

afterEach(() => {
	cleanupTempDirs();
	for (const fn of Object.values(mocks)) fn.mockReset();
	mocks.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
});

describe("PickDirectory sanitization & path validation", () => {
	it("defines exact IPC channel contract", () => {
		expect(IPC_CHANNELS.pickDirectory).toBe("pika:dialog:pickDirectory");
	});

	it.each([
		["  Select Repository  ", "Select Repository"],
		["Choose\x00\nFolder\x1f", "ChooseFolder"],
		["a".repeat(150), "a".repeat(120)],
		["   ", undefined],
		["\x00\t\n", undefined],
		[42, undefined],
		[null, undefined],
	])("sanitizeDialogLabel(%j) -> %j", (input, expected) => {
		expect(sanitizeDialogLabel(input)).toBe(expected);
	});

	it.each([
		[
			{ defaultPath: "  ~/Code  ", title: "  Pick Folder  ", buttonLabel: "  Use  ", properties: ["openFile", "multiSelections"], filters: [{ name: "All", extensions: ["*"] }] },
			{ defaultPath: "~/Code", title: "Pick Folder", buttonLabel: "Use" },
		],
		[{ defaultPath: "/bad\0path", title: "   ", buttonLabel: 123 }, {}],
		[null, {}],
		["not-an-object", {}],
	])("sanitizePickDirectoryOptions(%j) -> %j", (input, expected) => {
		expect(sanitizePickDirectoryOptions(input)).toEqual(expected);
	});

	it("expands ~ and ~/ against homeDir, falls back to existing parent, and omits missing paths without crashing", async () => {
		const fakeHome = makeTempDir("pika-home-");
		const codeDir = join(fakeHome, "Code");
		const filePath = join(codeDir, "README.md");
		mkdirSync(codeDir, { recursive: true });
		writeFileSync(filePath, "hello");

		const cases: Array<[unknown, string | undefined]> = [
			["~", fakeHome],
			["~/", fakeHome],
			["~/Code", codeDir],
			["  ~/Code/  ", codeDir],
			["~/Code/new-repo", codeDir],
			["~/not-created-yet", fakeHome],
			[filePath, codeDir],
			["~//missing-nested/sub", undefined],
			["~/Code/missing-a/missing-b", undefined],
			["/definitely-nonexistent-pika-dir-99999", undefined],
			["/definitely-nonexistent-pika-dir-99999/nested", undefined],
			[".", undefined],
			["..", undefined],
			["my-repo", undefined],
			["src/main", undefined],
			["~otheruser", undefined],
			["~otheruser/projects", undefined],
			["\\\\server\\share", undefined],
			["//server/share", undefined],
			["", undefined],
			["   ", undefined],
			[`${codeDir}\0evil`, undefined],
			[undefined, undefined],
			[123, undefined],
		];
		for (const [raw, expected] of cases) expect(await resolveSafeDefaultDirectory(raw, fakeHome)).toBe(expected);
	});
});

describe("DesktopStateController pickDirectory IPC handler", () => {
	it("registers pika:dialog:pickDirectory and returns selected directory or canceled shape", async () => {
		const fakeHome = makeTempDir("pika-ipc-home-");
		const projectDir = join(fakeHome, "projects");
		mkdirSync(projectDir, { recursive: true });

		const showOpenDialog = vi.fn(async (..._args: unknown[]): Promise<OpenDialogReturnValue> => ({
			canceled: false,
			filePaths: [projectDir, "/ignored/second/path"],
		}));
		const fakeWindow = { isDestroyed: () => false } as unknown as BrowserWindow;
		makeController({ mainWindow: fakeWindow, dialog: { showOpenDialog } as OpenDialogAdapter, homeDir: () => fakeHome }).registerIpcHandlers();

		const handlers = new Map(mocks.ipcHandle.mock.calls.map(([ch, fn]) => [ch as string, fn as (...a: unknown[]) => unknown]));
		expect(handlers.has(IPC_CHANNELS.pickDirectory)).toBe(true);
		const handler = handlers.get(IPC_CHANNELS.pickDirectory)!;

		expect(
			await handler({}, { defaultPath: "~/projects", title: "  Choose Project Folder  ", buttonLabel: "  Select  ", properties: ["openFile", "multiSelections"] }),
		).toEqual({ canceled: false, path: projectDir });
		expect(showOpenDialog).toHaveBeenCalledTimes(1);
		expect(showOpenDialog).toHaveBeenCalledWith(fakeWindow, {
			properties: ["openDirectory", "createDirectory"],
			defaultPath: projectDir,
			title: "Choose Project Folder",
			buttonLabel: "Select",
		} satisfies OpenDialogOptions);

		for (const [reply, arg] of [
			[{ canceled: true, filePaths: [projectDir] }, {}],
			[{ canceled: false, filePaths: [] }, undefined],
		] as Array<[OpenDialogReturnValue, unknown]>) {
			showOpenDialog.mockResolvedValueOnce(reply);
			const res = (await handler({}, arg)) as PickDirectoryResult;
			expect(res).toEqual({ canceled: true });
			expect("path" in res).toBe(false);
		}
	});

	it("calls showOpenDialog(opts) without window when mainWindow is null or destroyed, and handles non-existent defaultPath", async () => {
		const fakeHome = makeTempDir("pika-ipc-nowin-");
		const showOpenDialog = vi.fn(async (..._args: unknown[]): Promise<OpenDialogReturnValue> => ({ canceled: true, filePaths: [] }));

		const ctrlNoWin = makeController({ mainWindow: null, dialog: { showOpenDialog } as OpenDialogAdapter, homeDir: () => fakeHome });
		expect(await ctrlNoWin.pickDirectory({ defaultPath: "/definitely-missing-root-xyz/nested", title: "x".repeat(200), buttonLabel: "   " })).toEqual({ canceled: true });
		expect(showOpenDialog).toHaveBeenCalledWith({ properties: ["openDirectory", "createDirectory"], title: "x".repeat(120) } satisfies OpenDialogOptions);

		showOpenDialog.mockClear();
		const ctrlDestroyed = makeController({
			mainWindow: { isDestroyed: () => true } as unknown as BrowserWindow,
			dialog: { showOpenDialog } as OpenDialogAdapter,
			homeDir: () => fakeHome,
		});
		await ctrlDestroyed.pickDirectory({ defaultPath: "~/does-not-exist-leaf" });
		expect(showOpenDialog).toHaveBeenCalledTimes(1);
		expect(showOpenDialog).toHaveBeenCalledWith({ properties: ["openDirectory", "createDirectory"], defaultPath: fakeHome } satisfies OpenDialogOptions);
	});

	it("prevents concurrent overlapping dialogs via single-flight guard and resets cleanly after settle or error", async () => {
		const fakeHome = makeTempDir("pika-ipc-inflight-");
		let resolveFirst!: (val: OpenDialogReturnValue) => void;
		const firstPending = new Promise<OpenDialogReturnValue>((r) => (resolveFirst = r));
		const showOpenDialog = vi.fn(async (..._args: unknown[]): Promise<OpenDialogReturnValue> => firstPending);
		const controller = makeController({ mainWindow: null, dialog: { showOpenDialog } as OpenDialogAdapter, homeDir: () => fakeHome });

		const p1 = controller.pickDirectory({ defaultPath: "~" });
		expect(await controller.pickDirectory({ defaultPath: "~" })).toEqual({ canceled: true });
		await waitUntil(() => showOpenDialog.mock.calls.length === 1);
		expect(showOpenDialog).toHaveBeenCalledTimes(1);

		resolveFirst({ canceled: false, filePaths: [fakeHome] });
		expect(await p1).toEqual({ canceled: false, path: fakeHome });

		showOpenDialog.mockRejectedValueOnce(new Error("dialog failed"));
		await expect(controller.pickDirectory({ defaultPath: "~" })).rejects.toThrow("dialog failed");

		showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [fakeHome] });
		expect(await controller.pickDirectory({ defaultPath: "~" })).toEqual({ canceled: false, path: fakeHome });
		expect(showOpenDialog).toHaveBeenCalledTimes(3);
	});
});

describe("Preload bridge exposure & sanitization", () => {
	interface FakeWindow {
		location: { protocol: string; hostname: string; origin: string };
		electronAPI?: {
			pickDirectory: (options?: PickDirectoryOptions & Record<string, unknown>) => Promise<PickDirectoryResult>;
			getConfig: () => Promise<unknown>;
			onConfigChange: (fn: (cfg: unknown) => void) => () => void;
			setBadgeCount: (count: unknown) => void;
			notify: (payload: unknown) => void;
			closeNotification: (id: unknown) => void;
			onNavigate: (fn: (target: string) => void) => () => void;
			createWebSocket: (url: string) => {
				readyState: number;
				onopen: (() => void) | null;
				onmessage: ((ev: { data: string }) => void) | null;
				onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null;
				send: (data: string) => void;
				close: (code?: number, reason?: string) => void;
			};
		};
		addEventListener: (type: string, fn: (ev: unknown) => void, options?: unknown) => void;
		removeEventListener: (type: string, fn: (ev: unknown) => void, options?: unknown) => void;
		postMessage: (data: unknown, targetOrigin: string, transfer?: MessagePort[]) => void;
	}

	async function withFakeWindow(location: { protocol: string; hostname: string; origin: string }, fn: (win: FakeWindow) => Promise<void>) {
		const listeners = new Map<string, Set<(ev: unknown) => void>>();
		const fakeWindow: FakeWindow = {
			location,
			addEventListener(type, listener) {
				const set = listeners.get(type) ?? new Set();
				set.add(listener);
				listeners.set(type, set);
			},
			removeEventListener: (type, listener) => void listeners.get(type)?.delete(listener),
			postMessage(data, _origin, transfer) {
				const event = { source: fakeWindow, data, ports: transfer ?? [], stopImmediatePropagation() {} };
				for (const listener of [...(listeners.get("message") ?? [])]) listener(event);
			},
		};
		const g = globalThis as Record<string, unknown>;
		const prevWindow = g.window;
		g.window = fakeWindow;
		try {
			vi.resetModules();
			await import("../../src/preload/index");
			await new Promise((r) => setTimeout(r, 10));
			await fn(fakeWindow);
		} finally {
			for (const listener of [...(listeners.get("pagehide") ?? [])]) listener({});
			if (prevWindow === undefined) delete g.window;
			else g.window = prevWindow;
		}
	}

	it("exposes window.electronAPI.pickDirectory on app://pika and forwards only sanitized options over IPC", async () => {
		mocks.executeJs.mockImplementation(async (script: string) => new Function("window", `return ${script}`)((globalThis as Record<string, unknown>).window));
		mocks.ipcInvoke.mockResolvedValueOnce({ canceled: false, path: "/Users/alice/Code/pika" }).mockResolvedValueOnce({ canceled: true });

		await withFakeWindow({ protocol: "app:", hostname: "pika", origin: "app://pika" }, async (win) => {
			expect(win.electronAPI).toBeDefined();
			expect(Object.isFrozen(win.electronAPI)).toBe(true);
			expect(typeof win.electronAPI?.pickDirectory).toBe("function");

			expect(
				await win.electronAPI!.pickDirectory({
					defaultPath: "  ~/Code  ",
					title: "  Choose Repo  ",
					buttonLabel: "b".repeat(150),
					properties: ["openFile", "multiSelections"],
					filters: [{ name: "All", extensions: ["*"] }],
				}),
			).toEqual({ canceled: false, path: "/Users/alice/Code/pika" });
			expect(mocks.ipcInvoke).toHaveBeenNthCalledWith(1, IPC_CHANNELS.pickDirectory, {
				defaultPath: "~/Code",
				title: "Choose Repo",
				buttonLabel: "b".repeat(120),
			});

			expect(await win.electronAPI!.pickDirectory({ defaultPath: "bad\0path", title: "   ", buttonLabel: "\x00\n" })).toEqual({ canceled: true });
			expect(mocks.ipcInvoke).toHaveBeenNthCalledWith(2, IPC_CHANNELS.pickDirectory, {});
		});
	});

	it("forwards typed notification values and a single navigation through both preload worlds without coercion", async () => {
		mocks.executeJs.mockImplementation(async (script: string) => new Function("window", `return ${script}`)((globalThis as Record<string, unknown>).window));
		mocks.ipcInvoke.mockResolvedValue({ paired: true });
		await withFakeWindow({ protocol: "app:", hostname: "pika", origin: "app://pika" }, async (win) => {
			const api = win.electronAPI!;
			const payload = { id: "n1", title: "Needs you", body: "Review this", target: "/workspace?attention=review%3A1" };
			const onNavigate = vi.fn();
			api.onNavigate(onNavigate);
			mocks.ipcSend.mockClear();
			api.setBadgeCount("4");
			api.notify({ ...payload, title: 123 });
			api.closeNotification(2);
			api.setBadgeCount(4);
			api.notify({ ...payload, extra: true });
			api.closeNotification(payload.id);
			const navigate = mocks.ipcRendererOn.mock.calls.find(([channel]) => channel === IPC_CHANNELS.navigate)![1];
			navigate({}, payload.target);
			await api.getConfig(); // Round-trip the same MessagePort after the queued sends.
			expect(mocks.ipcSend.mock.calls).toEqual([
				[IPC_CHANNELS.setBadgeCount, 4],
				[IPC_CHANNELS.notify, payload],
				[IPC_CHANNELS.closeNotification, payload.id],
			]);
			expect(onNavigate).toHaveBeenCalledExactlyOnceWith(payload.target);
		});
	});

	it("does not expose window.electronAPI on untrusted origins", async () => {
		await withFakeWindow({ protocol: "https:", hostname: "evil.example", origin: "https://evil.example" }, async (win) => {
			expect(win.electronAPI).toBeUndefined();
			expect(mocks.executeJs).not.toHaveBeenCalled();
		});
	});

	it("transfers direct wsPort to main world with pre-port queueing, wsAck credits, and buffers startup configChanged events until subscribed", async () => {
		const ipcListeners = new Map<string, Set<(ev: unknown, payload?: unknown) => void>>();
		mocks.ipcRendererOn.mockImplementation((ch: string, fn: (ev: unknown, payload?: unknown) => void) => {
			const set = ipcListeners.get(ch) ?? new Set();
			set.add(fn);
			ipcListeners.set(ch, set);
		});
		mocks.ipcRemoveListener.mockImplementation((ch: string, fn: (ev: unknown, payload?: unknown) => void) => {
			ipcListeners.get(ch)?.delete(fn);
		});
		mocks.executeJs.mockImplementation(async (script: string) => new Function("window", `return ${script}`)((globalThis as Record<string, unknown>).window));
		mocks.ipcInvoke.mockResolvedValue({ origin: "http://127.0.0.1:4123", basePath: "/", paired: false });

		await withFakeWindow({ protocol: "app:", hostname: "pika", origin: "app://pika" }, async (win) => {
			expect(mocks.ipcSend).toHaveBeenCalledWith(IPC_CHANNELS.wsConnectPort);

			// 1. Pre-subscribe configChanged arriving after getConfig() is buffered and delivered to all subscribers.
			const initialCfg = await win.electronAPI!.getConfig();
			expect(initialCfg).toMatchObject({ paired: false });
			for (const fn of [...(ipcListeners.get(IPC_CHANNELS.configChanged) ?? [])]) {
				fn({}, { origin: "http://127.0.0.1:4123", basePath: "/", paired: true });
			}
			await new Promise((r) => setTimeout(r, 10));
			const seenA: unknown[] = [];
			const seenB: unknown[] = [];
			win.electronAPI!.onConfigChange((cfg) => seenA.push(cfg));
			win.electronAPI!.onConfigChange((cfg) => seenB.push(cfg));
			await waitUntil(() => seenA.length === 1 && seenB.length === 1);
			expect(seenA[0]).toMatchObject({ paired: true });
			expect(seenB[0]).toMatchObject({ paired: true });

			// 2. Direct wsPort transfer: messages queued before port arrival flush in order, and incoming bytes trigger wsAck.
			const ws = win.electronAPI!.createWebSocket("ws://127.0.0.1:4123/api/v1/node/connect?v=2");
			ws.send("queued-outbound");

			const { port1: mainSidePort, port2: rendererSidePort } = new MessageChannel();
			const receivedOnMain: Array<Record<string, unknown>> = [];
			mainSidePort.onmessage = (ev: MessageEvent) => receivedOnMain.push(ev.data as Record<string, unknown>);
			mainSidePort.start();
			try {
				for (const fn of [...(ipcListeners.get(IPC_CHANNELS.wsPort) ?? [])]) {
					fn({ ports: [rendererSidePort] });
				}
				await waitUntil(() => receivedOnMain.length >= 2);
				expect(receivedOnMain[0]).toMatchObject({ type: "wsOpen", url: "ws://127.0.0.1:4123/api/v1/node/connect?v=2" });
				expect(receivedOnMain[1]).toMatchObject({ type: "wsSend", data: "queued-outbound" });
				const wsId = String(receivedOnMain[0]!.id);

				let gotData = "";
				ws.onmessage = (ev) => {
					gotData = ev.data;
				};
				mainSidePort.postMessage({ id: wsId, kind: "open" });
				mainSidePort.postMessage({ id: wsId, kind: "message", data: "hello-direct", bytes: 12 });
				await waitUntil(() => gotData === "hello-direct" && receivedOnMain.some((m) => m.type === "wsAck"));
				expect(receivedOnMain.find((m) => m.type === "wsAck")).toEqual({ type: "wsAck", id: wsId, bytes: 12 });
			} finally {
				mainSidePort.close();
			}
		});
	});
});
