import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

const { ipcHandleMock, ipcOnMock, showOpenDialogDefaultMock, ipcRendererInvokeMock, ipcRendererOnMock, ipcRendererRemoveListenerMock, ipcRendererSendMock, executeJavaScriptMock } =
	vi.hoisted(() => ({
		ipcHandleMock: vi.fn(),
		ipcOnMock: vi.fn(),
		showOpenDialogDefaultMock: vi.fn(async (): Promise<OpenDialogReturnValue> => ({
			canceled: true,
			filePaths: [],
		})),
		ipcRendererInvokeMock: vi.fn(),
		ipcRendererOnMock: vi.fn(),
		ipcRendererRemoveListenerMock: vi.fn(),
		ipcRendererSendMock: vi.fn(),
		executeJavaScriptMock: vi.fn(),
	}));

vi.mock("electron", () => ({
	dialog: { showOpenDialog: showOpenDialogDefaultMock },
	ipcMain: { handle: ipcHandleMock, on: ipcOnMock },
	shell: { openExternal: vi.fn(async () => {}) },
	ipcRenderer: {
		invoke: ipcRendererInvokeMock,
		on: ipcRendererOnMock,
		removeListener: ipcRendererRemoveListenerMock,
		send: ipcRendererSendMock,
	},
	webFrame: {
		executeJavaScript: executeJavaScriptMock,
	},
}));

import { PkcePairingController } from "../../src/main/auth";
import { DesktopStateController, resolveSafeDefaultDirectory, type OpenDialogAdapter } from "../../src/main/ipc";
import type { MacOsIntegration } from "../../src/main/macos";
import { WebSocketBridge } from "../../src/main/network";
import { TokenStore } from "../../src/main/tokenStore";
import {
	IPC_CHANNELS,
	sanitizeDialogLabel,
	sanitizePickDirectoryOptions,
	type PickDirectoryOptions,
	type PickDirectoryResult,
} from "../../src/shared/ipc";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeController(opts: {
	mainWindow?: BrowserWindow | null;
	dialog?: OpenDialogAdapter;
	homeDir?: () => string;
}) {
	const storeDir = makeTempDir("pika-pick-store-");
	const store = new TokenStore(storeDir, {
		isEncryptionAvailable: () => false,
		getSelectedStorageBackend: () => "basic_text",
		encryptString: (t) => Buffer.from(t),
		decryptString: (b) => b.toString("utf8"),
	});
	store.load();
	const pairing = new PkcePairingController();
	const wsBridge = new WebSocketBridge(store, vi.fn());
	const macos = {
		setBadgeCount: vi.fn(),
		notify: vi.fn(),
		closeNotification: vi.fn(),
	} as unknown as MacOsIntegration;

	return new DesktopStateController(
		store,
		pairing,
		wsBridge,
		macos,
		() => opts.mainWindow ?? null,
		undefined,
		{
			...(opts.dialog ? { dialog: opts.dialog } : {}),
			...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
		},
	);
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
	ipcHandleMock.mockReset();
	ipcOnMock.mockReset();
	showOpenDialogDefaultMock.mockReset();
	showOpenDialogDefaultMock.mockResolvedValue({ canceled: true, filePaths: [] });
	ipcRendererInvokeMock.mockReset();
	ipcRendererOnMock.mockReset();
	ipcRendererRemoveListenerMock.mockReset();
	ipcRendererSendMock.mockReset();
	executeJavaScriptMock.mockReset();
});

describe("PickDirectory sanitization & path validation", () => {
	it("defines exact IPC channel contract", () => {
		expect(IPC_CHANNELS.pickDirectory).toBe("pika:dialog:pickDirectory");
	});

	it("sanitizes title and buttonLabel by trimming, stripping control chars, capping at 120 chars, and omitting empty values", () => {
		expect(sanitizeDialogLabel("  Select Repository  ")).toBe("Select Repository");
		expect(sanitizeDialogLabel("Choose\x00\nFolder\x1f")).toBe("ChooseFolder");
		expect(sanitizeDialogLabel("a".repeat(150))).toBe("a".repeat(120));
		expect(sanitizeDialogLabel("   ")).toBeUndefined();
		expect(sanitizeDialogLabel("\x00\t\n")).toBeUndefined();
		expect(sanitizeDialogLabel(42)).toBeUndefined();
		expect(sanitizeDialogLabel(null)).toBeUndefined();

		expect(
			sanitizePickDirectoryOptions({
				defaultPath: "  ~/Code  ",
				title: "  Pick Folder  ",
				buttonLabel: "  Use  ",
				properties: ["openFile", "multiSelections"],
				filters: [{ name: "All", extensions: ["*"] }],
			}),
		).toEqual({
			defaultPath: "~/Code",
			title: "Pick Folder",
			buttonLabel: "Use",
		});

		expect(
			sanitizePickDirectoryOptions({
				defaultPath: "/bad\0path",
				title: "   ",
				buttonLabel: 123,
			}),
		).toEqual({});
		expect(sanitizePickDirectoryOptions(null)).toEqual({});
		expect(sanitizePickDirectoryOptions("not-an-object")).toEqual({});
	});

	it("expands ~ and ~/ against homeDir, falls back to existing parent, and omits missing paths without crashing", () => {
		const fakeHome = makeTempDir("pika-home-");
		const codeDir = join(fakeHome, "Code");
		const filePath = join(codeDir, "README.md");
		mkdirSync(codeDir, { recursive: true });
		writeFileSync(filePath, "hello");

		// Exact ~ and ~/ expansion
		expect(resolveSafeDefaultDirectory("~", fakeHome)).toBe(fakeHome);
		expect(resolveSafeDefaultDirectory("~/", fakeHome)).toBe(fakeHome);
		expect(resolveSafeDefaultDirectory("~/Code", fakeHome)).toBe(codeDir);
		expect(resolveSafeDefaultDirectory("  ~/Code/  ", fakeHome)).toBe(codeDir);

		// Existing parent directory fallback (non-existent leaf or existing file)
		expect(resolveSafeDefaultDirectory("~/Code/new-repo", fakeHome)).toBe(codeDir);
		expect(resolveSafeDefaultDirectory("~/not-created-yet", fakeHome)).toBe(fakeHome);
		expect(resolveSafeDefaultDirectory(filePath, fakeHome)).toBe(codeDir);

		// ~//etc joins under homeDir rather than resetting to root /etc
		expect(resolveSafeDefaultDirectory("~//missing-nested/sub", fakeHome)).toBeUndefined();

		// Deep non-existent paths and bogus top-level paths omit defaultPath cleanly
		expect(resolveSafeDefaultDirectory("~/Code/missing-a/missing-b", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("/definitely-nonexistent-pika-dir-99999", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("/definitely-nonexistent-pika-dir-99999/nested", fakeHome)).toBeUndefined();

		// Relative paths, ~otheruser, and UNC paths must be rejected (never resolve against process.cwd())
		expect(resolveSafeDefaultDirectory(".", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("..", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("my-repo", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("src/main", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("~otheruser", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("~otheruser/projects", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("\\\\server\\share", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("//server/share", fakeHome)).toBeUndefined();

		// Invalid types / empty / NUL bytes
		expect(resolveSafeDefaultDirectory("", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory("   ", fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory(`${codeDir}\0evil`, fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory(undefined, fakeHome)).toBeUndefined();
		expect(resolveSafeDefaultDirectory(123, fakeHome)).toBeUndefined();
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

		const controller = makeController({
			mainWindow: fakeWindow,
			dialog: { showOpenDialog } as OpenDialogAdapter,
			homeDir: () => fakeHome,
		});
		controller.registerIpcHandlers();

		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		for (const [channel, fn] of ipcHandleMock.mock.calls) {
			handlers.set(channel as string, fn as (...args: unknown[]) => unknown);
		}
		expect(handlers.has(IPC_CHANNELS.pickDirectory)).toBe(true);

		const handler = handlers.get(IPC_CHANNELS.pickDirectory)!;

		// 1. Selected directory attached to main window with sanitized options & hardcoded properties
		const selected = (await handler({}, {
			defaultPath: "~/projects",
			title: "  Choose Project Folder  ",
			buttonLabel: "  Select  ",
			properties: ["openFile", "multiSelections"],
		})) as PickDirectoryResult;

		expect(selected).toEqual({ canceled: false, path: projectDir });
		expect(showOpenDialog).toHaveBeenCalledTimes(1);
		expect(showOpenDialog).toHaveBeenCalledWith(fakeWindow, {
			properties: ["openDirectory", "createDirectory"],
			defaultPath: projectDir,
			title: "Choose Project Folder",
			buttonLabel: "Select",
		} satisfies OpenDialogOptions);

		// 2. Canceled dialog returns strictly { canceled: true } without path
		showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [projectDir] });
		const canceled = (await handler({}, {})) as PickDirectoryResult;
		expect(canceled).toEqual({ canceled: true });
		expect("path" in canceled).toBe(false);

		// 3. Non-canceled with empty filePaths returns strictly { canceled: true }
		showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [] });
		const empty = (await handler({}, undefined)) as PickDirectoryResult;
		expect(empty).toEqual({ canceled: true });
		expect("path" in empty).toBe(false);
	});

	it("calls showOpenDialog(opts) without window when mainWindow is null or destroyed, and handles non-existent defaultPath", async () => {
		const fakeHome = makeTempDir("pika-ipc-nowin-");
		const showOpenDialog = vi.fn(async (..._args: unknown[]): Promise<OpenDialogReturnValue> => ({
			canceled: true,
			filePaths: [],
		}));

		// Null window
		const ctrlNoWin = makeController({
			mainWindow: null,
			dialog: { showOpenDialog } as OpenDialogAdapter,
			homeDir: () => fakeHome,
		});
		const res1 = await ctrlNoWin.pickDirectory({
			defaultPath: "/definitely-missing-root-xyz/nested",
			title: "x".repeat(200),
			buttonLabel: "   ",
		});
		expect(res1).toEqual({ canceled: true });
		expect(showOpenDialog).toHaveBeenCalledTimes(1);
		expect(showOpenDialog).toHaveBeenCalledWith({
			properties: ["openDirectory", "createDirectory"],
			title: "x".repeat(120),
		} satisfies OpenDialogOptions);

		// Destroyed window falls back to showOpenDialog(opts) without crashing
		showOpenDialog.mockClear();
		const destroyedWin = { isDestroyed: () => true } as unknown as BrowserWindow;
		const ctrlDestroyed = makeController({
			mainWindow: destroyedWin,
			dialog: { showOpenDialog } as OpenDialogAdapter,
			homeDir: () => fakeHome,
		});
		await ctrlDestroyed.pickDirectory({ defaultPath: "~/does-not-exist-leaf" });
		expect(showOpenDialog).toHaveBeenCalledTimes(1);
		expect(showOpenDialog).toHaveBeenCalledWith({
			properties: ["openDirectory", "createDirectory"],
			defaultPath: fakeHome,
		} satisfies OpenDialogOptions);
	});

	it("prevents concurrent overlapping dialogs via single-flight guard and resets cleanly after settle or error", async () => {
		const fakeHome = makeTempDir("pika-ipc-inflight-");
		let resolveFirst!: (val: OpenDialogReturnValue) => void;
		const firstPending = new Promise<OpenDialogReturnValue>((resolve) => {
			resolveFirst = resolve;
		});

		const showOpenDialog = vi.fn(async (..._args: unknown[]): Promise<OpenDialogReturnValue> => firstPending);
		const controller = makeController({
			mainWindow: null,
			dialog: { showOpenDialog } as OpenDialogAdapter,
			homeDir: () => fakeHome,
		});

		// Launch first dialog (remains pending)
		const p1 = controller.pickDirectory({ defaultPath: "~" });
		// Second overlapping call returns { canceled: true } immediately without opening another dialog
		const res2 = await controller.pickDirectory({ defaultPath: "~" });
		expect(res2).toEqual({ canceled: true });
		expect(showOpenDialog).toHaveBeenCalledTimes(1);

		// Resolve first dialog -> single-flight lock releases
		resolveFirst({ canceled: false, filePaths: [fakeHome] });
		expect(await p1).toEqual({ canceled: false, path: fakeHome });

		// Error in dialog also releases the lock via finally
		showOpenDialog.mockRejectedValueOnce(new Error("dialog failed"));
		await expect(controller.pickDirectory({ defaultPath: "~" })).rejects.toThrow("dialog failed");

		// Subsequent call works cleanly
		showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [fakeHome] });
		expect(await controller.pickDirectory({ defaultPath: "~" })).toEqual({ canceled: false, path: fakeHome });
		expect(showOpenDialog).toHaveBeenCalledTimes(3);
	});
});

describe("Preload bridge pickDirectory exposure & sanitization", () => {
	interface FakeWindow {
		location: { protocol: string; hostname: string; origin: string };
		electronAPI?: {
			pickDirectory: (options?: PickDirectoryOptions & Record<string, unknown>) => Promise<PickDirectoryResult>;
		};
		addEventListener: (type: string, fn: (ev: unknown) => void, options?: unknown) => void;
		removeEventListener: (type: string, fn: (ev: unknown) => void, options?: unknown) => void;
		postMessage: (data: unknown, targetOrigin: string, transfer?: MessagePort[]) => void;
	}

	function createFakeWindow(location: { protocol: string; hostname: string; origin: string }): {
		fakeWindow: FakeWindow;
		dispatchPagehide: () => void;
	} {
		const listeners = new Map<string, Set<(ev: unknown) => void>>();
		const fakeWindow: FakeWindow = {
			location,
			addEventListener(type, fn) {
				let set = listeners.get(type);
				if (!set) {
					set = new Set();
					listeners.set(type, set);
				}
				set.add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
			postMessage(data, _targetOrigin, transfer) {
				const event = {
					source: fakeWindow,
					data,
					ports: transfer ?? [],
					stopImmediatePropagation() {},
				};
				for (const fn of [...(listeners.get("message") ?? [])]) {
					fn(event);
				}
			},
		};
		return {
			fakeWindow,
			dispatchPagehide() {
				for (const fn of [...(listeners.get("pagehide") ?? [])]) {
					fn({});
				}
			},
		};
	}

	it("exposes window.electronAPI.pickDirectory on app://pika and forwards only sanitized options over IPC", async () => {
		const { fakeWindow, dispatchPagehide } = createFakeWindow({
			protocol: "app:",
			hostname: "pika",
			origin: "app://pika",
		});
		const prevWindow = (globalThis as Record<string, unknown>).window;
		(globalThis as Record<string, unknown>).window = fakeWindow;

		executeJavaScriptMock.mockImplementation(async (script: string) => {
			const runner = new Function("window", `return ${script}`);
			return runner(fakeWindow);
		});
		ipcRendererInvokeMock.mockResolvedValueOnce({ canceled: false, path: "/Users/alice/Code/pika" });
		ipcRendererInvokeMock.mockResolvedValueOnce({ canceled: true });

		try {
			vi.resetModules();
			await import("../../src/preload/index");
			// Allow webFrame.executeJavaScript promise microtask + MessagePort init to settle
			await new Promise((r) => setTimeout(r, 10));

			expect(fakeWindow.electronAPI).toBeDefined();
			expect(Object.isFrozen(fakeWindow.electronAPI)).toBe(true);
			expect(typeof fakeWindow.electronAPI?.pickDirectory).toBe("function");

			const selected = await fakeWindow.electronAPI!.pickDirectory({
				defaultPath: "  ~/Code  ",
				title: "  Choose Repo  ",
				buttonLabel: "b".repeat(150),
				properties: ["openFile", "multiSelections"],
				filters: [{ name: "All", extensions: ["*"] }],
			});

			expect(selected).toEqual({ canceled: false, path: "/Users/alice/Code/pika" });
			expect(ipcRendererInvokeMock).toHaveBeenNthCalledWith(1, IPC_CHANNELS.pickDirectory, {
				defaultPath: "~/Code",
				title: "Choose Repo",
				buttonLabel: "b".repeat(120),
			});

			// Undefined / invalid fields are stripped cleanly
			const canceled = await fakeWindow.electronAPI!.pickDirectory({
				defaultPath: "bad\0path",
				title: "   ",
				buttonLabel: "\x00\n",
			});
			expect(canceled).toEqual({ canceled: true });
			expect(ipcRendererInvokeMock).toHaveBeenNthCalledWith(2, IPC_CHANNELS.pickDirectory, {});
		} finally {
			dispatchPagehide();
			if (prevWindow === undefined) {
				delete (globalThis as Record<string, unknown>).window;
			} else {
				(globalThis as Record<string, unknown>).window = prevWindow;
			}
		}
	});

	it("does not expose window.electronAPI on untrusted origins", async () => {
		const { fakeWindow } = createFakeWindow({
			protocol: "https:",
			hostname: "evil.example",
			origin: "https://evil.example",
		});
		const prevWindow = (globalThis as Record<string, unknown>).window;
		(globalThis as Record<string, unknown>).window = fakeWindow;

		try {
			vi.resetModules();
			await import("../../src/preload/index");
			await new Promise((r) => setTimeout(r, 10));
			expect(fakeWindow.electronAPI).toBeUndefined();
			expect(executeJavaScriptMock).not.toHaveBeenCalled();
		} finally {
			if (prevWindow === undefined) {
				delete (globalThis as Record<string, unknown>).window;
			} else {
				(globalThis as Record<string, unknown>).window = prevWindow;
			}
		}
	});
});
