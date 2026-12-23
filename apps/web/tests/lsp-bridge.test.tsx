/**
 * RFC-011 Step 3 acceptance tests — running against UNMOCKED `monaco-editor@0.57.0`
 * (NEVER mocking `../src/nodes/monaco/setup`):
 * - `resolveLspLanguageId`, full LSP <-> Monaco enum/coordinate adapters, `clipReadOnlyPreviewRange`
 * - Exhaustive transport-expiry `AbortController` across ALL 13 `lsp.*` RPCs on a real `NodeChannel`
 *   + send-bound `<= 1.0 MiB` byte budget holding credits until `sendPromise` settles (zero unhandledRejection!)
 * - Document sync: `commitState = "unknown"` on timeout vs `"known"` on `busy`, typing-during-`fs.write`
 *   Case 1 / Case 2a / Case 2b (`skipDidSave: true`), versioned `diagPubSeq` ABA, `diagnostics_evicted`
 *   1-click `recheckDiagnostics()`, CRLF expansion `LSP · Too large`, universal `!binding.inSync` guard
 * - Dynamic `triggerCharacters` provider dispose & re-register, `LocationLink` (`uri`, NOT `targetUri`),
 *   `isTrusted: false` markdown, SignatureHelp defaults, binding-fenced `pika.lsp.applyCodeAction`
 * - Disjoint-URI `?hoverId=` `ITextModelService` (via real `StandaloneServices`), split-editor capture-phase
 *   attribution + shared `targetKey` fetch + independent cancellation + mid-fetch tab-open + `registerEditorOpener`
 * - Unified Pika References/Peek drawer, overridden node-scoped `F8`/`Shift+F8`, `LspTargetTab` workspace
 *   lifecycle (`closeTab`/`closeOthers` auto-forget, `storeWorkspace` drop), `LspStatusPill`, and `N-1` hint.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NodeLspSettingsPanel } from "../src/components/settings/NodeLspSettingsPanel";
import {
	buildEditorContextMenuItems,
	buildNodeFileUri,
	modelRegistry,
	normalizeTextForModel,
	parseNodeFileUri,
} from "../src/nodes/CodeEditor";
import { NodeChannel, NodeRequestError } from "../src/nodes/channel";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { reply } from "./support/workspace";
import {
	isLspCallerAbortError,
	isLspTransportTimeoutError,
	type LspClientChannelLike,
	NodeLspClient,
} from "../src/nodes/client/lsp";
import type { NodesClient, NodeView } from "../src/nodes/client";
import type { LspRequestType, NodeEvent, Requests, Results } from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import { clearActiveEditorStatus, formatEditorLanguageLabel, setActiveEditorStatus } from "../src/nodes/editor-status";
import type { NodeFiles } from "../src/nodes/files";
import { resolveLspLanguageId } from "../src/nodes/language";
import { setLspBridge } from "../src/nodes/lsp-bridge-handle";
import {
	buildPreviewFileUri,
	buildReadOnlyTargetUri,
	clipReadOnlyPreviewRange,
	LspBridge,
	lspCompletionItemKindToMonaco,
	lspPosToMonaco,
	lspRangeToMonaco,
	lspSeverityToMonaco,
	monacoCompletionTriggerToLsp,
	monacoPosToLsp,
	monacoRangeToLsp,
	monacoSeverityToLsp,
	monacoSignatureTriggerToLsp,
	sha256TextHex,
	stripHoverIdFromUri,
} from "../src/nodes/monaco/lspBridge";
import { monaco } from "../src/nodes/monaco/setup";
import { CodeStatusBar } from "../src/nodes/workspace/CodeStatusBar";
import { LspReferenceDrawer } from "../src/nodes/workspace/LspReferenceDrawer";
import { LspStatusPill } from "../src/nodes/workspace/LspStatusPill";
import { LspTargetHeader } from "../src/nodes/workspace/LspTargetView";
import {
	addTab,
	closeOthers,
	closeTab,
	createWorkspace,
	fileTab,
	lspTargetTab,
	reopenClosed,
	restoreWorkspace,
	storeWorkspace,
} from "../src/nodes/workspace/model";
import type { SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";

// Real Monaco 0.57.0 internal service registries (never mocked!)
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices";
import { ILanguageFeaturesService } from "monaco-editor/editor/common/services/languageFeatures";
import { ITextModelService } from "monaco-editor/editor/common/services/resolverService";
import { CommandsRegistry } from "monaco-editor/platform/commands/common/commands";

const NODE_A = "550e8400-e29b-41d4-a716-446655440001";
const NODE_B = "550e8400-e29b-41d4-a716-446655440002";

const activeBridges: LspBridge[] = [];

function createBridge(
	host: Partial<ConstructorParameters<typeof LspBridge>[0]> = {},
): LspBridge {
	const bridge = new LspBridge({
		openFileTab: host.openFileTab ?? vi.fn(),
		openReadOnlyTargetTab: host.openReadOnlyTargetTab ?? vi.fn(),
		...(host.onFixWithAgent ? { onFixWithAgent: host.onFixWithAgent } : {}),
	});
	activeBridges.push(bridge);
	return bridge;
}

function disposeAllMonacoModels(): void {
	for (const model of monaco.editor.getModels()) {
		const markers = monaco.editor.getModelMarkers({ resource: model.uri });
		for (const owner of new Set(markers.map((m) => m.owner))) {
			monaco.editor.setModelMarkers(model, owner, []);
		}
		if (!model.isDisposed()) model.dispose();
	}
}

afterEach(() => {
	cleanup();
	clearActiveEditorStatus();
	setLspBridge(null);
	for (const b of activeBridges.splice(0)) b.dispose();
	modelRegistry.pruneModels(NODE_A, new Set());
	modelRegistry.pruneModels(NODE_B, new Set());
	disposeAllMonacoModels();
});

// ---------------------------------------------------------------------------------------------------------------
// Helpers: Mockable LspClientChannelLike & Lightweight Mounted Editor Harness

interface RecordedRpc {
	type: LspRequestType;
	params: Record<string, unknown>;
	requestId: string;
	signal?: AbortSignal;
}

class FakeLspChannel implements LspClientChannelLike {
	state: { kind: string; welcome?: { capabilities?: readonly string[] } };
	#eventListeners = new Set<(event: NodeEvent) => void>();
	#stateListeners = new Set<(state: { kind: string }) => void>();
	#reqSeq = 0;
	readonly calls: RecordedRpc[] = [];
	readonly notices: Array<{ type: string; [k: string]: unknown }> = [];
	handler: (
		type: LspRequestType,
		params: Record<string, unknown>,
		requestId: string,
		signal?: AbortSignal,
	) => { promise: Promise<unknown>; sendPromise?: Promise<void> };

	constructor(
		capabilities: readonly string[] = ["lsp"],
		handler?: FakeLspChannel["handler"],
	) {
		this.state = { kind: "ready", welcome: { capabilities } };
		this.handler =
			handler ??
			(() => ({
				promise: Promise.resolve({}),
				sendPromise: Promise.resolve(),
			}));
	}

	requestCancelable<K extends LspRequestType>(
		type: K,
		params: Requests[K],
		signal?: AbortSignal,
	): { requestId: string; promise: Promise<Results[K]>; sendPromise: Promise<void> } {
		const requestId = `r${++this.#reqSeq}`;
		this.calls.push({ type, params: params as Record<string, unknown>, requestId, ...(signal ? { signal } : {}) });
		const res = this.handler(type, params as Record<string, unknown>, requestId, signal);
		const sendPromise = res.sendPromise ?? Promise.resolve();
		sendPromise.catch(() => {});
		return {
			requestId,
			promise: res.promise as Promise<Results[K]>,
			sendPromise,
		};
	}

	async notify(notice: { type: "lsp.focus" | "lsp.cancel"; [k: string]: unknown }): Promise<void> {
		this.notices.push(notice);
	}

	onEvent(listener: (event: NodeEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	onState(listener: (state: { kind: string }) => void): () => void {
		this.#stateListeners.add(listener);
		return () => this.#stateListeners.delete(listener);
	}

	emitEvent(event: NodeEvent): void {
		for (const l of [...this.#eventListeners]) l(event);
	}

	setState(kind: string, capabilities?: readonly string[]): void {
		this.state = { kind, ...(capabilities ? { welcome: { capabilities } } : {}) };
		for (const l of [...this.#stateListeners]) l({ kind });
	}
}

interface FakeMountedEditor {
	editor: monaco.editor.IStandaloneCodeEditor;
	domNode: HTMLDivElement;
	setModel(m: monaco.editor.ITextModel | null): void;
	setPosition(pos: monaco.Position): void;
	setFocused(focused: boolean): void;
	fireScroll(): void;
	fireBlur(): void;
	fireMouseLeave(): void;
	fireKeyUp(key: string): void;
	fireDispose(): void;
	addedActions: Map<string, monaco.editor.IActionDescriptor>;
}

function createFakeEditor(initialModel: monaco.editor.ITextModel | null = null): FakeMountedEditor {
	let model = initialModel;
	let pos = new monaco.Position(1, 1);
	let focused = false;
	const domNode = document.createElement("div");
	const addedActions = new Map<string, monaco.editor.IActionDescriptor>();

	const listeners = {
		dispose: new Set<() => void>(),
		model: new Set<() => void>(),
		content: new Set<() => void>(),
		scroll: new Set<(e: { scrollTopChanged: boolean; scrollLeftChanged: boolean }) => void>(),
		blur: new Set<() => void>(),
		focus: new Set<() => void>(),
		mouseLeave: new Set<() => void>(),
		mouseDown: new Set<() => void>(),
		keyDown: new Set<(e: { browserEvent?: { key?: string } }) => void>(),
		keyUp: new Set<(e: { browserEvent?: { key?: string } }) => void>(),
	};

	const mkSub = <T extends (...args: never[]) => void>(set: Set<T>) => (cb: T) => {
		set.add(cb);
		return { dispose: () => set.delete(cb) };
	};

	const editor = {
		getDomNode: () => domNode,
		getModel: () => model,
		getPosition: () => pos,
		setPosition: (p: monaco.IPosition) => {
			pos = new monaco.Position(p.lineNumber, p.column);
		},
		hasTextFocus: () => focused,
		focus: () => {
			focused = true;
			for (const l of listeners.focus) l();
		},
		trigger: vi.fn(),
		getTargetAtClientPoint: () => ({ position: pos }),
		onDidDispose: mkSub(listeners.dispose),
		onDidChangeModel: mkSub(listeners.model),
		onDidChangeModelContent: mkSub(listeners.content),
		onDidScrollChange: mkSub(listeners.scroll),
		onDidBlurEditorText: mkSub(listeners.blur),
		onDidFocusEditorText: mkSub(listeners.focus),
		onMouseLeave: mkSub(listeners.mouseLeave),
		onMouseDown: mkSub(listeners.mouseDown),
		onKeyDown: mkSub(listeners.keyDown),
		onKeyUp: mkSub(listeners.keyUp),
		addAction: (desc: monaco.editor.IActionDescriptor) => {
			addedActions.set(desc.id, desc);
			return { dispose: () => addedActions.delete(desc.id) };
		},
		getAction: (id: string) => {
			const desc = addedActions.get(id);
			return desc ? { id: desc.id, run: () => desc.run(editor as unknown as monaco.editor.ICodeEditor) } : null;
		},
		addCommand: vi.fn(),
	} as unknown as monaco.editor.IStandaloneCodeEditor;

	return {
		editor,
		domNode,
		addedActions,
		setModel(m) {
			model = m;
			for (const l of listeners.model) l();
		},
		setPosition(p) {
			pos = p;
		},
		setFocused(f) {
			focused = f;
			if (f) for (const l of listeners.focus) l();
			else for (const l of listeners.blur) l();
		},
		fireScroll() {
			for (const l of listeners.scroll) l({ scrollTopChanged: true, scrollLeftChanged: false });
		},
		fireBlur() {
			focused = false;
			for (const l of listeners.blur) l();
		},
		fireMouseLeave() {
			for (const l of listeners.mouseLeave) l();
		},
		fireKeyUp(key) {
			for (const l of listeners.keyUp) l({ browserEvent: { key } });
		},
		fireDispose() {
			for (const l of listeners.dispose) l();
		},
	};
}

function makeCancelToken(cancelled = false): monaco.CancellationToken {
	return {
		isCancellationRequested: cancelled,
		onCancellationRequested: () => ({ dispose() {} }),
	};
}

function makeReadyNodeView(nodeId: string, capabilities: readonly string[]): NodeView {
	return {
		info: {
			id: nodeId,
			name: "test-node",
			online: true,
			version: "0.4.1",
		},
		epoch: 1,
		listed: true,
		terminals: [],
		link: {
			kind: "ready",
			nodeFingerprint: "aa".repeat(32),
			welcome: {
				type: "welcome",
				protocolVersion: 1,
				nodeVersion: "0.4.1",
				home: "/Users/test",
				platform: "darwin",
				capabilities: [...capabilities],
				role: "admin",
				maxFrameBytes: 1024 * 1024,
			} as unknown as Extract<NodeView["link"], { kind: "ready" }>["welcome"],
		},
	} as unknown as NodeView;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Language ID, Enum & Coordinate Adapters, `clipReadOnlyPreviewRange`, & Disjoint URIs

describe("RFC-011 Step 3 — adapters, URIs, and unmocked Monaco 0.57.0 bridge", () => {
	it("maps resolveLspLanguageId, LSP <-> Monaco enums, coordinates, clipReadOnlyPreviewRange, and disjoint URIs", () => {
		expect(resolveLspLanguageId("/repo/App.tsx", "typescript")).toBe("typescriptreact");
		expect(resolveLspLanguageId("/repo/App.jsx", "javascript")).toBe("javascriptreact");
		expect(resolveLspLanguageId("/repo/index.ts", "typescript")).toBe("typescript");
		expect(resolveLspLanguageId("/repo/main.mts", "typescript")).toBe("typescript");
		expect(resolveLspLanguageId("/repo/mod.mjs", "javascript")).toBe("javascript");
		expect(resolveLspLanguageId("/repo/script.py", "python")).toBe("python");
		expect(resolveLspLanguageId("/repo/lib.rs", "rust")).toBe("rust");
		expect(resolveLspLanguageId("/repo/README.md", "markdown")).toBeUndefined();

		// Severity round-trip
		expect(lspSeverityToMonaco(1)).toBe(8);
		expect(lspSeverityToMonaco(2)).toBe(4);
		expect(lspSeverityToMonaco(3)).toBe(2);
		expect(lspSeverityToMonaco(4)).toBe(1);
		expect(monacoSeverityToLsp(8 as monaco.MarkerSeverity)).toBe(1);
		expect(monacoSeverityToLsp(4 as monaco.MarkerSeverity)).toBe(2);
		expect(monacoSeverityToLsp(2 as monaco.MarkerSeverity)).toBe(3);
		expect(monacoSeverityToLsp(1 as monaco.MarkerSeverity)).toBe(4);

		// Triggers & CompletionItemKind (including Snippet 15 -> 28 in Monaco 0.57.0!)
		expect(monacoCompletionTriggerToLsp(0)).toBe(1);
		expect(monacoCompletionTriggerToLsp(1)).toBe(2);
		expect(monacoCompletionTriggerToLsp(2)).toBe(3);
		expect(monacoSignatureTriggerToLsp(1)).toBe(1);
		expect(monacoSignatureTriggerToLsp(2)).toBe(2);
		expect(monacoSignatureTriggerToLsp(3)).toBe(3);
		expect(lspCompletionItemKindToMonaco(15)).toBe(28);
		expect(lspCompletionItemKindToMonaco(2)).toBe(0);
		expect(lspCompletionItemKindToMonaco(3)).toBe(1);
		expect(lspCompletionItemKindToMonaco(999)).toBe(18);

		// 0-based <-> 1-based Position & Range
		expect(lspPosToMonaco({ line: 0, character: 0 })).toEqual({ lineNumber: 1, column: 1 });
		expect(monacoPosToLsp({ lineNumber: 1, column: 1 })).toEqual({ line: 0, character: 0 });
		const r = lspRangeToMonaco({ start: { line: 0, character: 2 }, end: { line: 3, character: 5 } });
		expect(monacoRangeToLsp(r)).toEqual({ start: { line: 0, character: 2 }, end: { line: 3, character: 5 } });

		// `clipReadOnlyPreviewRange` resets startColumn = 1 whenever wireRange.start.line + 1 < startLine
		// so `range` ALWAYS contains `targetSelectionRange` on multiline lib.dom.d.ts declarations!
		const multilineDecl = {
			start: { line: 98, character: 14 }, // 1-based line 99 < startLine 100
			end: { line: 125, character: 2 }, // 1-based line 126 > startLine + 15 (115)
		};
		const selRange = {
			start: { line: 99, character: 6 }, // 1-based line 100
			end: { line: 99, character: 12 },
		};
		const clippedRange = clipReadOnlyPreviewRange(multilineDecl, 100, 16);
		const clippedSel = clipReadOnlyPreviewRange(selRange, 100, 16);
		expect(clippedRange.startLineNumber).toBe(1);
		expect(clippedRange.startColumn).toBe(1); // MUST reset to 1, NOT 15!
		expect(clippedRange.endLineNumber).toBe(16);
		expect(clippedRange.endColumn).toBe(Number.MAX_SAFE_INTEGER);
		expect(clippedRange.containsRange(clippedSel)).toBe(true);

		// Disjoint URIs & `#`/`?` filename preservation across stripHoverIdFromUri
		const trickyPath = "/repo/file#1?q=2.ts";
		const liveUri = buildNodeFileUri(NODE_A, trickyPath);
		const previewUri = buildPreviewFileUri(NODE_A, trickyPath, "h42");
		const roUri = buildReadOnlyTargetUri(NODE_A, trickyPath, { start: 100, targetLine: 100, hoverId: "h43" });
		expect(liveUri.scheme).toBe("pika-node");
		expect(liveUri.query).toBe("");
		expect(previewUri.scheme).toBe("pika-preview");
		expect(roUri.scheme).toBe("pika-readonly");
		expect(stripHoverIdFromUri(previewUri).targetUri.path).toBe(`/fs${trickyPath}`);
		expect(stripHoverIdFromUri(previewUri).targetUri.query).toBe("");
		expect(stripHoverIdFromUri(roUri).targetUri.query).toBe("start=100&targetLine=100");
		expect(parseNodeFileUri(liveUri)).toEqual({ nodeId: NODE_A, path: trickyPath });
	});

	// ---------------------------------------------------------------------------------------------------------------
	// 2. Exhaustive 13-RPC Transport Expiry on REAL `NodeChannel` + Send-Bound `<= 1.0 MiB` Byte Budget

	it("aborts all 13 lsp.* RPCs with 'lsp_transport_timeout' on a real NodeChannel without leaking pending requests or breaking unrelated RPCs", async () => {
		const prevCrypto = globalThis.crypto;
		vi.stubGlobal("crypto", nodeCrypto);
		try {
			const [client, fakeNode] = await Promise.all([clientIdentity(new MemoryKeyStore()), FakeNode.create(NODE_A)]);
			const baseWelcome = fakeNode.welcome.bind(fakeNode);
			fakeNode.welcome = () => ({ ...baseWelcome(), capabilities: ["terminal", "files", "lsp"] });
			fakeNode.allowed.add(client.fingerprint);

			const droppedLspReqIds: string[] = [];
			fakeNode.onMessage = (msg, node) => {
				if (msg.type === "term.list") {
					reply(node, msg.id, { terminals: [] });
				} else if (msg.type.startsWith("lsp.") && "id" in msg && typeof msg.id === "string") {
					// Simulate hung LSP RPC (never reply) so NodeChannel.requestCancelable hits expiryController abort!
					droppedLspReqIds.push(msg.id);
				}
			};

			const channel = new NodeChannel(fakeNode.route(), { identity: client, pinned: fakeNode.identity.fingerprint });
			await channel.start();
			await settle();
			expect(channel.state.kind).toBe("ready");

			const lsp = new NodeLspClient(NODE_A, channel, {
				defaultTimeoutMs: 25,
				restartTimeoutMs: 35,
			});

			const hash = "a".repeat(64);
			const all13Calls: Array<{ name: LspRequestType; run: () => Promise<unknown> }> = [
				{ name: "lsp.status", run: () => lsp.status() },
				{
					name: "lsp.open",
					run: () =>
						lsp.open({
							filePath: "/repo/a.ts",
							languageId: "typescript",
							bindingId: "b1",
							docVersion: 1,
							bufHash: hash,
							text: "const a = 1;",
							visible: true,
						}),
				},
				{
					name: "lsp.change",
					run: () =>
						lsp.change({
							projectRoot: "/repo",
							filePath: "/repo/a.ts",
							bindingId: "b1",
							docVersion: 2,
							text: "const a = 2;",
							resultHash: hash,
						}),
				},
				{
					name: "lsp.save",
					run: () =>
						lsp.save({
							projectRoot: "/repo",
							filePath: "/repo/a.ts",
							bindingId: "b1",
							savedDocVersion: 2,
							savedBufHash: hash,
						}),
				},
				{ name: "lsp.close", run: () => lsp.close({ bindingId: "b1" }) },
				{
					name: "lsp.request",
					run: () =>
						lsp.request({
							projectRoot: "/repo",
							filePath: "/repo/a.ts",
							bindingId: "b1",
							docVersion: 2,
							method: "hover",
							position: { line: 0, character: 0 },
						}),
				},
				{ name: "lsp.read_target", run: () => lsp.readTarget({ path: "/lib/lib.dom.d.ts", startLine: 1, maxLines: 16 }) },
				{ name: "lsp.restart", run: () => lsp.restart({ projectRoot: "/repo", serverId: "vtsls" }) },
				{ name: "lsp.trust_root", run: () => lsp.trustRoot({ projectRoot: "/repo", serverId: "rust-analyzer", trusted: true }) },
				{ name: "lsp.config_set", run: () => lsp.configSet({ installPolicy: "prompt" }) },
				{ name: "lsp.install", run: () => lsp.install("vtsls") },
				{ name: "lsp.install_cancel", run: () => lsp.installCancel("vtsls") },
				{ name: "lsp.uninstall", run: () => lsp.uninstall("vtsls") },
			];

			for (const item of all13Calls) {
				let caught: unknown;
				try {
					await item.run();
				} catch (err) {
					caught = err;
				}
				expect(isLspTransportTimeoutError(caught), `${item.name} must reject with lsp_transport_timeout`).toBe(true);
				// Unrelated RPC on the same long-lived REAL NodeChannel stays healthy!
				await expect(channel.request("term.list", {})).resolves.toEqual({ terminals: [] });
			}

			// Late reply for an already-expired requestId is cleanly ignored without closing or disturbing NodeChannel!
			expect(droppedLspReqIds.length).toBeGreaterThanOrEqual(13);
			reply(fakeNode, droppedLspReqIds[0]!, { stale: true });
			await settle();
			expect(channel.state.kind).toBe("ready");
			await expect(channel.request("term.list", {})).resolves.toEqual({ terminals: [] });

			// Wait for fire-and-forget `lsp.close` & admin reconcile `lsp.status` timeouts to settle cleanly
			await new Promise((r) => setTimeout(r, 60));
			await settle();
			expect(fakeNode.received.some((m) => m.type === "lsp.close")).toBe(true);

			// 20 consecutive caller-aborted requests emit `lsp.cancel` and leave `inFlightRequestCount === 0`
			const cancelsBefore = fakeNode.received.filter((m) => m.type === "lsp.cancel").length;
			for (let i = 0; i < 20; i++) {
				const ac = new AbortController();
				const p = lsp.request(
					{
						projectRoot: "/repo",
						filePath: "/repo/a.ts",
						bindingId: "b1",
						docVersion: 1,
						method: "hover",
						position: { line: 0, character: i },
					},
					ac.signal,
				);
				// Yield one microtask so `#acquireOutboundBytes` completes and `requestCancelable` registers `onCallerAbort`
				await Promise.resolve();
				ac.abort("cursor_moved");
				await expect(p).rejects.toSatisfy((err: unknown) => isLspCallerAbortError(err));
			}
			await settle();
			expect(fakeNode.received.filter((m) => m.type === "lsp.cancel").length - cancelsBefore).toBe(20);
			expect(lsp.inFlightRequestCount).toBe(0);
			expect(channel.state.kind).toBe("ready");

			lsp.dispose();
			channel.close();
		} finally {
			vi.stubGlobal("crypto", prevCrypto);
		}
	});

	it("holds <= 1.0 MiB outbound byte credits until sendPromise settles even after premature RPC expiry (zero unhandledRejection)", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			let rejectSend!: (err: Error) => void;
			const stalledSend = new Promise<void>((_res, rej) => {
				rejectSend = rej;
			});

			let callIdx = 0;
			const ch = new FakeLspChannel(["lsp"], (_type, _params, _id, signal) => {
				callIdx++;
				if (callIdx === 1) {
					const promise = new Promise((_res, rej) => {
						signal?.addEventListener("abort", () => {
							rej(new DOMException(String(signal.reason || "aborted"), "AbortError"));
						});
					});
					return { promise, sendPromise: stalledSend };
				}
				return {
					promise: Promise.resolve({
						provisioningSupported: true,
						supportedMethods: ["hover"],
						policy: "prompt",
						servers: [],
						catalog: [],
					}),
					sendPromise: Promise.resolve(),
				};
			});

			const lsp = new NodeLspClient(NODE_A, ch, {
				defaultTimeoutMs: 25,
				maxOutboundBytes: 1024,
			});

			// 1. First request consumes almost the full 1024 B budget and expires while `sendPromise` is STILL STALLED!
			const bigText = "x".repeat(900);
			await expect(
				lsp.open({
					filePath: "/repo/big.ts",
					languageId: "typescript",
					bindingId: "b-stall",
					docVersion: 1,
					bufHash: "b".repeat(64),
					text: bigText,
					visible: true,
				}),
			).rejects.toSatisfy((e: unknown) => isLspTransportTimeoutError(e));

			// Byte budget MUST STILL BE HELD because `stalledSend` hasn't settled!
			expect(lsp.outboundBytesInFlight).toBeGreaterThan(900);

			// 2. A second request exceeding remaining headroom MUST wait behind the stalled send!
			let secondDispatched = false;
			const secondPromise = lsp.status().then((res) => {
				secondDispatched = true;
				return res;
			});
			await new Promise((r) => setTimeout(r, 20));
			expect(secondDispatched).toBe(false);

			// 3. Now reject `stalledSend` AFTER expiry -> credits release, second request completes, ZERO unhandledRejection!
			rejectSend(new Error("socket_backpressure_closed"));
			await expect(secondPromise).resolves.toMatchObject({ policy: "prompt" });
			await new Promise((r) => setTimeout(r, 20));
			expect(lsp.outboundBytesInFlight).toBe(0);
			expect(unhandled).toEqual([]);
			lsp.dispose();
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	// ---------------------------------------------------------------------------------------------------------------
	// 3. Document Sync (`commitState = "unknown"`, Typing-During-Save `onDidSave`, Diag ABA, `diagnostics_evicted`, CRLF)

	it("handles commitState='unknown' undo resync, typing-during-fs.write Case 1/2a/2b, diagnostics ABA, diagnostics_evicted 1-click recheck, CRLF too_large, and universal !inSync guard", async () => {
		let nextChangeMode: "ok" | "timeout" | "busy" = "ok";
		let serverDocVer = 1;
		const saveCalls: Array<Record<string, unknown>> = [];
		const changeCalls: Array<Record<string, unknown>> = [];

		const ch = new FakeLspChannel(["lsp"], (type, params, _id, signal) => {
			if (type === "lsp.open") {
				return {
					promise: Promise.resolve({
						status: "opened",
						serverId: "vtsls",
						projectRoot: "/repo",
						canonicalFilePath: params.filePath,
						docInstanceId: 10,
						serverDocVersion: serverDocVer,
						isOwner: true,
						inSync: true,
						state: "ready",
						source: "bundled",
						version: "0.3.0",
						completionTriggerCharacters: ["."],
						signatureTriggerCharacters: ["("],
					}),
				};
			}
			if (type === "lsp.change") {
				changeCalls.push(params);
				if (nextChangeMode === "timeout") {
					return {
						promise: new Promise((_res, rej) => {
							signal?.addEventListener("abort", () =>
								rej(new DOMException(String(signal.reason || "aborted"), "AbortError")),
							);
						}),
					};
				}
				if (nextChangeMode === "busy") {
					return {
						promise: Promise.reject(new NodeRequestError({ code: "busy", message: "busy" })),
					};
				}
				serverDocVer += 1;
				return {
					promise: Promise.resolve({
						synced: true,
						isOwner: true,
						inSync: true,
						serverDocVersion: serverDocVer,
					}),
				};
			}
			if (type === "lsp.save") {
				saveCalls.push(params);
				return { promise: Promise.resolve({ notified: true }) };
			}
			if (type === "lsp.close") {
				return { promise: Promise.resolve({}) };
			}
			if (type === "lsp.request") {
				return { promise: Promise.resolve({ ok: true, result: { contents: "```ts\nconst x: number\n```" } }) };
			}
			return { promise: Promise.resolve({}) };
		});

		const lsp = new NodeLspClient(NODE_A, ch, { defaultTimeoutMs: 30 });
		const editorStore = new EditorStore();
		const bridge = createBridge();
		bridge.registerNode(NODE_A, lsp, { editorStore });

		const initialText = "const x = 1;\n";
		const entry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/a.ts", path: "/repo/a.ts" }, initialText);
		await bridge.syncFileModel(NODE_A, "/repo/a.ts", entry.model, {
			modelIncarnation: entry.modelIncarnation,
			visible: true,
			localRevision: 1,
		});

		// A. `busy` error preserves `commitState = "known"` -> undo back to initialText suppresses redundant sync!
		nextChangeMode = "busy";
		entry.model.setValue("const x = 2;\n");
		await bridge.flushPendingChanges(NODE_A, "/repo/a.ts");
		expect(changeCalls).toHaveLength(1);

		nextChangeMode = "ok";
		entry.model.setValue(initialText);
		await bridge.flushPendingChanges(NODE_A, "/repo/a.ts");
		expect(changeCalls).toHaveLength(1); // Suppressed safely because `commitState === "known"`!

		// B. Transport timeout enters `commitState = "unknown"` -> undo back to initialText MUST force full-text sync!
		nextChangeMode = "timeout";
		entry.model.setValue("const x = 3;\n");
		await bridge.flushPendingChanges(NODE_A, "/repo/a.ts");
		expect(changeCalls).toHaveLength(2);

		nextChangeMode = "ok";
		entry.model.setValue(initialText);
		await bridge.flushPendingChanges(NODE_A, "/repo/a.ts");
		expect(changeCalls).toHaveLength(3);
		expect(changeCalls[2]!.text).toBe(initialText); // Authoritative full-text resync!

		// C. Versioned diagnostics ABA & `diagPubSeq` ordering
		const h1 = await sha256TextHex(initialText);
		ch.emitEvent({
			type: "lsp.diagnostics",
			projectRoot: "/repo",
			filePath: "/repo/a.ts",
			serverId: "vtsls",
			docInstanceId: 10,
			serverDocVersion: serverDocVer,
			diagPubSeq: 5,
			docHash: h1,
			diagnostics: [
				{
					range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
					severity: 1,
					message: "New error v5",
				},
			],
			totalCount: 1,
			truncated: false,
		});
		expect(monaco.editor.getModelMarkers({ owner: `pika-lsp:${NODE_A}`, resource: entry.model.uri })).toHaveLength(1);

		// Older `diagPubSeq: 4` MUST be rejected!
		ch.emitEvent({
			type: "lsp.diagnostics",
			projectRoot: "/repo",
			filePath: "/repo/a.ts",
			serverId: "vtsls",
			docInstanceId: 10,
			serverDocVersion: serverDocVer,
			diagPubSeq: 4,
			docHash: h1,
			diagnostics: [],
			totalCount: 0,
			truncated: false,
		});
		expect(monaco.editor.getModelMarkers({ owner: `pika-lsp:${NODE_A}`, resource: entry.model.uri })).toHaveLength(1);

		// Stale `serverDocVersion: 1` MUST be rejected (H1/v1 -> H2/v2 -> H1/v3 ABA protection)!
		ch.emitEvent({
			type: "lsp.diagnostics",
			projectRoot: "/repo",
			filePath: "/repo/a.ts",
			serverId: "vtsls",
			docInstanceId: 10,
			serverDocVersion: 1,
			diagPubSeq: 99,
			docHash: h1,
			diagnostics: [],
			totalCount: 0,
			truncated: false,
		});
		expect(monaco.editor.getModelMarkers({ owner: `pika-lsp:${NODE_A}`, resource: entry.model.uri })).toHaveLength(1);

		// D. `diagnostics_evicted` clears markers, keeps binding alive, sets `diagnosticsStale = true`,
		//    and 1-click `recheckDiagnostics()` sends `recheck: true` + clears stale ONLY when matching `lsp.diagnostics` arrives!
		const openBindingId = String(ch.calls.find((c) => c.type === "lsp.open")!.params.bindingId);
		ch.emitEvent({
			type: "lsp.doc_state",
			projectRoot: "/repo",
			filePath: "/repo/a.ts",
			bindingId: openBindingId,
			docInstanceId: 10,
			serverDocVersion: serverDocVer,
			isOwner: true,
			inSync: true,
			reason: "diagnostics_evicted",
		});
		expect(monaco.editor.getModelMarkers({ owner: `pika-lsp:${NODE_A}`, resource: entry.model.uri })).toHaveLength(0);
		expect(bridge.getTabStatus(NODE_A, "/repo/a.ts")?.diagnosticsStale).toBe(true);

		await bridge.recheckDiagnostics(NODE_A, "/repo/a.ts");
		const recheckCall = changeCalls.at(-1)!;
		expect(recheckCall.recheck).toBe(true);
		expect(recheckCall.baseHash).toBe(h1);
		expect(recheckCall.resultHash).toBe(h1);
		// `lsp.doc_state({ reason: "synced" })` MUST KEEP `diagnosticsStale === true`!
		ch.emitEvent({
			type: "lsp.doc_state",
			projectRoot: "/repo",
			filePath: "/repo/a.ts",
			bindingId: openBindingId,
			docInstanceId: 10,
			serverDocVersion: serverDocVer,
			isOwner: true,
			inSync: true,
			reason: "synced",
		});
		expect(bridge.getTabStatus(NODE_A, "/repo/a.ts")?.diagnosticsStale).toBe(true);

		// Matching `lsp.diagnostics` clears `diagnosticsStale` to `false`!
		ch.emitEvent({
			type: "lsp.diagnostics",
			projectRoot: "/repo",
			filePath: "/repo/a.ts",
			serverId: "vtsls",
			docInstanceId: 10,
			serverDocVersion: serverDocVer,
			diagPubSeq: 1,
			docHash: h1,
			diagnostics: [],
			totalCount: 0,
			truncated: false,
		});
		expect(bridge.getTabStatus(NODE_A, "/repo/a.ts")?.diagnosticsStale).toBe(false);

		// E. Typing-during-`fs.write` `onDidSave` Case 1, Case 2a, and Case 2b (`skipDidSave: true`)!
		let writeResolve!: (stat: { mtimeMs: number; size: number }) => void;
		const fakeFiles: NodeFiles = {
			read: async () => ({
				encoding: "utf8",
				data: initialText,
				stat: { size: initialText.length, mtimeMs: 100, hash: h1 },
			}),
			watch: () => ({ stop: () => {}, ready: Promise.resolve(true) }),
			request: (type: string) => {
				if (type === "fs.write") {
					return new Promise((res) => {
						writeResolve = (stat) => res({ stat });
					});
				}
				return Promise.resolve({});
			},
		} as unknown as NodeFiles;
		await editorStore.setFiles(fakeFiles);
		await editorStore.open("/repo/a.ts");

		// Case 1: clean save with no typing during fs.write
		const save1 = editorStore.save("file:/repo/a.ts");
		writeResolve({ mtimeMs: 200, size: initialText.length });
		await save1;
		await new Promise((r) => setTimeout(r, 15));
		expect(saveCalls).toHaveLength(1);
		expect(saveCalls[0]!.skipDidSave).toBeUndefined();

		// Case 2b: user types `H_B` AND flushes `H_B` to daemon BEFORE `fs.write` for `H_A` finishes -> `skipDidSave: true`!
		const save2 = editorStore.save("file:/repo/a.ts");
		editorStore.edit("file:/repo/a.ts", "const x = 99;\n");
		entry.model.setValue("const x = 99;\n");
		await bridge.flushPendingChanges(NODE_A, "/repo/a.ts");
		writeResolve({ mtimeMs: 300, size: initialText.length });
		await save2;
		await new Promise((r) => setTimeout(r, 15));
		expect(saveCalls).toHaveLength(2);
		expect(saveCalls[1]!.skipDidSave).toBe(true);

		// F. Universal `!binding.inSync` client guard across Monaco providers!
		const langFeatures = StandaloneServices.get(ILanguageFeaturesService);
		ch.emitEvent({
			type: "lsp.doc_state",
			projectRoot: "/repo",
			filePath: "/repo/a.ts",
			bindingId: openBindingId,
			docInstanceId: 10,
			serverDocVersion: serverDocVer,
			isOwner: false,
			inSync: false,
			reason: "diverged",
		});
		const reqCountBefore = ch.calls.filter((c) => c.type === "lsp.request").length;
		for (const p of langFeatures.hoverProvider.all(entry.model)) {
			const res = await p.provideHover(entry.model, new monaco.Position(1, 1), makeCancelToken());
			// Monaco 0.57.0 `standaloneLanguages.js:343-345` maps null -> undefined
			expect(res ?? null).toBeNull();
		}
		for (const p of langFeatures.definitionProvider.all(entry.model)) {
			expect((await p.provideDefinition(entry.model, new monaco.Position(1, 1), makeCancelToken())) ?? null).toBeNull();
		}
		for (const p of langFeatures.typeDefinitionProvider.all(entry.model)) {
			expect((await p.provideTypeDefinition(entry.model, new monaco.Position(1, 1), makeCancelToken())) ?? null).toBeNull();
		}
		for (const p of langFeatures.referenceProvider.all(entry.model)) {
			expect(
				(await p.provideReferences(entry.model, new monaco.Position(1, 1), { includeDeclaration: true }, makeCancelToken())) ?? null,
			).toBeNull();
		}
		const lspCompProviders = langFeatures.completionProvider.all(entry.model).filter((p) => typeof p.resolveCompletionItem === "function");
		expect(lspCompProviders.length).toBeGreaterThanOrEqual(1);
		for (const p of lspCompProviders) {
			expect(
				(await p.provideCompletionItems(entry.model, new monaco.Position(1, 1), { triggerKind: 0 } as never, makeCancelToken())) ?? null,
			).toBeNull();
		}
		for (const p of langFeatures.signatureHelpProvider.all(entry.model)) {
			expect(
				(await p.provideSignatureHelp(
					entry.model,
					new monaco.Position(1, 1),
					makeCancelToken(),
					{ triggerKind: 1, isRetrigger: false } as never,
				)) ?? null,
			).toBeNull();
		}
		for (const p of langFeatures.codeActionProvider.all(entry.model)) {
			expect(
				(await p.provideCodeActions(
					entry.model,
					new monaco.Range(1, 1, 1, 2),
					{ trigger: 1, markers: [] } as never,
					makeCancelToken(),
				)) ?? null,
			).toBeNull();
		}
		expect(ch.calls.filter((c) => c.type === "lsp.request").length).toBe(reqCountBefore);

		// G. CRLF expansion `"a\r".repeat(174763)` -> 524,289 B UTF-8 normalized -> `LSP · Too large`!
		const crEntry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/cr.ts", path: "/repo/cr.ts" }, "a\r".repeat(174763));
		await bridge.syncFileModel(NODE_A, "/repo/cr.ts", crEntry.model, {
			modelIncarnation: crEntry.modelIncarnation,
			visible: true,
			localRevision: 1,
		});
		expect(bridge.getTabStatus(NODE_A, "/repo/cr.ts")?.tooLarge).toBe(true);
		expect(bridge.getTabStatus(NODE_A, "/repo/cr.ts")?.state).toBe("too_large");

		editorStore.dispose();
		lsp.dispose();
	});

	// ---------------------------------------------------------------------------------------------------------------
	// 4. Dynamic `triggerCharacters`, `LocationLink` (`uri`), SignatureHelp, & Binding-Fenced `pika.lsp.applyCodeAction`

	it("re-registers dynamic triggerCharacters, translates LocationLink/SignatureHelp/markdown safely, and enforces binding/range fences in pika.lsp.applyCodeAction", async () => {
		let serverDocVer = 1;
		const fixedChips: SurfaceContextChip[] = [];

		const ch = new FakeLspChannel(["lsp"], (type, params) => {
			if (type === "lsp.open") {
				return {
					promise: Promise.resolve({
						status: "opened",
						serverId: "vtsls",
						projectRoot: "/repo",
						canonicalFilePath: params.filePath,
						docInstanceId: 1,
						serverDocVersion: serverDocVer,
						isOwner: true,
						inSync: true,
						state: "ready",
					}),
				};
			}
			if (type === "lsp.request") {
				if (params.method === "signatureHelp") {
					return {
						promise: Promise.resolve({
							ok: true,
							result: {
								signatures: [
									{
										label: "greet(name: string)",
										documentation: "Greets a user",
										parameters: [{ label: [6, 18], documentation: "The user name" }],
									},
								],
								// Omitted activeSignature / out-of-bounds activeParameter -> clamped cleanly!
								activeParameter: 99,
							},
						}),
					};
				}
				if (params.method === "codeAction") {
					return {
						promise: Promise.resolve({
							ok: true,
							result: {
								actions: [
									{
										title: "Fix const",
										kind: "quickfix",
										isPreferred: true,
										edits: [
											{
												range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
												newText: "const",
											},
										],
									},
								],
							},
						}),
					};
				}
				if (params.method === "definition") {
					return {
						promise: Promise.resolve({
							ok: true,
							result: {
								locations: [
									{
										filePath: "/repo/a.ts",
										targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 9 } },
										targetSelectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 5 } },
									},
								],
							},
						}),
					};
				}
			}
			return { promise: Promise.resolve({}) };
		});

		const lsp = new NodeLspClient(NODE_A, ch);
		const bridge = createBridge({
			onFixWithAgent: (chip) => fixedChips.push(chip),
		});
		bridge.registerNode(NODE_A, lsp);

		const entry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/a.ts", path: "/repo/a.ts" }, "let x = '😀';\n");
		await bridge.syncFileModel(NODE_A, "/repo/a.ts", entry.model, {
			modelIncarnation: entry.modelIncarnation,
			visible: true,
			localRevision: 1,
		});

		// Dynamic triggerCharacters re-registration on `"ready"` `lsp.state`!
		const langFeatures = StandaloneServices.get(ILanguageFeaturesService);
		ch.emitEvent({
			type: "lsp.state",
			serverId: "vtsls",
			projectRoot: "/repo",
			state: "ready",
			completionTriggerCharacters: [".", "/"],
			signatureTriggerCharacters: ["(", ","],
		});
		const compProviders = langFeatures.completionProvider.all(entry.model);
		expect(compProviders.some((p) => p.triggerCharacters?.includes("."))).toBe(true);
		const sigProviders = langFeatures.signatureHelpProvider.all(entry.model);
		expect(sigProviders.some((p) => p.signatureHelpTriggerCharacters?.includes("("))).toBe(true);

		// SignatureHelp defaults + `isTrusted: false` markdown
		const sigResult = await sigProviders
			.find((p) => p.signatureHelpTriggerCharacters?.includes("("))!
			.provideSignatureHelp(
				entry.model,
				new monaco.Position(1, 5),
				makeCancelToken(),
				{ triggerKind: 1, isRetrigger: false } as monaco.languages.SignatureHelpContext,
			);
		expect(sigResult?.value.activeSignature).toBe(0);
		expect(sigResult?.value.activeParameter).toBe(0);
		const docMd = sigResult?.value.signatures[0]?.documentation as monaco.IMarkdownString;
		expect(docMd.isTrusted).toBe(false);
		expect(docMd.supportHtml).toBe(false);

		// `provideDefinition` returns Monaco `LocationLink[]` with bare `pika-node://` `uri` (NOT `targetUri`!)
		const defProviders = langFeatures.definitionProvider.all(entry.model);
		const defs = await defProviders[0]!.provideDefinition(entry.model, new monaco.Position(1, 5), makeCancelToken());
		expect(Array.isArray(defs)).toBe(true);
		const link = (defs as monaco.languages.LocationLink[])[0]!;
		expect(link.uri.scheme).toBe("pika-node");
		expect(link.uri.query).toBe("");
		expect("targetUri" in link).toBe(false);

		// `provideCodeActions` -> `edit: undefined`, `command: { id: "pika.lsp.applyCodeAction", title, arguments }` + Fix with Agent!
		// Populate Monaco's real `IMarkerService` (standaloneLanguages.js:415 reads live markers from IMarkerService!)
		monaco.editor.setModelMarkers(entry.model, `pika-lsp:${NODE_A}`, [
			{
				severity: 8 as monaco.MarkerSeverity,
				message: "Prefer const",
				startLineNumber: 1,
				startColumn: 1,
				endLineNumber: 1,
				endColumn: 4,
			},
		]);
		const caProviders = langFeatures.codeActionProvider.all(entry.model);
		const caList = await caProviders[0]!.provideCodeActions(
			entry.model,
			new monaco.Range(1, 1, 1, 4),
			{
				trigger: 1,
				markers: [],
			} as monaco.languages.CodeActionContext,
			makeCancelToken(),
		);
		expect(caList?.actions.length).toBe(2);
		const quickFix = caList!.actions[0]!;
		const fixWithAgent = caList!.actions[1]!;
		expect(quickFix.edit).toBeUndefined();
		expect(quickFix.command?.id).toBe("pika.lsp.applyCodeAction");
		expect(quickFix.command?.title).toBe("Fix const");

		// Test Fix with Agent command!
		const fixCmd = CommandsRegistry.getCommand("pika.lsp.fixWithAgent")!;
		fixCmd.handler({} as never, ...(fixWithAgent.command!.arguments ?? []));
		expect(fixedChips).toHaveLength(1);
		expect(fixedChips[0]!.kind).toBe("compile-error");

		// Test binding-fenced `pika.lsp.applyCodeAction` rejections BEFORE valid apply!
		const applyCmd = CommandsRegistry.getCommand("pika.lsp.applyCodeAction")!;
		const validPayload = quickFix.command!.arguments![0] as Record<string, unknown>;

		// 1. Raw reversed coordinates rejected (start > end)
		applyCmd.handler({} as never, {
			...validPayload,
			rawEdits: [{ range: { start: { line: 0, character: 3 }, end: { line: 0, character: 1 } }, newText: "BAD" }],
		});
		expect(entry.model.getValue()).toBe("let x = '😀';\n");

		// 2. Overlapping edits rejected
		applyCmd.handler({} as never, {
			...validPayload,
			rawEdits: [
				{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: "A" },
				{ range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }, newText: "B" },
			],
		});
		expect(entry.model.getValue()).toBe("let x = '😀';\n");

		// 3. Out-of-bounds range rejected
		applyCmd.handler({} as never, {
			...validPayload,
			rawEdits: [{ range: { start: { line: 99, character: 0 }, end: { line: 99, character: 2 } }, newText: "OOB" }],
		});
		expect(entry.model.getValue()).toBe("let x = '😀';\n");

		// 4. Stale `serverDocVersion` (another peer bumped version between offer and click) rejected
		applyCmd.handler({} as never, { ...validPayload, serverDocVersion: 999 });
		expect(entry.model.getValue()).toBe("let x = '😀';\n");

		// 5. Stale `modelIncarnation` rejected
		applyCmd.handler({} as never, { ...validPayload, modelIncarnation: 999 });
		expect(entry.model.getValue()).toBe("let x = '😀';\n");

		// 5b. Surrogate-splitting range inside `'😀'` (`let x = '😀';` -> emoji occupies 0-based UTF-16 cols 9..11) rejected!
		applyCmd.handler({} as never, {
			...validPayload,
			rawEdits: [{ range: { start: { line: 0, character: 9 }, end: { line: 0, character: 10 } }, newText: "X" }],
		});
		expect(entry.model.getValue()).toBe("let x = '😀';\n");

		// 5c. Missing docInstanceId / serverDocVersion fails closed!
		applyCmd.handler({} as never, { ...validPayload, docInstanceId: undefined });
		applyCmd.handler({} as never, { ...validPayload, serverDocVersion: undefined });
		expect(entry.model.getValue()).toBe("let x = '😀';\n");

		// 6. Valid payload applies cleanly!
		applyCmd.handler({} as never, validPayload);
		expect(entry.model.getValue()).toBe("const x = '😀';\n");

		// 7. Re-running same payload now fails stale `versionId` check!
		applyCmd.handler({} as never, validPayload);
		expect(entry.model.getValue()).toBe("const x = '😀';\n");

		lsp.dispose();
	});

	// ---------------------------------------------------------------------------------------------------------------
	// 5. Disjoint-URI `?hoverId=` `ITextModelService`, Split-Editor Attribution & Cancellation, Mid-Fetch Tab-Open

	it("isolates split-editor ?hoverId= cancellation, deduplicates targetKey fs.read, reuses live ModelRegistry models on mid-fetch tab-open, and clips readOnlyTarget hovers", async () => {
		let fsReadCount = 0;
		let resolveFsRead!: (val: { encoding: "utf8"; data: string; stat: { size: number; mtimeMs: number } }) => void;
		let readTargetCalls: Array<{ path: string; startLine?: number; maxLines?: number }> = [];

		const fakeFiles: NodeFiles = {
			read: () => {
				fsReadCount++;
				return new Promise((res) => {
					resolveFsRead = res;
				});
			},
			watch: () => ({ stop: () => {}, ready: Promise.resolve(true) }),
			request: async () => ({}),
		} as unknown as NodeFiles;

		let resolveDef1: ((v: unknown) => void) | undefined;
		let defCallCount = 0;

		const ch = new FakeLspChannel(["lsp"], (type, params) => {
			if (type === "lsp.open") {
				return {
					promise: Promise.resolve({
						status: "opened",
						serverId: "vtsls",
						projectRoot: "/repo",
						canonicalFilePath: params.filePath,
						docInstanceId: 1,
						serverDocVersion: 1,
						isOwner: true,
						inSync: true,
						state: "ready",
					}),
				};
			}
			if (type === "lsp.request" && params.method === "definition") {
				defCallCount++;
				const payload = {
					ok: true,
					result: {
						locations: [
							{
								filePath: "/repo/target.ts",
								targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
								targetSelectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
							},
						],
					},
				};
				if (defCallCount === 1) {
					return {
						promise: new Promise((res) => {
							resolveDef1 = res;
						}),
					};
				}
				return { promise: Promise.resolve(payload) };
			}
			if (type === "lsp.read_target") {
				readTargetCalls.push(params as { path: string; startLine?: number; maxLines?: number });
				return {
					promise: Promise.resolve({
						path: String(params.path),
						startLine: Number(params.startLine ?? 1),
						endLine: Number(params.startLine ?? 1) + 15,
						text: "interface Window {\n  document: Document;\n}\n",
						truncated: false,
						readOnly: true,
					}),
				};
			}
			return { promise: Promise.resolve({}) };
		});

		const lsp = new NodeLspClient(NODE_A, ch);
		const bridge = createBridge();
		bridge.registerNode(NODE_A, lsp, { files: fakeFiles });

		const sourceEntry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/src.ts", path: "/repo/src.ts" }, "targetFn();\n");
		await bridge.syncFileModel(NODE_A, "/repo/src.ts", sourceEntry.model, {
			modelIncarnation: sourceEntry.modelIncarnation,
			visible: true,
			localRevision: 1,
		});

		// Attach TWO split editors showing the SAME `ITextModel`!
		const ed1 = createFakeEditor(sourceEntry.model);
		const ed2 = createFakeEditor(sourceEntry.model);
		const detach1 = bridge.attachEditor(ed1.editor, NODE_A, { sourceGroupId: "g1" });
		const detach2 = bridge.attachEditor(ed2.editor, NODE_A, { sourceGroupId: "g2" });

		// Real `StandaloneServices.get(ITextModelService)` MUST route through our `pikaTextModelService`!
		const textModelService = StandaloneServices.get(ITextModelService);
		const langFeatures = StandaloneServices.get(ILanguageFeaturesService);
		const defProvider = langFeatures.definitionProvider.all(sourceEntry.model)[0]!;

		// A. Bare `pika-node://` returns non-owning reference to live model (zero `createModel` calls)
		const liveRef = await textModelService.createModelReference(sourceEntry.model.uri);
		expect(liveRef.object.textEditorModel).toBe(sourceEntry.model);
		liveRef.dispose();
		expect(sourceEntry.model.isDisposed()).toBe(false);

		// B. Cancel DURING `await lsp.request`: editor 1 moves pointer + triggers definition, then releases Meta (`window` `keyup`) before reply -> returns `null` with ZERO `fs.read`!
		ed1.domNode.dispatchEvent(new MouseEvent("mousemove", { metaKey: true }));
		const pDefCancelled = defProvider.provideDefinition(sourceEntry.model, new monaco.Position(1, 2), makeCancelToken());
		for (let i = 0; i < 20 && !resolveDef1; i++) {
			await Promise.resolve();
		}
		expect(resolveDef1).toBeTypeOf("function");
		window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta" }));
		resolveDef1!({
			ok: true,
			result: {
				locations: [
					{
						filePath: "/repo/target.ts",
						targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
						targetSelectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
					},
				],
			},
		});
		expect(await pDefCancelled).toBeNull();
		expect(fsReadCount).toBe(0);

		// C. Simultaneous split-editor hovers sharing ONE `targetKey` `fs.read`:
		//    Editor 1 hovers -> Editor 2 hovers -> Editor 1 cancels via scroll while `fs.read` is in flight ->
		//    Editor 1 gets `textEditorModel: null`, Editor 2 succeeds & disposes preview model cleanly on release!
		ed1.domNode.dispatchEvent(new MouseEvent("mousemove", { metaKey: true }));
		const defs1 = (await defProvider.provideDefinition(
			sourceEntry.model,
			new monaco.Position(1, 2),
			makeCancelToken(),
		)) as monaco.languages.LocationLink[];
		expect(defs1[0]!.uri.scheme).toBe("pika-preview");

		ed2.domNode.dispatchEvent(new MouseEvent("mousemove", { metaKey: true }));
		const defs2 = (await defProvider.provideDefinition(
			sourceEntry.model,
			new monaco.Position(1, 2),
			makeCancelToken(),
		)) as monaco.languages.LocationLink[];
		expect(defs2[0]!.uri.scheme).toBe("pika-preview");
		expect(defs1[0]!.uri.query).not.toBe(defs2[0]!.uri.query); // Distinct `?hoverId=`!

		const ref1Promise = textModelService.createModelReference(defs1[0]!.uri);
		const ref2Promise = textModelService.createModelReference(defs2[0]!.uri);
		for (let i = 0; i < 10 && fsReadCount === 0; i++) await Promise.resolve();
		expect(fsReadCount).toBe(1); // Shared single `targetKey` fetch!

		// Cancel editor 1 mid-fetch!
		ed1.fireScroll();
		resolveFsRead({ encoding: "utf8", data: "export function targetFn() {}\n", stat: { size: 30, mtimeMs: 1 } });

		const [ref1, ref2] = await Promise.all([ref1Promise, ref2Promise]);
		expect(ref1.object.textEditorModel).toBeNull();
		expect(ref2.object.textEditorModel).not.toBeNull();
		expect(ref2.object.textEditorModel!.getValue()).toBe("export function targetFn() {}\n");
		const previewModel = ref2.object.textEditorModel!;
		ref2.dispose();
		expect(previewModel.isDisposed()).toBe(true);

		// D. Mid-fetch tab-open: start `pika-preview://` hover on `/repo/other.ts`, open `/repo/other.ts` in `ModelRegistry`
		//    before `fs.read` settles -> returns LIVE `ModelRegistry` model with zero duplicate-URI crash!
		const otherPreviewUri = buildPreviewFileUri(NODE_A, "/repo/other.ts");
		const otherRefPromise = textModelService.createModelReference(otherPreviewUri);
		for (let i = 0; i < 10 && fsReadCount < 2; i++) await Promise.resolve();
		expect(fsReadCount).toBe(2);
		const openedLive = modelRegistry.modelFor(NODE_A, { key: "file:/repo/other.ts", path: "/repo/other.ts" }, "live content\n");
		resolveFsRead({ encoding: "utf8", data: "disk content\n", stat: { size: 13, mtimeMs: 2 } });
		const otherRef = await otherRefPromise;
		expect(otherRef.object.textEditorModel).toBe(openedLive.model);
		otherRef.dispose();
		expect(openedLive.model.isDisposed()).toBe(false);

		// E. `pika-readonly://` hover calls `lsp.read_target({ maxLines: 16 })`!
		const roUri = buildReadOnlyTargetUri(NODE_A, "/lib/lib.dom.d.ts", { start: 100, targetLine: 100 });
		const roRef = await textModelService.createModelReference(roUri);
		expect(readTargetCalls).toEqual([{ path: "/lib/lib.dom.d.ts", startLine: 100, maxLines: 16 }]);
		expect(roRef.object.textEditorModel?.getValue()).toContain("interface Window");
		roRef.dispose();

		detach1();
		detach2();
		lsp.dispose();
	});

	// ---------------------------------------------------------------------------------------------------------------
	// 6. Unified Drawer, Overridden Node-Scoped `F8`/`Shift+F8`, `LspTargetTab`, `LspStatusPill`, & `N-1` Upgrade Hint

	it("isolates F8/Shift+F8 per node, auto-forgets LspTargetTab on closeTab/closeOthers/storeWorkspace, and renders Graphite LSP UI", async () => {
		const openedFiles: Array<{ nodeId: string; path: string; line?: number; sourceGroupId?: string }> = [];
		const openedReadOnly: Array<{ nodeId: string; path: string; targetLine: number; startLine?: number }> = [];
		const fixedChips: SurfaceContextChip[] = [];

		const chA = new FakeLspChannel(["lsp"], (type, params) => {
			if (type === "lsp.open") {
				return {
					promise: Promise.resolve({
						status: "opened",
						serverId: "vtsls",
						projectRoot: "/repo",
						canonicalFilePath: "/real/repo/a.ts",
						docInstanceId: 1,
						serverDocVersion: 1,
						isOwner: true,
						inSync: true,
						state: "ready",
						source: "bundled",
						version: "0.3.0",
					}),
				};
			}
			if (type === "lsp.request" && params.method === "references") {
				return {
					promise: Promise.resolve({
						ok: true,
						result: {
							locations: [
								{
									filePath: "/real/repo/a.ts", // symlink canonical path -> maps back to `/repo/a.ts`!
									targetRange: { start: { line: 4, character: 2 }, end: { line: 4, character: 8 } },
									targetSelectionRange: { start: { line: 4, character: 2 }, end: { line: 4, character: 8 } },
								},
								{
									filePath: "/usr/lib/lib.dom.d.ts",
									targetRange: { start: { line: 600, character: 0 }, end: { line: 600, character: 12 } },
									targetSelectionRange: { start: { line: 600, character: 0 }, end: { line: 600, character: 12 } },
									readOnlyTarget: true,
								},
							],
						},
					}),
				};
			}
			if (type === "lsp.read_target") {
				const start = Number(params.startLine ?? 1);
				if (params.path === "/too-big.d.ts") {
					return {
						promise: Promise.reject(new NodeRequestError({ code: "too_large", message: "Exceeds 16 MiB" })),
					};
				}
				// First call byte-truncated before targetLine -> triggers narrow retry!
				if (Number(params.maxLines) === 2000) {
					return {
						promise: Promise.resolve({
							path: String(params.path),
							startLine: start,
							endLine: start + 10,
							totalLines: 5000,
							text: "line\n".repeat(11),
							truncated: true,
							readOnly: true,
						}),
					};
				}
				return {
					promise: Promise.resolve({
						path: String(params.path),
						startLine: start,
						endLine: start + 200,
						totalLines: 5000,
						text: "narrowed line\n".repeat(201),
						truncated: false,
						readOnly: true,
					}),
				};
			}
			return { promise: Promise.resolve({}) };
		});

		const lspA = new NodeLspClient(NODE_A, chA);
		const bridge = createBridge({
			openFileTab: (nodeId, path, opts) =>
				openedFiles.push({
					nodeId,
					path,
					...(opts?.line !== undefined ? { line: opts.line } : {}),
					...(opts?.sourceGroupId ? { sourceGroupId: opts.sourceGroupId } : {}),
				}),
			openReadOnlyTargetTab: (nodeId, path, opts) =>
				openedReadOnly.push({
					nodeId,
					path,
					targetLine: opts.targetLine,
					...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}),
				}),
			onFixWithAgent: (chip) => fixedChips.push(chip),
		});
		setLspBridge(bridge);
		bridge.registerNode(NODE_A, lspA);

		const modelA = modelRegistry.modelFor(NODE_A, { key: "file:/repo/a.ts", path: "/repo/a.ts" }, "const sym = 1;\n");
		const modelB = modelRegistry.modelFor(NODE_B, { key: "file:/repo/b.ts", path: "/repo/b.ts" }, "const other = 2;\n");
		await bridge.syncFileModel(NODE_A, "/repo/a.ts", modelA.model, {
			modelIncarnation: modelA.modelIncarnation,
			visible: true,
			localRevision: 1,
		});

		// Put markers on BOTH NODE_A and NODE_B -> F8 on NODE_A MUST strictly ignore NODE_B!
		monaco.editor.setModelMarkers(modelA.model, `pika-lsp:${NODE_A}`, [
			{
				startLineNumber: 1,
				startColumn: 7,
				endLineNumber: 1,
				endColumn: 10,
				message: "Node A error",
				severity: 8 as monaco.MarkerSeverity,
			},
		]);
		monaco.editor.setModelMarkers(modelB.model, `pika-lsp:${NODE_B}`, [
			{
				startLineNumber: 1,
				startColumn: 7,
				endLineNumber: 1,
				endColumn: 12,
				message: "Node B error",
				severity: 8 as monaco.MarkerSeverity,
			},
		]);

		const edA = createFakeEditor(modelA.model);
		bridge.attachEditor(edA.editor, NODE_A, { sourceGroupId: "group-1" });
		// Verify per-editor `editor.addAction` intercepts `editor.getAction("editor.action.marker.nextInFiles")`!
		expect(edA.addedActions.has("editor.action.marker.nextInFiles")).toBe(true);
		expect(edA.addedActions.has("editor.action.marker.prevInFiles")).toBe(true);
		// Verify F1 Command Palette drawer actions have ZERO `contextMenuGroupId` (zero duplicate context-menu items!)
		expect(edA.addedActions.get("editor.action.goToReferences")?.contextMenuGroupId).toBeUndefined();

		edA.editor.getAction("editor.action.marker.nextInFiles")!.run();
		expect(openedFiles).toEqual([{ nodeId: NODE_A, path: "/repo/a.ts", line: 1, sourceGroupId: "group-1" }]);

		// Unified Pika References Drawer + symlink canonical -> openTabPath dedup + readOnlyTarget click!
		render(<LspReferenceDrawer home="/Users/test" />);
		await bridge.openPikaLspDrawer(edA.editor, "references");
		const items = await screen.findAllByRole("button", { name: /a\.ts|lib\.dom\.d\.ts/i });
		expect(items).toHaveLength(2);
		fireEvent.click(items[0]!);
		expect(openedFiles.at(-1)?.path).toBe("/repo/a.ts"); // Mapped canonical `/real/repo/a.ts` -> `/repo/a.ts`!
		fireEvent.click(items[1]!);
		expect(openedReadOnly).toEqual([{ nodeId: NODE_A, path: "/usr/lib/lib.dom.d.ts", targetLine: 601, startLine: 101 }]);
		cleanup();

		// `LspTargetTab` EditorStore ranged fetch + narrowing retry + > 16 MiB too_large + LspTargetHeader UI
		const store = new EditorStore();
		await store.openLspTarget(lspA, "/usr/lib/lib.dom.d.ts", { targetLine: 1000, column: 5 });
		const roTab = store.tab("lsp-target:/usr/lib/lib.dom.d.ts");
		expect(roTab?.kind).toBe("lsp-target");
		if (roTab?.kind === "lsp-target") {
			expect(roTab.status).toBe("ready");
			expect(roTab.startLine).toBe(900); // Narrowed around targetLine 1000!
			expect(roTab.reveal?.line).toBe(101); // 1000 - 900 + 1
			render(<LspTargetHeader tab={roTab} home="/Users/test" />);
			expect(screen.getByText("Read-only")).toBeTruthy();
			expect(screen.getByText(/L900–1100/)).toBeTruthy();
			cleanup();
		}
		await store.openLspTarget(lspA, "/too-big.d.ts", { targetLine: 1 });
		const bigTab = store.tab("lsp-target:/too-big.d.ts");
		expect(bigTab?.kind === "lsp-target" && bigTab.status).toBe("too_large");

		// `LspTargetTab` workspace model invariants: `closeTab` + `closeOthers` auto-forget, `storeWorkspace` drops!
		let ws = createWorkspace("g1");
		ws = addTab(ws, fileTab("/repo/a.ts"));
		ws = addTab(ws, lspTargetTab("/usr/lib/lib.dom.d.ts", 601));
		expect(Object.keys(ws.tabs)).toContain("lsp-target:/usr/lib/lib.dom.d.ts");
		const stored = storeWorkspace(ws);
		expect(stored.tabs.some((t) => t.kind === "lsp-target")).toBe(false);
		expect(restoreWorkspace(stored)?.tabs["lsp-target:/usr/lib/lib.dom.d.ts"]).toBeUndefined();

		const afterClose = closeTab(ws, "lsp-target:/usr/lib/lib.dom.d.ts");
		expect(afterClose.closed).toHaveLength(0); // Auto-forgotten!
		const afterCloseOthers = closeOthers(ws, "file:/repo/a.ts");
		expect(afterCloseOthers.closed).toHaveLength(0); // Auto-forgotten by closeOthers too!
		expect(reopenClosed(afterCloseOthers).tabs["lsp-target:/usr/lib/lib.dom.d.ts"]).toBeUndefined();

		// `LspStatusPill`: hidden when node lacks `"lsp"`, shown when node advertises `"lsp"`, Fix with Agent fires `pinSurfaceChip`!
		const oldNodeView = makeReadyNodeView(NODE_A, ["files", "agent"]);
		const { container: hiddenContainer } = render(
			<LspStatusPill nodeId={NODE_A} nodeView={oldNodeView} filePath="/repo/a.ts" />,
		);
		expect(hiddenContainer.innerHTML).toBe("");
		cleanup();

		const lspNodeView = makeReadyNodeView(NODE_A, ["files", "agent", "lsp"]);
		render(<LspStatusPill nodeId={NODE_A} nodeView={lspNodeView} filePath="/repo/a.ts" clientRole="admin" />);
		const pill = screen.getByRole("button", { name: /TS · Ready/i });
		expect(pill).toBeTruthy();
		fireEvent.click(pill);
		const fixBtn = await screen.findByRole("button", { name: /Fix with Agent/i });
		fireEvent.click(fixBtn);
		expect(fixedChips).toHaveLength(1);
		expect(fixedChips[0]!.kind).toBe("compile-error");

		store.dispose();
		lspA.dispose();
	});

	// ---------------------------------------------------------------------------------------------------------------
	// 7. Audit Regressions: Pure Render with `client.lsp`, Pre-register / Reconnect Sync, Races, Stale Open, Busy,
	//    In-Flight CodeAction Fence, Normalized & Background Save, Teardown Reopen, Channel Epoch, & Preview LRU Clear

	it("renders LspStatusPill & NodeLspSettingsPanel with live client.lsp without render loops and enforces fail-closed clientRole", async () => {
		const ch = new FakeLspChannel(["lsp"], (type) => {
			if (type === "lsp.open") {
				return {
					promise: Promise.resolve({
						status: "opened",
						serverId: "vtsls",
						projectRoot: "/repo",
						canonicalFilePath: "/repo/app.ts",
						docInstanceId: 1,
						serverDocVersion: 1,
						isOwner: true,
						inSync: true,
						state: "ready",
					}),
				};
			}
			if (type === "lsp.status") {
				return {
					promise: Promise.resolve({
						provisioningSupported: true,
						supportedMethods: ["hover"],
						policy: "prompt",
						servers: [],
						catalog: [
							{
								serverId: "vtsls",
								displayName: "TypeScript (vtsls)",
								languageIds: ["typescript"],
								pinnedVersion: "0.3.0",
								trustRequired: false,
								installSupported: true,
								hostDetected: false,
							},
						],
					}),
				};
			}
			return { promise: Promise.resolve({}) };
		});

		const lsp = new NodeLspClient(NODE_A, ch);
		const bridge = createBridge();
		setLspBridge(bridge);
		bridge.registerNode(NODE_A, lsp);

		const entry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/app.ts", path: "/repo/app.ts" }, "const x = 1;\n");
		await bridge.syncFileModel(NODE_A, "/repo/app.ts", entry.model, {
			modelIncarnation: entry.modelIncarnation,
			visible: true,
			localRevision: 1,
		});

		// Simulate `NodesClient.lsp(nodeId)` repeatedly calling `setChannel(sameChannel)` during render: MUST NOT loop!
		let pillRenders = 0;
		const clientLike = {
			lsp: (id: string) => {
				if (id !== NODE_A) return undefined;
				lsp.setChannel(ch);
				return lsp;
			},
		} as unknown as NodesClient;

		function WrappedPill({ clientRole }: { clientRole?: "admin" | "member" }) {
			pillRenders++;
			return (
				<LspStatusPill
					nodeId={NODE_A}
					nodeView={makeReadyNodeView(NODE_A, ["files", "lsp"])}
					filePath="/repo/app.ts"
					client={clientLike}
					{...(clientRole ? { clientRole } : {})}
				/>
			);
		}

		// Render with undefined clientRole (fail-closed: admin-only restart button MUST be disabled!)
		const { rerender } = render(<WrappedPill />);
		expect(pillRenders).toBeLessThan(5);
		fireEvent.click(screen.getByRole("button", { name: /TS · Ready/i }));
		const restartDisabled = await screen.findByRole("button", { name: /Restart language server/i });
		expect((restartDisabled as HTMLButtonElement).disabled).toBe(true);
		// Re-render with admin role -> restart enabled!
		rerender(<WrappedPill clientRole="admin" />);
		expect((screen.getByRole("button", { name: /Restart language server/i }) as HTMLButtonElement).disabled).toBe(false);
		expect(pillRenders).toBeLessThan(10);
		cleanup();

		// Render NodeLspSettingsPanel with `client` prop and undefined role -> Install button disabled (fail-closed)
		render(<NodeLspSettingsPanel nodeId={NODE_A} nodeName="dev-box" client={clientLike} />);
		const installBtn = await screen.findByRole("button", { name: /^Install$/i });
		expect((installBtn as HTMLButtonElement).disabled).toBe(true);
		cleanup();

		// `#channelEpoch`: late `sendPromise` from closed channel MUST NOT subtract from reconnected channel's byte budget!
		let resolveOldSend!: () => void;
		const oldSend = new Promise<void>((res) => {
			resolveOldSend = res;
		});
		let resolveNewSend!: () => void;
		const newSend = new Promise<void>((res) => {
			resolveNewSend = res;
		});
		let resolveOldResp!: () => void;
		let resolveNewResp!: () => void;
		const chOld = new FakeLspChannel(["lsp"], () => ({
			promise: new Promise<void>((res) => {
				resolveOldResp = res;
			}),
			sendPromise: oldSend,
		}));
		const chNew = new FakeLspChannel(["lsp"], () => ({
			promise: new Promise<void>((res) => {
				resolveNewResp = res;
			}),
			sendPromise: newSend,
		}));
		const lspEpoch = new NodeLspClient(NODE_A, chOld, { defaultTimeoutMs: 5_000, maxOutboundBytes: 4096 });
		const pOld = lspEpoch.status().catch(() => {});
		await Promise.resolve();
		expect(lspEpoch.outboundBytesInFlight).toBeGreaterThan(0);

		lspEpoch.setChannel(chNew);
		expect(lspEpoch.outboundBytesInFlight).toBe(0);
		const pNew = lspEpoch.status().catch(() => {});
		await Promise.resolve();
		const bytesOnNew = lspEpoch.outboundBytesInFlight;
		expect(bytesOnNew).toBeGreaterThan(0);

		// Old channel's sendPromise settles late -> MUST NOT subtract from chNew's bytes!
		resolveOldSend();
		await Promise.resolve();
		await Promise.resolve();
		expect(lspEpoch.outboundBytesInFlight).toBe(bytesOnNew);

		// New channel's sendPromise settles -> cleanly drops to 0!
		resolveNewSend();
		await Promise.resolve();
		await Promise.resolve();
		expect(lspEpoch.outboundBytesInFlight).toBe(0);

		resolveOldResp();
		resolveNewResp();
		lspEpoch.dispose();
		await Promise.allSettled([pOld, pNew]);
		lsp.dispose();
	});

	it("handles pre-register & reconnect sync, concurrent syncFileModel dedup, stale open retry, busy recovery, in-flight codeAction fence, normalized/bg save, teardown reopen, & LRU clear", async () => {
		let openCalls: Array<Record<string, unknown>> = [];
		let changeCalls: Array<Record<string, unknown>> = [];
		let saveCalls: Array<Record<string, unknown>> = [];
		let failFirstOpenAsStale = true;
		let failNextChangeAsBusy = false;
		let resolveCodeAction: ((v: unknown) => void) | undefined;
		let fsReadCount = 0;

		const fakeFiles: NodeFiles = {
			read: async () => {
				fsReadCount++;
				return { encoding: "utf8", data: "export const preview = 1;\n", stat: { size: 26, mtimeMs: 1 } };
			},
			watch: () => ({ stop: () => {}, ready: Promise.resolve(true) }),
			request: async (type: string) => {
				if (type === "fs.write") return { stat: { mtimeMs: 500, size: 20 } };
				return {};
			},
		} as unknown as NodeFiles;

		let serverDocVer = 1;
		const ch = new FakeLspChannel(["lsp"], (type, params) => {
			if (type === "lsp.open") {
				openCalls.push(params);
				if (failFirstOpenAsStale && params.expectedDiskHash) {
					failFirstOpenAsStale = false;
					return {
						promise: Promise.resolve({
							status: "stale",
							serverId: "vtsls",
							projectRoot: "/repo",
							state: "ready",
						}),
					};
				}
				return {
					promise: Promise.resolve({
						status: "opened",
						serverId: "vtsls",
						projectRoot: "/repo",
						canonicalFilePath: params.filePath,
						docInstanceId: 5,
						serverDocVersion: ++serverDocVer,
						isOwner: true,
						inSync: true,
						state: "ready",
					}),
				};
			}
			if (type === "lsp.change") {
				changeCalls.push(params);
				if (failNextChangeAsBusy) {
					failNextChangeAsBusy = false;
					return { promise: Promise.reject(new NodeRequestError({ code: "busy", message: "busy" })) };
				}
				return {
					promise: Promise.resolve({
						synced: true,
						isOwner: true,
						inSync: true,
						serverDocVersion: ++serverDocVer,
					}),
				};
			}
			if (type === "lsp.save") {
				saveCalls.push(params);
				return { promise: Promise.resolve({ notified: true }) };
			}
			if (type === "lsp.request" && params.method === "codeAction") {
				return {
					promise: new Promise((res) => {
						resolveCodeAction = res;
					}),
				};
			}
			return { promise: Promise.resolve({}) };
		});

		const lsp = new NodeLspClient(NODE_A, ch);
		const editorStore = new EditorStore();
		const bridge = createBridge();

		// 1. Pre-`registerNode` `syncFileModel` (initial mount order!) -> recorded and synced when `registerNode` runs!
		const mixedRaw = "const a = 1;\r\nconst b = 2;\n";
		const entry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/first.ts", path: "/repo/first.ts" }, mixedRaw);
		await bridge.syncFileModel(NODE_A, "/repo/first.ts", entry.model, {
			modelIncarnation: entry.modelIncarnation,
			visible: true,
			localRevision: 1,
			expectedDiskHash: "d".repeat(64),
			isDirty: false,
		});
		expect(openCalls).toHaveLength(0);

		// Register node -> triggers `lsp.open(expectedDiskHash)` -> `"stale"` -> retries with full `text` & `docVersion = 2`!
		bridge.registerNode(NODE_A, lsp, { files: fakeFiles, editorStore });
		for (let i = 0; i < 30 && openCalls.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		expect(openCalls).toHaveLength(2);
		expect(openCalls[0]!.docVersion).toBe(1);
		expect(openCalls[1]!.docVersion).toBe(2);
		expect(typeof openCalls[1]!.text).toBe("string");

		// 2. Concurrent `syncFileModel` calls on a brand-new file -> ONLY ONE `lsp.open` (zero duplicate binding race!)
		const openBeforeRace = openCalls.length;
		const raceEntry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/race.ts", path: "/repo/race.ts" }, "const r = 1;\n");
		await Promise.all([
			bridge.syncFileModel(NODE_A, "/repo/race.ts", raceEntry.model, {
				modelIncarnation: raceEntry.modelIncarnation,
				visible: true,
				localRevision: 1,
			}),
			bridge.syncFileModel(NODE_A, "/repo/race.ts", raceEntry.model, {
				modelIncarnation: raceEntry.modelIncarnation,
				visible: true,
				localRevision: 1,
			}),
		]);
		expect(openCalls.length - openBeforeRace).toBe(1);

		// 3. `onDidSave` on mixed-EOL file hashes NORMALIZED text AND uses retry `docVersion = 2`!
		const normalizedMixed = normalizeTextForModel(mixedRaw).normalizedText;
		const expectedNormHash = await sha256TextHex(normalizedMixed);
		const fakeFilesMixed: NodeFiles = {
			read: async () => ({
				encoding: "utf8",
				data: mixedRaw,
				stat: { size: mixedRaw.length, mtimeMs: 100, hash: "diskhash" },
			}),
			watch: () => ({ stop: () => {}, ready: Promise.resolve(true) }),
			request: async (type: string) => (type === "fs.write" ? { stat: { mtimeMs: 200, size: mixedRaw.length } } : {}),
		} as unknown as NodeFiles;
		await editorStore.setFiles(fakeFilesMixed);
		await editorStore.open("/repo/first.ts");
		await editorStore.save("file:/repo/first.ts");
		for (let i = 0; i < 20 && saveCalls.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
		expect(saveCalls).toHaveLength(1);
		expect(saveCalls[0]!.savedDocVersion).toBe(2);
		expect(saveCalls[0]!.savedBufHash).toBe(expectedNormHash);

		// 4. Background `replaceRawText` hunk revert + save (without CodeView updating model) syncs new text BEFORE `lsp.save`!
		const changesBeforeBg = changeCalls.length;
		const revertedText = "const a = 999;\n";
		const revertedHash = await sha256TextHex(revertedText);
		editorStore.replaceRawText("file:/repo/first.ts", revertedText);
		await editorStore.save("file:/repo/first.ts");
		for (let i = 0; i < 20 && saveCalls.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		expect(entry.model.getValue()).toBe(revertedText);
		expect(changeCalls.length).toBeGreaterThan(changesBeforeBg);
		expect(saveCalls[1]!.savedBufHash).toBe(revertedHash);

		// 5. Confirmed `busy` rejection on `lsp.change`: preserves undo suppression AND forces full-text resync on dirty recovery!
		failNextChangeAsBusy = true;
		const changesBeforeBusy = changeCalls.length;
		entry.model.setValue("const a = 1000;\n");
		await bridge.flushPendingChanges(NODE_A, "/repo/first.ts");
		expect(changeCalls.length).toBe(changesBeforeBusy + 1);
		// Keep dirty and flush again -> MUST send full `text` (NOT broken incremental delta against stale baseHash)!
		await bridge.flushPendingChanges(NODE_A, "/repo/first.ts");
		expect(changeCalls.length).toBe(changesBeforeBusy + 2);
		expect(changeCalls.at(-1)!.text).toBe("const a = 1000;\n");
		expect(changeCalls.at(-1)!.changes).toBeUndefined();

		// 6. `#provideCodeActions` snapshots `versionId` BEFORE `await lsp.request` -> in-flight edit invalidates reply!
		const langFeatures = StandaloneServices.get(ILanguageFeaturesService);
		const caProvider = langFeatures.codeActionProvider.all(entry.model)[0]!;
		const caPromise = caProvider.provideCodeActions(
			entry.model,
			new monaco.Range(1, 1, 1, 5),
			{ trigger: 1, markers: [] } as monaco.languages.CodeActionContext,
			makeCancelToken(),
		);
		for (let i = 0; i < 20 && !resolveCodeAction; i++) await Promise.resolve();
		expect(resolveCodeAction).toBeTypeOf("function");
		// User edits model WHILE `codeAction` RPC is in flight!
		entry.model.setValue("const a = 1001;\n");
		resolveCodeAction!({
			ok: true,
			result: {
				actions: [
					{
						title: "Stale Fix",
						edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "let" }],
					},
				],
			},
		});
		expect(await caPromise).toBeNull();
		await bridge.flushPendingChanges(NODE_A, "/repo/first.ts");

		// 7. Teardown `lsp.doc_state` (`server_stopped`) sets state = "stopped" (NOT "LSP · Divergent"!) & reopens on visibility!
		const openBindingId = String(openCalls[0]!.bindingId);
		ch.emitEvent({
			type: "lsp.doc_state",
			projectRoot: "/repo",
			filePath: "/repo/first.ts",
			bindingId: openBindingId,
			isOwner: false,
			inSync: false,
			reason: "server_stopped",
		});
		expect(bridge.getTabStatus(NODE_A, "/repo/first.ts")?.state).toBe("stopped");
		const openBeforeReopen = openCalls.length;
		bridge.setFileVisibility(NODE_A, "/repo/first.ts", false);
		bridge.setFileVisibility(NODE_A, "/repo/first.ts", true);
		for (let i = 0; i < 20 && openCalls.length <= openBeforeReopen; i++) await new Promise((r) => setTimeout(r, 5));
		expect(openCalls.length).toBe(openBeforeReopen + 1);

		// 8. Disconnect (`unregisterNode`) -> Reconnect (`registerNode`) clears `#previewLru` AND re-binds desired models!
		const textModelService = StandaloneServices.get(ITextModelService);
		const previewUri = buildPreviewFileUri(NODE_A, "/repo/cached.ts");
		const refA = await textModelService.createModelReference(previewUri);
		refA.dispose();
		expect(fsReadCount).toBe(1);
		// Second fetch hits LRU (0 extra fs.read)
		const refB = await textModelService.createModelReference(previewUri);
		refB.dispose();
		expect(fsReadCount).toBe(1);

		const openBeforeReconnect = openCalls.length;
		bridge.unregisterNode(NODE_A);
		bridge.registerNode(NODE_A, lsp, { files: fakeFiles, editorStore });
		for (let i = 0; i < 20 && openCalls.length <= openBeforeReconnect; i++) await new Promise((r) => setTimeout(r, 5));
		expect(openCalls.length).toBeGreaterThan(openBeforeReconnect);
		// Preview LRU was cleared on disconnect -> next preview fetches fresh from disk!
		const refC = await textModelService.createModelReference(previewUri);
		refC.dispose();
		expect(fsReadCount).toBe(2);

		// 9. `attachEditor` binds `Alt+F12` & `Shift+F12` via disposable `editor.addAction` (ZERO non-disposable `editor.addCommand`!)
		const ed = createFakeEditor(entry.model);
		const detach = bridge.attachEditor(ed.editor, NODE_A);
		expect(ed.editor.addCommand).not.toHaveBeenCalled();
		expect(ed.addedActions.get("editor.action.peekDefinition")?.keybindings).toEqual([
			monaco.KeyMod.Alt | monaco.KeyCode.F12,
		]);
		expect(ed.addedActions.get("editor.action.goToReferences")?.keybindings).toEqual([
			monaco.KeyMod.Shift | monaco.KeyCode.F12,
		]);
		detach();

		editorStore.dispose();
		lsp.dispose();
	});

	it("handles daemon state:'missing' installAvailable flow, preserves installing across tab flips, and auto-reopens when managed install finishes", async () => {
		let installed = false;
		let openCount = 0;
		const installCalls: Array<Record<string, unknown>> = [];

		const ch = new FakeLspChannel(["lsp"], (type, params) => {
			if (type === "lsp.open") {
				openCount++;
				if (!installed) {
					return {
						promise: Promise.resolve({
							status: "missing",
							serverId: "vtsls",
							projectRoot: "/repo",
							canonicalFilePath: "/repo/index.ts",
							state: "missing",
							installAvailable: true,
							catalogEntry: {
								serverId: "vtsls",
								displayName: "TypeScript (vtsls)",
								languageIds: ["typescript"],
								pinnedVersion: "0.3.0",
								trustRequired: false,
								installSupported: true,
								hostDetected: false,
							},
						}),
					};
				}
				return {
					promise: Promise.resolve({
						status: "opened",
						serverId: "vtsls",
						projectRoot: "/repo",
						canonicalFilePath: "/repo/index.ts",
						docInstanceId: 1,
						serverDocVersion: 1,
						isOwner: true,
						inSync: true,
						state: "ready",
						source: "managed",
						version: "0.3.0",
					}),
				};
			}
			if (type === "lsp.install") {
				installCalls.push(params);
				return { promise: Promise.resolve({ serverId: "vtsls", state: "installing" }) };
			}
			return { promise: Promise.resolve({}) };
		});

		const lsp = new NodeLspClient(NODE_A, ch);
		const bridge = createBridge();
		setLspBridge(bridge);
		bridge.registerNode(NODE_A, lsp);

		const entry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/index.ts", path: "/repo/index.ts" }, "export const n = 1;\n");
		await bridge.syncFileModel(NODE_A, "/repo/index.ts", entry.model, {
			modelIncarnation: entry.modelIncarnation,
			visible: true,
			localRevision: 1,
		});
		expect(openCount).toBe(1);

		render(
			<LspStatusPill
				nodeId={NODE_A}
				nodeView={makeReadyNodeView(NODE_A, ["files", "lsp"])}
				filePath="/repo/index.ts"
				clientRole="admin"
			/>,
		);

		// Missing + installAvailable shows `TS · Install`, opens popover with Install action and NO Restart action!
		const pill = screen.getByRole("button", { name: /TS · Install/i });
		expect(pill).toBeTruthy();
		fireEvent.click(pill);
		const installBtn = await screen.findByRole("button", { name: /Install TypeScript \(vtsls\)/i });
		expect((installBtn as HTMLButtonElement).disabled).toBe(false);
		expect(screen.queryByRole("button", { name: /Restart language server/i })).toBeNull();

		// Clicking Install starts async install job -> binding transitions to `installing` WITHOUT premature reopen!
		fireEvent.click(installBtn);
		for (let i = 0; i < 20 && installCalls.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
		expect(installCalls).toEqual([{ serverId: "vtsls" }]);
		expect(openCount).toBe(1);
		expect(bridge.getTabStatus(NODE_A, "/repo/index.ts")?.state).toBe("installing");

		// Flipping tab visibility while installing MUST NOT clobber `installing` back to `missing`!
		bridge.setFileVisibility(NODE_A, "/repo/index.ts", false);
		bridge.setFileVisibility(NODE_A, "/repo/index.ts", true);
		expect(openCount).toBe(1);
		expect(bridge.getTabStatus(NODE_A, "/repo/index.ts")?.state).toBe("installing");

		// Daemon finishes installing and broadcasts `lsp.state(stopped, source: managed)` -> auto-reopens binding to `ready`!
		installed = true;
		ch.emitEvent({
			type: "lsp.state",
			serverId: "vtsls",
			state: "stopped",
			source: "managed",
			version: "0.3.0",
		});
		for (let i = 0; i < 25 && openCount < 2; i++) await new Promise((r) => setTimeout(r, 5));
		expect(openCount).toBe(2);
		for (let i = 0; i < 25 && bridge.getTabStatus(NODE_A, "/repo/index.ts")?.state !== "ready"; i++) {
			await new Promise((r) => setTimeout(r, 5));
		}
		expect(bridge.getTabStatus(NODE_A, "/repo/index.ts")?.state).toBe("ready");
		expect(screen.getByRole("button", { name: /TS · Ready/i })).toBeTruthy();

		lsp.dispose();
	});

	it("renders VS Code style CodeStatusBar with branch, changed count, clickable problems counter, inline LSP trigger, and live editor metadata", async () => {
		const openedFiles: Array<{ nodeId: string; path: string; line?: number; column?: number }> = [];
		const ch = new FakeLspChannel(["lsp"], (type) => {
			if (type === "lsp.open") {
				return {
					promise: Promise.resolve({
						status: "opened",
						serverId: "vtsls",
						projectRoot: "/repo",
						canonicalFilePath: "/repo/app.tsx",
						docInstanceId: 1,
						serverDocVersion: 1,
						isOwner: true,
						inSync: true,
						state: "ready",
					}),
				};
			}
			return { promise: Promise.resolve({}) };
		});

		const lsp = new NodeLspClient(NODE_A, ch);
		const bridge = createBridge({
			openFileTab: (nodeId, path, opts) => {
				openedFiles.push({ nodeId, path, ...(opts?.line ? { line: opts.line } : {}), ...(opts?.column ? { column: opts.column } : {}) });
			},
		});
		setLspBridge(bridge);
		bridge.registerNode(NODE_A, lsp);

		const entry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/app.tsx", path: "/repo/app.tsx" }, "const x: number = 'bad';\n");
		await bridge.syncFileModel(NODE_A, "/repo/app.tsx", entry.model, {
			modelIncarnation: entry.modelIncarnation,
			visible: true,
			localRevision: 1,
		});

		// Emit 1 error + 1 warning marker on NODE_A
		const docHash = await sha256TextHex(entry.model.getValue());
		ch.emitEvent({
			type: "lsp.diagnostics",
			serverId: "vtsls",
			projectRoot: "/repo",
			filePath: "/repo/app.tsx",
			docInstanceId: 1,
			serverDocVersion: 1,
			diagPubSeq: 1,
			docHash,
			truncated: false,
			totalCount: 2,
			diagnostics: [
				{
					range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
					severity: 1,
					message: "Type 'string' is not assignable to type 'number'",
				},
				{
					range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
					severity: 2,
					message: "Unused variable",
				},
			],
		});

		const onOpenPlaceMenu = vi.fn();
		const onOpenChanges = vi.fn();
		const tab = fileTab("/repo/app.tsx");

		setActiveEditorStatus({
			nodeId: NODE_A,
			tabKey: tab.id,
			path: "/repo/app.tsx",
			line: 42,
			column: 9,
			selectedChars: 18,
			selectedLines: 2,
			insertSpaces: true,
			tabSize: 2,
			eol: "LF",
			encoding: "UTF-8",
			languageId: "typescript",
			languageLabel: formatEditorLanguageLabel("typescript", "/repo/app.tsx"),
		});

		render(
			<CodeStatusBar
				nodeId={NODE_A}
				nodeView={makeReadyNodeView(NODE_A, ["files", "lsp"])}
				clientRole="admin"
				activeTab={tab}
				branch="main"
				changedFileCount={3}
				onOpenPlaceMenu={onOpenPlaceMenu}
				onOpenChanges={onOpenChanges}
			/>,
		);

		const branchBtn = screen.getByRole("button", { name: /main/i });
		fireEvent.click(branchBtn);
		expect(onOpenPlaceMenu).toHaveBeenCalledTimes(1);

		const changesBtn = screen.getByRole("button", { name: /3 changed/i });
		fireEvent.click(changesBtn);
		expect(onOpenChanges).toHaveBeenCalledTimes(1);

		const problemsBtn = screen.getByRole("button", { name: /Problems: 1 errors, 1 warnings/i });
		fireEvent.click(problemsBtn);
		expect(openedFiles).toHaveLength(1);
		expect(openedFiles[0]!.path).toBe("/repo/app.tsx");

		expect(screen.getByRole("button", { name: /TS · Ready/i })).toBeTruthy();
		expect(screen.getByText(/Ln 42, Col 9 \(2 lines, 18 selected\)/)).toBeTruthy();
		expect(screen.getByText("Spaces: 2")).toBeTruthy();
		expect(screen.getByText("UTF-8")).toBeTruthy();
		expect(screen.getByText("LF")).toBeTruthy();
		expect(screen.getByText("TypeScript JSX")).toBeTruthy();

		// Update editor status -> BOM + CRLF + Tabs + Read-only + YAML label reflect live!
		setActiveEditorStatus({
			nodeId: NODE_A,
			tabKey: tab.id,
			path: "/repo/config.yaml",
			line: 723,
			column: 1,
			selectedChars: 0,
			selectedLines: 0,
			insertSpaces: false,
			tabSize: 4,
			eol: "CRLF",
			encoding: "UTF-8 with BOM",
			languageId: "yaml",
			languageLabel: formatEditorLanguageLabel("yaml", "/repo/config.yaml"),
			readOnly: true,
		});
		expect(await screen.findByText("Ln 723, Col 1")).toBeTruthy();
		expect(screen.getByText("Read-only")).toBeTruthy();
		expect(screen.getByText("Tab Size: 4")).toBeTruthy();
		expect(screen.getByText("UTF-8 with BOM")).toBeTruthy();
		expect(screen.getByText("CRLF")).toBeTruthy();
		expect(screen.getByText("YAML")).toBeTruthy();

		lsp.dispose();
	});

	it("builds unified Graphite editor context menu with AI, LSP navigation, Find in Files, edit, and Copy Path with Line", async () => {
		const ch = new FakeLspChannel(["lsp"], (type) => {
			if (type === "lsp.open") {
				return {
					promise: Promise.resolve({
						status: "opened",
						serverId: "vtsls",
						projectRoot: "/repo",
						canonicalFilePath: "/repo/app.ts",
						docInstanceId: 1,
						serverDocVersion: 1,
						isOwner: true,
						inSync: true,
						state: "ready",
					}),
				};
			}
			return { promise: Promise.resolve({}) };
		});
		const fixed: unknown[] = [];
		const lsp = new NodeLspClient(NODE_A, ch);
		const bridge = createBridge({ onFixWithAgent: (chip) => fixed.push(chip) });
		setLspBridge(bridge);
		bridge.registerNode(NODE_A, lsp);

		const entry = modelRegistry.modelFor(NODE_A, { key: "file:/repo/app.ts", path: "/repo/app.ts" }, "const verifyToken = 1;\n");
		await bridge.syncFileModel(NODE_A, "/repo/app.ts", entry.model, {
			modelIncarnation: entry.modelIncarnation,
			visible: true,
			localRevision: 1,
		});
		const docHash = await sha256TextHex(entry.model.getValue());
		ch.emitEvent({
			type: "lsp.diagnostics",
			serverId: "vtsls",
			projectRoot: "/repo",
			filePath: "/repo/app.ts",
			docInstanceId: 1,
			serverDocVersion: 1,
			diagPubSeq: 1,
			docHash,
			truncated: false,
			totalCount: 1,
			diagnostics: [
				{
					range: { start: { line: 0, character: 6 }, end: { line: 0, character: 17 } },
					severity: 1,
					message: "Type mismatch",
				},
			],
		});

		const ed = createFakeEditor(entry.model);
		ed.editor.setPosition({ lineNumber: 1, column: 8 });
		const fakeSelection = new monaco.Selection(1, 7, 1, 18);
		const editorWithSel = Object.assign(ed.editor, { getSelection: () => fakeSelection });

		const added: unknown[] = [];
		const foundQueries: string[] = [];
		const items = buildEditorContextMenuItems({
			editor: editorWithSel,
			model: entry.model,
			scope: NODE_A,
			path: "/repo/app.ts",
			onAddToChat: (sel) => added.push(sel),
			onAddToNewChat: (sel) => added.push({ new: true, sel }),
			onFindInFiles: (q) => foundQueries.push(q),
		});

		const ids = items.filter((e): e is Extract<typeof e, { id: string }> => typeof e === "object" && "id" in e).map((e) => e.id);
		expect(ids).toEqual([
			"add-to-chat",
			"add-to-new-chat",
			"fix-with-agent",
			"goto-definition",
			"peek-definition",
			"goto-references",
			"quick-fix",
			"find-in-files",
			"cut",
			"copy",
			"paste",
			"change-all-occurrences",
			"copy-path-line",
			"copy-path",
			"command-palette",
		]);

		const findItem = items.find((e) => typeof e === "object" && "id" in e && e.id === "find-in-files");
		expect(findItem && typeof findItem === "object" && "label" in findItem && findItem.label).toBe('Find "verifyToken" in Files');
		if (findItem && typeof findItem === "object" && "run" in findItem) findItem.run?.();
		expect(foundQueries).toEqual(["verifyToken"]);

		const fixItem = items.find((e) => typeof e === "object" && "id" in e && e.id === "fix-with-agent");
		if (fixItem && typeof fixItem === "object" && "run" in fixItem) fixItem.run?.();
		expect(fixed).toHaveLength(1);

		const addItem = items.find((e) => typeof e === "object" && "id" in e && e.id === "add-to-chat");
		if (addItem && typeof addItem === "object" && "run" in addItem) addItem.run?.();
		expect(added[0]).toMatchObject({ path: "/repo/app.ts", startLine: 1, endLine: 1, snippet: "verifyToken" });

		lsp.dispose();
	});
});
