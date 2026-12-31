import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, ClientMessage, NodeMessage } from "../src/nodes/contract";
import { type DesktopController, DesktopTab } from "../src/nodes/panes/DesktopTab";
import { ComposerDock } from "../src/nodes/workspace/ComposerDock";
import type { SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { cid } from "./support/checkouts";
import { nodeCrypto, settle } from "./support/fakeNode";
import { firstRender } from "./support/render";
import { makeAgent as baseAgent, makeTerminal as baseTerminal, connectFakeClient, jsonResponse, reply } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

const monacoMock = await vi.hoisted(async () => (await import("./support/monaco")).createMonacoMock());
vi.mock("../src/nodes/monaco/setup", () => ({
	monaco: monacoMock.monaco,
	themeName: (t: string) => `pika-${t}`,
	setTextModelReferenceHandler: vi.fn(),
}));

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
	if (typeof ResizeObserver === "undefined")
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
});

const HOME = "/home/dev";
const REPO = `${HOME}/repo`;
const CHECKOUT_ID = cid("c");
const FORBIDDEN_SLOP_RE = /[⚡🛡💬⚠⊕⊞◔]/u;
const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const ORIG_AUTH = "line 1\nold auth\nline 3\nold tail\n";
const MOD_AUTH = "line 1\nnew auth\nline 3\nnew tail\n";

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const waitForEl = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document, opts?: Parameters<typeof waitFor>[1]) =>
	waitFor(() => {
		const el = q<T>(sel, root);
		if (!el) throw new Error(`${sel} not found`);
		return el;
	}, opts);
const waitGone = (sel: string, root: ParentNode = document) => waitFor(() => expect(q(sel, root)).toBeNull());
const expectAll = (sels: readonly string[], root: ParentNode = document) => {
	for (const s of sels) expect(q(s, root)).not.toBeNull();
};
const currentMode = () => q("[data-mode-switcher-trigger]")?.getAttribute("data-current-mode");

const makeAgent = (overrides: Partial<AgentInfo> = {}) =>
	baseAgent({
		agentId: "ag-1",
		sessionId: "sess-1",
		rootSessionId: "sess-1",
		name: "Primary Agent",
		cwd: REPO,
		checkoutId: CHECKOUT_ID,
		worktreePath: REPO,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		sessionModes: ["selfdrive"],
		contextUsage: { tokens: 12_000, contextWindow: 200_000, percent: 6 },
		pid: 4242,
		...overrides,
	});

async function switchMode(mode: string) {
	fireEvent.click(q("[data-mode-switcher-trigger]")!);
	fireEvent.click(q(`[data-major-mode="${mode}"]`, await waitForEl("[data-mode-arc-overlay]"))!);
}

function mockOverlayRect(el: HTMLElement) {
	vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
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
}

const waitForPrompt = (rpcCalls: ClientMessage[], agentId: string, check: (msg: string) => boolean) =>
	waitFor(() =>
		expect(
			rpcCalls.some((m) => m.type === "agent.command" && m.agentId === agentId && m.command.type === "prompt" && check(m.command.message)),
		).toBe(true),
	);

let activeCleanup: (() => Promise<void>) | undefined;

async function mountPhase2Workspace() {
	const diskFiles = new Map([
		[`${REPO}/src/auth.ts`, MOD_AUTH],
		[`${REPO}/src/app.ts`, "export function greet() {\n\treturn 'hello';\n}\n"],
	]);
	const agents = [makeAgent(), makeAgent({ agentId: "ag-2", sessionId: "sess-2", rootSessionId: "sess-2", name: "Review Agent" })];
	const terminals = [
		baseTerminal("t-1", { title: "zsh", cwd: REPO, pid: 9001, argv: ["/bin/zsh", "-l"], checkoutId: CHECKOUT_ID, worktreePath: REPO }),
	];

	const ctx = await mountWorkspacePage({
		nodeId: "n1",
		nodeName: "mac-studio",
		home: HOME,
		repoPath: REPO,
		repoLetter: "c",
		repoOptions: { source: "configured" },
		clientRole: "admin",
		capabilities: ["terminal", "files", "agent", "browser", "rtc"],
		agents,
		terminals,
		initialPath: "/workspace/n1/agent:ag-1",
		fetchOverride: (url) => {
			if (url.includes("/api/health"))
				return jsonResponse({ ok: true, version: "0.9.0", revision: "p2wire", basePath: "/", features: ["nodes", "relay"] });
			if (url.includes("/api/v1/rtc/ice-servers")) return jsonResponse({ iceServers: [], ttl: 60, provider: "stun_only" });
			if (url.includes("/api/v1/sessions")) return jsonResponse({ items: [], total: 0 });
			if (url.includes("/api/v1/relay/sessions")) return jsonResponse({ items: [] });
			if (url.includes("/api/v1/chatrooms")) return jsonResponse({ rooms: [] });
		},
		onMessage: (msg, node) => {
			if (!("id" in msg)) return;
			const ok = (res: unknown) => (reply(node, msg.id, res), true);
			switch (msg.type) {
				case "git.status":
					return ok({ top: REPO, branch: "main", entries: [{ path: "src/auth.ts", x: ".", y: "M", conflict: false }], truncated: false });
				case "fs.read": {
					const data = diskFiles.get(msg.path) ?? MOD_AUTH;
					return ok({
						encoding: "utf8",
						data,
						stat: { size: data.length, mtimeMs: 100, hash: data.length.toString(16).padStart(64, "a") },
					});
				}
				case "fs.write":
					diskFiles.set(msg.path, msg.data);
					return ok({ stat: { size: msg.data.length, mtimeMs: 200, hash: msg.data.length.toString(16).padStart(64, "b") } });
				case "fs.gitShow":
					return ok({ encoding: "utf8", data: ORIG_AUTH });
				case "fs.readDir":
					return ok({ entries: [{ name: "src", kind: "dir", size: 0, mtimeMs: 1 }], truncated: false });
				case "fs.list":
					return ok({ paths: ["src/auth.ts", "src/app.ts"], truncated: false, source: "git" });
				case "fs.watch":
					return ok({ watch: `w-${msg.path}` });
				case "fs.unwatch":
				case "browser.detach":
				case "rtc.close":
					return ok({});
				case "browser.attach":
					reply(node, msg.id, { attached: true, mode: "view_only", url: "https://localhost:5173/login", title: "Login" });
					void node.send({
						type: "browser.frame",
						agentId: msg.agentId,
						frameSeq: 1,
						mimeType: "image/png",
						data: ONE_PIXEL_PNG,
						width: 800,
						height: 600,
						timestamp: Date.now(),
						url: "https://localhost:5173/login",
						title: "Login",
					} as NodeMessage);
					return true;
				case "browser.control":
					reply(node, msg.id, { mode: msg.mode, leaseHolder: msg.mode === "interactive" ? "owner" : undefined });
					void node.send({
						type: "browser.lease_state",
						agentId: msg.agentId,
						mode: msg.mode,
						active: msg.mode === "interactive",
						...(msg.mode === "interactive" ? { holderLabel: "owner" } : {}),
					} as NodeMessage);
					return true;
				case "browser.inspect":
					return ok({
						found: true,
						selector: "button.submit-login",
						tagName: "button",
						text: "Sign In",
						box: { x: 0.4, y: 0.5, width: 0.2, height: 0.08 },
					});
				case "rtc.open":
					return ok({ rtcId: "rtc-1", generation: 1, desktopCapability: "control" });
				case "rtc.control":
					return ok({ mode: msg.mode, leaseHolder: msg.mode === "interactive" ? "owner" : undefined });
				case "term.create": {
					const created = baseTerminal("t-main", {
						title: "zsh",
						cwd: msg.cwd ?? REPO,
						pid: 9002,
						argv: ["/bin/zsh"],
						checkoutId: CHECKOUT_ID,
						worktreePath: REPO,
					});
					terminals.push(created);
					return ok({ terminal: created });
				}
				case "term.rename": {
					const target = terminals.find((t) => t.terminalId === msg.terminalId);
					if (!target) return ok({});
					const updated = { ...target, ...(msg.label ? { label: msg.label } : {}) };
					if (msg.label === null) delete updated.label;
					const idx = terminals.findIndex((t) => t.terminalId === msg.terminalId);
					if (idx >= 0) terminals[idx] = updated;
					return ok({ terminal: updated });
				}
			}
		},
	});

	activeCleanup = async () => {
		ctx.view.unmount();
		ctx.client.dispose();
		await act(() => settle(10));
	};
	await waitForEl("[data-agent-thread='ag-1']", document, firstRender);
	return ctx;
}

beforeEach(() => {
	localStorage.clear();
	monacoMock.reset();
});

afterEach(async () => {
	await activeCleanup?.();
	activeCleanup = undefined;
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
		const strip = q("[data-surface-context-strip]")!;
		expect(strip).not.toBeNull();
		expect(q('[data-surface-chip="code-selection"]', strip)?.textContent).toContain("auth.ts:L12-18");
		expect(q('[data-surface-chip="browser-pin:p1"]', strip)?.textContent).toContain("Pin · button.submit");

		fireEvent.click(q('[data-dismiss-surface-chip="code-selection"]', strip)!);
		expect(onDismiss).toHaveBeenCalledWith("code-selection");

		fireEvent.change(q<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "Fix the submit handler" } });
		fireEvent.click(q("[data-composer-send]")!);

		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
		const payload = onSubmit.mock.calls[0]![0] as { message: string; images: Array<{ mimeType: string; data: string }> };
		for (const part of ["<workspace_context>", 'kind="code-selection"', 'selector="button.submit"', "Fix the submit handler"])
			expect(payload.message).toContain(part);
		expect(payload.message).not.toContain(ONE_PIXEL_PNG);
		expect(payload.images).toEqual([{ type: "image", mimeType: "image/png", data: ONE_PIXEL_PNG }]);
	});
});

describe("Phase 2 Full Studio Wiring in Workspace", () => {
	it("replaces 5-word mode switcher with ModeArcSwitcher, exposes live activity dots, and toggles via mode.switcher shortcut", async () => {
		await mountPhase2Workspace();
		expect(q("[data-major-mode-bar]")).toBeNull();
		const trigger = q<HTMLButtonElement>("[data-mode-switcher-trigger]")!;
		expect(trigger).not.toBeNull();
		expect(trigger.dataset.currentMode).toBe("agent");
		await waitForEl('[data-mode-activity-dot="other"]', trigger);

		const shortcut = { key: "M", code: "KeyM", ctrlKey: true, shiftKey: true, altKey: true };
		fireEvent.keyDown(window, shortcut);
		const overlay = await waitForEl("[data-mode-arc-overlay]");
		expect(q('[data-mode-activity-dot="code"]', overlay)).not.toBeNull();
		expect(FORBIDDEN_SLOP_RE.test(overlay.textContent ?? "")).toBe(false);

		fireEvent.keyDown(window, shortcut);
		await waitGone("[data-mode-arc-overlay]");
	});

	it("wires code-mode fused top bar, Monaco selection chip, hunk Keep/Revert, batched Review notes, bottom terminal drawer, and CompanionAgentPane", async () => {
		const ctx = await mountPhase2Workspace();
		const changedPath = `${REPO}/src/auth.ts`;
		fireEvent.click(q("[data-toggle-highlights]")!);
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-floating-highlights] [data-highlights-summary='changes']"));
		fireEvent.click(await waitForEl<HTMLButtonElement>(`[data-floating-highlights] [data-highlights-file="${changedPath}"]`));

		await waitForEl("[data-workspace-bar] [data-tab-kind='diff']");
		expect(q("[data-tab-strip]")).toBeNull();
		expectAll(["[data-quick-open-bar]", "[data-toggle-code-terminal]", "[data-toggle-companion]"], q("[data-workspace-bar]")!);

		const companion = await waitForEl("[data-companion-agent]");
		expect(q("[data-agent-thread='ag-1']", companion)).not.toBeNull();

		// Switch bound session to ag-2 inside CompanionAgentPane without leaving code-mode
		fireEvent.click(q("[data-companion-session-picker]", companion)!);
		fireEvent.click(await waitForEl('[data-companion-session-option="ag-2"]'));
		await waitForEl("[data-agent-thread='ag-2']", companion);
		expect(currentMode()).toBe("code");

		// Monaco selection -> removable `code-selection` chip -> prompt includes `<workspace_context>`
		await waitFor(() => expect(monacoMock.editors.length).toBeGreaterThan(0), firstRender);
		act(() => monacoMock.editors.at(-1)!.emitSelection(1, 2));
		expect((await waitForEl('[data-surface-chip="code-selection"]', companion)).textContent).toContain("auth.ts:L1-2");

		const companionInput = q<HTMLTextAreaElement>("[data-composer-textarea]", companion)!;
		expect(companionInput.placeholder).toBe("Ask anything…");
		expect(q("[data-diff-review-row]")).not.toBeNull();
		fireEvent.change(companionInput, { target: { value: "Explain this change" } });
		fireEvent.click(q("[data-composer-send]", companion)!);
		await waitForPrompt(ctx.rpcCalls, "ag-2", (msg) => msg.includes("<workspace_context>") && msg.includes("Explain this change"));

		fireEvent.click(q('[data-dismiss-surface-chip="code-selection"]', companion)!);
		await waitGone('[data-surface-chip="code-selection"]', companion);

		// DiffTab Hunk Keep / Revert (2 hunks: line 2 and line 4)
		const [firstHunkId, secondHunkId] = await waitFor(() => {
			const els = document.querySelectorAll<HTMLElement>("[data-diff-hunk]");
			if (els.length < 2) throw new Error("expected 2 diff hunks");
			return [els[0]!.dataset.diffHunk!, els[1]!.dataset.diffHunk!] as const;
		});
		fireEvent.click(q(`[data-hunk-keep="${firstHunkId}"]`)!);
		await waitGone(`[data-diff-hunk="${firstHunkId}"]`);

		fireEvent.click(q(`[data-hunk-revert="${secondHunkId}"]`)!);
		await waitFor(() =>
			expect(
				ctx.rpcCalls.some((m) => m.type === "fs.write" && m.path === changedPath && m.data === "line 1\nnew auth\nline 3\nold tail\n"),
			).toBe(true),
		);

		// Batched Inline Review Notes: add note -> neutral card -> Send to Agent
		fireEvent.click(q("[data-add-review-note]")!);
		fireEvent.change(await waitForEl<HTMLInputElement>("[data-review-note-input]"), {
			target: { value: "Validate null token before parsing" },
		});
		fireEvent.click(q("[data-review-note-submit]")!);

		const reviewCard = await waitForEl("[data-review-comments-card]");
		expect(reviewCard.textContent).toContain("Review notes (1)");
		fireEvent.click(q("[data-send-review-comments]", reviewCard)!);
		await waitForPrompt(ctx.rpcCalls, "ag-2", (msg) => msg.includes("Validate null token before parsing"));
		await waitGone("[data-review-comments-card]");

		// Collapsible bottom Xterm drawer reusing existing terminal `t-1`, with inline Rename
		expect(q("[data-code-terminal-drawer]")).toBeNull();
		fireEvent.click(q("[data-workspace-bar] [data-toggle-code-terminal]")!);
		const drawer = await waitForEl("[data-code-terminal-drawer]");
		expect(drawer.className).toContain("h-[180px]");
		expect(q('[data-code-terminal-slot="t-1"]', drawer)).not.toBeNull();
		fireEvent.click(q("[data-code-terminal-rename]", drawer)!);
		const drawerRenameInput = await waitForEl<HTMLInputElement>("[data-inline-rename]", drawer);
		fireEvent.change(drawerRenameInput, { target: { value: "Dev Server" } });
		fireEvent.keyDown(drawerRenameInput, { key: "Enter" });
		await waitFor(() => {
			expect(ctx.rpcCalls.some((m) => m.type === "term.rename" && m.terminalId === "t-1" && m.label === "Dev Server")).toBe(true);
			expect(drawer.textContent).toContain("Dev Server");
		});

		// Main-pane terminal in Code mode shows TabStrip without duplicate CodeTopTabs (single-home Surface Ownership)
		fireEvent.keyDown(window, { key: "`", ctrlKey: true, shiftKey: true });
		await waitFor(() => {
			expect(q("[data-tab-strip]")).not.toBeNull();
			expect(q("[data-code-top-tabs]")).toBeNull();
		});
		// Close drawer so rest of flow continues cleanly
		fireEvent.click(q("[data-code-terminal-close]", drawer)!);
		await waitGone("[data-code-terminal-drawer]");

		// Collapse and re-open CompanionAgentPane via top strip
		fireEvent.click(q("[data-workspace-bar] [data-toggle-companion]")!);
		await waitGone("[data-companion-agent]");
		fireEvent.click(q("[data-workspace-bar] [data-toggle-companion]")!);
		await waitForEl("[data-companion-agent]");

		// Return Code -> Agent via ModeArcSwitcher, ActivityRail icon, and Companion expand button
		await switchMode("agent");
		await waitFor(() => {
			expect(currentMode()).toBe("agent");
			expect(q("[data-companion-agent]")).toBeNull();
			expect(q("[data-agent-thread='ag-2']")).not.toBeNull();
		});

		await switchMode("code");
		await waitFor(() => expect(currentMode()).toBe("code"));
		fireEvent.click(q('[data-rail-domain="agents"]')!);
		await waitFor(() => expect(currentMode()).toBe("agent"));

		await switchMode("code");
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-companion-expand]"));
		await waitFor(() => expect(currentMode()).toBe("agent"));
		expect(FORBIDDEN_SLOP_RE.test(document.body.textContent ?? "")).toBe(false);
	});

	it("wires browser-mode sidebar, fused 40px strip, VisualPinOverlay -> browser.inspect chip, Hand Back & Continue, and console error ask", async () => {
		const ctx = await mountPhase2Workspace();
		await switchMode("browser");
		await waitForEl("[data-browser-sidebar]");
		await waitForEl('[data-browser-tab="ag-1"][data-control-mode="view_only"]');
		await waitForEl('[data-browser-frame="1"]');
		expect(q('[data-browser-tab="ag-1"] header')).toBeNull();
		expect(q("[data-tab-strip]")).toBeNull();
		expect(q("[data-companion-agent]")).not.toBeNull();

		const topBar = q("[data-workspace-bar]")!;
		expectAll(["[data-browser-url]", "[data-browser-reload]", "[data-browser-lease-toggle]", "[data-browser-pin-toggle]"], topBar);

		fireEvent.click(q("[data-browser-pin-toggle]", topBar)!);
		const pinOverlay = await waitForEl('[data-visual-pin-overlay="point"]');
		mockOverlayRect(pinOverlay);
		fireEvent.pointerDown(pinOverlay, { pointerId: 1, button: 0, clientX: 200, clientY: 100 });
		fireEvent.pointerUp(pinOverlay, { pointerId: 1, button: 0, clientX: 200, clientY: 100 });

		await waitFor(() =>
			expect(
				ctx.rpcCalls.some(
					(m) => m.type === "browser.inspect" && m.agentId === "ag-1" && Math.abs(m.x - 0.5) < 0.01 && Math.abs(m.y - 0.5) < 0.01,
				),
			).toBe(true),
		);
		expect((await waitForEl("[data-browser-sidebar] [data-browser-pin-row]")).textContent).toContain("button.submit-login");
		await waitForEl('[data-companion-agent] [data-surface-chip-kind="browser-pin"]');

		// Take Control -> Hand Back & Continue
		fireEvent.click(q("[data-browser-lease-toggle]", topBar)!);
		await waitForEl('[data-browser-tab="ag-1"][data-control-mode="interactive"]');
		await waitFor(() => expect(q("[data-browser-lease-toggle]", topBar)?.textContent).toContain("Hand Back & Continue"));

		fireEvent.click(q("[data-browser-lease-toggle]", topBar)!);
		await waitForEl('[data-browser-tab="ag-1"][data-control-mode="view_only"]');
		await waitForPrompt(ctx.rpcCalls, "ag-1", (msg) => msg === "Handed browser control back — please continue.");

		// Console error row -> clicking sends error to bound Companion Agent
		await act(async () => {
			await ctx.fake.send({
				type: "agent.event",
				agentId: "ag-1",
				event: { type: "browser_console_error", message: "TypeError: Cannot read properties of null", source: "login.ts", line: 42 },
			} as NodeMessage);
			await settle(10);
		});
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-browser-sidebar] [data-browser-console-row]"));
		await waitForPrompt(ctx.rpcCalls, "ag-1", (msg) => msg.includes("TypeError: Cannot read properties of null"));
		expect(FORBIDDEN_SLOP_RE.test(document.body.textContent ?? "")).toBe(false);
	});

	it("wires desktop-mode sidebar, fused 40px strip, VisualPinOverlay region snapshot -> sidebar + Companion chip, and zero double bar", async () => {
		await mountPhase2Workspace();
		await switchMode("desktop");
		await waitForEl("[data-desktop-sidebar]");
		await waitForEl('[data-desktop-tab="n1"]');
		expect(q('[data-desktop-tab="n1"] header')).toBeNull();
		expect(q("[data-tab-strip]")).toBeNull();
		expect(q("[data-companion-agent]")).not.toBeNull();

		const topBar = q("[data-workspace-bar]")!;
		const label = q("[data-desktop-header-label]", topBar)?.textContent;
		expect(label).toContain("mac");
		expect(label).toContain("Display 1");
		expectAll(
			["[data-desktop-transport]", "[data-desktop-lease-toggle]", "[data-desktop-clipboard-trigger]", "[data-desktop-snapshot-toggle]"],
			topBar,
		);

		fireEvent.click(q("[data-desktop-snapshot-toggle]", topBar)!);
		const regionOverlay = await waitForEl('[data-visual-pin-overlay="region"]');
		mockOverlayRect(regionOverlay);
		fireEvent.pointerDown(regionOverlay, { pointerId: 1, button: 0, clientX: 40, clientY: 20 });
		fireEvent.pointerMove(regionOverlay, { pointerId: 1, clientX: 240, clientY: 120 });
		fireEvent.pointerUp(regionOverlay, { pointerId: 1, button: 0, clientX: 240, clientY: 120 });

		await waitForEl("[data-desktop-sidebar] [data-desktop-snapshot-row]");
		await waitForEl('[data-companion-agent] [data-surface-chip-kind="desktop-frame"]');
		expect(FORBIDDEN_SLOP_RE.test(document.body.textContent ?? "")).toBe(false);
	});

	it("releases rtc.control (view_only) and fires onHandBackAndContinue on DesktopTab controller handBackAndContinue", async () => {
		const { client, rpcCalls } = await connectFakeClient({
			nodeId: "n1",
			nodeName: "mac-studio",
			onMessage: (msg, node) => {
				if (!("id" in msg)) return;
				if (msg.type === "rtc.open") return (reply(node, msg.id, { rtcId: "rtc-hb", generation: 1, desktopCapability: "control" }), true);
				if (msg.type === "rtc.control") return (reply(node, msg.id, { mode: msg.mode }), true);
				if (msg.type === "rtc.close") return (reply(node, msg.id, {}), true);
			},
		});

		const offer = {
			type: "offer",
			sdp: `v=0\r\na=fingerprint:sha-256 ${"AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:".repeat(2).slice(0, -1)}\r\n`,
		};
		const fakePc = {
			connectionState: "connected",
			localDescription: offer,
			createDataChannel: () => ({ label: "desktop-input/1", readyState: "open", send: vi.fn(), close: vi.fn() }),
			addTransceiver: vi.fn(),
			createOffer: async () => offer,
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

		await waitFor(() => expect(rpcCalls.some((m) => m.type === "rtc.open")).toBe(true));
		await act(() => controllerRef.current?.setControl("interactive", false));
		await waitFor(() =>
			expect(rpcCalls).toContainEqual(expect.objectContaining({ type: "rtc.control", rtcId: "rtc-hb", mode: "interactive" })),
		);

		await act(() => controllerRef.current?.handBackAndContinue());
		await waitFor(() =>
			expect(rpcCalls).toContainEqual(expect.objectContaining({ type: "rtc.control", rtcId: "rtc-hb", mode: "view_only" })),
		);
		expect(onHandBack).toHaveBeenCalledTimes(1);
		client.dispose();
	});
});
