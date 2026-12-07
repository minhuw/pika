import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodesClient } from "../src/nodes/client";
import type { AgentInfo, ClientMessage, NodeMessage, TerminalInfo } from "../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { DesktopTab, type DesktopController } from "../src/nodes/panes/DesktopTab";
import { ComposerDock } from "../src/nodes/workspace/ComposerDock";
import type { SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { gitCheckout } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { firstRender, renderWithApi } from "./support/render";

interface SelectionStub {
	startLineNumber: number;
	startColumn: number;
	endLineNumber: number;
	endColumn: number;
	isEmpty: () => boolean;
}

const monacoMock = vi.hoisted(() => {
	type SelListener = () => void;
	const editors: Array<{
		model: { value: string; getValue: () => string; getValueInRange: (r: SelectionStub) => string } | null;
		selection: SelectionStub | null;
		selListeners: Set<SelListener>;
		emitSelection: (startLine: number, endLine: number, text?: string) => void;
	}> = [];

	const makeModel = (initial: string) => {
		let value = initial;
		const contentListeners = new Set<() => void>();
		const model = {
			get value() {
				return value;
			},
			getValue: () => value,
			setValue: (next: string) => {
				value = next;
				for (const fn of contentListeners) fn();
			},
			getValueLength: () => value.length,
			getLanguageId: () => "typescript",
			getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 100, endColumn: 1 }),
			getValueInRange: (sel: SelectionStub) => {
				const lines = value.split("\n");
				return lines.slice(Math.max(0, sel.startLineNumber - 1), sel.endLineNumber).join("\n");
			},
			pushEditOperations: (_: unknown, edits: Array<{ text: string }>) => {
				if (edits[0]) value = edits[0].text;
			},
			onDidChangeContent: (fn: () => void) => {
				contentListeners.add(fn);
				return { dispose: () => contentListeners.delete(fn) };
			},
			dispose: vi.fn(),
		};
		return model;
	};

	const makeEditor = () => {
		let currentModel: ReturnType<typeof makeModel> | null = null;
		let currentSelection: SelectionStub | null = null;
		const contentListeners = new Set<() => void>();
		const selListeners = new Set<SelListener>();
		const entry = {
			get model() {
				return currentModel;
			},
			get selection() {
				return currentSelection;
			},
			selListeners,
			emitSelection: (startLine: number, endLine: number) => {
				currentSelection = {
					startLineNumber: startLine,
					startColumn: 1,
					endLineNumber: endLine,
					endColumn: 20,
					isEmpty: () => false,
				};
				for (const fn of [...selListeners]) fn();
			},
		};
		editors.push(entry);
		return {
			setModel: (next: ReturnType<typeof makeModel> | null) => {
				currentModel = next;
			},
			getModel: () => currentModel,
			getSelection: () => currentSelection,
			saveViewState: () => null,
			restoreViewState: () => {},
			addCommand: () => {},
			onDidChangeModelContent: (fn: () => void) => {
				contentListeners.add(fn);
				return { dispose: () => contentListeners.delete(fn) };
			},
			onDidChangeCursorSelection: (fn: () => void) => {
				selListeners.add(fn);
				return { dispose: () => selListeners.delete(fn) };
			},
			setPosition: () => {},
			revealPositionInCenter: () => {},
			focus: () => {},
			dispose: () => {},
		};
	};

	return {
		editors,
		reset: () => {
			editors.length = 0;
		},
		monaco: {
			KeyMod: { CtrlCmd: 2048 },
			KeyCode: { KeyS: 49 },
			languages: { getLanguages: () => [{ id: "typescript", extensions: [".ts", ".tsx"] }] },
			editor: {
				setTheme: vi.fn(),
				createModel: (text: string) => makeModel(text),
				create: () => makeEditor(),
				createDiffEditor: () => {
					const modifiedEditor = makeEditor();
					let diffModels: { original: ReturnType<typeof makeModel>; modified: ReturnType<typeof makeModel> } | null = null;
					const diffListeners = new Set<() => void>();
					return {
						setModel: (next: typeof diffModels) => {
							diffModels = next;
							modifiedEditor.setModel(next?.modified ?? null);
							for (const fn of [...diffListeners]) fn();
						},
						getModifiedEditor: () => modifiedEditor,
						updateOptions: vi.fn(),
						onDidUpdateDiff: (fn: () => void) => {
							diffListeners.add(fn);
							return { dispose: () => diffListeners.delete(fn) };
						},
						getLineChanges: () => (diffModels ? [{}] : []),
						goToDiff: vi.fn(),
						dispose: vi.fn(),
					};
				},
			},
		},
	};
});

vi.mock("../src/nodes/monaco/setup", () => ({
	monaco: monacoMock.monaco,
	themeName: (t: string) => `pika-${t}`,
}));

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
	if (typeof ResizeObserver === "undefined") {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	}
});

const HOME = "/home/dev";
const REPO = `${HOME}/repo`;
const FORBIDDEN_SLOP_RE = /[⚡🛡💬⚠⊕⊞◔]/u;
const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: "ag-1",
		sessionId: "sess-1",
		rootSessionId: "sess-1",
		name: "Primary Agent",
		cwd: REPO,
		checkoutId: "c1",
		worktreePath: REPO,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		sessionModes: ["selfdrive"],
		contextUsage: { tokens: 12_000, contextWindow: 200_000, percent: 6 },
		runState: "idle",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		pid: 4242,
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeTerminal(id: string, checkoutId: string): TerminalInfo {
	return {
		terminalId: id,
		title: "zsh",
		cwd: REPO,
		cols: 80,
		rows: 24,
		pid: 9001,
		createdAt: 1_700_000_000_000,
		argv: ["/bin/zsh", "-l"],
		checkoutId,
		worktreePath: REPO,
	};
}

async function mountPhase2Workspace({
	gitFiles = [{ path: "src/auth.ts", x: ".", y: "M" }],
	originalFile = "line 1\nold auth\nline 3\nold tail\n",
	modifiedFile = "line 1\nnew auth\nline 3\nnew tail\n",
	withTerminal = true,
	secondAgent = true,
	clientRole = "admin" as "admin" | "member",
}: {
	gitFiles?: readonly { path: string; x?: string; y?: string }[];
	originalFile?: string;
	modifiedFile?: string;
	withTerminal?: boolean;
	secondAgent?: boolean;
	clientRole?: "admin" | "member";
} = {}) {
	const fake = await FakeNode.create("n1");
	const repo = gitCheckout("c", REPO, { source: "configured" });
	const agents: AgentInfo[] = [
		makeAgent({ agentId: "ag-1", name: "Primary Agent", checkoutId: repo.id }),
		...(secondAgent
			? [makeAgent({ agentId: "ag-2", sessionId: "sess-2", rootSessionId: "sess-2", name: "Review Agent", checkoutId: repo.id })]
			: []),
	];
	const terminals: TerminalInfo[] = withTerminal ? [makeTerminal("t-1", repo.id)] : [];

	const diskFiles = new Map<string, string>([
		[`${REPO}/src/auth.ts`, modifiedFile],
		[`${REPO}/src/app.ts`, "export function greet() {\n\treturn 'hello';\n}\n"],
	]);
	const recordedRpc: ClientMessage[] = [];

	const baseWelcome = fake.welcome.bind(fake);
	fake.welcome = () => ({
		...baseWelcome(),
		home: HOME,
		clientRole,
		capabilities: [...baseWelcome().capabilities, "agent", "checkouts", "files", "git.status", "browser", "rtc"],
	});

	const baseOnMessage = fake.onMessage;
	fake.onMessage = (message: ClientMessage, node: FakeNode) => {
		recordedRpc.push(message);
		if ("id" in message) {
			if (message.type === "term.list") {
				return void node.send({ type: "reply", id: message.id, result: { terminals } } as NodeMessage);
			}
			if (message.type === "checkouts.list") {
				return void node.send({ type: "reply", id: message.id, result: { checkouts: [repo], truncated: false } } as NodeMessage);
			}
			if (message.type === "agent.list") {
				return void node.send({ type: "reply", id: message.id, result: { agents } } as NodeMessage);
			}
			if (message.type === "agent.attach") {
				const found = agents.find((a) => a.agentId === message.agentId) ?? agents[0]!;
				return void node.send({
					type: "reply",
					id: message.id,
					result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: found.runState },
				} as NodeMessage);
			}
			if (message.type === "agent.detach") {
				return void node.send({ type: "reply", id: message.id, result: {} } as NodeMessage);
			}
			if (message.type === "agent.command") {
				return void node.send({ type: "reply", id: message.id, result: { response: { command: message.command.type } } } as NodeMessage);
			}
			if (message.type === "git.status") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: {
						top: REPO,
						branch: "main",
						entries: gitFiles.map((file) => ({
							path: file.path,
							x: file.x ?? ".",
							y: file.y ?? "M",
							conflict: false,
						})),
						truncated: false,
					},
				} as NodeMessage);
			}
			if (message.type === "fs.read") {
				const content = diskFiles.get(message.path) ?? modifiedFile;
				return void node.send({
					type: "reply",
					id: message.id,
					result: {
						encoding: "utf8",
						data: content,
						stat: { size: content.length, mtimeMs: 100, hash: content.length.toString(16).padStart(64, "a") },
					},
				} as NodeMessage);
			}
			if (message.type === "fs.write") {
				diskFiles.set(message.path, message.data);
				return void node.send({
					type: "reply",
					id: message.id,
					result: { stat: { size: message.data.length, mtimeMs: 200, hash: message.data.length.toString(16).padStart(64, "b") } },
				} as NodeMessage);
			}
			if (message.type === "fs.gitShow") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { encoding: "utf8", data: originalFile },
				} as NodeMessage);
			}
			if (message.type === "fs.readDir") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { entries: [{ name: "src", kind: "dir", size: 0, mtimeMs: 1 }], truncated: false },
				} as NodeMessage);
			}
			if (message.type === "fs.list") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { paths: ["src/auth.ts", "src/app.ts"], truncated: false, source: "git" },
				} as NodeMessage);
			}
			if (message.type === "fs.watch") {
				return void node.send({ type: "reply", id: message.id, result: { watch: `w-${message.path}` } } as NodeMessage);
			}
			if (message.type === "fs.unwatch") {
				return void node.send({ type: "reply", id: message.id, result: {} } as NodeMessage);
			}
			if (message.type === "browser.attach") {
				void node.send({
					type: "reply",
					id: message.id,
					result: { attached: true, mode: "view_only", url: "https://localhost:5173/login", title: "Login" },
				} as NodeMessage);
				void node.send({
					type: "browser.frame",
					agentId: message.agentId,
					frameSeq: 1,
					mimeType: "image/png",
					data: ONE_PIXEL_PNG,
					width: 800,
					height: 600,
					timestamp: Date.now(),
					url: "https://localhost:5173/login",
					title: "Login",
				} as NodeMessage);
				return;
			}
			if (message.type === "browser.detach") {
				return void node.send({ type: "reply", id: message.id, result: {} } as NodeMessage);
			}
			if (message.type === "browser.control") {
				void node.send({
					type: "reply",
					id: message.id,
					result: { mode: message.mode, leaseHolder: message.mode === "interactive" ? "owner" : undefined },
				} as NodeMessage);
				void node.send({
					type: "browser.lease_state",
					agentId: message.agentId,
					mode: message.mode,
					active: message.mode === "interactive",
					...(message.mode === "interactive" ? { holderLabel: "owner" } : {}),
				} as NodeMessage);
				return;
			}
			if (message.type === "browser.inspect") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: {
						found: true,
						selector: "button.submit-login",
						tagName: "button",
						text: "Sign In",
						box: { x: 0.4, y: 0.5, width: 0.2, height: 0.08 },
					},
				} as NodeMessage);
			}
			if (message.type === "rtc.open") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { rtcId: "rtc-1", generation: 1, desktopCapability: "control" },
				} as NodeMessage);
			}
			if (message.type === "rtc.close") {
				return void node.send({ type: "reply", id: message.id, result: {} } as NodeMessage);
			}
			if (message.type === "rtc.control") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { mode: message.mode, leaseHolder: message.mode === "interactive" ? "owner" : undefined },
				} as NodeMessage);
			}
		}
		baseOnMessage(message, node);
	};

	const store = new MemoryKeyStore();
	const id = await clientIdentity(store);
	fake.allowed.add(id.fingerprint);
	await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac-studio", pinnedAt: 1 });

	let client: NodesClient | undefined;
	const factory = (options: ConstructorParameters<typeof NodesClient>[0]) => {
		client = new NodesClient({ ...options, store, socket: { create: socketTo(fake) } });
		return client;
	};

	const fakeFetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/api/health")) {
			return new Response(JSON.stringify({ ok: true, version: "0.9.0", revision: "p2wire", basePath: "/", features: ["nodes", "relay"] }), {
				status: 200,
			});
		}
		if (url.includes("/api/v1/rtc/ice-servers")) {
			return new Response(JSON.stringify({ iceServers: [], ttl: 60, provider: "stun_only" }), { status: 200 });
		}
		if (url.includes("/api/v1/workspace/projects")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
		if (url.includes("/api/v1/workspace/project-keys")) return new Response(JSON.stringify({ keys: [] }), { status: 200 });
		if (url.includes("/api/v1/sessions")) return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
		if (url.includes("/api/v1/relay/sessions")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
		if (url.includes("/api/v1/chatrooms")) return new Response(JSON.stringify({ rooms: [] }), { status: 200 });
		return new Response(JSON.stringify({}), { status: 200 });
	}) as typeof fetch;

	const view = renderWithApi(
		<NodesClientFactory.Provider value={factory}>
			<Routes>
				<Route path="/workspace/active" element={<WorkspacePage />} />
				<Route path="/workspace/chatrooms/*" element={<WorkspacePage />} />
				<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
			</Routes>
		</NodesClientFactory.Provider>,
		fakeFetch,
		"/workspace/n1/agent:ag-1",
	);

	await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-1']")).not.toBeNull(), firstRender);

	return {
		view,
		fake,
		recordedRpc,
		diskFiles,
		cleanup: async () => {
			view.unmount();
			client?.dispose();
			await act(() => settle(10));
		},
	};
}

beforeEach(() => {
	localStorage.clear();
	monacoMock.reset();
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.restoreAllMocks();
});

describe("Phase 2 ComposerDock transparent removable context chips", () => {
	it("renders removable chips above composer input, dismisses them, and prepends context + merges images on submit", async () => {
		const onDismiss = vi.fn();
		const onSubmit = vi.fn();
		const chips: SurfaceContextChip[] = [
			{
				id: "code-selection",
				kind: "code-selection",
				label: "auth.ts:L12-18",
				file: "/home/dev/repo/src/auth.ts",
				startLine: 12,
				endLine: 18,
				snippet: "export function verify() { return true; }",
			},
			{
				id: "browser-pin:p1",
				kind: "browser-pin",
				label: "Pin · button.submit",
				selector: "button.submit",
				url: "https://localhost:5173/login",
				image: { mimeType: "image/png", data: `data:image/png;base64,${ONE_PIXEL_PNG}`, name: "submit.png" },
			},
		];

		render(<ComposerDock surfaceChips={chips} onDismissSurfaceChip={onDismiss} onSubmit={onSubmit} />);

		const strip = document.querySelector("[data-surface-context-strip]")!;
		expect(strip).not.toBeNull();
		expect(strip.querySelector('[data-surface-chip="code-selection"]')?.textContent).toContain("auth.ts:L12-18");
		expect(strip.querySelector('[data-surface-chip="browser-pin:p1"]')?.textContent).toContain("Pin · button.submit");

		fireEvent.click(strip.querySelector('[data-dismiss-surface-chip="code-selection"]')!);
		expect(onDismiss).toHaveBeenCalledWith("code-selection");

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(textarea, { target: { value: "Fix the submit handler" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);

		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
		const payload = onSubmit.mock.calls[0]![0] as { message: string; images: Array<{ mimeType: string; data: string }> };
		expect(payload.message).toContain("<workspace_context>");
		expect(payload.message).toContain('kind="code-selection"');
		expect(payload.message).toContain('selector="button.submit"');
		expect(payload.message).toContain("Fix the submit handler");
		expect(payload.message).not.toContain(ONE_PIXEL_PNG);
		expect(payload.images).toEqual([{ type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG }]);
	});
});

describe("Phase 2 Full Studio Wiring in Workspace", () => {
	it("replaces 5-word mode switcher with ModeArcSwitcher, exposes live activity dots, and toggles via mode.switcher shortcut", async () => {
		const ctx = await mountPhase2Workspace();
		try {
			// Single resting trigger pill, zero flat 5-word nav bar
			expect(document.querySelector("[data-major-mode-bar]")).toBeNull();
			const trigger = document.querySelector<HTMLButtonElement>("[data-mode-switcher-trigger]")!;
			expect(trigger).not.toBeNull();
			expect(trigger.dataset.currentMode).toBe("agent");

			// Live amber warn dot on resting pill because gitFiles has 1 changed file (code mode activity)
			await waitFor(() => expect(trigger.querySelector('[data-mode-activity-dot="other"]')).not.toBeNull());

			// Summon Arc Fan via `mode.switcher` shortcut (Ctrl+Shift+Alt+M on non-mac)
			fireEvent.keyDown(window, { key: "M", code: "KeyM", ctrlKey: true, shiftKey: true, altKey: true });
			const overlay = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-mode-arc-overlay]");
				if (!el) throw new Error("ModeArcSwitcher overlay did not open via shortcut");
				return el;
			});
			expect(overlay.querySelector('[data-mode-activity-dot="code"]')).not.toBeNull();
			expect(FORBIDDEN_SLOP_RE.test(overlay.textContent ?? "")).toBe(false);

			// Pressing `mode.switcher` again closes the overlay cleanly
			fireEvent.keyDown(window, { key: "M", code: "KeyM", ctrlKey: true, shiftKey: true, altKey: true });
			await waitFor(() => expect(document.querySelector("[data-mode-arc-overlay]")).toBeNull());
		} finally {
			await ctx.cleanup();
		}
	});

	it("wires code-mode fused top bar, Monaco selection chip, hunk Keep/Revert, batched Review notes, bottom terminal drawer, and CompanionAgentPane", async () => {
		const ctx = await mountPhase2Workspace();
		try {
			// Open the docked right Inspector rail (closed by default), then open a changed diff -> enters code-mode
			fireEvent.click(document.querySelector("[data-toggle-highlights]")!);
			const changedPath = `${REPO}/src/auth.ts`;
			const fileButton = await waitFor(() => {
				const el = document.querySelector<HTMLButtonElement>(`[data-floating-highlights] [data-highlights-file="${changedPath}"]`);
				if (!el) throw new Error("changed file not listed yet");
				return el;
			});
			fireEvent.click(fileButton);

			// Fused single 40 px top bar: diff tab inside [data-workspace-bar], ZERO nested [data-tab-strip]
			await waitFor(() => expect(document.querySelector("[data-workspace-bar] [data-tab-kind='diff']")).not.toBeNull());
			expect(document.querySelector("[data-tab-strip]")).toBeNull();
			expect(document.querySelector("[data-workspace-bar] [data-quick-open-bar]")).not.toBeNull();
			expect(document.querySelector("[data-workspace-bar] [data-toggle-code-terminal]")).not.toBeNull();
			expect(document.querySelector("[data-workspace-bar] [data-toggle-companion]")).not.toBeNull();

			// Persistent Docked Right Agent (`CompanionAgentPane`) renders bound ag-1 with working session switcher
			const companion = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-companion-agent]");
				if (!el) throw new Error("CompanionAgentPane not mounted");
				return el;
			});
			expect(companion.querySelector("[data-agent-thread='ag-1']")).not.toBeNull();

			// Switch bound session to ag-2 inside CompanionAgentPane without leaving code-mode
			fireEvent.click(companion.querySelector("[data-companion-session-picker]")!);
			const ag2Opt = await waitFor(() => {
				const el = document.querySelector<HTMLElement>('[data-companion-session-option="ag-2"]');
				if (!el) throw new Error("session option ag-2 not visible");
				return el;
			});
			fireEvent.click(ag2Opt);
			await waitFor(() => expect(companion.querySelector("[data-agent-thread='ag-2']")).not.toBeNull());
			expect(document.querySelector("[data-mode-switcher-trigger]")?.getAttribute("data-current-mode")).toBe("code");

			// Monaco selection emits -> surfaces removable `code-selection` chip in CompanionAgentPane
			await waitFor(() => expect(monacoMock.editors.length).toBeGreaterThan(0));
			act(() => {
				monacoMock.editors.at(-1)!.emitSelection(1, 2);
			});
			const selChip = await waitFor(() => {
				const el = companion.querySelector<HTMLElement>('[data-surface-chip="code-selection"]');
				if (!el) throw new Error("code-selection chip did not appear");
				return el;
			});
			expect(selChip.textContent).toContain("auth.ts:L1-2");

			// Submitting prompt from Companion Agent prepends `<workspace_context>` to prompt text
			const companionInput = companion.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
			expect(companionInput.placeholder).toBe("Ask anything…");
			expect(document.querySelector("[data-diff-review-row]")).not.toBeNull();
			fireEvent.change(companionInput, { target: { value: "Explain this change" } });
			fireEvent.click(companion.querySelector("[data-composer-send]")!);
			await waitFor(() =>
				expect(
					ctx.recordedRpc.some(
						(m) =>
							m.type === "agent.command" &&
							m.agentId === "ag-2" &&
							m.command.type === "prompt" &&
							m.command.message.includes("<workspace_context>") &&
							m.command.message.includes("Explain this change"),
					),
				).toBe(true),
			);

			// Dismiss `code-selection` chip cleanly
			fireEvent.click(companion.querySelector('[data-dismiss-surface-chip="code-selection"]')!);
			await waitFor(() => expect(companion.querySelector('[data-surface-chip="code-selection"]')).toBeNull());

			// DiffTab Hunk Keep / Revert (2 hunks: line 2 and line 4)
			const hunkItems = await waitFor(() => {
				const els = document.querySelectorAll<HTMLElement>("[data-diff-hunk]");
				if (els.length < 2) throw new Error("expected 2 diff hunks");
				return Array.from(els);
			});
			const firstHunkId = hunkItems[0]!.dataset.diffHunk!;
			const secondHunkId = hunkItems[1]!.dataset.diffHunk!;

			// Keep first hunk
			fireEvent.click(document.querySelector(`[data-hunk-keep="${firstHunkId}"]`)!);
			await waitFor(() => expect(document.querySelector(`[data-diff-hunk="${firstHunkId}"]`)).toBeNull());

			// Revert second hunk -> calls fs.write with first hunk preserved and second hunk reverted!
			fireEvent.click(document.querySelector(`[data-hunk-revert="${secondHunkId}"]`)!);
			await waitFor(() =>
				expect(
					ctx.recordedRpc.some((m) => m.type === "fs.write" && m.path === changedPath && m.data === "line 1\nnew auth\nline 3\nold tail\n"),
				).toBe(true),
			);

			// Batched Inline Review Notes: add note -> neutral card -> Send to Agent
			fireEvent.click(document.querySelector("[data-add-review-note]")!);
			const noteInput = await waitFor(() => {
				const el = document.querySelector<HTMLInputElement>("[data-review-note-input]");
				if (!el) throw new Error("review note input not open");
				return el;
			});
			fireEvent.change(noteInput, { target: { value: "Validate null token before parsing" } });
			fireEvent.click(document.querySelector("[data-review-note-submit]")!);

			const reviewCard = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-review-comments-card]");
				if (!el) throw new Error("Review notes card did not render");
				return el;
			});
			expect(reviewCard.textContent).toContain("Review notes (1)");
			fireEvent.click(reviewCard.querySelector("[data-send-review-comments]")!);
			await waitFor(() =>
				expect(
					ctx.recordedRpc.some(
						(m) =>
							m.type === "agent.command" &&
							m.agentId === "ag-2" &&
							m.command.type === "prompt" &&
							m.command.message.includes("Validate null token before parsing"),
					),
				).toBe(true),
			);
			await waitFor(() => expect(document.querySelector("[data-review-comments-card]")).toBeNull());

			// Collapsible bottom Xterm drawer reusing existing terminal `t-1`
			expect(document.querySelector("[data-code-terminal-drawer]")).toBeNull();
			fireEvent.click(document.querySelector("[data-workspace-bar] [data-toggle-code-terminal]")!);
			const drawer = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-code-terminal-drawer]");
				if (!el) throw new Error("code terminal drawer did not open");
				return el;
			});
			expect(drawer.className).toContain("h-[180px]");
			expect(drawer.querySelector('[data-code-terminal-slot="t-1"]')).not.toBeNull();

			// Collapse and re-open CompanionAgentPane via top strip `[◨]`
			fireEvent.click(document.querySelector("[data-workspace-bar] [data-toggle-companion]")!);
			await waitFor(() => expect(document.querySelector("[data-companion-agent]")).toBeNull());
			fireEvent.click(document.querySelector("[data-workspace-bar] [data-toggle-companion]")!);
			await waitFor(() => expect(document.querySelector("[data-companion-agent]")).not.toBeNull());

			// Return from Code view -> Agent view via ModeArcSwitcher after switching companion session to ag-2
			// (must stay in Agent mode showing ag-2 thread and never snap back to Code mode or leave the diff editor showing).
			fireEvent.click(document.querySelector("[data-mode-switcher-trigger]")!);
			const returnArc = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-mode-arc-overlay]");
				if (!el) throw new Error("ModeArcSwitcher overlay did not open from code-mode");
				return el;
			});
			fireEvent.click(returnArc.querySelector('[data-major-mode="agent"]')!);
			await waitFor(() => {
				expect(document.querySelector("[data-mode-switcher-trigger]")?.getAttribute("data-current-mode")).toBe("agent");
				expect(document.querySelector("[data-companion-agent]")).toBeNull();
				expect(document.querySelector("[data-agent-thread='ag-2']")).not.toBeNull();
			});

			// Switch back to Code view, then return to Agent view via ActivityRail Workspaces icon and Companion expand button.
			fireEvent.click(document.querySelector("[data-mode-switcher-trigger]")!);
			const codeArcAgain = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-mode-arc-overlay]");
				if (!el) throw new Error("ModeArcSwitcher overlay did not open");
				return el;
			});
			fireEvent.click(codeArcAgain.querySelector('[data-major-mode="code"]')!);
			await waitFor(() => expect(document.querySelector("[data-mode-switcher-trigger]")?.getAttribute("data-current-mode")).toBe("code"));
			fireEvent.click(document.querySelector('[data-rail-domain="agents"]')!);
			await waitFor(() => expect(document.querySelector("[data-mode-switcher-trigger]")?.getAttribute("data-current-mode")).toBe("agent"));

			// Switch to Code view once more and return via CompanionAgentPane's expand-to-agent button.
			fireEvent.click(document.querySelector("[data-mode-switcher-trigger]")!);
			const codeArcThird = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-mode-arc-overlay]");
				if (!el) throw new Error("ModeArcSwitcher overlay did not open");
				return el;
			});
			fireEvent.click(codeArcThird.querySelector('[data-major-mode="code"]')!);
			const expandBtn = await waitFor(() => {
				const el = document.querySelector<HTMLButtonElement>("[data-companion-expand]");
				if (!el) throw new Error("Companion expand button not visible");
				return el;
			});
			fireEvent.click(expandBtn);
			await waitFor(() => expect(document.querySelector("[data-mode-switcher-trigger]")?.getAttribute("data-current-mode")).toBe("agent"));

			expect(FORBIDDEN_SLOP_RE.test(document.body.textContent ?? "")).toBe(false);
		} finally {
			await ctx.cleanup();
		}
	});

	it("wires browser-mode sidebar, fused 40px strip, VisualPinOverlay -> browser.inspect chip, Hand Back & Continue, and console error ask", async () => {
		const ctx = await mountPhase2Workspace();
		try {
			// Switch to browser-mode via ModeArcSwitcher
			fireEvent.click(document.querySelector("[data-mode-switcher-trigger]")!);
			const arcOverlay = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-mode-arc-overlay]");
				if (!el) throw new Error("arc overlay did not open");
				return el;
			});
			fireEvent.click(arcOverlay.querySelector('[data-major-mode="browser"]')!);

			// Left Sidebar is BrowserModeSidebar, BrowserTab renders WITHOUT internal <header>
			await waitFor(() => expect(document.querySelector("[data-browser-sidebar]")).not.toBeNull());
			await waitFor(() => expect(document.querySelector('[data-browser-tab="ag-1"][data-control-mode="view_only"]')).not.toBeNull());
			await waitFor(() => expect(document.querySelector('[data-browser-frame="1"]')).not.toBeNull());
			expect(document.querySelector('[data-browser-tab="ag-1"] header')).toBeNull();
			expect(document.querySelector("[data-tab-strip]")).toBeNull();
			expect(document.querySelector("[data-companion-agent]")).not.toBeNull();

			// Fused 40px top strip contains URL input, Reload, lease toggle, Pin toggle, ModeArcSwitcher, Companion toggle
			const topBar = document.querySelector<HTMLElement>("[data-workspace-bar]")!;
			expect(topBar.querySelector("[data-browser-url]")).not.toBeNull();
			expect(topBar.querySelector("[data-browser-reload]")).not.toBeNull();
			expect(topBar.querySelector("[data-browser-lease-toggle]")).not.toBeNull();
			expect(topBar.querySelector("[data-browser-pin-toggle]")).not.toBeNull();

			// Pin Element flow -> VisualPinOverlay (mode="point") -> browser.inspect RPC -> sidebar pin + Companion chip
			fireEvent.click(topBar.querySelector("[data-browser-pin-toggle]")!);
			const pinOverlay = await waitFor(() => {
				const el = document.querySelector<HTMLElement>('[data-visual-pin-overlay="point"]');
				if (!el) throw new Error("VisualPinOverlay point mode not mounted");
				return el;
			});
			vi.spyOn(pinOverlay, "getBoundingClientRect").mockReturnValue({
				left: 0,
				top: 0,
				right: 400,
				bottom: 200,
				width: 400,
				height: 200,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			} as DOMRect);
			fireEvent.pointerDown(pinOverlay, { pointerId: 1, button: 0, clientX: 200, clientY: 100 });
			fireEvent.pointerUp(pinOverlay, { pointerId: 1, button: 0, clientX: 200, clientY: 100 });

			await waitFor(() =>
				expect(
					ctx.recordedRpc.some(
						(m) => m.type === "browser.inspect" && m.agentId === "ag-1" && Math.abs(m.x - 0.5) < 0.01 && Math.abs(m.y - 0.5) < 0.01,
					),
				).toBe(true),
			);
			await waitFor(() => expect(document.querySelector("[data-browser-sidebar] [data-browser-pin-row]")).not.toBeNull());
			expect(document.querySelector("[data-browser-sidebar] [data-browser-pin-row]")?.textContent).toContain("button.submit-login");
			await waitFor(() => expect(document.querySelector('[data-companion-agent] [data-surface-chip-kind="browser-pin"]')).not.toBeNull());

			// Take Control -> Hand Back & Continue releases browser.control AND sends resume prompt to Companion Agent
			fireEvent.click(topBar.querySelector("[data-browser-lease-toggle]")!);
			await waitFor(() => expect(document.querySelector('[data-browser-tab="ag-1"][data-control-mode="interactive"]')).not.toBeNull());
			await waitFor(() => expect(topBar.querySelector("[data-browser-lease-toggle]")?.textContent).toContain("Hand Back & Continue"));

			fireEvent.click(topBar.querySelector("[data-browser-lease-toggle]")!);
			await waitFor(() => expect(document.querySelector('[data-browser-tab="ag-1"][data-control-mode="view_only"]')).not.toBeNull());
			await waitFor(() =>
				expect(
					ctx.recordedRpc.some(
						(m) =>
							m.type === "agent.command" &&
							m.agentId === "ag-1" &&
							m.command.type === "prompt" &&
							m.command.message === "Handed browser control back — please continue.",
					),
				).toBe(true),
			);

			// Console error row in BrowserModeSidebar -> clicking sends error to bound Companion Agent
			await act(async () => {
				await ctx.fake.send({
					type: "agent.event",
					agentId: "ag-1",
					event: { type: "browser_console_error", message: "TypeError: Cannot read properties of null", source: "login.ts", line: 42 },
				} as NodeMessage);
				await settle(10);
			});
			const errRow = await waitFor(() => {
				const el = document.querySelector<HTMLButtonElement>("[data-browser-sidebar] [data-browser-console-row]");
				if (!el) throw new Error("console error row not rendered");
				return el;
			});
			fireEvent.click(errRow);
			await waitFor(() =>
				expect(
					ctx.recordedRpc.some(
						(m) =>
							m.type === "agent.command" &&
							m.agentId === "ag-1" &&
							m.command.type === "prompt" &&
							m.command.message.includes("TypeError: Cannot read properties of null"),
					),
				).toBe(true),
			);

			expect(FORBIDDEN_SLOP_RE.test(document.body.textContent ?? "")).toBe(false);
		} finally {
			await ctx.cleanup();
		}
	});

	it("wires desktop-mode sidebar, fused 40px strip, VisualPinOverlay region snapshot -> sidebar + Companion chip, and zero double bar", async () => {
		const ctx = await mountPhase2Workspace();
		try {
			// Switch to desktop-mode via ModeArcSwitcher
			fireEvent.click(document.querySelector("[data-mode-switcher-trigger]")!);
			const arcOverlay = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-mode-arc-overlay]");
				if (!el) throw new Error("arc overlay did not open");
				return el;
			});
			fireEvent.click(arcOverlay.querySelector('[data-major-mode="desktop"]')!);

			// Left Sidebar is DesktopModeSidebar, DesktopTab renders WITHOUT internal <header>
			await waitFor(() => expect(document.querySelector("[data-desktop-sidebar]")).not.toBeNull());
			await waitFor(() => expect(document.querySelector('[data-desktop-tab="n1"]')).not.toBeNull());
			expect(document.querySelector('[data-desktop-tab="n1"] header')).toBeNull();
			expect(document.querySelector("[data-tab-strip]")).toBeNull();
			expect(document.querySelector("[data-companion-agent]")).not.toBeNull();

			// Fused 40px top strip contains node/display label, transport indicator, lease toggle, Clipboard trigger, Snapshot toggle
			const topBar = document.querySelector<HTMLElement>("[data-workspace-bar]")!;
			expect(topBar.querySelector("[data-desktop-header-label]")?.textContent).toContain("mac");
			expect(topBar.querySelector("[data-desktop-header-label]")?.textContent).toContain("Display 1");
			expect(topBar.querySelector("[data-desktop-transport]")).not.toBeNull();
			expect(topBar.querySelector("[data-desktop-lease-toggle]")).not.toBeNull();
			expect(topBar.querySelector("[data-desktop-clipboard-trigger]")).not.toBeNull();
			expect(topBar.querySelector("[data-desktop-snapshot-toggle]")).not.toBeNull();

			// Snapshot region drag -> adds snapshot to DesktopModeSidebar + removable desktop-frame chip in Companion Agent
			fireEvent.click(topBar.querySelector("[data-desktop-snapshot-toggle]")!);
			const regionOverlay = await waitFor(() => {
				const el = document.querySelector<HTMLElement>('[data-visual-pin-overlay="region"]');
				if (!el) throw new Error("VisualPinOverlay region mode not mounted");
				return el;
			});
			vi.spyOn(regionOverlay, "getBoundingClientRect").mockReturnValue({
				left: 0,
				top: 0,
				right: 400,
				bottom: 200,
				width: 400,
				height: 200,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			} as DOMRect);
			fireEvent.pointerDown(regionOverlay, { pointerId: 1, button: 0, clientX: 40, clientY: 20 });
			fireEvent.pointerMove(regionOverlay, { pointerId: 1, clientX: 240, clientY: 120 });
			fireEvent.pointerUp(regionOverlay, { pointerId: 1, button: 0, clientX: 240, clientY: 120 });

			await waitFor(() => expect(document.querySelector("[data-desktop-sidebar] [data-desktop-snapshot-row]")).not.toBeNull());
			await waitFor(() => expect(document.querySelector('[data-companion-agent] [data-surface-chip-kind="desktop-frame"]')).not.toBeNull());

			expect(FORBIDDEN_SLOP_RE.test(document.body.textContent ?? "")).toBe(false);
		} finally {
			await ctx.cleanup();
		}
	});

	it("releases rtc.control (view_only) and fires onHandBackAndContinue on DesktopTab controller handBackAndContinue", async () => {
		const fake = await FakeNode.create("n1");
		const received: ClientMessage[] = [];
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg, node) => {
			received.push(msg);
			if ("id" in msg) {
				if (msg.type === "rtc.open") {
					return void node.send({
						type: "reply",
						id: msg.id,
						result: { rtcId: "rtc-hb", generation: 1, desktopCapability: "control" },
					} as NodeMessage);
				}
				if (msg.type === "rtc.control") {
					return void node.send({ type: "reply", id: msg.id, result: { mode: msg.mode } } as NodeMessage);
				}
				if (msg.type === "rtc.close") {
					return void node.send({ type: "reply", id: msg.id, result: {} } as NodeMessage);
				}
			}
			baseOnMessage(msg, node);
		};

		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake.allowed.add(id.fingerprint);
		await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac-studio", pinnedAt: 1 });
		const client = new NodesClient({ socketUrl: "ws://local", store, label: "test", socket: { create: socketTo(fake) } });
		await client.start();
		await waitFor(() => expect(client.channel("n1")).toBeDefined());

		const fp = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
		const fakePc = {
			connectionState: "connected",
			localDescription: { type: "offer", sdp: `v=0\r\na=fingerprint:sha-256 ${fp}\r\n` },
			createDataChannel: () => ({ label: "desktop-input/1", readyState: "open", send: vi.fn(), close: vi.fn() }),
			addTransceiver: vi.fn(),
			createOffer: async () => ({ type: "offer", sdp: `v=0\r\na=fingerprint:sha-256 ${fp}\r\n` }),
			setLocalDescription: async () => {},
			setRemoteDescription: async () => {},
			close: vi.fn(),
		} as unknown as RTCPeerConnection;

		const controllerRef: { current: DesktopController | null } = { current: null };
		const onHandBack = vi.fn();

		render(
			<DesktopTab
				node="n1"
				nodeName="mac-studio"
				channel={client.channel("n1")!}
				clientRole="admin"
				mintIceServers={async () => ({ iceServers: [], ttl: 60, provider: "stun_only" })}
				createPeerConnection={() => fakePc}
				hideToolbar
				controllerRef={controllerRef}
				onHandBackAndContinue={onHandBack}
			/>,
		);

		await waitFor(() => expect(received.some((m) => m.type === "rtc.open")).toBe(true));
		await act(async () => {
			await controllerRef.current?.setControl("interactive", false);
		});
		await waitFor(() =>
			expect(received).toContainEqual(expect.objectContaining({ type: "rtc.control", rtcId: "rtc-hb", mode: "interactive" })),
		);

		await act(async () => {
			await controllerRef.current?.handBackAndContinue();
		});
		await waitFor(() =>
			expect(received).toContainEqual(expect.objectContaining({ type: "rtc.control", rtcId: "rtc-hb", mode: "view_only" })),
		);
		expect(onHandBack).toHaveBeenCalledTimes(1);

		client.dispose();
	});
});
