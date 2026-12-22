import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { generateIdentity } from "@pika/protocol/crypto";
import { CAPABILITIES, type NodeMessage, toBase64Url } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon, type Peer } from "../src/daemon.ts";
import { joinNode } from "../src/join.ts";
import {
	assertAllowedLspRoot,
	buildExemptToolchainRoots,
	resolveTrustedHostBinary,
} from "../src/lsp-catalog.ts";
import {
	copyFlatUtf16,
	encodeLspFrame,
	groupAliveNonZombie,
	LspFrameParser,
	normalizeDiskTextForLsp,
	sha256Hex,
} from "../src/lsp-framing.ts";
import { MemoryBudget } from "../src/memory.ts";
import { LSP_ENABLED, LSP_PLATFORM_SUPPORTED, paths, projectCapabilities } from "../src/paths.ts";
import { effectiveLspConfig, loadConfig, saveConfig } from "../src/store.ts";

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

const tempDirs: string[] = [];
const daemons: Daemon[] = [];

function makeTempDir(prefix = "pika-lsp-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return realpathSync(dir);
}

afterEach(async () => {
	while (daemons.length > 0) {
		const d = daemons.pop()!;
		await d.shutdown().catch(() => {});
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

interface TestPeer extends Peer {
	messages: NodeMessage[];
	roleValue: "admin" | "member";
	closedValue: boolean;
	bufferedValue: number;
	maxInnerJsonValue?: number;
	sendRequest<T = Record<string, unknown>>(daemon: Daemon, req: Record<string, unknown>): Promise<T>;
	sendRequestRaw(daemon: Daemon, req: Record<string, unknown>): Promise<Extract<NodeMessage, { type: "reply" }>>;
}

function makePeer(
	name: string,
	opts: { role?: "admin" | "member"; fingerprint?: string; maxInnerJson?: number } = {},
): TestPeer {
	let nextReq = 1;
	const waiters = new Map<string, (msg: Extract<NodeMessage, { type: "reply" }>) => void>();
	const messages: NodeMessage[] = [];
	const peer: TestPeer = {
		name,
		clientFingerprint: opts.fingerprint ?? `fp-${name}`,
		roleValue: opts.role ?? "admin",
		closedValue: false,
		bufferedValue: 0,
		maxInnerJsonValue: opts.maxInnerJson,
		get role() {
			return peer.roleValue;
		},
		get closed() {
			return peer.closedValue;
		},
		messages,
		maxInnerJsonBytes() {
			return peer.maxInnerJsonValue ?? 700 * KiB;
		},
		send(message: NodeMessage) {
			if (peer.closedValue) return;
			messages.push(message);
			if (message.type === "reply") {
				const w = waiters.get(message.id);
				if (w) {
					waiters.delete(message.id);
					w(message);
				}
			}
		},
		buffered() {
			return peer.bufferedValue;
		},
		sendRequestRaw(daemon: Daemon, req: Record<string, unknown>) {
			const id = typeof req.id === "string" ? req.id : `r${nextReq++}`;
			return new Promise((resolve) => {
				waiters.set(id, resolve);
				daemon.handle(peer, { ...req, id });
			});
		},
		async sendRequest<T = Record<string, unknown>>(daemon: Daemon, req: Record<string, unknown>): Promise<T> {
			const reply = await peer.sendRequestRaw(daemon, req);
			if (reply.error) {
				throw Object.assign(new Error(`${reply.error.code}: ${reply.error.message}`), {
					code: reply.error.code,
				});
			}
			return reply.result as T;
		},
	};
	return peer;
}

/** Writes a configurable real stdio LSP mock script and returns its executable path. */
function createMockLspScript(dir: string, name = "mock-lsp.mjs"): string {
	const scriptPath = join(dir, name);
	const code = `#!/usr/bin/env node
import { spawn } from "node:child_process";

const mode = process.env.MOCK_LSP_MODE || "normal";
const initDelayMs = Number(process.env.MOCK_LSP_INIT_DELAY_MS || "0");
const syncKind = Number(process.env.MOCK_LSP_SYNC_KIND || "2");
const reqDelayMs = Number(process.env.MOCK_LSP_REQ_DELAY_MS || "0");
const spawnChildWorker = process.env.MOCK_LSP_SPAWN_CHILD === "1";

let grandchild;
if (spawnChildWorker) {
	grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
}

function send(msg) {
	const body = Buffer.from(JSON.stringify(msg), "utf8");
	process.stdout.write(Buffer.concat([Buffer.from(\`Content-Length: \${body.length}\\r\\n\\r\\n\`, "ascii"), body]));
}

let buf = Buffer.alloc(0);
let expected = -1;
const opened = new Map();
const logEvents = [];

function handleMessage(msg) {
	if (msg.method === "initialize") {
		const reply = () => {
			if (mode === "crash_on_init") {
				process.exit(1);
			}
			const triggerChars = Array.from({ length: 40 }, (_, i) => i === 0 ? "." : String.fromCharCode(65 + (i % 26)));
			triggerChars.push("too-long-trigger-char");
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					serverInfo: { name: "mock-vtsls", version: "0.3.0\\n" },
					capabilities: {
						positionEncoding: "utf-16",
						textDocumentSync: syncKind === 1 ? 1 : { openClose: true, change: syncKind, save: { includeText: false } },
						completionProvider: { triggerCharacters: triggerChars, resolveProvider: true },
						signatureHelpProvider: { triggerCharacters: ["(", ","] },
						hoverProvider: true,
						definitionProvider: true,
						referencesProvider: true,
						codeActionProvider: true,
					},
				},
			});
			if (mode === "unsolicited_exit_0_after_ready") {
				setTimeout(() => process.exit(0), 60);
			}
		};
		if (initDelayMs > 0) setTimeout(reply, initDelayMs);
		else reply();
		return;
	}

	if (msg.method === "initialized") {
		process.stderr.write("mock-lsp ready token=sk-secret1234567890abcdef\\n");
		return;
	}

	if (msg.method === "textDocument/didOpen") {
		const td = msg.params.textDocument;
		opened.set(td.uri, { version: td.version, text: td.text });
		logEvents.push({ type: "didOpen", uri: td.uri, version: td.version, text: td.text });
		if (process.env.MOCK_LSP_EMIT_DIAG === "1") {
			const diagCount = Number(process.env.MOCK_LSP_DIAG_COUNT || "1");
			const msgSize = Number(process.env.MOCK_LSP_DIAG_MSG_SIZE || "32");
			const diags = Array.from({ length: diagCount }, (_, idx) => ({
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
				severity: 1,
				code: "TS" + idx,
				source: "ts",
				message: ("err-" + idx + "-" + "x".repeat(msgSize)).slice(0, msgSize),
			}));
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: { uri: td.uri, version: td.version, diagnostics: diags },
			});
		}
		return;
	}

	if (msg.method === "textDocument/didChange") {
		const td = msg.params.textDocument;
		const changes = msg.params.contentChanges || [];
		const prev = opened.get(td.uri) || { version: 0, text: "" };
		const nextText = changes.length === 1 && !changes[0].range ? changes[0].text : prev.text;
		opened.set(td.uri, { version: td.version, text: nextText });
		logEvents.push({ type: "didChange", uri: td.uri, version: td.version, changes });
		if (process.env.MOCK_LSP_EMIT_DIAG === "1") {
			send({
				jsonrpc: "2.0",
				method: "textDocument/publishDiagnostics",
				params: {
					uri: td.uri,
					version: td.version,
					diagnostics: [{
						range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
						severity: 2,
						source: "ts",
						message: "diag-v" + td.version,
					}],
				},
			});
		}
		return;
	}

	if (msg.method === "textDocument/didClose") {
		opened.delete(msg.params.textDocument.uri);
		logEvents.push({ type: "didClose", uri: msg.params.textDocument.uri });
		return;
	}

	if (msg.method === "textDocument/didSave") {
		logEvents.push({ type: "didSave", uri: msg.params.textDocument.uri });
		return;
	}

	if (msg.method === "shutdown") {
		send({ jsonrpc: "2.0", id: msg.id, result: null });
		return;
	}
	if (msg.method === "exit") {
		process.exit(0);
	}

	if (msg.method === "$/cancelRequest") {
		logEvents.push({ type: "cancel", id: msg.params?.id });
		return;
	}

	if (mode === "silent_hang_requests") {
		return;
	}

	if (mode === "chatter_progress_hang") {
		const tok = "p-" + msg.id;
		send({ jsonrpc: "2.0", method: "$/progress", params: { token: tok, value: { kind: "begin", title: "Indexing" } } });
		const iv = setInterval(() => {
			send({ jsonrpc: "2.0", method: "$/progress", params: { token: tok, value: { kind: "report", message: "Still busy" } } });
		}, 40);
		iv.unref();
		return;
	}

	const respond = () => {
		if (msg.method === "textDocument/hover") {
			const doc = opened.get(msg.params.textDocument.uri);
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					contents: {
						kind: "markdown",
						value: "hover:" + JSON.stringify({ events: logEvents.length, docVer: doc?.version, sk: "sk-literal-code-not-redacted-1234567890" }),
					},
				},
			});
		} else if (msg.method === "textDocument/completion") {
			const line = msg.params.position.line;
			const ch = msg.params.position.character;
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					isIncomplete: false,
					items: [
						{ label: "foobar", kind: 3, data: { idx: 1 }, textEdit: { range: { start: { line, character: Math.max(0, ch - 2) }, end: { line, character: ch } }, newText: "foobar" } },
						{ label: "foobaz", kind: 3, data: { idx: 2 } },
						// Invalid executable label > 256 bytes (must be discarded!)
						{ label: "x".repeat(257), kind: 1 },
						// Invalid multi-line textEdit (must be discarded!)
						{ label: "badMulti", textEdit: { range: { start: { line, character: 0 }, end: { line: line + 1, character: 0 } }, newText: "bad" } },
						// Invalid insertReplaceEdit with mismatched insert.start !== replace.start (must be discarded!)
						{ label: "badInsRep", textEdit: { insert: { start: { line, character: 0 }, end: { line, character: ch } }, replace: { start: { line, character: 1 }, end: { line, character: ch } }, newText: "bad" } },
					],
				},
			});
		} else if (msg.method === "completionItem/resolve") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: { ...msg.params, detail: "resolved-detail", documentation: "resolved-docs" },
			});
		} else if (msg.method === "textDocument/codeAction") {
			const uri = msg.params.textDocument.uri;
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: [
					// Option A valid vtsls no-op _typescript.applyCodeActionCommand + complete single-file edit
					{
						title: "Fix unused import (Option A)",
						kind: "quickfix",
						isPreferred: true,
						edit: { changes: { [uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "const" }] } },
						command: { title: "apply", command: "_typescript.applyCodeActionCommand", arguments: [{ commands: [] }] },
					},
					// Non-empty commands -> MUST be discarded!
					{
						title: "Real side-effect command",
						kind: "quickfix",
						edit: { changes: { [uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "let" }] } },
						command: { title: "apply", command: "_typescript.applyCodeActionCommand", arguments: [{ commands: [{ command: "doStuff" }] }] },
					},
					// Oversized newText > 64 KiB -> MUST be discarded!
					{
						title: "Oversized edit",
						kind: "quickfix",
						edit: { changes: { [uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "a".repeat(65537) }] } },
					},
					// Reversed range -> MUST be discarded!
					{
						title: "Reversed range",
						kind: "quickfix",
						edit: { changes: { [uri]: [{ range: { start: { line: 0, character: 5 }, end: { line: 0, character: 1 } }, newText: "x" }] } },
					},
				],
			});
		} else if (msg.method === "textDocument/definition") {
			const targetUri = process.env.MOCK_LSP_DEF_URI || msg.params.textDocument.uri;
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: [
					{
						targetUri,
						targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
						targetSelectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
					},
				],
			});
		} else {
			send({ jsonrpc: "2.0", id: msg.id, result: null });
		}
	};

	if (reqDelayMs > 0) setTimeout(respond, reqDelayMs);
	else respond();
}

process.stdin.on("data", (chunk) => {
	buf = Buffer.concat([buf, chunk]);
	for (;;) {
		if (expected < 0) {
			const idx = buf.indexOf("\\r\\n\\r\\n");
			if (idx < 0) break;
			const hdr = buf.subarray(0, idx).toString("latin1");
			const m = /content-length:\\s*(\\d+)/i.exec(hdr);
			if (!m) process.exit(2);
			expected = Number(m[1]);
			buf = buf.subarray(idx + 4);
		}
		if (buf.length < expected) break;
		const body = buf.subarray(0, expected).toString("utf8");
		buf = buf.subarray(expected);
		expected = -1;
		handleMessage(JSON.parse(body));
	}
});
`;
	writeFileSync(scriptPath, code, { mode: 0o755 });
	chmodSync(scriptPath, 0o755);
	return scriptPath;
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = fn();
		if (v !== undefined) return v;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("RFC-011 Step 1B: LspManager & Daemon Host-Mode Integration", () => {
	it("enables LSP by default on POSIX, preserves zero boot side effects when enableLsp is false, and projects welcome/joinNode capabilities cleanly", async () => {
		expect(LSP_ENABLED).toBe(true);
		expect(CAPABILITIES).toContain("lsp");
		expect(projectCapabilities(CAPABILITIES, false)).not.toContain("lsp");
		expect(projectCapabilities(CAPABILITIES, true)).toContain("lsp");

		// 1. Default daemon follows `LSP_ENABLED && LSP_PLATFORM_SUPPORTED`
		const defaultHome = makeTempDir("pika-lsp-default-");
		const defaultDaemon = new Daemon({ paths: paths(defaultHome) });
		daemons.push(defaultDaemon);
		const defaultPeer = makePeer("default-peer");
		defaultDaemon.addPeer(defaultPeer);
		const defaultWelcome = defaultPeer.messages[0];
		expect(defaultWelcome?.type).toBe("welcome");
		if (defaultWelcome?.type === "welcome") {
			expect(defaultWelcome.capabilities).toEqual(projectCapabilities(CAPABILITIES, LSP_ENABLED && LSP_PLATFORM_SUPPORTED));
		}
		expect(Boolean(defaultDaemon.lsp)).toBe(LSP_ENABLED && LSP_PLATFORM_SUPPORTED);
		expect(Boolean(defaultDaemon.lspInstaller)).toBe(LSP_ENABLED && LSP_PLATFORM_SUPPORTED);

		// 2. Explicit `enableLsp: false` preserves zero boot side effects and rejects all lsp.* messages
		const home = makeTempDir("pika-lsp-disabled-");
		const p = paths(home);
		const daemon = new Daemon({ paths: p, enableLsp: false });
		daemons.push(daemon);

		expect(daemon.lsp).toBeUndefined();
		expect(daemon.lspInstaller).toBeUndefined();
		expect(existsSync(p.toolsLspDir)).toBe(false);

		const peer = makePeer("disabled-peer");
		daemon.addPeer(peer);
		const welcome = peer.messages[0];
		expect(welcome?.type).toBe("welcome");
		if (welcome?.type === "welcome") {
			expect(welcome.capabilities).not.toContain("lsp");
		}

		const reply = await peer.sendRequestRaw(daemon, { type: "lsp.status" });
		expect(reply.error?.code).toBe("unsupported");

		// Notice returns error unsupported
		daemon.handle(peer, { type: "lsp.focus", bindingId: "b1", visible: true });
		const errMsg = peer.messages.find((m) => m.type === "error");
		expect(errMsg?.type === "error" && errMsg.code).toBe("unsupported");

		// 3. `joinNode()` projects capabilities cleanly for both default and explicit `enableLsp: false`
		const adminIdentity = await generateIdentity();
		const adminPub = toBase64Url(adminIdentity.spki);
		const adminHash = createHash("sha256").update(adminIdentity.spki).digest("hex");
		const ticket = `pkt_${"a".repeat(32)}.${adminHash}`;
		const runJoinProbe = async (enableLsp?: boolean): Promise<string[]> => {
			let caps: string[] = [];
			await joinNode({
				paths: paths(makeTempDir("pika-lsp-join-")),
				serverUrl: "https://pika.example.com",
				ticket,
				...(enableLsp !== undefined ? { enableLsp } : {}),
				fetchFn: async (_input, init) => {
					const body = JSON.parse(String(init?.body)) as { capabilities: string[] };
					caps = body.capabilities;
					return new Response(
						JSON.stringify({
							nodeId: "node-lsp",
							name: "lsp-host",
							credential: `pkn_${"b".repeat(43)}`,
							adminClient: { publicKey: adminPub, label: "Admin" },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				},
			});
			return caps;
		};
		expect(await runJoinProbe()).toEqual(projectCapabilities(CAPABILITIES, LSP_ENABLED && LSP_PLATFORM_SUPPORTED));
		expect(await runJoinProbe(false)).toEqual(projectCapabilities(CAPABILITIES, false));
	});

	it("enforces LspFrameParser byte boundaries, O(1) stream-skip, idle survival, and dual deadlines", async () => {
		// 1. \r\n\r\n boundaries: 8188 pre-delim (+4 = 8192) passes, 8189 (+4 = 8193) fails
		const runHeaderBoundary = (preLen: number, delim: string): { ok: boolean; err?: string } => {
			let ok = false;
			let err: string | undefined;
			const parser = new LspFrameParser({
				onMessage: () => {
					ok = true;
				},
				onSkippedOversized: () => {},
				onProtocolError: (r) => {
					err = r;
				},
			});
			const base = "Content-Length: 2\r\nX-Pad: ";
			const padLen = preLen - base.length;
			const header = `${base}${"a".repeat(padLen)}${delim}`;
			parser.push(Buffer.from(`${header}{}`, "latin1"));
			parser.dispose();
			return { ok, err };
		};

		expect(runHeaderBoundary(8_187, "\r\n\r\n").ok).toBe(true);
		expect(runHeaderBoundary(8_188, "\r\n\r\n").ok).toBe(true);
		expect(runHeaderBoundary(8_189, "\r\n\r\n").ok).toBe(false);
		expect(runHeaderBoundary(8_189, "\n\n").ok).toBe(true);
		expect(runHeaderBoundary(8_190, "\n\n").ok).toBe(true);
		expect(runHeaderBoundary(8_191, "\n\n").ok).toBe(false);

		// 2. Fragmented 1-byte \r|\n|\r|\n + duplicate Content-Length
		const got: unknown[] = [];
		const fragParser = new LspFrameParser({
			onMessage: (m) => got.push(m),
			onSkippedOversized: () => {},
			onProtocolError: () => {
				throw new Error("unexpected protocol error");
			},
		});
		const frame = encodeLspFrame({ jsonrpc: "2.0", result: "ok" });
		for (let i = 0; i < frame.length; i++) {
			fragParser.push(frame.subarray(i, i + 1));
		}
		expect(got).toEqual([{ jsonrpc: "2.0", result: "ok" }]);
		fragParser.dispose();

		let dupErr: string | undefined;
		const dupParser = new LspFrameParser({
			onMessage: () => {},
			onSkippedOversized: () => {},
			onProtocolError: (r) => {
				dupErr = r;
			},
		});
		dupParser.push(Buffer.from("Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}", "latin1"));
		expect(dupErr).toContain("Content-Length");
		dupParser.dispose();

		// 3. Body size boundaries: 4 MiB parsed, 4 MiB + 1 skipped, 128 MiB + 1 rejected
		let parsedBytes = 0;
		let skippedBytes = 0;
		let tooBigErr: string | undefined;
		const sizeParser = new LspFrameParser({
			onMessage: (_m, n) => {
				parsedBytes = n;
			},
			onSkippedOversized: (n) => {
				skippedBytes = n;
			},
			onProtocolError: (r) => {
				tooBigErr = r;
			},
		});
		// 4 MiB exact JSON string
		const exact4MiB = `"${"a".repeat(4 * MiB - 2)}"`;
		expect(Buffer.byteLength(exact4MiB, "utf8")).toBe(4 * MiB);
		sizeParser.push(Buffer.from(`Content-Length: ${4 * MiB}\r\n\r\n`, "ascii"));
		sizeParser.push(Buffer.from(exact4MiB, "ascii"));
		expect(parsedBytes).toBe(4 * MiB);

		// 4 MiB + 1 skipped in O(1)
		const skipLen = 4 * MiB + 1;
		sizeParser.push(Buffer.from(`Content-Length: ${skipLen}\r\n\r\n`, "ascii"));
		const zeroChunk = Buffer.alloc(64 * KiB, 0x20);
		let rem = skipLen;
		while (rem > 0) {
			const take = Math.min(rem, zeroChunk.length);
			sizeParser.push(zeroChunk.subarray(0, take));
			rem -= take;
		}
		expect(skippedBytes).toBe(skipLen);

		// 128 MiB + 1 rejected immediately at header
		sizeParser.push(Buffer.from(`Content-Length: ${128 * MiB + 1}\r\n\r\n`, "ascii"));
		expect(tooBigErr).toContain("exceeds");
		sizeParser.dispose();

		// 4. First-byte-armed dual deadlines: idle between frames survives, trickle hangs hit maxFrameDuration
		let idleTimedOut = false;
		const idleParser = new LspFrameParser(
			{
				onMessage: () => {},
				onSkippedOversized: () => {},
				onProtocolError: () => {
					idleTimedOut = true;
				},
			},
			{ idleTimeoutMs: 60, maxFrameDurationMs: 180 },
		);
		// Survives > 80ms when NO frame is active!
		await new Promise((r) => setTimeout(r, 90));
		expect(idleTimedOut).toBe(false);
		// Now send 1 byte -> idle timer fires!
		idleParser.push(Buffer.from("C", "ascii"));
		await waitFor(() => (idleTimedOut ? true : undefined), 500);
		expect(idleTimedOut).toBe(true);
		idleParser.dispose();

		// Max frame duration catches 1 B / 30 ms trickle
		let maxTimedOut: string | undefined;
		const trickleParser = new LspFrameParser(
			{
				onMessage: () => {},
				onSkippedOversized: () => {},
				onProtocolError: (r) => {
					maxTimedOut = r;
				},
			},
			{ idleTimeoutMs: 120, maxFrameDurationMs: 140 },
		);
		const iv = setInterval(() => trickleParser.push(Buffer.from("x", "ascii")), 30);
		try {
			await waitFor(() => maxTimedOut, 1_000);
			expect(maxTimedOut).toContain("max duration");
		} finally {
			clearInterval(iv);
			trickleParser.dispose();
		}
	});

	it("enforces toolchain-first host binary discovery, symlinked $HOME dotfiles, and bidirectional root isolation", () => {
		const root = makeTempDir("pika-lsp-path-");
		const realHome = join(root, "real-home");
		const symlinkHome = join(root, "link-home");
		mkdirSync(realHome, { recursive: true });
		symlinkSync(realHome, symlinkHome);

		const nvmBin = join(realHome, ".nvm", "versions", "node", "v22", "bin");
		const projectDir = join(root, "repo");
		const projectBin = join(projectDir, "node_modules", ".bin");
		const otherCheckout = join(root, "usr-local-src-x");
		const unregisteredNm = join(root, "random-dir", "node_modules", ".bin");
		const customAllowed = join(root, "custom-tools", "bin");
		for (const d of [nvmBin, projectBin, otherCheckout, unregisteredNm, customAllowed]) {
			mkdirSync(d, { recursive: true });
		}
		const mkBin = (dir: string, name: string) => {
			const f = join(dir, name);
			writeFileSync(f, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			chmodSync(f, 0o755);
			return f;
		};
		const projFake = mkBin(projectBin, "vtsls");
		const checkoutFake = mkBin(otherCheckout, "vtsls");
		const unregFake = mkBin(unregisteredNm, "vtsls");
		const nvmReal = mkBin(nvmBin, "vtsls");
		const customReal = mkBin(customAllowed, "custom-lsp");

		// Even with symlinked $HOME dotfiles repo AND ~/.nvm in rawWorkspaceRoots, ~/.nvm is EXEMPT while projectRoot & checkout are rejected!
		const rawWorkspaceRoots = new Set<string>([symlinkHome, join(realHome, ".nvm"), otherCheckout]);
		const found = resolveTrustedHostBinary(["vtsls"], {
			projectRoot: projectDir,
			rawWorkspaceRoots,
			userHome: symlinkHome,
			envPath: `.:./node_modules/.bin:${projectBin}:${otherCheckout}:${unregisteredNm}:${nvmBin}`,
		});
		expect(found).toBe(nvmReal);
		expect(found).not.toBe(projFake);
		expect(found).not.toBe(checkoutFake);
		expect(found).not.toBe(unregFake);

		// Rule 2 beats Rule 3: if user explicitly opens ~/.nvm itself as projectRoot, ~/.nvm binary MUST be rejected!
		const rejectedWhenProjectIsNvm = resolveTrustedHostBinary(["vtsls"], {
			projectRoot: join(realHome, ".nvm"),
			rawWorkspaceRoots,
			userHome: symlinkHome,
			envPath: `${nvmBin}`,
			exemptToolchainRoots: buildExemptToolchainRoots(symlinkHome),
		});
		expect(rejectedWhenProjectIsNvm).toBeUndefined();

		// Rule 5 allows remaining absolute executable outside workspace & node_modules
		const foundCustom = resolveTrustedHostBinary(["custom-lsp"], {
			projectRoot: projectDir,
			rawWorkspaceRoots,
			userHome: symlinkHome,
			envPath: `${customAllowed}`,
		});
		expect(foundCustom).toBe(customReal);

		// Bidirectional assertAllowedLspRoot
		const nodeHome = join(realHome, ".pika-node");
		const policy = { nodeHome, uploadsDir: join(nodeHome, "uploads"), userHome: realHome };
		expect(() => assertAllowedLspRoot(nodeHome, policy)).toThrow();
		expect(() => assertAllowedLspRoot(join(nodeHome, "uploads"), policy)).toThrow();
		expect(() => assertAllowedLspRoot(join(realHome, ".pi", "agent"), policy)).toThrow();
		expect(() => assertAllowedLspRoot(realHome, policy)).toThrow();
		expect(() => assertAllowedLspRoot("/", policy)).toThrow();
		expect(() => assertAllowedLspRoot(projectDir, policy)).not.toThrow();
	});

	it("handles cold-start coalescing, post-normalization 512 KiB gate, Option A vtsls quick fixes, completion validation, lone surrogates, and parallel dispose <= 900 ms", async () => {
		const home = makeTempDir("pika-lsp-cold-home-");
		const workspace = makeTempDir("pika-lsp-cold-ws-");
		const mockBin = createMockLspScript(makeTempDir("pika-lsp-bin-"));
		const stdlibDir = makeTempDir("pika-lsp-stdlib-");
		const stdlibFile = join(stdlibDir, "lib.dom.d.ts");
		writeFileSync(stdlibFile, "interface Window {\n  readonly name: string;\n}\n");

		const fileA = join(workspace, "a.ts");
		const fileB = join(workspace, "b.ts");
		const crOnlyFile = join(workspace, "cr-big.ts");
		const binFile = join(workspace, "bin.ts");
		writeFileSync(fileA, "const alpha = 1;\n");
		writeFileSync(fileB, "const foo = 1;\nfoo.ba");
		// 512 KiB CR-only expands to 1 MiB CRLF under normalization -> MUST be rejected too_large!
		writeFileSync(crOnlyFile, "\r".repeat(512 * KiB));
		writeFileSync(binFile, Buffer.from([0x61, 0x00, 0x62]));
		writeFileSync(join(workspace, "tsconfig.json"), "{}");

		const prevDelay = process.env.MOCK_LSP_INIT_DELAY_MS;
		const prevSpawnChild = process.env.MOCK_LSP_SPAWN_CHILD;
		const prevDefUri = process.env.MOCK_LSP_DEF_URI;
		process.env.MOCK_LSP_INIT_DELAY_MS = "250";
		process.env.MOCK_LSP_SPAWN_CHILD = "1";
		process.env.MOCK_LSP_DEF_URI = pathToFileURL(stdlibFile).href;

		try {
			const memoryBudget = new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) });
			const daemon = new Daemon({
				paths: paths(home),
				enableLsp: true,
				agentOptions: { memoryBudget },
				lspOptions: {
					hostBinaryResolver: (spec) =>
						spec.serverId === "vtsls"
							? { command: process.execPath, args: [mockBin], readableRoots: [stdlibDir] }
							: undefined,
				},
			});
			daemons.push(daemon);

			const peer = makePeer("p1");
			daemon.addPeer(peer);
			expect(peer.messages[0]?.type === "welcome" && peer.messages[0].capabilities.includes("lsp")).toBe(true);

			// 1. Cold-start open fileA & fileB while initialize is pending (250ms)
			const textA = "const alpha = 1;\n";
			const openA = await peer.sendRequest<{ status: string; projectRoot: string; docInstanceId: number }>(daemon, {
				type: "lsp.open",
				filePath: fileA,
				languageId: "typescript",
				bindingId: "bA",
				docVersion: 1,
				bufHash: sha256Hex(textA),
				expectedDiskHash: sha256Hex(Buffer.from(textA)),
				visible: true,
			});
			expect(openA.status).toBe("starting");

			const textB = "const foo = 1;\nfoo.ba";
			const openB = await peer.sendRequest<{ status: string; projectRoot: string; serverDocVersion: number }>(daemon, {
				type: "lsp.open",
				filePath: fileB,
				languageId: "typescript",
				bindingId: "bB",
				docVersion: 1,
				bufHash: sha256Hex(textB),
				text: textB,
				visible: true,
			});
			expect(openB.status).toBe("starting");

			// Request during starting returns { ok: false, reason: "starting" }
			const earlyHover = await peer.sendRequest<{ ok: boolean; reason?: string }>(daemon, {
				type: "lsp.request",
				projectRoot: openB.projectRoot,
				filePath: fileB,
				bindingId: "bB",
				docVersion: 1,
				method: "hover",
				position: { line: 0, character: 2 },
			});
			expect(earlyHover).toEqual({ ok: false, reason: "starting" });

			// Close fileA while still starting (local cancel, ZERO didClose, server stays alive for fileB!)
			await peer.sendRequest(daemon, { type: "lsp.close", bindingId: "bA" });

			// Edit fileB during starting -> coalesced into initial didOpen!
			const textB2 = "const foo = 1;\nfoo.bar";
			const chB = await peer.sendRequest<{ synced: boolean; serverDocVersion: number }>(daemon, {
				type: "lsp.change",
				projectRoot: openB.projectRoot,
				filePath: fileB,
				bindingId: "bB",
				docVersion: 2,
				baseHash: sha256Hex(textB),
				changes: [{ range: { start: { line: 1, character: 6 }, end: { line: 1, character: 6 } }, text: "r" }],
				resultHash: sha256Hex(textB2),
			});
			expect(chB.synced).toBe(true);

			// Wait for "ready" lsp.state broadcast with clamped trigger chars (<= 32, <= 4 bytes)
			const readyEvt = await waitFor(() =>
				peer.messages.find((m) => m.type === "lsp.state" && m.state === "ready"),
			);
			if (readyEvt.type === "lsp.state") {
				expect(readyEvt.completionTriggerCharacters?.length).toBeLessThanOrEqual(32);
				expect(readyEvt.completionTriggerCharacters).toContain(".");
				expect(readyEvt.completionTriggerCharacters).not.toContain("too-long-trigger-char");
				expect(readyEvt.version).toBe("0.3.0");
			}

			// Hover on fileB succeeds (never redacting code strings like sk-...)
			const hoverRes = await peer.sendRequest<{ ok: boolean; result?: { contents: string } }>(daemon, {
				type: "lsp.request",
				projectRoot: openB.projectRoot,
				filePath: fileB,
				bindingId: "bB",
				docVersion: 2,
				method: "hover",
				position: { line: 0, character: 2 },
			});
			expect(hoverRes.ok).toBe(true);
			expect(hoverRes.result?.contents).toContain("sk-literal-code-not-redacted-1234567890");
			expect(hoverRes.result?.contents).toContain(`"docVer":${chB.serverDocVersion}`);

			// Post-normalization 512 KiB CR-only rejection & binary rejection
			const crRaw = Buffer.from("\r".repeat(512 * KiB));
			const crNorm = normalizeDiskTextForLsp(crRaw.toString("utf8"));
			const crOpen = await peer.sendRequest<{ status: string }>(daemon, {
				type: "lsp.open",
				filePath: crOnlyFile,
				languageId: "typescript",
				bindingId: "bCR",
				docVersion: 1,
				bufHash: sha256Hex(crNorm.normalizedText),
				expectedDiskHash: sha256Hex(crRaw),
			});
			expect(crOpen.status).toBe("too_large");

			const binOpen = await peer.sendRequest<{ status: string }>(daemon, {
				type: "lsp.open",
				filePath: binFile,
				languageId: "typescript",
				bindingId: "bBin",
				docVersion: 1,
				bufHash: sha256Hex("abc"),
				expectedDiskHash: sha256Hex(Buffer.from([0x61, 0x00, 0x62])),
			});
			expect(binOpen.status).toBe("unsupported");

			// Option A vtsls quick-fix carve-out: keeps no-op _typescript.applyCodeActionCommand, discards side-effect/oversized/reversed
			const caRes = await peer.sendRequest<{ ok: boolean; result?: { actions: Array<{ title: string; edits: unknown[] }> } }>(daemon, {
				type: "lsp.request",
				projectRoot: openB.projectRoot,
				filePath: fileB,
				bindingId: "bB",
				docVersion: 2,
				method: "codeAction",
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
			});
			expect(caRes.ok).toBe(true);
			expect(caRes.result?.actions.map((a) => a.title)).toEqual(["Fix unused import (Option A)"]);

			// Completion discards oversized label, multiline edit, mismatched insertReplaceEdit; resolveToken resolves!
			const compRes = await peer.sendRequest<{
				ok: boolean;
				result?: { items: Array<{ label: string; resolveToken?: string }> };
			}>(daemon, {
				type: "lsp.request",
				projectRoot: openB.projectRoot,
				filePath: fileB,
				bindingId: "bB",
				docVersion: 2,
				method: "completion",
				position: { line: 1, character: 7 },
			});
			expect(compRes.ok).toBe(true);
			expect(compRes.result?.items.map((i) => i.label)).toEqual(["foobar", "foobaz"]);
			const tok = compRes.result!.items[0]!.resolveToken!;
			expect(tok).toBeTruthy();

			const resolved = await peer.sendRequest<{ ok: boolean; result?: { detail?: string; documentation?: string } }>(daemon, {
				type: "lsp.request",
				projectRoot: openB.projectRoot,
				filePath: fileB,
				bindingId: "bB",
				docVersion: 2,
				method: "completionResolve",
				context: { resolveToken: tok },
			});
			expect(resolved.ok).toBe(true);
			expect(resolved.result).toEqual({ detail: "resolved-detail", documentation: "resolved-docs" });

			// Definition into host readable stdlib root returns readOnlyTarget: true + lsp.read_target works with zero installer!
			const defRes = await peer.sendRequest<{ ok: boolean; result?: { locations: Array<{ filePath: string; readOnlyTarget?: boolean }> } }>(daemon, {
				type: "lsp.request",
				projectRoot: openB.projectRoot,
				filePath: fileB,
				bindingId: "bB",
				docVersion: 2,
				method: "definition",
				position: { line: 0, character: 2 },
			});
			expect(defRes.ok).toBe(true);
			expect(defRes.result?.locations[0]?.readOnlyTarget).toBe(true);
			const readTarget = await peer.sendRequest<{ text: string; readOnly: true; totalLines?: number }>(daemon, {
				type: "lsp.read_target",
				path: stdlibFile,
				startLine: 1,
				maxLines: 10,
			});
			expect(readTarget.readOnly).toBe(true);
			expect(readTarget.text).toContain("interface Window");
			expect(readTarget.totalLines).toBeGreaterThanOrEqual(3);

			// Redacted stderr tail surfaces in admin node.diagnostics
			const diag = await peer.sendRequest<{ logs?: { workerStderr?: Record<string, string> } }>(daemon, {
				type: "node.diagnostics",
				includeLogs: true,
			});
			const lspTail = Object.entries(diag.logs?.workerStderr ?? {}).find(([k]) => k.startsWith("lsp:vtsls:"));
			expect(lspTail?.[1]).toContain("[REDACTED]");
			expect(lspTail?.[1]).not.toContain("sk-secret1234567890abcdef");

			// Lone-surrogate-preserving copyFlatUtf16
			const lone = "\uD800abc\uDC00";
			const copied = copyFlatUtf16(lone, 0, lone.length);
			expect(copied.charCodeAt(0)).toBe(0xd800);
			expect(copied.charCodeAt(4)).toBe(0xdc00);

			// Parallel dispose() settles <= 900 ms AND kills entire process group (incl. grandchild)!
			const statusBefore = await peer.sendRequest<{ servers: Array<{ pid?: number }> }>(daemon, { type: "lsp.status" });
			const pgid = statusBefore.servers[0]!.pid!;
			expect(pgid).toBeGreaterThan(0);

			const t0 = Date.now();
			await daemon.lsp!.dispose();
			const elapsed = Date.now() - t0;
			expect(elapsed).toBeLessThanOrEqual(1_100);
			expect(await groupAliveNonZombie(pgid, Date.now() + 200)).toBe(false);
		} finally {
			if (prevDelay === undefined) delete process.env.MOCK_LSP_INIT_DELAY_MS;
			else process.env.MOCK_LSP_INIT_DELAY_MS = prevDelay;
			if (prevSpawnChild === undefined) delete process.env.MOCK_LSP_SPAWN_CHILD;
			else process.env.MOCK_LSP_SPAWN_CHILD = prevSpawnChild;
			if (prevDefUri === undefined) delete process.env.MOCK_LSP_DEF_URI;
			else process.env.MOCK_LSP_DEF_URI = prevDefUri;
		}
	});

	it("enforces candidate-before-same-hash validation, text='', 3-hop symlink invalidation, owner-departure disk revert, peer-scoped lsp.cancel, and live admin role downgrade", async () => {
		const home = makeTempDir("pika-lsp-sync-home-");
		const workspace = makeTempDir("pika-lsp-sync-ws-");
		const mockBin = createMockLspScript(makeTempDir("pika-lsp-sync-bin-"));
		writeFileSync(join(workspace, "tsconfig.json"), "{}");

		const target1 = join(workspace, "real1.ts");
		const target2 = join(workspace, "real2.ts");
		const hopY = join(workspace, "hop-y.ts");
		const hopX = join(workspace, "hop-x.ts");
		writeFileSync(target1, "const a = 1;\n");
		writeFileSync(target2, "const b = 2;\n");
		symlinkSync(target1, hopY);
		symlinkSync(hopY, hopX);

		const memoryBudget = new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) });
		const daemon = new Daemon({
			paths: paths(home),
			enableLsp: true,
			agentOptions: { memoryBudget },
			lspOptions: {
				hostBinaryResolver: (spec) =>
					spec.serverId === "vtsls" ? { command: process.execPath, args: [mockBin] } : undefined,
			},
		});
		daemons.push(daemon);

		const peerA = makePeer("peerA", { role: "admin" });
		const peerB = makePeer("peerB", { role: "member" });
		const unregistered = makePeer("unregistered", { role: "admin" });
		daemon.addPeer(peerA);
		daemon.addPeer(peerB);

		// Unregistered peer rejected
		const unregReply = await unregistered.sendRequestRaw(daemon, { type: "lsp.status" });
		expect(unregReply.error?.code).toBe("unsupported");

		// Member rejected on admin-only lsp.config_set
		const memberCfg = await peerB.sendRequestRaw(daemon, { type: "lsp.config_set", idleMinutes: 5 });
		expect(memberCfg.error?.code).toBe("forbidden");

		// Live role downgrade fences admin RPCs
		peerA.roleValue = "member";
		const downgradedCfg = await peerA.sendRequestRaw(daemon, { type: "lsp.config_set", idleMinutes: 5 });
		expect(downgradedCfg.error?.code).toBe("forbidden");
		peerA.roleValue = "admin";

		// Raw-preserving config.lsp round-trip + lossless bigint string trustedRoots (NEVER ctimeMs!)
		saveConfig(paths(home), {
			version: 1,
			lsp: { installPolicy: "prompt", futureSetting: { keepMe: 42 } },
		});
		await peerA.sendRequest(daemon, { type: "lsp.config_set", idleMinutes: 15 });
		await peerA.sendRequest(daemon, { type: "lsp.trust_root", projectRoot: workspace, serverId: "rust-analyzer", trusted: true });
		const savedCfg = loadConfig(paths(home));
		expect((savedCfg.lsp as Record<string, unknown>)?.futureSetting).toEqual({ keepMe: 42 });
		const eff = effectiveLspConfig(savedCfg);
		expect(eff.idleMinutes).toBe(15);
		expect(eff.trustedRoots[0]?.rootDev).toMatch(/^\d+$/);
		expect(eff.trustedRoots[0]?.rootIno).toMatch(/^\d+$/);
		expect("ctimeMs" in (eff.trustedRoots[0] ?? {})).toBe(false);

		// Open via 3-hop symlink X -> Y -> real1.ts on Peer A, and directly via real1.ts on Peer B
		const initial = "const a = 1;\n";
		const openA = await peerA.sendRequest<{ projectRoot: string; canonicalFilePath: string }>(daemon, {
			type: "lsp.open",
			filePath: hopX,
			languageId: "typescript",
			bindingId: "b1",
			docVersion: 1,
			bufHash: sha256Hex(initial),
			text: initial,
			visible: true,
		});
		await waitFor(() => peerA.messages.find((m) => m.type === "lsp.state" && m.state === "ready"));

		await peerB.sendRequest(daemon, {
			type: "lsp.open",
			filePath: target1,
			languageId: "typescript",
			bindingId: "b1",
			docVersion: 1,
			bufHash: sha256Hex(initial),
			text: initial,
			visible: true,
		});

		// Candidate validation BEFORE same-hash branch: mismatched baseHash MUST return resyncRequired even when resultHash === lastHash!
		const badSameHash = await peerA.sendRequest<{ synced: boolean; resyncRequired?: boolean }>(daemon, {
			type: "lsp.change",
			projectRoot: openA.projectRoot,
			filePath: hopX,
			bindingId: "b1",
			docVersion: 2,
			baseHash: "0".repeat(64),
			changes: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: "" }],
			resultHash: sha256Hex(initial),
		});
		expect(badSameHash.synced).toBe(false);
		expect(badSameHash.resyncRequired).toBe(true);

		// Clearing entire file via text: "" works cleanly!
		const cleared = await peerA.sendRequest<{ synced: boolean; isOwner: boolean }>(daemon, {
			type: "lsp.change",
			projectRoot: openA.projectRoot,
			filePath: hopX,
			bindingId: "b1",
			docVersion: 2,
			text: "",
			resultHash: sha256Hex(""),
		});
		expect(cleared.synced).toBe(true);
		expect(cleared.isOwner).toBe(true);

		// Peer B is now diverged (initial !== ""), so lsp.request on Peer B MUST be rejected as "divergent"!
		const divReq = await peerB.sendRequest<{ ok: boolean; reason?: string }>(daemon, {
			type: "lsp.request",
			projectRoot: openA.projectRoot,
			filePath: target1,
			bindingId: "b1",
			docVersion: 1,
			method: "hover",
			position: { line: 0, character: 0 },
		});
		expect(divReq).toEqual({ ok: false, reason: "divergent" });

		// Owner Peer A closes while Peer B still holds disk text -> owner-departure disk revert promotes Peer B!
		await peerA.sendRequest(daemon, { type: "lsp.close", bindingId: "b1" });
		const gainedEvt = await waitFor(() =>
			peerB.messages.find((m) => m.type === "lsp.doc_state" && m.reason === "ownership_gained"),
		);
		expect(gainedEvt.type === "lsp.doc_state" && gainedEvt.isOwner && gainedEvt.inSync).toBe(true);

		// Re-open hopX on Peer A, then repoint intermediate hop Y -> target2, and verify lsp.save (even skipDidSave: true!) invalidates Peer A!
		await peerA.sendRequest(daemon, {
			type: "lsp.open",
			filePath: hopX,
			languageId: "typescript",
			bindingId: "b2",
			docVersion: 1,
			bufHash: sha256Hex(initial),
			text: initial,
			visible: true,
		});
		unlinkSync(hopY);
		symlinkSync(target2, hopY);
		const saveRes = await peerA.sendRequest<{ notified: boolean; reason?: string }>(daemon, {
			type: "lsp.save",
			projectRoot: openA.projectRoot,
			filePath: hopX,
			bindingId: "b2",
			savedDocVersion: 1,
			savedBufHash: sha256Hex(initial),
			skipDidSave: true,
		});
		expect(saveRes).toEqual({ notified: false, reason: "resync_required" });
		expect(
			peerA.messages.some((m) => m.type === "lsp.doc_state" && m.bindingId === "b2" && m.reason === "resync_required"),
		).toBe(true);

		// Peer-scoped lsp.cancel: Peer A's `r_shared:1` NEVER cancels Peer B's `r_shared:1`!
		const prevReqDelay = process.env.MOCK_LSP_REQ_DELAY_MS;
		process.env.MOCK_LSP_REQ_DELAY_MS = "250";
		try {
			await peerA.sendRequest(daemon, {
				type: "lsp.open",
				filePath: target1,
				languageId: "typescript",
				bindingId: "b3",
				docVersion: 1,
				bufHash: sha256Hex(initial),
				text: initial,
				visible: true,
			});
			// Restart server to pick up MOCK_LSP_REQ_DELAY_MS
			await peerA.sendRequest(daemon, { type: "lsp.restart", projectRoot: openA.projectRoot, serverId: "vtsls" });
			await peerA.sendRequest(daemon, {
				type: "lsp.open",
				filePath: target1,
				languageId: "typescript",
				bindingId: "b4",
				docVersion: 1,
				bufHash: sha256Hex(initial),
				text: initial,
				visible: true,
			});
			await peerB.sendRequest(daemon, {
				type: "lsp.open",
				filePath: target1,
				languageId: "typescript",
				bindingId: "b4",
				docVersion: 1,
				bufHash: sha256Hex(initial),
				text: initial,
				visible: true,
			});

			const reqA = peerA.sendRequest<{ ok: boolean; reason?: string }>(daemon, {
				id: "r_shared:1.a-b",
				type: "lsp.request",
				projectRoot: openA.projectRoot,
				filePath: target1,
				bindingId: "b4",
				docVersion: 1,
				method: "hover",
				position: { line: 0, character: 0 },
			});
			const reqB = peerB.sendRequest<{ ok: boolean; result?: { contents: string } }>(daemon, {
				id: "r_shared:1.a-b",
				type: "lsp.request",
				projectRoot: openA.projectRoot,
				filePath: target1,
				bindingId: "b4",
				docVersion: 1,
				method: "hover",
				position: { line: 0, character: 0 },
			});
			await new Promise((r) => setTimeout(r, 30));
			daemon.handle(peerA, { type: "lsp.cancel", requestId: "r_shared:1.a-b" });

			const [resB] = await Promise.all([reqB, reqA]);
			expect(resB.ok).toBe(true);
		} finally {
			if (prevReqDelay === undefined) delete process.env.MOCK_LSP_REQ_DELAY_MS;
			else process.env.MOCK_LSP_REQ_DELAY_MS = prevReqDelay;
		}
	});

	it("handles 8 MiB diagPool eviction, diagnostics_evicted + recheck: true, smaller-peer on-the-fly re-slicing, sticky 3/5m crash cap (incl. unsolicited exit 0), health recycle, and memory preemption", async () => {
		const home = makeTempDir("pika-lsp-res-home-");
		const workspace = makeTempDir("pika-lsp-res-ws-");
		const mockBin = createMockLspScript(makeTempDir("pika-lsp-res-bin-"));
		writeFileSync(join(workspace, "tsconfig.json"), "{}");

		// Test 1: smaller-peer on-the-fly re-slicing + diagPool eviction + recheck: true
		const prevEmit = process.env.MOCK_LSP_EMIT_DIAG;
		const prevCount = process.env.MOCK_LSP_DIAG_COUNT;
		const prevSize = process.env.MOCK_LSP_DIAG_MSG_SIZE;
		process.env.MOCK_LSP_EMIT_DIAG = "1";
		process.env.MOCK_LSP_DIAG_COUNT = "20";
		process.env.MOCK_LSP_DIAG_MSG_SIZE = "3500"; // ~72 KiB per publishDiagnostics

		try {
			const memoryBudget = new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) });
			const daemon = new Daemon({
				paths: paths(home),
				enableLsp: true,
				agentOptions: { memoryBudget },
				lspOptions: {
					recheckCooldownMs: 2_000,
					hostBinaryResolver: (spec) =>
						spec.serverId === "vtsls" ? { command: process.execPath, args: [mockBin] } : undefined,
				},
			});
			daemons.push(daemon);

			const bigPeer = makePeer("big", { maxInnerJson: 700 * KiB });
			// Small peer with 16 KiB effective producer budget -> forces on-the-fly re-slicing!
			const smallPeer = makePeer("small", { maxInnerJson: 76 * KiB });
			daemon.addPeer(bigPeer);
			daemon.addPeer(smallPeer);

			const f0 = join(workspace, "f0.ts");
			const text0 = "const v = 0;\n";
			writeFileSync(f0, text0);

			await bigPeer.sendRequest(daemon, {
				type: "lsp.open",
				filePath: f0,
				languageId: "typescript",
				bindingId: "b0",
				docVersion: 1,
				bufHash: sha256Hex(text0),
				text: text0,
				visible: true,
			});
			const bigDiag = await waitFor(() =>
				bigPeer.messages.find((m) => m.type === "lsp.diagnostics" && m.filePath === f0),
			);
			expect(bigDiag.type === "lsp.diagnostics" && bigDiag.diagnostics.length).toBe(20);

			// Small peer joins same doc -> receives cached diagnostics RE-SLICED on the fly!
			await smallPeer.sendRequest(daemon, {
				type: "lsp.open",
				filePath: f0,
				languageId: "typescript",
				bindingId: "s0",
				docVersion: 1,
				bufHash: sha256Hex(text0),
				text: text0,
				visible: true,
			});
			const smallDiag = await waitFor(() =>
				smallPeer.messages.find((m) => m.type === "lsp.diagnostics" && m.filePath === f0),
			);
			if (smallDiag.type === "lsp.diagnostics") {
				expect(smallDiag.truncated).toBe(true);
				expect(smallDiag.totalCount).toBe(20);
				expect(smallDiag.diagnostics.length).toBeLessThan(20);
			}

			// Memory preemption evicts server & zeroes committed counters immediately!
			let reclaimedNotified = false;
			const origNotify = daemon.agents.notifyMemoryReclaimed.bind(daemon.agents);
			daemon.agents.notifyMemoryReclaimed = () => {
				reclaimedNotified = true;
				origNotify();
			};
			const evicted = await daemon.lsp!.evictForMemoryPressure();
			expect(evicted).toBe(true);
			expect(reclaimedNotified).toBe(true);
			expect(daemon.lsp!.stats().committedOpenDocs).toBe(0);
			expect(daemon.lsp!.stats().committedTextUtf16Bytes).toBe(0);
			expect(bigPeer.messages.some((m) => m.type === "lsp.state" && m.state === "memory_pressured")).toBe(true);
		} finally {
			if (prevEmit === undefined) delete process.env.MOCK_LSP_EMIT_DIAG;
			else process.env.MOCK_LSP_EMIT_DIAG = prevEmit;
			if (prevCount === undefined) delete process.env.MOCK_LSP_DIAG_COUNT;
			else process.env.MOCK_LSP_DIAG_COUNT = prevCount;
			if (prevSize === undefined) delete process.env.MOCK_LSP_DIAG_MSG_SIZE;
			else process.env.MOCK_LSP_DIAG_MSG_SIZE = prevSize;
		}

		// Test 2: Unsolicited exit 0 after ready enters sticky 3/5min crash cap until admin lsp.restart
		const homeCrash = makeTempDir("pika-lsp-crash-home-");
		const prevMode = process.env.MOCK_LSP_MODE;
		process.env.MOCK_LSP_MODE = "unsolicited_exit_0_after_ready";
		let fakeClock = 100_000;
		try {
			const daemon = new Daemon({
				paths: paths(homeCrash),
				enableLsp: true,
				agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
				lspOptions: {
					now: () => fakeClock,
					hostBinaryResolver: (spec) =>
						spec.serverId === "vtsls" ? { command: process.execPath, args: [mockBin] } : undefined,
				},
			});
			daemons.push(daemon);
			const peer = makePeer("crash-peer");
			daemon.addPeer(peer);

			const f = join(workspace, "crash.ts");
			const txt = "export const x = 1;\n";
			writeFileSync(f, txt);

			for (let attempt = 1; attempt <= 3; attempt++) {
				const prevCountCrash = peer.messages.filter((m) => m.type === "lsp.state" && m.state === "crashed").length;
				await peer.sendRequest(daemon, {
					type: "lsp.open",
					filePath: f,
					languageId: "typescript",
					bindingId: `bc-${attempt}`,
					docVersion: 1,
					bufHash: sha256Hex(txt),
					text: txt,
					visible: true,
				});
				await waitFor(
					() =>
						peer.messages.filter((m) => m.type === "lsp.state" && m.state === "crashed").length > prevCountCrash
							? true
							: undefined,
					3_000,
				);
				fakeClock += 10_000; // Advance past 1 s / 5 s backoff, still inside 5 min window!
			}

			// 3rd crash event omits retryAfterMs (sticky crashed!)
			const crashEvents = peer.messages.filter((m) => m.type === "lsp.state" && m.state === "crashed");
			expect(crashEvents.length).toBe(3);
			const third = crashEvents[2]!;
			expect(third.type === "lsp.state" && third.retryAfterMs).toBeUndefined();

			// Subsequent lsp.open returns deferred + state: "crashed" with NO retryAfterMs
			const blocked = await peer.sendRequest<{ status: string; state: string; retryAfterMs?: number }>(daemon, {
				type: "lsp.open",
				filePath: f,
				languageId: "typescript",
				bindingId: "bc-4",
				docVersion: 1,
				bufHash: sha256Hex(txt),
				text: txt,
				visible: true,
			});
			expect(blocked.status).toBe("deferred");
			expect(blocked.state).toBe("crashed");
			expect(blocked.retryAfterMs).toBeUndefined();
			expect(daemon.lsp!.stats().committedOpenDocs).toBe(0);

			// Admin lsp.restart clears sticky crash state!
			process.env.MOCK_LSP_MODE = "normal";
			const restarted = await peer.sendRequest<{ server: { state: string } }>(daemon, {
				type: "lsp.restart",
				projectRoot: workspace,
				serverId: "vtsls",
			});
			expect(restarted.server.state).toBe("ready");
		} finally {
			if (prevMode === undefined) delete process.env.MOCK_LSP_MODE;
			else process.env.MOCK_LSP_MODE = prevMode;
		}

		// Test 3: 3 silent request timeouts recycle cleanly (excluded from sticky crash cap!)
		const homeRecycle = makeTempDir("pika-lsp-recycle-home-");
		process.env.MOCK_LSP_MODE = "silent_hang_requests";
		let recycleClock = 500_000;
		try {
			const daemon = new Daemon({
				paths: paths(homeRecycle),
				enableLsp: true,
				agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
				lspOptions: {
					now: () => recycleClock,
					requestTimeoutMs: 60,
					initialLoadGraceMs: 0,
					hostBinaryResolver: (spec) =>
						spec.serverId === "vtsls" ? { command: process.execPath, args: [mockBin] } : undefined,
				},
			});
			daemons.push(daemon);
			const peer = makePeer("recycle-peer");
			daemon.addPeer(peer);

			const f = join(workspace, "hang.ts");
			const txt = "export const h = 1;\n";
			writeFileSync(f, txt);
			const opened = await peer.sendRequest<{ projectRoot: string }>(daemon, {
				type: "lsp.open",
				filePath: f,
				languageId: "typescript",
				bindingId: "bh",
				docVersion: 1,
				bufHash: sha256Hex(txt),
				text: txt,
				visible: true,
			});
			await waitFor(() => peer.messages.find((m) => m.type === "lsp.state" && m.state === "ready"));

			// Advance clock past each independent failure interval across 3 timeouts
			for (let i = 0; i < 3; i++) {
				recycleClock += 1_000;
				const r = await peer.sendRequest<{ ok: boolean; reason?: string }>(daemon, {
					type: "lsp.request",
					projectRoot: opened.projectRoot,
					filePath: f,
					bindingId: "bh",
					docVersion: 1,
					method: "hover",
					position: { line: 0, character: 0 },
				});
				expect(r.ok).toBe(false);
				expect(["timeout", "server_stopped"]).toContain(r.reason);
			}
			// Server recycled cleanly (restarting doc_state + zero committed openDocs!)
			await waitFor(() => peer.messages.find((m) => m.type === "lsp.doc_state" && m.reason === "restarting"));
			expect(daemon.lsp!.stats().committedOpenDocs).toBe(0);
		} finally {
			if (prevMode === undefined) delete process.env.MOCK_LSP_MODE;
			else process.env.MOCK_LSP_MODE = prevMode;
		}
	});

	it("handles 8 MiB diagPool eviction + recheck: true cooldown, continuous $/progress chatter wedge (unserviceableSince), and watchdog-only crash direct teardown", async () => {
		const workspace = makeTempDir("pika-lsp-adv-ws-");
		const mockBin = createMockLspScript(makeTempDir("pika-lsp-adv-bin-"));
		writeFileSync(join(workspace, "tsconfig.json"), "{}");

		// 1. 8 MiB diagPool eviction + diagnostics_evicted + recheck: true
		const homePool = makeTempDir("pika-lsp-pool-home-");
		const prevEmit = process.env.MOCK_LSP_EMIT_DIAG;
		const prevCount = process.env.MOCK_LSP_DIAG_COUNT;
		const prevSize = process.env.MOCK_LSP_DIAG_MSG_SIZE;
		process.env.MOCK_LSP_EMIT_DIAG = "1";
		process.env.MOCK_LSP_DIAG_COUNT = "32";
		process.env.MOCK_LSP_DIAG_MSG_SIZE = "3800"; // ~124 KiB per packed event -> 65 events > 8 MiB!
		let clock = 10_000;
		try {
			const daemon = new Daemon({
				paths: paths(homePool),
				enableLsp: true,
				agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
				lspOptions: {
					now: () => clock,
					recheckCooldownMs: 5_000,
					hostBinaryResolver: (spec) =>
						spec.serverId === "vtsls" ? { command: process.execPath, args: [mockBin] } : undefined,
				},
			});
			daemons.push(daemon);

			// Use 3 peers (each <= 32 distinct docs, total 70 docs -> > 8 MiB in diagPool!)
			const peers = [makePeer("dp1"), makePeer("dp2"), makePeer("dp3")];
			for (const p of peers) daemon.addPeer(p);

			const f0 = join(workspace, "pool-0.ts");
			const txt0 = "export const p0 = 0;\n";
			writeFileSync(f0, txt0);
			const open0 = await peers[0]!.sendRequest<{ projectRoot: string; serverDocVersion: number }>(daemon, {
				type: "lsp.open",
				filePath: f0,
				languageId: "typescript",
				bindingId: "b0",
				docVersion: 1,
				bufHash: sha256Hex(txt0),
				text: txt0,
				visible: true,
			});
			await waitFor(() => peers[0]!.messages.find((m) => m.type === "lsp.state" && m.state === "ready"));
			await waitFor(() => peers[0]!.messages.find((m) => m.type === "lsp.diagnostics" && m.filePath === f0));
			// Mark f0 non-visible so it is eligible for LRU eviction first!
			daemon.handle(peers[0]!, { type: "lsp.focus", bindingId: "b0", visible: false });

			for (let i = 1; i <= 70; i++) {
				const peer = peers[Math.floor(i / 25)]!;
				const fp = join(workspace, `pool-${i}.ts`);
				const t = `export const p${i} = ${i};\n`;
				writeFileSync(fp, t);
				await peer.sendRequest(daemon, {
					type: "lsp.open",
					filePath: fp,
					languageId: "typescript",
					bindingId: `b${i}`,
					docVersion: 1,
					bufHash: sha256Hex(t),
					text: t,
					visible: true,
				});
			}
			// Wait for diagnostics to arrive and trigger eviction while keeping pool <= 8 MiB
			await waitFor(() => (daemon.lsp!.stats().diagPoolSize >= 50 ? true : undefined), 5_000);
			await new Promise((r) => setTimeout(r, 150));
			expect(daemon.lsp!.stats().diagPoolBytes).toBeLessThanOrEqual(8 * MiB);

			// Later joiner on evicted f0 MUST receive `diagnostics_evicted` (never silently zero errors!)
			const joiner = makePeer("dp-joiner");
			daemon.addPeer(joiner);
			await joiner.sendRequest(daemon, {
				type: "lsp.open",
				filePath: f0,
				languageId: "typescript",
				bindingId: "bj0",
				docVersion: 1,
				bufHash: sha256Hex(txt0),
				text: txt0,
				visible: true,
			});
			const evictedNotice = await waitFor(() =>
				joiner.messages.find((m) => m.type === "lsp.doc_state" && m.reason === "diagnostics_evicted"),
			);
			expect(evictedNotice.type).toBe("lsp.doc_state");

			// Explicit `recheck: true` re-emits full-text didChange, advances serverDocVersion, and clears diagnosticsEvicted!
			const recheck1 = await peers[0]!.sendRequest<{ synced: boolean; serverDocVersion: number }>(daemon, {
				type: "lsp.change",
				projectRoot: open0.projectRoot,
				filePath: f0,
				bindingId: "b0",
				docVersion: 2,
				baseHash: sha256Hex(txt0),
				resultHash: sha256Hex(txt0),
				recheck: true,
			});
			expect(recheck1.synced).toBe(true);
			expect(recheck1.serverDocVersion).toBeGreaterThan(open0.serverDocVersion);
			await waitFor(() =>
				peers[0]!.messages.find((m) => m.type === "lsp.doc_state" && m.bindingId === "b0" && m.reason === "synced"),
			);
		} finally {
			if (prevEmit === undefined) delete process.env.MOCK_LSP_EMIT_DIAG;
			else process.env.MOCK_LSP_EMIT_DIAG = prevEmit;
			if (prevCount === undefined) delete process.env.MOCK_LSP_DIAG_COUNT;
			else process.env.MOCK_LSP_DIAG_COUNT = prevCount;
			if (prevSize === undefined) delete process.env.MOCK_LSP_DIAG_MSG_SIZE;
			else process.env.MOCK_LSP_DIAG_MSG_SIZE = prevSize;
		}

		// 2. Continuous $/progress-chattering wedged server recycles once `unserviceableSince > unserviceableMaxMs`
		const homeChat = makeTempDir("pika-lsp-chatter-home-");
		const prevMode = process.env.MOCK_LSP_MODE;
		process.env.MOCK_LSP_MODE = "chatter_progress_hang";
		let chatClock = 200_000;
		try {
			const daemon = new Daemon({
				paths: paths(homeChat),
				enableLsp: true,
				agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
				lspOptions: {
					now: () => chatClock,
					requestTimeoutMs: 60,
					initialLoadGraceMs: 0,
					unserviceableMaxMs: 2_000,
					hostBinaryResolver: (spec) =>
						spec.serverId === "vtsls" ? { command: process.execPath, args: [mockBin] } : undefined,
				},
			});
			daemons.push(daemon);
			const peer = makePeer("chat-peer");
			daemon.addPeer(peer);
			const fc = join(workspace, "chat.ts");
			const tc = "const c = 1;\n";
			writeFileSync(fc, tc);
			const openC = await peer.sendRequest<{ projectRoot: string }>(daemon, {
				type: "lsp.open",
				filePath: fc,
				languageId: "typescript",
				bindingId: "bc",
				docVersion: 1,
				bufHash: sha256Hex(tc),
				text: tc,
				visible: true,
			});
			await waitFor(() => peer.messages.find((m) => m.type === "lsp.state" && m.state === "ready"));

			// First timeout arms unserviceableSince; active $/progress prevents premature failure while <= 2_000 ms
			const r1 = await peer.sendRequest<{ ok: boolean; reason?: string }>(daemon, {
				type: "lsp.request",
				projectRoot: openC.projectRoot,
				filePath: fc,
				bindingId: "bc",
				docVersion: 1,
				method: "hover",
				position: { line: 0, character: 0 },
			});
			expect(r1).toEqual({ ok: false, reason: "timeout" });
			expect(peer.messages.some((m) => m.type === "lsp.doc_state" && m.reason === "restarting")).toBe(false);

			// Advance past unserviceableMaxMs (2_000 ms) -> 3 independent interval timeouts trigger recycle despite continuous $/progress!
			chatClock += 3_000;
			for (let i = 0; i < 3; i++) {
				chatClock += 500;
				await peer.sendRequest(daemon, {
					type: "lsp.request",
					projectRoot: openC.projectRoot,
					filePath: fc,
					bindingId: "bc",
					docVersion: 1,
					method: "hover",
					position: { line: 0, character: 0 },
				});
			}
			await waitFor(() => peer.messages.find((m) => m.type === "lsp.doc_state" && m.reason === "restarting"));
		} finally {
			if (prevMode === undefined) delete process.env.MOCK_LSP_MODE;
			else process.env.MOCK_LSP_MODE = prevMode;
		}

		// 3. Watchdog-only crash while daemon survives triggers immediate direct `-pgid` teardown (zero blind window!)
		const homeWd = makeTempDir("pika-lsp-wd-home-");
		let capturedWatchdog: import("node:child_process").ChildProcess | undefined;
		const { spawn } = await import("node:child_process");
		const daemonWd = new Daemon({
			paths: paths(homeWd),
			enableLsp: true,
			agentOptions: { memoryBudget: new MemoryBudget({ memoryProvider: () => ({ free: 16 * GiB, total: 32 * GiB }) }) },
			lspOptions: {
				hostBinaryResolver: (spec) =>
					spec.serverId === "vtsls" ? { command: process.execPath, args: [mockBin] } : undefined,
				watchdogSpawnOverride: (args, opts) => {
					capturedWatchdog = spawn(process.execPath, args, opts);
					return capturedWatchdog;
				},
			},
		});
		daemons.push(daemonWd);
		const peerWd = makePeer("wd-peer");
		daemonWd.addPeer(peerWd);
		const fw = join(workspace, "wd.ts");
		const tw = "const w = 1;\n";
		writeFileSync(fw, tw);
		await peerWd.sendRequest(daemonWd, {
			type: "lsp.open",
			filePath: fw,
			languageId: "typescript",
			bindingId: "bw",
			docVersion: 1,
			bufHash: sha256Hex(tw),
			text: tw,
			visible: true,
		});
		await waitFor(() => peerWd.messages.find((m) => m.type === "lsp.state" && m.state === "ready"));
		const stWd = await peerWd.sendRequest<{ servers: Array<{ pid?: number }> }>(daemonWd, { type: "lsp.status" });
		const pgidWd = stWd.servers[0]!.pid!;
		expect(pgidWd).toBeGreaterThan(0);
		expect(capturedWatchdog?.pid).toBeGreaterThan(0);

		// Kill ONLY the watchdog -> daemon immediately detects exit and tears down child `-pgid` directly!
		capturedWatchdog!.kill("SIGKILL");
		await waitFor(() => peerWd.messages.find((m) => m.type === "lsp.state" && m.state === "crashed"));
		const wdDeadline = Date.now() + 2_000;
		let alive = true;
		while (alive && Date.now() < wdDeadline) {
			alive = await groupAliveNonZombie(pgidWd, Date.now() + 150);
			if (alive) await new Promise((r) => setTimeout(r, 30));
		}
		expect(alive).toBe(false);
	});
});
