import { describe, expect, it } from "vitest";
import {
	AGENT_EXEC_FLOORS, AGENT_KINDS, answerHandshake, ATTENTION_ITEM_KINDS, ATTENTION_ITEM_PRIORITIES,
	ATTENTION_ITEM_SOURCES, ATTENTION_ITEM_STATES, attentionClosedEntrySchema, attentionItemSchema,
	attentionListResponseSchema, attentionResolveRequestSchema, CAPABILITIES, CLOUD_AGENT_CAPABILITY,
	DEFAULT_CONVERSATION_TOOLS, displayFingerprint, encodeLine, ERROR_CODES,
	finishClientHandshake, finishNodeHandshake, fromBase64Url, GC_KINDS, GC_LIMITS, GC_REASONS, GC_RUN_STATUSES, GC_STATES, generateIdentity, isAgentAttachResult, isAgentChatroomSummary,
	isAgentContextUsage, isAgentControllerInfo, isAgentExecFloor, isAgentInfo, isAgentKind,
	isAgentModelOption, isAgentModelProviderCatalog, isAgentModelsResult, isAgentOrchestrationCommand,
	isAgentPrewarmResult, isAgentProcessControlResult, isAgentProcessInfo, isAgentRecentStep, isAgentSlashCommand, isAgentSpawnProfile, isAgentStopTaskResult, isAgentTelemetrySnapshot,
	isAgentToolHotspot, isAgentToolStatEntry, isAgentTurnTelemetry, isAttentionClosedEntry, isAttentionItem,
	isAttentionItemKind, isAttentionItemPriority, isAttentionItemSource, isAttentionItemState,
	isAttentionListResponse, isAttentionResolveRequest, isBrowserInspectBox, isBrowserInspectResult,
	isCheckout, isCloneUrl, isConversationTools, isGcKind, isGcReason, isGcRunStatus, isGcState, isImagesGenerateResult, isImagesListModelsResult, isImagesReadResult, isMagpieQuotaCard, isMagpieQuotaGroup, isMagpieQuotaReport,
	isMagpieQuotaResult, isMagpieQuotaWindow, isNodeCloudControlMode, isOrchestrationStateSnapshot, isOversizedSessionEntryStub,
	isProjectId, isServiceTier, isStopTaskTarget, isUnixMs, isWorktree, DOCUMENTS_CAPABILITY, FS_READ_BYTES_CAPABILITY, isMessageId, LATEX_CAPABILITY, LATEX_FOLDER_CAPABILITY, LATEX_LIMITS, LIMITS, LineDecoder, LineTooLong, LSP_LIMITS, MAGPIE_IMAGES_CAPABILITY, matchFingerprint, MESSAGE_ID_CAPABILITY, NODE_CLOUD_CONTROL_MODES, NODE_GC_CAPABILITY, REVIEW_ABSENT_HASH, REVIEW_FOLDER_CAPABILITY, WEB_PAGE_READ_CAPABILITY,
	FILE_HISTORY_CAPABILITY, formatGitLogCursor, parseGitLogCursor, GIT_LOG_DEFAULT_LIMIT, GIT_LOG_MAX_LIMIT, GIT_LOG_MAX_OFFSET,
	isGitCommit, isGitLogCursor, isGitLogResult, isDraftListResult, isDraftSnapshotResult, isDraftReadResult,
	maxInnerJsonForFrame, ORCHESTRATION_CARD_STATUSES, ORCHESTRATION_COMMAND_ACTIONS, ORCHESTRATION_HERDER_STOP_SCOPES,
	PROCESS_CONTROL_ACTIONS, PROCESS_CONTROL_CAPABILITY, PROCESS_CONTROL_DEFAULT_TAIL_BYTES, PROCESS_CONTROL_MAX_TAIL_BYTES,
	ORCHESTRATION_WORKER_KINDS, ORCHESTRATION_WORKER_STATUSES, ORCHESTRATION_WORKTREE_STATUSES,
	producerJsonBudgetForFrame, PROTOCOL_VERSION, PROTOCOL_VERSIONS, parseChannelBody, parseClientMessage,
	parseClientToServer, parseLspMethodResult, parseLspReply, parseNodeMessage, parseNodeToServer, parseSocketHello,
	parseServerToClient, parseServerToNode, SERVICE_TIERS, SETUP_ROLE, startHandshake, STOP_TASK_KINDS, toBase64Url, utf8Length,
	verifySdpSingleFingerprint,
	type AgentChatroomSummary, type AgentCommand, type AgentInfo, type AgentInitialPrompt, type AgentKind,
	type AgentOrchestrationCommand, type AgentOrchestrationStateEvent, type AgentPrewarmStatus,
	type AgentSlashCommand, type AgentSpawnProfile, type AgentStopTaskResult, type AgentTelemetrySnapshot, type AgentToolHotspot,
	type AgentToolStatEntry, type AgentTurnTelemetry, type AttentionClosedEntry, type AttentionItem,
	type AttentionListResponse, type AttentionResolveRequest, type AttentionUpdated, type BotItemsUpdated, type ClientKey, type ConversationTools,
	type GcCandidate, type GcCandidateGit, type GcCandidateOwner, type GcKind, type GcReason, type GcRunStatus, type GcState, type GcSummary,
	type NodeEvent, type NodeGcRunItemResult, type NodeGcRunResult, type NodeGcScanResult, type OrchestrationControlCommand, type OrchestrationStateSnapshot, type Parsed,
	type Request, type Results, type ServiceTier, type StopTaskTarget,
} from "../src/index.ts";

const b64 = (length: number, fill = 7) => toBase64Url(new Uint8Array(length).fill(fill));
const SPKI = b64(91);
const now = 1_700_000_000_000;
const CID = "0123456789abcdef0123456789abcdef";
const roundTrip = <T,>(value: T): unknown => JSON.parse(JSON.stringify(value));

const welcomeLimits = {
	maxRecordBytes: LIMITS.maxRecordBytes,
	maxSnapshotBytes: LIMITS.maxSnapshotBytes,
	maxReadBytes: LIMITS.maxReadBytes,
	maxUploadBytes: LIMITS.maxUploadBytes,
	maxUploadChunkBytes: LIMITS.maxUploadChunkBytes,
};

const makeWelcome = (overrides: Record<string, unknown> = {}) => ({
	type: "welcome", node: "n1", name: "mac", host: "mac.local", home: "/Users/u",
	version: "0.2.0", buildNumber: 2, activeRuns: 0, protocolVersion: 1, role: "admin",
	capabilities: [...CAPABILITIES], limits: welcomeLimits, ...overrides,
});

const makeTerminal = (overrides: Record<string, unknown> = {}) => ({
	terminalId: "t1", title: "", cwd: "/", cols: 1, rows: 1, pid: 1, createdAt: 1, argv: ["sh"], ...overrides,
});

const makeAgent = (overrides: Partial<AgentInfo> = {}): AgentInfo => ({
	agentId: "a1", sessionId: "sess-1", rootSessionId: "sess-1", cwd: "/work/repo", runState: "idle",
	archived: false, pinned: false, generation: 1, leafId: "e1", pendingRequests: [], ...overrides,
});

const withGetter = (base: Record<string, unknown>, key: string) => {
	const obj = { ...base };
	Object.defineProperty(obj, key, { get: () => { throw new Error("accessor ran"); }, enumerable: true });
	return obj;
};

const expectPred = (fn: (v: unknown) => boolean, valid: readonly unknown[], invalid: readonly unknown[]) => {
	for (const v of valid) { const ok = fn(v); expect(ok, ok ? undefined : `valid: ${JSON.stringify(v)}`).toBe(true); }
	for (const v of invalid) { const ok = fn(v); expect(ok, !ok ? undefined : `invalid: ${JSON.stringify(v)}`).toBe(false); }
};

const expectParsed = <T>(parse: (v: unknown) => Parsed<T>, valid: readonly unknown[], invalid: readonly unknown[]) => {
	for (const v of valid) { const r = parse(v); expect(r.ok, r.ok ? undefined : `valid: ${JSON.stringify(v)}`).toBe(true); }
	for (const v of invalid) { const r = parse(v); expect(r.ok, !r.ok ? undefined : `invalid: ${JSON.stringify(v)}`).toBe(false); }
};

describe("routing frames", () => {
	it("parses unified /api/node/ws node and server frames, dropping unknown fields on strict frames", () => {
		const hello = parseNodeToServer({ type: "hello", host: "node01", version: "0.1.0", protocolVersions: [1], publicKey: SPKI, extra: 1 });
		expect(hello).toEqual({ ok: true, message: { type: "hello", host: "node01", version: "0.1.0", protocolVersions: [1], publicKey: SPKI } });
		expectParsed(parseNodeToServer, [
			{ type: "pending_deletes_ack", sessionIds: ["s1", "s2"] },
			{ type: "agent.sync", agents: [{ agentId: "a1" }], pruneMissing: true },
			{ type: "agent.upsert", agentId: "a1", currentSessionId: "s1", kind: "agent" },
			{ type: "agent.upsert", agent: { agentId: "a1" } },
			{ type: "agent.remove", agentId: "a1" },
			{ type: "session.upsert", sessions: [{ sessionId: "s1", cwd: "/w" }] },
			{ type: "session.remove", sessionId: "s1" },
			{ type: "session.remove", sessionIds: ["s1", "s2"] },
			{ type: "send", fromSessionId: "s1", toSessionId: "s2", text: "hi" },
			{ type: "ack", sessionId: "s1", messageId: "m1" },
			{ type: "state", sessionId: "s1", state: "busy" },
			{ type: "board_update", sessionId: "s1", cards: [{ id: "c1", title: "Ship Wave 2", status: "doing" }] },
			{ type: "room.join", room: "ops", sessionId: "s1" },
			{ type: "room.leave", room: "ops", sessionId: "s1" },
		], [
			{ type: "agent.upsert" },
			{ type: "session.upsert" },
			{ type: "session.remove" },
			{ type: "ack", sessionId: "s1" },
		]);
		expectParsed(parseServerToNode, [
			{ type: "open", channel: "c1", client: { session: "abcdef012345" } },
			{ type: "frame", channel: "c1", body: { t: "rec" } },
			{ type: "close", channel: "c1", code: "client_gone" },
			{ type: "pending_deletes", sessionIds: ["s1"] },
			{ type: "settings_sync", scope: "magpie", revision: 3 },
			{ type: "agent.sync.ok", assignments: [{ agentId: "a1", workspaceId: "ws_1" }], rooms: [] },
			{ type: "agent.upsert.ok", agentId: "a1", workspaceId: null, rooms: [] },
			{ type: "agent.remove.ok", removed: true },
			{ type: "session.upsert.ok", count: 1, total: 1 },
			{ type: "session.remove.ok", count: 1 },
			{ type: "deliver", messageId: "m1", toSessionId: "s1", text: "ping", extraMeta: 1 },
			{ type: "message", messageId: "m1", toSessionId: "s1", text: "ping" },
			{ type: "sent", clientId: "c1", id: "m1", status: "delivered" },
			{ type: "send_ack", clientId: "c1", id: "m1", status: "queued" },
			{ type: "board_update", sessionId: "s1", data: [], ts: now },
			{ type: "room", room: "ops", action: "joined" },
			{ type: "status", status: "ok" },
			{ type: "workspace.sync", assignments: [{ agentId: "a1", workspaceId: "ws_1" }] },
			{ type: "error", code: "catalog_limit_exceeded", message: "too many" },
		], [
			{ type: "settings_sync", scope: "magpie", revision: -1 },
			{ type: "bot_sync", botId: "bot_1", revision: 2 },
			{ type: "bot_webhook", delivery: { id: "d1" } },
		]);
		expectParsed(parseServerToClient, [
			{ type: "nodes", items: [] },
			{ type: "nodes", items: [{ id: "n1", name: "node01", online: true }] },
			{ type: "refused", ref: "r1", code: "node_offline" },
			{ type: "refused", ref: "r2", code: "unknown_node" },
			{ type: "refused", ref: "r3", code: "nodes_disabled" },
			{ type: "close", channel: "c1", code: "node_offline" },
			{ type: "close", channel: "c2", code: "nodes_disabled" },
			{ type: "cloud_conv_status", conversationId: "cc_0123456789abcdefABCDEF", status: "running" },
			{ type: "cloud_conv_status", conversationId: "cc_0123456789abcdefABCDEF", status: "idle", archiveState: "ok", updatedAt: now },
		], [
			{ type: "refused", code: "unknown_node" },
			{ type: "close", code: "nodes_disabled" },
			{ type: "cloud_conv_status", status: "running" },
			{ type: "cloud_conv_status", conversationId: "cc_1", status: "" },
			{ type: "cloud_conv_status", conversationId: "../bad", status: "idle" },
			{ type: "cloud_conv_status", conversationId: "cc_1", status: "idle", updatedAt: -1 },
		]);
		expect(parseServerToClient({
			type: "cloud_conv_status",
			conversationId: "cc_0123456789abcdefABCDEF",
			status: "paused",
			archiveState: "desynced",
			updatedAt: now,
			futureField: "ignored",
		})).toEqual({
			ok: true,
			message: {
				type: "cloud_conv_status",
				conversationId: "cc_0123456789abcdefABCDEF",
				status: "paused",
				archiveState: "desynced",
				updatedAt: now,
			},
		});
		expect(parseServerToClient({ type: "nodes", items: [], extraMeta: 42 })).toEqual({ ok: true, message: { type: "nodes", items: [] } });
		expect(parseServerToClient({ type: "close", channel: "c1", code: 1001 })).toMatchObject({ ok: false, reason: "invalid", type: "close" });
		expect(parseClientToServer({ type: "open", ref: "r1", node: "n1" }).ok).toBe(true);
	});

	it.each([
		[parseServerToNode, { type: "later", channel: "c1" }, { ok: false, reason: "unknown", type: "later" }],
		[parseServerToNode, { type: "frame", channel: "c1", body: "text" }, { ok: false, reason: "invalid" }],
		[parseServerToNode, { type: "frame", channel: "bad id!", body: {} }, { ok: false, reason: "invalid" }],
		[parseServerToNode, "nope", { ok: false, reason: "unknown" }],
		[parseClientToServer, { type: "refused", ref: "r", code: "x" }, { reason: "unknown" }],
	] as const)("tells unknown types from invalid known ones (%#)", (parse, input, expected) => {
		expect(parse(input)).toMatchObject(expected);
	});

	it("never invokes accessors", () => {
		expect(parseNodeToServer(withGetter({ type: "pong" }, "type"))).toEqual({ ok: false, reason: "unknown" });
	});
});

describe("channel bodies", () => {
	it("checks key, ephemeral, and signature sizes", () => {
		expectParsed(parseChannelBody, [
			{ t: "hs1", v: 1, clientKey: SPKI, eph: b64(65), label: "Firefox on mbp" },
			{ t: "hs2", v: 1, nodeKey: SPKI, eph: b64(65), sig: b64(64) },
			{ t: "rec", n: 0, ct: b64(17) },
		], [
			{ t: "hs1", v: 1, clientKey: SPKI, eph: b64(64) },
			{ t: "hs3", sig: b64(63) },
			{ t: "hs1", v: 1, clientKey: SPKI, eph: b64(65), label: "a\nb" },
			{ t: "rec", n: -1, ct: b64(17) },
			{ t: "rec", n: 2 ** 32, ct: b64(17) },
			{ t: "rec", n: 0, ct: "a+b/" },
		]);
	});
});

describe("inner messages", () => {
	it("parses client requests, notices, and rejects bad params reporting request id", () => {
		expect(parseClientMessage({ type: "term.create", id: "1", cols: 0, rows: 24 }))
			.toEqual({ ok: false, reason: "invalid", type: "term.create", id: "1" });
		expectParsed(parseClientMessage, [
			{ type: "term.create", id: "1", cols: 80, rows: 24, argv: ["pi"], env: { FOO: "bar" } },
			{ type: "term.input", terminalId: "t1", data: "ls\r" },
			{ type: "review.list", id: "1", path: "/a" },
			{ type: "review.list", id: "1" },
			{ type: "review.set", id: "1", path: "/a", change: { kind: "discard", proposalId: "p" } },
			{ type: "review.set", id: "2", path: "/a", change: { kind: "mode", mode: "review" } },
			{ type: "review.set", id: "3", path: "/a", change: { kind: "prepare", agentId: "test" } },
			{ type: "review.set", id: "5", path: "/a", change: { kind: "preparePictures", proposalId: "p", baseHash: "a".repeat(64), copyHash: "b".repeat(64), ownerHash: "c".repeat(64), textHash: "d".repeat(64), data: b64(10) } },
			{ type: "review.set", id: "4", path: "/a", change: { kind: "accept", proposalId: "p", baseHash: "a".repeat(64), copyHash: "c".repeat(64), savedHash: "d".repeat(64), data: b64(10) } },
			{ type: "fs.write", id: "2", path: "/a", encoding: "utf8", data: "x", expected: { absent: true } },
			{ type: "fs.write", id: "2", path: "/a", encoding: "utf8", data: "x", expected: { mtimeMs: 1, size: 1 } },
			{ type: "fs.uploadChunk", id: "3", upload: "u1", offset: 0, data: b64(10) },
			{ type: "fs.gitShow", id: "5", path: "/a", ref: "HEAD" },
			{ type: "fs.gitShow", id: "5", path: "/a", ref: "index" },
			{ type: "fs.list", id: "6", root: "/a" },
			{ type: "term.cwd", id: "7", terminalId: "t1" },
			{ type: "fs.list", id: "6", root: "/a", limit: LIMITS.maxListEntries },
			{ type: "git.status", id: "8", root: "/a" },
		], [
			{ type: "review.list", id: "1", path: "relative/path" },
			{ type: "review.set", id: "1", path: "/a", change: { kind: "reject", proposalId: "p", data: "" } },
			{ type: "review.set", id: "1", path: "/a", change: { kind: "mode", mode: "redirect" } },
			{ type: "fs.read", id: "1", path: "relative/path" },
			{ type: "fs.read", id: "1", path: "/a\0b" },
			{ type: "fs.write", id: "2", path: "/a", encoding: "utf8", data: "x", expected: {} },
			{ type: "fs.write", id: "2", path: "/a", encoding: "base64", data: "not base64!", expected: { absent: true } },
			{ type: "fs.write", id: "2", path: "/a", encoding: "utf8", data: "x".repeat(LIMITS.maxReadBytes + 1), expected: { absent: true } },
			{ type: "fs.uploadStart", id: "4", name: "../x", size: 1 },
			{ type: "fs.gitShow", id: "5", path: "/a", ref: "main" },
			{ type: "term.cwd", id: "7" },
			{ type: "fs.list", id: "6", root: "/a", limit: LIMITS.maxListEntries + 1 },
			{ type: "fs.list", id: "6", root: "a" },
			{ type: "git.status", id: "8", root: "a" },
			{ type: "git.status", id: "8" },
			{ type: "term.input", terminalId: "t1", data: "é".repeat(LIMITS.maxInputBytes / 2 + 1) },
			{ type: "term.create", id: "1", cols: 80, rows: 24, env: { "BAD-NAME": "x" } },
		]);
	});

	it("parses the rail's requests and notices: checkouts, worktrees, names", () => {
		const settings = { worktreeBase: "origin/main", setupScript: "npm ci\nnpm run build" };
		const upd = (o: Record<string, unknown> = {}) => ({ type: "checkout.update", id: "1", checkoutId: CID, ...o });
		expect(parseClientMessage(upd({ settings }))).toMatchObject({ ok: true, message: { settings } });
		expectParsed(parseClientMessage, [
			{ type: "checkouts.list", id: "1" }, { type: "checkout.add", id: "1", path: "/a" },
			{ type: "checkout.hide", id: "1", checkoutId: CID }, { type: "checkout.unhide", id: "1", checkoutId: CID },
			upd(), upd({ name: "Mine" }), upd({ name: null }), upd({ settings: {} }),
			{ type: "worktree.create", id: "1", checkoutId: CID, name: "feat/x" },
			{ type: "worktree.create", id: "1", checkoutId: CID, name: "feat/x", base: "main", cols: 120, rows: 40 },
			{ type: "worktree.remove", id: "1", checkoutId: CID, path: "/a" },
			{ type: "worktree.remove", id: "1", checkoutId: CID, path: "/a", deleteBranch: true, force: false },
			{ type: "term.rename", id: "1", terminalId: "t1", label: "Reviewer" },
			{ type: "term.rename", id: "1", terminalId: "t1", label: null },
		], [
			{ type: "checkout.add", id: "1", path: "a" },
			{ type: "checkout.hide", id: "1", checkoutId: CID.toUpperCase() },
			{ type: "checkout.hide", id: "1", checkoutId: CID.slice(1) },
			...[
				{ name: " " }, { name: "x".repeat(121) }, { settings: { worktreeLocation: "/w" } },
				{ settings: { setupScript: " \n " } }, { settings: { setupScript: "a\u001bb" } },
				{ settings: { setupScript: "x".repeat(4_097) } },
				// Settings are stored as given, so an unknown field is refused rather than dropped.
				{ settings: { other: 1 } },
			].map(upd),
			{ type: "worktree.create", id: "1", checkoutId: CID, name: "a\nb" },
			{ type: "worktree.create", id: "1", checkoutId: CID, name: "x", cols: 0 },
			{ type: "worktree.remove", id: "1", checkoutId: CID, path: "/a", force: "yes" },
			{ type: "term.rename", id: "1", terminalId: "t1", label: "a\u001bb" },
		]);
		for (const type of ["projects.list", "projects.add", "git.worktreeAdd", "git.worktreeRemove"]) {
			expect(parseClientMessage({ type, id: "1", path: "/a" })).toMatchObject({ ok: false, reason: "unknown" });
		}
		for (const type of ["pane.seen", "pane.unread"]) {
			expect(parseClientMessage({ type, terminalId: "t1" })).toMatchObject({ ok: false, reason: "unknown" });
		}
		expect(parseNodeMessage({ type: "projects.changed" })).toMatchObject({ ok: false, reason: "unknown" });
		expect(parseNodeMessage({ type: "pane.unread", terminalId: "t1", unread: true })).toMatchObject({ ok: false, reason: "unknown" });
		expect(parseNodeMessage({ type: "term.created", terminal: makeTerminal({ label: "Mine" }) })).toMatchObject({ ok: true, message: { terminal: { label: "Mine" } } });
		expectParsed(parseNodeMessage, [
			{ type: "term.renamed", terminalId: "t1", label: "Reviewer" },
			{ type: "term.renamed", terminalId: "t1", label: null },
		], [
			{ type: "term.created", terminal: makeTerminal({ label: "" }) },
		]);
	});

	it("answers unknown requests by id", () => {
		expect(parseClientMessage({ type: "term.teleport", id: "9" })).toEqual({ ok: false, reason: "unknown", type: "term.teleport", id: "9" });
	});

	it("parses node messages; a reply has exactly one of result and error", () => {
		expectParsed(parseNodeMessage, [
			{ type: "reply", id: "1", result: {} },
			{ type: "reply", id: "1", error: { code: "conflict", message: "changed", current: { size: 1, mtimeMs: 2 } } },
			{ type: "term.output", terminalId: "t1", seq: 1, data: "hi" },
			{ type: "term.exit", terminalId: "t1", code: null, signal: "SIGHUP" },
		], [
			{ type: "reply", id: "1" },
			{ type: "reply", id: "1", result: {}, error: { code: "io", message: "" } },
			{ type: "term.output", terminalId: "t1", seq: 0, data: "hi" },
			{ type: "pane.unread", terminalId: "t1" },
			{ type: "pane.unread", terminalId: "t1", unread: true },
			{ type: "pane.status", terminalId: "t1", status: null },
			{ type: "pane.open", terminalId: "t1", path: "/a" },
			{ type: "pane.diff", terminalId: "t1", path: "/a", staged: false },
		]);
	});
});

describe("local daemon socket hello", () => {
	it("accepts role: client and rejects removed role: bridge hellos", () => {
		expectParsed(parseSocketHello, [
			{ type: "hello", role: "client", version: "0.3.0", protocolVersion: 1 },
		], [
			{ type: "hello", role: "bridge", paneId: "t1", pid: 42, version: "0.3.0", protocolVersion: 1 },
			{ type: "hello", role: "bridge", version: "0.3.0", protocolVersion: 1 },
			{ type: "hello", role: "client", version: "", protocolVersion: 1 },
			{ type: "hello", role: "client", version: "0.3.0", protocolVersion: 0 },
			{ type: "status", status: { state: "idle", activities: [], activityCount: 0, updatedAt: now } },
		]);
	});
});

describe("helpers", () => {
	it("round-trips base64url and rejects non-canonical input", () => {
		for (let length = 0; length < 70; length++) {
			const bytes = new Uint8Array(length).map((_, i) => (i * 37 + length) & 0xff);
			const text = toBase64Url(bytes);
			expect(text).toBe(Buffer.from(bytes).toString("base64url"));
			expect(fromBase64Url(text)).toEqual(bytes);
		}
		for (const bad of ["AB", "A", "AA==", "a+b/"]) expect(fromBase64Url(bad)).toBeUndefined();
	});

	it("counts UTF-8 bytes", () => {
		for (const text of ["", "abc", "é", "日本", "😀", "a\ud800b"]) expect(utf8Length(text)).toBe(Buffer.byteLength(text, "utf8"));
	});

	it("matches fingerprints by long prefixes only", () => {
		const a = "ab".repeat(32), b = "ab".repeat(10) + "cd".repeat(22);
		expect(displayFingerprint(a)).toBe("abab abab abab abab abab abab abab abab");
		expect(matchFingerprint("ABAB abab abab abab abab", [a, b])).toEqual([a, b]);
		expect(matchFingerprint("ab".repeat(11), [a, b])).toEqual([a]);
		expect(matchFingerprint("ab".repeat(9), [a, b])).toEqual([]);
		expect(matchFingerprint("zz".repeat(12), [a])).toEqual([]);
	});

	it("splits NDJSON and bounds line length in O(N) time", () => {
		const decoder = new LineDecoder(16);
		expect(decoder.push('{"a":1}\n{"b"')).toEqual(['{"a":1}']);
		expect(decoder.push(':2}\n\n')).toEqual(['{"b":2}']);
		expect(() => decoder.push("x".repeat(17))).toThrow(LineTooLong);
		expect(encodeLine({ text: "a\nb" })).toBe('{"text":"a\\nb"}\n');

		// Split surrogate pair across chunk boundary: "\ud83d\ude00" is 4 UTF-8 bytes
		const tightOk = new LineDecoder(4);
		expect(tightOk.push("\ud83d")).toEqual([]);
		expect(tightOk.push("\ude00\n")).toEqual(["\ud83d\ude00"]);
		const tightBad = new LineDecoder(3);
		expect(tightBad.push("\ud83d")).toEqual([]);
		expect(() => tightBad.push("\ude00\n")).toThrow(LineTooLong);

		// LineTooLong carries validLines, remainder, and hasNewline for clean stream recovery
		const recover = new LineDecoder(16);
		let caught: LineTooLong | undefined;
		try { recover.push(`{"ok":1}\n${"z".repeat(20)}\n{"ok":2}\n`); }
		catch (err) { caught = err as LineTooLong; }
		expect(caught).toBeInstanceOf(LineTooLong);
		expect(caught?.validLines).toEqual(['{"ok":1}']);
		expect(caught?.hasNewline).toBe(true);
		expect(caught?.remainder).toBe('{"ok":2}\n');

		// 10 MiB streamed in 64 KiB chunks completes well under 1 s (O(N), not O(N^2))
		const chunk64k = "a".repeat(64 * 1024);
		const fast = new LineDecoder(32 * 1024 * 1024);
		const t0 = performance.now();
		for (let i = 0; i < 160; i++) expect(fast.push(chunk64k)).toEqual([]);
		const completed = fast.push("\n");
		expect(completed).toHaveLength(1);
		expect(completed[0]!.length).toBe(10 * 1024 * 1024);
		expect(performance.now() - t0).toBeLessThan(1_000);

		// 33 MiB in 64 KiB chunks hits LineTooLong well under 1 s
		const overflow = new LineDecoder(32 * 1024 * 1024);
		const t1 = performance.now();
		let threw = false;
		try { for (let i = 0; i < 530; i++) overflow.push(chunk64k); }
		catch (err) { threw = err instanceof LineTooLong; }
		expect(threw).toBe(true);
		expect(performance.now() - t1).toBeLessThan(1_000);
	});
});

describe("checkouts", () => {
	const main = { path: "/w/repo", branch: "main", head: "a".repeat(40), isMain: true, prunable: false, locked: false, detached: false };
	const linked = { path: "/w/repo-fix", head: "b".repeat(64), isMain: false, prunable: true, locked: true, detached: true };
	const git = {
		id: CID, kind: "git", path: "/w/repo", commonDir: "/w/repo/.git", repository: "https://github.com/me/repo", project: "repo",
		name: "Repo", named: true, source: "configured", settings: { worktreeBase: "origin/main" }, worktrees: [main, linked],
	};
	const folder = { id: "f".repeat(32), kind: "folder", path: "/w/notes", project: "notes", name: "notes", source: "discovered", settings: {}, worktrees: [] };
	const changed = (checkouts: unknown[]) => parseNodeMessage({ type: "checkouts.changed", checkouts, truncated: false });

	it("parses a checkouts snapshot with git and folder checkouts", () => {
		expect(changed([git, folder])).toEqual({ ok: true, message: { type: "checkouts.changed", checkouts: [git, folder], truncated: false } });
		// N-1 (0.11.0) nodes may still send legacy `worktreeLocation` in `checkouts.changed`; tolerate unknown fields cleanly.
		expect(changed([{ ...git, settings: { worktreeLocation: "/legacy/trees", worktreeBase: "origin/main" } }]).ok).toBe(true);
		expect(changed([])).toMatchObject({ ok: true });
		expect(parseNodeMessage({ type: "checkouts.changed", checkouts: [] }).ok).toBe(false);
		expect(changed([{ ...git, truncated: true }]).ok).toBe(true);
		expect(changed([{ ...git, source: "terminal" }]).ok).toBe(true);
	});

	it("refuses malformed checkouts", () => {
		for (const bad of [
			[{ ...git, id: "xyz" }],
			[{ ...git, commonDir: undefined }],
			[{ ...folder, commonDir: "/w/notes/.git" }],
			[{ ...folder, repository: "https://github.com/me/notes" }],
			[{ ...folder, worktrees: [main] }],
			[{ ...git, repository: "git@github.com:me/repo.git" }],
			[{ ...git, project: "" }],
			[{ ...git, source: "found" }],
			[{ ...git, named: false }],
			[{ ...git, settings: { worktreeBase: "a\nb" } }],
			[{ ...git, worktrees: [{ ...main, head: "abc" }] }],
			[{ ...git, worktrees: [{ ...main, isMain: undefined }] }],
			[{ ...git, worktrees: Array.from({ length: LIMITS.maxWorktrees + 1 }, () => linked) }],
			Array.from({ length: LIMITS.maxCheckouts + 1 }, () => folder),
		]) {
			expect(changed(bad).ok).toBe(false);
		}
	});

	it("places terminals in a checkout's worktree", () => {
		const terminal = makeTerminal({ cwd: "/w/repo-fix/src", checkoutId: CID, worktreePath: "/w/repo-fix" });
		expect(parseNodeMessage({ type: "term.created", terminal })).toMatchObject({ ok: true, message: { terminal: { checkoutId: CID, worktreePath: "/w/repo-fix" } } });
		expectParsed(parseNodeMessage, [
			{ type: "term.placed", terminalId: "t1", checkoutId: CID, worktreePath: "/w/repo" },
			{ type: "term.placed", terminalId: "t1", checkoutId: null, worktreePath: null },
		], [
			{ type: "term.created", terminal: { ...terminal, worktreePath: "rel" } },
			{ type: "term.placed", terminalId: "t1", checkoutId: CID },
		]);
	});

	it("validates checkout results with isCheckout and isWorktree", () => {
		expectPred(isCheckout, [git, folder], [{ ...folder, kind: "dir" }]);
		expectPred(isWorktree, [main], [{ ...main, path: "w" }]);
	});

	it("lists v2 capabilities, error codes, and RFC-004/005/006 limits", () => {
		expect(PROTOCOL_VERSION).toBe(1);
		expect(PROTOCOL_VERSIONS).toEqual([1]);
		expect(LIMITS).toMatchObject({
			maxRecordBytes: 1024 * 1024, maxListBytes: 512 * 1024, maxHostWorkers: 32, maxAgents: 32, maxCatalogAgents: 512,
			maxEntryReadBytes: 512 * 1024, oversizedEntryThreshold: 256 * 1024, maxBrowserFrameBytes: 256 * 1024, maxDiagnosticsLogBytes: 64 * 1024,
		});
		// Worst-case base64url encrypted WS frame for a max-sized `fs.list` reply stays comfortably below the 1 MiB server cap (`NODE_MAX_FRAME_BYTES`).
		const maxListEnvelopeBytes = Math.ceil((LIMITS.maxListBytes + 256 + 16) * 4 / 3) + 256;
		expect(maxListEnvelopeBytes).toBeLessThan(1_048_576);
		expect(CAPABILITIES).toEqual([
			"terminal", "files", "agent", "browser", "desktop", "rtc", "lsp", "search", "magpie-quota", "safe-write",
			"dismiss-interruption", "file-review", "fs-read-bytes", "review-folder", "web-page-read", "pair-v2", "documents", "message-id", "sandbox", "cloud_agent_v1", "node-gc", "process-control", "file-history",
		]);
		expect(isUnixMs(now)).toBe(true);
		expect(isUnixMs(-1)).toBe(false);
		expect(isUnixMs("2026-01-01T00:00:00Z")).toBe(false);
		for (const code of [
			"busy", "forbidden", "origin_unavailable", "busy_queued", "magpie_unconfigured", "quota_unavailable",
			"upgrade_activation_pending", "controller_active_takeover_required", "cloud_control_disabled",
			"stale_controller", "model_unavailable",
		]) expect(ERROR_CODES).toContain(code);
	});

	it("supports outer WS v2 client-initiated ping, server pong, and required welcome transportVersion 2", () => {
		const wsLimits = { heartbeatSeconds: 20, maxFrameBytes: 2_097_152, maxChannels: 64 };
		expect(parseClientToServer({ type: "ping" })).toEqual({ ok: true, message: { type: "ping" } });
		expect(parseNodeToServer({ type: "ping" })).toEqual({ ok: true, message: { type: "ping" } });
		expect(parseServerToClient({ type: "pong" })).toEqual({ ok: true, message: { type: "pong" } });
		expect(parseServerToNode({ type: "pong" })).toEqual({ ok: true, message: { type: "pong" } });
		expect(parseServerToClient({ type: "welcome", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 2 }))
			.toEqual({ ok: true, message: { type: "welcome", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 2 } });
		expectParsed(parseServerToClient, [
			{ type: "welcome", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 2 },
		], [
			{ type: "ping" },
			{ type: "ping", at: now },
			{ type: "welcome", serverVersion: "0.2.0", limits: wsLimits },
			{ type: "welcome", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 1 },
			{ type: "welcome", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 3 },
		]);
		expectParsed(parseServerToNode, [
			{ type: "welcome", node: "n1", nodeName: "mac", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 2 },
		], [
			{ type: "ping" },
			{ type: "ping", at: now },
			{ type: "welcome", node: "n1", nodeName: "mac", serverVersion: "0.2.0", limits: wsLimits },
			{ type: "welcome", node: "n1", nodeName: "mac", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 1 },
			{ type: "welcome", node: "n1", nodeName: "mac", serverVersion: "0.2.0", limits: wsLimits, transportVersion: 0 },
		]);
	});

	it("validates clients.* admin messages and ClientKey roles", () => {
		const fp = "ab".repeat(32);
		const key: ClientKey = { fingerprint: fp, publicKey: SPKI, label: "Desktop", addedAt: now, role: "admin" };
		expect(key.role).toBe("admin");
		expectParsed(parseClientMessage, [
			{ type: "clients.list", id: "c1" },
			{ type: "clients.allow", id: "c2", fingerprint: fp, role: "admin", label: "MacBook" },
			{ type: "clients.allow", id: "c2", fingerprint: fp, role: "member" },
			{ type: "clients.allow", id: "c2", fingerprint: fp },
			{ type: "clients.remove", id: "c3", fingerprint: fp },
		], [
			{ type: "clients.allow", id: "c2", fingerprint: "short" },
			{ type: "clients.allow", id: "c2", fingerprint: fp.toUpperCase() },
			{ type: "clients.allow", id: "c2", fingerprint: fp, role: "owner" },
			{ type: "clients.allow", id: "c2", fingerprint: fp, label: "a\nb" },
			{ type: "clients.remove", id: "c3", fingerprint: "bad" },
		]);
		expectParsed(parseNodeMessage, [makeWelcome({ role: "admin" }), makeWelcome({ role: "member" })], [
			makeWelcome({ role: "superuser" }),
			makeWelcome({ role: undefined }),
			makeWelcome({ buildNumber: undefined }),
			makeWelcome({ activeRuns: undefined }),
		]);
	});

	it("validates RFC-004 agent.* client requests, oversized stubs, and daemon events", () => {
		expect(parseClientMessage({ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "/w/repo" }, provider: "anthropic" }))
			.toEqual({ ok: false, reason: "invalid", type: "agent.spawn", id: "2" });

		const providerModels = [
			["magpie", "~claude-opus-latest"],
			["openrouter", "~anthropic/claude-opus-latest"],
			["magpie", "claude-opus-5@us"],
			["google-vertex", "claude-sonnet-4@20250514"],
			["cloudflare-workers-ai", "@cf/cloudflare/clef"],
			["cloudflare-ai-gateway", "workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast"],
			["custom", "model+fast"],
			["custom", "m".repeat(256)],
		] as const;

		const badIdents = ["-evil", "--model", "../escape", "bad space", "a;rm", "a\0b", "", "m".repeat(257)];
		const validCommands = [
			{ type: "prompt", message: "hello", streamingBehavior: "steer", images: [{ type: "image", data: "YWJj", mimeType: "image/png" }] },
			{ type: "steer", message: "wait" },
			{ type: "follow_up", message: "next" },
			{ type: "abort" },
			{ type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" },
			...providerModels.map(([provider, modelId]) => ({ type: "set_model", provider, modelId })),
			{ type: "set_thinking_level", level: "high" },
			{ type: "set_thinking_level", level: "max" },
			{ type: "compact" },
			{ type: "compact", customInstructions: "Keep API decisions" },
			{ type: "new_session" },
			{ type: "new_session", parentSession: "sess-1" },
			{ type: "fork", entryId: "entry-4" },
			{ type: "navigate_tree", targetId: "entry-2", summarize: true, customInstructions: "summary", replaceInstructions: false, label: "branch-a" },
		];
		const invalidCommands = [
			{ type: "bash", command: "rm -rf /" }, { type: "switch_session", sessionPath: "/etc/passwd" }, { type: "export_html" },
			{ type: "prompt", message: "" }, { type: "set_model", provider: "-evil", modelId: "m1" }, { type: "set_model", provider: "~magpie", modelId: "m1" },
			...["-evil", "../escape", "foo..bar", "bad space", "a\0b", "m".repeat(257)].map(modelId => ({ type: "set_model", provider: "magpie", modelId })),
			{ type: "set_thinking_level", level: "extreme" }, { type: "fork", entryId: "../escape" }, { type: "navigate_tree" },
		];

		expectParsed(parseClientMessage, [
			{ type: "agent.list", id: "1" },
			{ type: "agent.list", id: "1", includeArchived: true },
			{ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "/w/repo" }, name: "Reviewer", provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" },
			...providerModels.map(([provider, model]) => ({ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "/w/repo" }, provider, model })),
			{ type: "agent.attach", id: "3", agentId: "a1" },
			{ type: "agent.attach", id: "3", agentId: "a1", afterEntryId: "entry-1", limit: 200 },
			{ type: "agent.entries", id: "3b", agentId: "a1", beforeEntryId: "entry-9", limit: 100 },
			{ type: "agent.entry_read", id: "3c", agentId: "a1", entryId: "entry-9", offset: 0, length: 524_288 },
			{ type: "agent.detach", id: "4", agentId: "a1" },
			...validCommands.map(command => ({ type: "agent.command", id: "5", agentId: "a1", command })),
			...[{ confirmed: true }, { value: "opt" }, { cancelled: true }, { choice: "apply" }, { choice: "approve" },
				{ choice: "reject", note: "needs tests" }, { selected: ["1", "3"], note: "skip #2" },
				{ answers: [{ questionId: "storage", selected: ["sqlite"] }, { questionId: "notes", otherText: "use WAL" }], note: "looks good" }]
				.map(response => ({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response })),
			{ type: "agent.archive", id: "7a", agentId: "a1", archived: true },
			{ type: "agent.archive", id: "7a", agentId: "a1", archived: false, pinned: true },
			{ type: "agent.resume", id: "7b", sessionId: "sess-123" },
			{ type: "agent.delete", id: "7c", sessionId: "sess-123" },
			{ type: "agent.stop", id: "7d", agentId: "a1" },
			{ type: "agent.stop", id: "7d", agentId: "a1", signal: "SIGKILL" },
		], [
			{ type: "agent.list", id: "1", includeArchived: "yes" },
			...badIdents.flatMap(bad => [
				{ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "/w/repo" }, model: bad },
				{ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "/w/repo" }, provider: bad, model: "m" },
				{ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "/w/repo" }, thinking: bad },
			]),
			{ type: "agent.spawn", id: "2", cwd: "/w/repo" },
			{ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "/w/repo" }, model: "foo..bar" },
			{ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "relative/dir" } },
			{ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "/w/repo" }, name: "   " },
			{ type: "agent.spawn", id: "2", profile: { kind: "coding", cwd: "/w/repo" }, name: "a\nb" },
			{ type: "agent.attach", id: "3", agentId: "a1", afterEntryId: "../bad" },
			{ type: "agent.attach", id: "3", agentId: "a1", limit: 0 },
			{ type: "agent.attach", id: "3", agentId: "a1", limit: LIMITS.maxAgentPageLimit + 1 },
			{ type: "agent.entries", id: "3b", agentId: "a1", limit: 100 },
			{ type: "agent.entries", id: "3b", agentId: "a1", beforeEntryId: "entry-9", limit: 0 },
			{ type: "agent.entry_read", id: "3c", agentId: "a1", entryId: "entry-9", offset: -1, length: 100 },
			{ type: "agent.entry_read", id: "3c", agentId: "a1", entryId: "entry-9", offset: 0, length: 0 },
			{ type: "agent.entry_read", id: "3c", agentId: "a1", entryId: "entry-9", offset: 0, length: 524_289 },
			...invalidCommands.map(command => ({ type: "agent.command", id: "5", agentId: "a1", command })),
			...[{ confirmed: true, value: "x" }, { cancelled: false }, { choice: "maybe" }, { answers: "nope" }]
				.map(response => ({ type: "agent.respond", id: "6", agentId: "a1", requestId: "req-1", response })),
			{ type: "agent.archive", id: "7a", agentId: "a1" },
			{ type: "agent.resume", id: "7b", sessionId: "../sess" },
			{ type: "agent.delete", id: "7c", sessionId: "" },
			{ type: "agent.stop", id: "7d", agentId: "a1", signal: "SIGHUP" },
		]);

		expectPred(isOversizedSessionEntryStub, [
			{ id: "entry-big", type: "toolResult", parentId: "entry-prev", oversized: true, byteLength: 300_000, preview: "stdout..." },
			{ id: "entry-big", type: "toolResult", parentId: null, oversized: true, byteLength: 300_000, preview: "" },
		], [
			{ id: "entry-big", type: "toolResult", parentId: null, oversized: false, byteLength: 300_000, preview: "" },
		]);

		const baseAgent = makeAgent({
			cwd: "/w/repo", name: "Reviewer", runState: "waiting_approval", generation: 2, leafId: "entry-42", pid: 123,
			pendingRequests: [
				{ id: "req-1", method: "confirm", title: "Run?", message: "Allow?", createdAt: now },
				{ id: "req-2", method: "diff_review", title: "Review AGENTS.md", payload: { path: "AGENTS.md", before: "a", after: "b", tool: "edit", existed: true }, createdAt: now },
				{ id: "req-3", method: "findings_picker", title: "Simplify", payload: { findings: [{ id: "1", title: "Remove dead code", summary: "Unused parser", recommended: true }] }, createdAt: now },
				{ id: "req-4", method: "herder_review", title: "Goal", payload: { kind: "goal", markdown: "# Goal", allowNote: true }, createdAt: now },
				{
					id: "req-5", method: "ask_user", title: "Clarify storage",
					payload: {
						title: "Clarify storage",
						questions: [
							{
								id: "storage", header: "Storage", prompt: "Which backend?", kind: "single",
								options: [{ id: "sqlite", label: "SQLite", recommended: true, badge: "Zero deps" }, { id: "pg", label: "Postgres" }],
							},
						],
					},
					createdAt: now,
				},
			],
		});
		expect(isAgentInfo(baseAgent)).toBe(true);
		const runStates = ["idle", "running", "waiting_input", "waiting_approval", "interrupted", "hibernated", "queued"] as const;
		expectParsed(parseNodeMessage, [
			{ type: "agent.created", agent: baseAgent },
			...runStates.map(runState => ({ type: "agent.status", agent: { ...baseAgent, runState, pid: runState === "hibernated" ? undefined : 123, leafId: null, pendingRequests: [] } })),
			{ type: "agent.removed", agentId: "a1" },
			{ type: "agent.event", agentId: "a1", generation: 2, event: { type: "message_update", agentId: "a1", messageId: "msg-1", contentIndex: 0, kind: "text", delta: "hi" } },
			{ type: "agent.event", agentId: "a1", event: { type: "bash_execution_update", agentId: "a1", toolCallId: "tc-1", delta: "ok\n", stream: "stdout" } },
			{ type: "agent.event", agentId: "a1", event: { type: "host_exit", agentId: "a1", code: null, signal: "SIGKILL", lostRun: true } },
			{ type: "agent.event", agentId: "a1", event: { type: "processes_state", agentId: "a1", processes: [{ id: "p1", kind: "service", state: "running" }] } },
			{ type: "agent.event", agentId: "a1", event: { type: "future_agent_event", agentId: "a1", payload: { ok: true } } },
			{ type: "agent.event", agentId: "a1", event: { type: "extension_ui_request", agentId: "a1", request: { id: "req-9", method: "diff_review", title: "AGENTS.md", payload: { path: "AGENTS.md", before: "", after: "# hi" }, createdAt: now } } },
			{
				type: "agent.event", agentId: "a1",
				event: {
					type: "extension_ui_request", agentId: "a1",
					request: {
						id: "req-10", method: "ask_user", title: "Architecture",
						payload: { questions: [{ id: "q1", prompt: "Pick one", kind: "multi", options: [{ id: "a", label: "Option A" }] }] },
						createdAt: now,
					},
				},
			},
		], [
			{ type: "agent.status", agent: { ...baseAgent, runState: "exited" } },
			// Full message echo on message_update MUST be rejected (delta-only invariant).
			{ type: "agent.event", agentId: "a1", generation: 2, event: { type: "message_update", agentId: "a1", messageId: "msg-1", contentIndex: 0, kind: "text", delta: "hi", message: { role: "assistant" } } },
			// Mismatched event.agentId MUST be rejected.
			{ type: "agent.event", agentId: "a1", event: { type: "message_update", agentId: "a2", messageId: "msg-1", contentIndex: 0, kind: "text", delta: "hi" } },
			{ type: "agent.event", agentId: "a1", event: { type: "host_exit", agentId: "a1", code: 137, signal: null } },
			{ type: "agent.event", agentId: "a1", seq: 0, event: { type: "turn_end" } },
		]);
	});

	it("validates models.*, checkout.clone/create, and node.upgrade/diagnostics", () => {
		const goodUrls = ["https://github.com/org/repo.git", "ssh://git@github.com/org/repo.git", "git@github.com:org/repo.git"];
		const badUrls = [
			"https://user:pass@github.com/org/repo.git", "https://token@github.com/org/repo.git",
			"ssh://user:pass@github.com/org/repo.git", "user:pass@github.com:org/repo.git",
			"-u./evil", "--upload-pack=evil", "ext::sh -c id", "file:///etc/passwd",
			"file:/etc/passwd", "javascript:alert(1)", "http://example.com/repo.git", "git://github.com/org/repo.git",
		];
		expectPred(isCloneUrl, goodUrls, badUrls);

		expectParsed(parseClientMessage, [
			{ type: "models.status", id: "m1" },
			{ type: "models.login_start", id: "m2", providerId: "anthropic", authType: "oauth" },
			{ type: "models.login_respond", id: "m3", loginId: "l1", promptId: "p1", value: "sk-123" },
			{ type: "models.login_respond", id: "m3", loginId: "l1", promptId: "p1", cancelled: true },
			{ type: "models.login_cancel", id: "m4", loginId: "l1" },
			{ type: "models.logout", id: "m5", providerId: "openai" },
			{ type: "models.sync_magpie", id: "m6", apiKey: "secret-key", baseUrl: "https://magpie.example/v1" },
			{ type: "magpie.quota", id: "mq1" },
			{ type: "magpie.quota", id: "mq2", selectedModelId: "anthropic/claude-opus-4-6@500k", refreshCatalog: true },
			{ type: "magpie.quota", id: "mq3", selectedModelId: "~claude-opus-latest" },
			...goodUrls.map(url => ({ type: "checkout.clone", id: "cl1", url, targetPath: "/w/repo", branch: "main" })),
			{ type: "checkout.create", id: "cc1", targetPath: "/w/new-proj", name: "New Proj", initGit: true },
			{ type: "node.upgrade", id: "u1" },
			{ type: "node.upgrade", id: "u1", version: "0.2.1", force: false, drainTimeoutSec: 300 },
			{ type: "node.diagnostics", id: "d1" },
			{ type: "node.diagnostics", id: "d1", includeLogs: true },
		], [
			{ type: "models.login_start", id: "m2", providerId: "anthropic", authType: "cookie" },
			{ type: "models.login_respond", id: "m3", loginId: "l1", promptId: "p1" },
			{ type: "models.login_respond", id: "m3", loginId: "l1", promptId: "p1", value: "x", cancelled: true },
			{ type: "models.sync_magpie", id: "m6", apiKey: "   " },
			{ type: "models.sync_magpie", id: "m6", apiKey: "k", baseUrl: "file:///etc/passwd" },
			{ type: "magpie.quota", id: "mq-bad-1", selectedModelId: "../escape" },
			{ type: "magpie.quota", id: "mq-bad-2", refreshCatalog: "yes" },
			...badUrls.map(url => ({ type: "checkout.clone", id: "cl1", url, targetPath: "/w/repo" })),
			{ type: "checkout.clone", id: "cl1", url: "https://github.com/org/repo.git", targetPath: "/w/repo", branch: "-evil" },
			{ type: "checkout.clone", id: "cl1", url: "https://github.com/org/repo.git", targetPath: "rel/repo" },
			{ type: "checkout.create", id: "cc1", targetPath: "rel/new-proj" },
			{ type: "checkout.create", id: "cc1", targetPath: "/w/new-proj", name: "   " },
			{ type: "node.upgrade", id: "u1", version: "-evil" },
			{ type: "node.upgrade", id: "u1", drainTimeoutSec: -1 },
			{ type: "node.upgrade", id: "u1", drainTimeoutSec: 3_601 },
			{ type: "node.diagnostics", id: "d1", includeLogs: "all" },
		]);

		expectParsed(parseNodeMessage, [
			{ type: "models.login_event", loginId: "l1", event: { type: "auth_url", url: "https://auth.example/login", instructions: "Open" } },
			{ type: "models.login_event", loginId: "l1", event: { type: "device_code", userCode: "ABCD-1234", verificationUri: "https://auth.example/device" } },
			{ type: "models.login_event", loginId: "l1", event: { type: "complete", providerId: "anthropic", authType: "oauth" } },
			{ type: "models.login_event", loginId: "l1", event: { type: "cancelled", reason: "user" } },
			{ type: "models.login_prompt", loginId: "l1", promptId: "p1", prompt: { type: "secret", message: "API Key" }, timeoutMs: 60_000 },
			{ type: "models.login_prompt", loginId: "l1", promptId: "p2", prompt: { type: "select", message: "Choose account", options: [{ id: "o1", label: "Personal" }] } },
			{ type: "models.login_prompt_cancel", loginId: "l1", promptId: "p1", reason: "callback_received" },
		], [
			{ type: "models.login_event", loginId: "l1", event: { type: "auth_url", url: "javascript:alert(1)" } },
			{ type: "models.login_prompt", loginId: "l1", promptId: "p2", prompt: { type: "select", message: "Empty", options: [] } },
		]);
	});

	it("validates RFC-005 browser.*, rtc.*, DTLS single-fingerprint SDP, and term.input dedup", () => {
		expect(parseClientMessage({ type: "browser.inspect", id: "b4", agentId: "a1", x: 0, y: 0 }))
			.toEqual({ ok: true, message: { type: "browser.inspect", id: "b4", agentId: "a1", x: 0, y: 0 } });
		expect(parseClientMessage({ type: "browser.inspect", id: "b4", agentId: "a1", x: 0.42, y: 0.78, extra: "dropped" }))
			.toEqual({ ok: true, message: { type: "browser.inspect", id: "b4", agentId: "a1", x: 0.42, y: 0.78 } });

		expectPred(isBrowserInspectBox, [
			{ x: 0, y: 0, width: 1, height: 1 },
			{ x: 0.125, y: 0.25, width: 0.5, height: 0.1 },
		], [
			{ x: -0.1, y: 0, width: 0.2, height: 0.2 },
			{ x: 0, y: 0, width: 1.1, height: 0.2 },
			{ x: 0, y: Number.NaN, width: 0.2, height: 0.2 },
		]);

		expectPred(isBrowserInspectResult, [
			{ found: false },
			{ found: true },
			{
				found: true, selector: "button.save-btn", tagName: "button", id: "submit",
				classes: ["save-btn", "hover:bg-black/5", "w-[120px]"], text: "Save changes",
				ariaLabel: "Save profile", box: { x: 0.1, y: 0.2, width: 0.15, height: 0.05 },
			},
		], [
			{ found: "yes" }, { found: false, selector: "#submit" },
			{ found: true, selector: "x".repeat(257) }, { found: true, selector: "   " }, { found: true, selector: "div\nspan" },
			{ found: true, tagName: "BUTTON" }, { found: true, tagName: "a".repeat(65) }, { found: true, tagName: "bad tag" },
			{ found: true, id: "i".repeat(129) }, { found: true, id: "" },
			{ found: true, classes: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] }, { found: true, classes: ["has space"] }, { found: true, classes: [""] },
			{ found: true, text: "t".repeat(201) }, { found: true, text: "line1\nline2" },
			{ found: true, ariaLabel: "a".repeat(161) }, { found: true, ariaLabel: "bad\tlabel" },
			{ found: true, box: { x: 0.1, y: 0.2, width: -0.1, height: 0.2 } },
		]);

		const colonFp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0").toUpperCase()).join(":");
		const hexFp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join("");
		const sdp = `v=0\r\na=fingerprint:sha-256 ${colonFp}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ${colonFp}\r\n`;
		expect(verifySdpSingleFingerprint(sdp, colonFp)).toBe(true);
		expect(verifySdpSingleFingerprint(sdp, hexFp)).toBe(true);
		expect(verifySdpSingleFingerprint("v=0\r\nm=application 9\r\n", colonFp)).toBe(false);
		expect(verifySdpSingleFingerprint(`v=0\r\na=fingerprint:sha-1 ${colonFp}\r\n`, colonFp)).toBe(false);
		expect(verifySdpSingleFingerprint(`${sdp}a=fingerprint:sha-256 ${"FF:".repeat(31)}FF\r\n`, colonFp)).toBe(false);

		expectParsed(parseClientMessage, [
			{ type: "browser.attach", id: "b1", agentId: "a1", maxWidth: 1280, maxHeight: 800, quality: 75 },
			{ type: "browser.detach", id: "b2", agentId: "a1" },
			{ type: "browser.ack", agentId: "a1", frameSeq: 1 },
			{ type: "browser.control", id: "b3", agentId: "a1", mode: "interactive", pauseRun: true },
			{ type: "browser.inspect", id: "b4", agentId: "a1", x: 1, y: 1 },
			{ type: "browser.input", agentId: "a1", event: { kind: "mouse", action: "click", x: 100, y: 200, button: "left" } },
			{ type: "browser.input", agentId: "a1", event: { kind: "wheel", x: 10, y: 20, deltaX: 0, deltaY: -120 } },
			{ type: "browser.input", agentId: "a1", event: { kind: "key", action: "down", key: "Enter" } },
			{ type: "browser.input", agentId: "a1", event: { kind: "navigate", action: "goto", url: "https://example.com" } },
			{ type: "browser.input", agentId: "a1", event: { kind: "navigate", action: "reload" } },
			{
				type: "rtc.open", id: "r1",
				iceServers: [{ urls: ["stun:stun.cloudflare.com:3478", "turns:turn.cloudflare.com:5349?transport=tcp"], username: "u", credential: "c" }],
				targets: [{ kind: "terminal", id: "t1" }, { kind: "desktop" }], desktopMode: "view_only",
			},
			{ type: "rtc.offer", rtcId: "rtc1", sdp, dtlsSha256: colonFp },
			{ type: "rtc.answer", rtcId: "rtc1", sdp, dtlsSha256: hexFp },
			{ type: "rtc.ice", rtcId: "rtc1", candidate: "candidate:1 1 UDP 2122252543 192.168.1.2 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
			{ type: "rtc.close", id: "r2", rtcId: "rtc1", reason: "done" },
			{ type: "rtc.control", id: "r3", rtcId: "rtc1", mode: "interactive", pauseRun: true },
			{ type: "rtc.clipboard", id: "r4", rtcId: "rtc1", text: "pasted text" },
			{ type: "term.input", terminalId: "t1", data: "ls\r", writerEpoch: 1, inSeq: 42 },
		], [
			{ type: "browser.attach", id: "b1", agentId: "a1", quality: 101 },
			{ type: "browser.ack", agentId: "a1", frameSeq: 0 },
			{ type: "browser.control", id: "b3", agentId: "a1", mode: "admin" },
			{ type: "browser.inspect", agentId: "a1", x: 0.5, y: 0.5 },
			{ type: "browser.inspect", id: "b4", agentId: "bad id", x: 0.5, y: 0.5 },
			...([[-0.001, 0.5], [1.001, 0.5], [0.5, -1], [0.5, 1.5], [Number.NaN, 0.5], [Number.POSITIVE_INFINITY, 0.5],
				[0.5, Number.NEGATIVE_INFINITY], ["0.5", 0.5], [0.5, undefined]] as const)
				.map(([x, y]) => ({ type: "browser.inspect", id: "b4", agentId: "a1", x, ...(y !== undefined ? { y } : {}) })),
			{ type: "browser.input", agentId: "a1", event: { kind: "navigate", action: "goto" } },
			{ type: "browser.input", agentId: "a1", event: { kind: "mouse", action: "click", x: Number.NaN, y: 0 } },
			{ type: "rtc.open", id: "r1", targets: [] },
			{ type: "rtc.open", id: "r1", iceServers: [{ urls: "http://bad" }], targets: [{ kind: "desktop" }] },
			{ type: "rtc.offer", rtcId: "rtc1", sdp, dtlsSha256: "not-a-fp" },
			{ type: "rtc.clipboard", id: "r4", rtcId: "rtc1", text: "x".repeat(LIMITS.maxInputBytes + 1) },
			{ type: "term.input", terminalId: "t1", data: "ls\r", writerEpoch: 1 },
			{ type: "term.input", terminalId: "t1", data: "ls\r", inSeq: 1 },
			{ type: "term.input", terminalId: "t1", data: "ls\r", writerEpoch: -1, inSeq: 1 },
		]);

		const maxFrameB64 = Buffer.from(new Uint8Array(LIMITS.maxBrowserFrameBytes)).toString("base64");
		const overFrameB64 = Buffer.from(new Uint8Array(LIMITS.maxBrowserFrameBytes + 1)).toString("base64");
		expectParsed(parseNodeMessage, [
			{ type: "browser.frame", agentId: "a1", frameSeq: 1, mimeType: "image/jpeg", data: maxFrameB64, width: 1280, height: 800, timestamp: now, url: "https://example.com" },
			{ type: "browser.lease_state", agentId: "a1", mode: "interactive", active: true, holderFingerprint: "ab".repeat(32), holderLabel: "Desktop", expiresAt: now + 300_000 },
			{ type: "rtc.offer", rtcId: "rtc1", sdp, dtlsSha256: colonFp },
			{ type: "rtc.answer", rtcId: "rtc1", sdp, dtlsSha256: colonFp },
			{ type: "rtc.ice", rtcId: "rtc1", candidate: "", sdpMid: null, sdpMLineIndex: null },
			{ type: "rtc.close", rtcId: "rtc1", reason: "revoked" },
			{ type: "rtc.state", rtcId: "rtc1", state: "connected", transport: "p2p", desktopMode: "view_only", leaseActive: false, p2pBytes: 1024, turnBytes: 0 },
			{ type: "term.input_ack", terminalId: "t1", writerEpoch: 1, upToInSeq: 42 },
		], [
			{ type: "browser.frame", agentId: "a1", frameSeq: 2, mimeType: "image/jpeg", data: overFrameB64, width: 1280, height: 800, timestamp: now },
			{ type: "rtc.state", rtcId: "rtc1", state: "bogus" },
			{ type: "term.input_ack", terminalId: "t1", writerEpoch: 1, upToInSeq: -1 },
		]);
	});

	it("parses setup roles and restarts", () => {
		const terminal = makeTerminal({ cwd: "/w/repo-fix", argv: ["sh", "-c", "npm ci"], role: SETUP_ROLE });
		expect(SETUP_ROLE).toBe("setup");
		expect(parseNodeMessage({ type: "term.created", terminal })).toMatchObject({ ok: true, message: { terminal: { role: "setup" } } });
		expect(parseClientMessage({ type: "term.restart", id: "1", terminalId: "t1" })).toEqual({ ok: true, message: { type: "term.restart", id: "1", terminalId: "t1" } });
		expect(parseClientMessage({ type: "term.restart", id: "1" })).toMatchObject({ ok: false, reason: "invalid", id: "1" });
		// A client cannot give a terminal a role: `term.create` drops the field.
		expect(parseClientMessage({ type: "term.create", id: "1", cols: 80, rows: 24, role: "setup" })).toEqual({ ok: true, message: { type: "term.create", id: "1", cols: 80, rows: 24 } });
		expect(parseNodeMessage({ type: "term.removed", terminalId: "t1", replacedBy: "t2" })).toEqual({ ok: true, message: { type: "term.removed", terminalId: "t1", replacedBy: "t2" } });
		expectParsed(parseNodeMessage, [
			// A role a later daemon adds still parses; clients treat it as none.
			{ type: "term.created", terminal: { ...terminal, role: "later" } },
			{ type: "term.removed", terminalId: "t1" },
		], [
			{ type: "term.created", terminal: { ...terminal, role: "" } },
			{ type: "term.created", terminal: { ...terminal, role: 1 } },
			{ type: "term.removed", terminalId: "t1", replacedBy: "a b" },
		]);
	});

	it("takes an agent with and without the note of a restart, and with fields that a newer node adds", () => {
		const cut = makeAgent({ runState: "interrupted", interruptedByRestart: { at: 1, doing: "Running bash" } });
		for (const info of [cut, makeAgent({ runState: "interrupted" }), makeAgent({ interruptedByRestart: { at: 1 } }), makeAgent({ interruptedByRestart: { at: 1, restart: { id: "r1", agents: 7 } } }), { ...cut, addedLater: { at: 1 } }]) expect(isAgentInfo(info)).toBe(true);
		for (const note of [{ doing: "Running bash" }, { at: 1, doing: "two\nlines" }, { at: 1, restart: { id: "r1", agents: 0 } }]) expect(isAgentInfo({ ...cut, interruptedByRestart: note })).toBe(false);
	});

	it("takes an agent with and without the count of its turns and the one that failed", () => {
		for (const extra of [
			{},
			{ completedTurn: 2 },
			{ completedTurn: 2, failedTurn: { turn: 2 } },
			{ completedTurn: 3, failedTurn: { turn: 2, reason: "Why." } },
			{ completedTurn: 3, failedTurn: { turn: 2, reason: "Why.", kind: "quota" } },
			{ completedTurn: 3, failedTurn: { turn: 2, kind: "network" } },
		]) expect(isAgentInfo(makeAgent(extra))).toBe(true);
		for (const failedTurn of [
			{ turn: 0 },
			{ reason: "Why." },
			{ turn: 1, reason: "two\nlines" },
			{ turn: 1, kind: "x".repeat(25) },
			{ turn: 1, kind: "bad\nkind" },
		]) expect(isAgentInfo({ ...makeAgent(), failedTurn })).toBe(false);
	});

	it("validates AgentInfo subagents/face and telemetry recent/compactions/models", () => {
		const base = makeAgent();
		expectPred(isAgentInfo, [
			{ ...base, subagents: 0 },
			{ ...base, subagents: 3, face: 0 },
			{ ...base, face: 24 },
			{ ...base, telemetry: { recent: [], compactions: 0, models: [] } },
			{
				...base,
				telemetry: {
					recent: [
						{ kind: "edit", what: "AgentRail.tsx", at: now, live: true, n: 2, bad: true },
						{ kind: "run", at: now },
					],
					compactions: 2,
					models: ["claude-opus-5", "gpt-6"],
				},
			},
		], [
			{ ...base, subagents: -1 },
			{ ...base, subagents: 1.5 },
			{ ...base, face: -1 },
			{ ...base, face: 25 },
			{ ...base, face: 1.5 },
			{ ...base, telemetry: { compactions: -1 } },
			{ ...base, telemetry: { recent: [{ kind: "", at: now }] } },
			{ ...base, telemetry: { recent: [{ kind: "edit", at: -1 }] } },
			{ ...base, telemetry: { recent: [{ kind: "edit", at: now, n: 0 }] } },
			{ ...base, telemetry: { recent: Array.from({ length: 9 }, () => ({ kind: "read", at: now })) } },
			{ ...base, telemetry: { models: [""] } },
		]);
		expectPred(isAgentRecentStep, [
			{ kind: "reply", at: now },
			{ kind: "tool", what: "document_edit", at: now, n: 1 },
		], [
			{ kind: "x".repeat(25), at: now },
			{ kind: "read", what: "x".repeat(65), at: now },
			{ kind: "read", at: now, live: "yes" },
			{ kind: "read", at: now, bad: 1 },
		]);
		expect(MAGPIE_IMAGES_CAPABILITY).toBe("magpie-images");
	});

	it("validates capability-gated images.* requests and results", () => {
		expectParsed(parseClientMessage, [
			{ type: "images.listModels", id: "im1" },
			{ type: "images.generate", id: "im2", jobId: "job-1", prompt: "draw a cat" },
			{ type: "images.generate", id: "im3", jobId: "job-2", model: "grok/grok-imagine-image", prompt: "draw a dog", size: "1024x1024" },
			{ type: "images.read", id: "im4", jobId: "job-1", offset: 0 },
			{ type: "images.read", id: "im5", jobId: "job-1", offset: 1024, length: 262_144 },
			{ type: "images.release", id: "im6", jobId: "job-1" },
		], [
			{ type: "images.listModels" },
			{ type: "images.generate", id: "im2", jobId: "job-1", prompt: "   " },
			{ type: "images.generate", id: "im2", jobId: "bad id", prompt: "draw" },
			{ type: "images.generate", id: "im2", jobId: "job-1", prompt: "draw", model: "../escape" },
			{ type: "images.read", id: "im4", jobId: "job-1", offset: -1 },
			{ type: "images.read", id: "im4", jobId: "job-1", offset: 0, length: 0 },
			{ type: "images.read", id: "im4", jobId: "job-1", offset: 0, length: 262_145 },
			{ type: "images.release", id: "im6" },
		]);
		expectPred(isImagesListModelsResult, [
			{ models: [] },
			{ models: [{ id: "grok/grok-imagine-image", name: "Grok Imagine", ownedBy: "xai", label: "Fast" }] },
		], [
			{ models: [{ id: "" }] },
			{ models: [{ id: "x".repeat(161) }] },
			{ models: "none" },
		]);
		expectPred(isImagesGenerateResult, [
			{ jobId: "job-1", status: "done", totalBytes: 1024, mimeType: "image/png", model: "grok/grok-imagine-image" },
			{ jobId: "job-1", status: "error", error: "failed" },
		], [
			{ jobId: "job-1", status: "" },
			{ jobId: "bad id", status: "done" },
			{ jobId: "job-1", status: "done", totalBytes: -1 },
			{ jobId: "job-1", status: "error", error: "two\nlines" },
		]);
		expectPred(isImagesReadResult, [
			{ data: "", offset: 0, totalBytes: 0, eof: true },
			{ data: b64(4), offset: 0, totalBytes: 4, eof: true },
		], [
			{ data: b64(4), offset: -1, totalBytes: 4, eof: true },
			{ data: b64(4), offset: 0, totalBytes: 4 },
		]);
	});

	it("validates capability-gated agent.process requests and results", () => {
		expect(PROCESS_CONTROL_CAPABILITY).toBe("process-control");
		expect(CAPABILITIES).toContain(PROCESS_CONTROL_CAPABILITY);
		expect(PROCESS_CONTROL_ACTIONS).toEqual(["stop", "restart", "logs"]);
		expect(PROCESS_CONTROL_DEFAULT_TAIL_BYTES).toBe(16_384);
		expect(PROCESS_CONTROL_MAX_TAIL_BYTES).toBe(65_536);
		expectParsed(parseClientMessage, [
			{ type: "agent.process", id: "pr1", agentId: "a1", processId: "p_ab12", action: "stop" },
			{ type: "agent.process", id: "pr2", agentId: "a1", processId: "p_ab12", action: "restart" },
			{ type: "agent.process", id: "pr3", agentId: "a1", processId: "p_ab12", action: "logs" },
			{ type: "agent.process", id: "pr4", agentId: "a1", processId: "p_ab12", action: "logs", tailBytes: 16_384 },
			{ type: "agent.process", id: "pr5", agentId: "a1", processId: "p_ab12", action: "logs", tailBytes: 65_536 },
		], [
			{ type: "agent.process", id: "pr6", agentId: "a1", processId: "p_ab12", action: "kill" },
			{ type: "agent.process", id: "pr6", agentId: "a1", processId: "p_ab12" },
			{ type: "agent.process", id: "pr6", agentId: "bad id", processId: "p_ab12", action: "stop" },
			{ type: "agent.process", id: "pr6", agentId: "a1", processId: "", action: "stop" },
			{ type: "agent.process", id: "pr6", agentId: "a1", processId: "bad\nid", action: "stop" },
			{ type: "agent.process", id: "pr6", agentId: "a1", processId: "x".repeat(129), action: "stop" },
			{ type: "agent.process", id: "pr6", agentId: "a1", processId: "p_ab12", action: "logs", tailBytes: 0 },
			{ type: "agent.process", id: "pr6", agentId: "a1", processId: "p_ab12", action: "logs", tailBytes: 65_537 },
			{ type: "agent.process", id: "pr6", agentId: "a1", processId: "p_ab12", action: "logs", tailBytes: 1.5 },
		]);
		const processInfo = {
			id: "p_ab12", name: "dev", command: "npm run dev", cwd: "/tmp/project", owner: "sess_1",
			status: "ready", kind: "service", urls: ["http://127.0.0.1:5173"], startedAt: now, restarts: 0, pid: 4242,
		};
		expectPred(isAgentProcessInfo, [
			processInfo,
			{ ...processInfo, status: "exited", exitCode: 1, signal: null, endedAt: now },
		], [
			{ ...processInfo, id: "" },
			{ ...processInfo, kind: "other" },
			{ ...processInfo, startedAt: -1 },
			{ ...processInfo, urls: Array.from({ length: 5 }, () => "http://127.0.0.1:5173") },
		]);
		expectPred(isAgentProcessControlResult, [
			{ ok: true, process: processInfo },
			{ ok: true, process: processInfo, logs: "tail\n", truncated: true, nextCursor: 12 },
		], [
			{ ok: false, process: processInfo },
			{ ok: true, logs: "x".repeat(PROCESS_CONTROL_MAX_TAIL_BYTES + 1) },
			{ ok: true, process: { ...processInfo, id: "" } },
			{ ok: true, truncated: "yes" },
		]);
	});

	it("validates agent.models, AgentInfo contextUsage/sessionModes, and agent.attach availableCommands", () => {
		expect(parseClientMessage({ type: "agent.models", id: "am1" })).toEqual({ ok: true, message: { type: "agent.models", id: "am1" } });
		expect(parseClientMessage({ type: "agent.models" }).ok).toBe(false);

		expectPred(isAgentModelOption, [
			{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, thinkingLevels: ["off", "low", "medium", "high"], contextWindow: 200_000 },
			{ id: "auto/deepseek-flash", name: "DeepSeek V4.1 Flash", reasoning: true, thinkingLevels: ["off", "high"] },
			{ id: "kimi-k3", name: "Kimi K3", reasoning: true, contextWindow: 256_000, cost: { input: 1.2, output: 4.8, cacheRead: 0.15, cacheWrite: 1.5 } },
			{ id: "gpt-4o", cost: { input: 2.5, output: 10 } },
			{ id: "gpt-4o" },
		], [
			{ id: "bad-thinking", thinkingLevels: ["turbo"] },
			{ id: "bad-cost", cost: { input: -1, output: 10 } },
			{ id: "bad-cost-missing", cost: { input: 1 } },
			{ id: "", contextWindow: 1000 },
			{ id: "bad-window", contextWindow: 0 },
			{ id: "bad-float", contextWindow: 100.5 },
		]);

		const validCatalog = {
			providerId: "anthropic", name: "Anthropic", configured: true,
			models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 }],
		};
		expect(isAgentModelsResult({ providers: [validCatalog] })).toBe(true);
		expectPred(isAgentModelProviderCatalog, [validCatalog], [
			{ authTypes: ["api_key"] }, { activeType: "api_key" }, { source: "stored" }, { expiresAt: 12345 },
			{ apiKey: "sk-secret" }, { token: "tok-secret" }, { key: "k-secret" }, { secret: "s" }, { credentials: {} }, { env: { KEY: "v" } },
		].map(forbidden => ({ ...validCatalog, ...forbidden })));

		// Additive `magpie.quota` contract: tolerant readers + secret/PII rejection
		expect(parseClientMessage({ type: "magpie.quota", id: "mq-tol", selectedModelId: "codex/gpt-5", futureOpt: true }))
			.toEqual({ ok: true, message: { type: "magpie.quota", id: "mq-tol", selectedModelId: "codex/gpt-5" } });
		expect(parseClientMessage({ type: "magpie.quota" }).ok).toBe(false);

		const validWindow = { label: "5 hours", remaining: 73.5, resetsAt: now + 3_600_000, credits: true };
		const unlimitedWindow = { label: "Weekly · Unlimited", unlimited: true };
		expectPred(isMagpieQuotaWindow, [validWindow, unlimitedWindow, { ...validWindow, futureField: "ignored" }], [
			{ label: "", remaining: 50 },
			{ label: "5h", remaining: -1 },
			{ label: "5h", remaining: 100.1 },
			{ label: "5h", resetsAt: -5 },
			{ ...validWindow, apiKey: "secret" },
			{ ...validWindow, pin: "codex/acct-1" },
		]);

		const validCard = { label: "Subscription 1", windows: [validWindow, unlimitedWindow] };
		expectPred(isMagpieQuotaCard, [validCard, { label: "Plan 1", windows: [], extra: 1 }], [
			{ label: "   ", windows: [] },
			{ ...validCard, email: "owner@example.com" },
			{ ...validCard, user: "alice" },
		]);

		const validGroup = {
			provider: "codex",
			models: ["gpt-5"],
			catalogModelIds: ["codex/gpt-5", "gpt-5"],
			selected: true,
			note: "Account quota shared across models.",
			shared: true,
			cards: [validCard],
		};
		expectPred(isMagpieQuotaGroup, [
			validGroup,
			{ provider: "anthropic", models: [], uncertain: true, cards: [], futureFlag: 1 },
		], [
			{ ...validGroup, provider: "" },
			{ ...validGroup, note: "line1\nline2" },
			{ ...validGroup, secret: "nope" },
			{ ...validGroup, token: "nope" },
		]);

		const validReport = { fetchedAt: now, groups: [validGroup] };
		expectPred(isMagpieQuotaReport, [validReport, { fetchedAt: now, groups: [], futureMeta: "ok" }], [
			{ fetchedAt: -1, groups: [] },
			{ ...validReport, credentials: {} },
		]);
		expectPred(isMagpieQuotaResult, [{ report: validReport, extra: true }], [
			{ report: validReport, apiKey: "leaked" },
			{ report: validReport, authorization: "Bearer x" },
			{},
		]);

		expectPred(isAgentContextUsage, [
			{ tokens: 0, contextWindow: 200_000, percent: 0 },
			{ tokens: 84_000, contextWindow: 200_000, percent: 42 },
		], [
			{ tokens: -1, contextWindow: 200_000, percent: 0 },
			{ tokens: 10, contextWindow: 0, percent: 0 },
			{ tokens: 10, contextWindow: 100, percent: 101 },
		]);

		const baseAgent = makeAgent();
		expectPred(isAgentInfo, [
			baseAgent,
			{ ...baseAgent, contextUsage: { tokens: 12_000, contextWindow: 200_000, percent: 6 }, sessionModes: ["selfdrive", "swarm"] },
			{ ...baseAgent, sessionModes: [] },
		], [
			{ ...baseAgent, contextUsage: { tokens: 12_000, contextWindow: 200_000, percent: 105 } },
			{ ...baseAgent, sessionModes: [""] },
			{ ...baseAgent, sessionModes: ["bad\nmode"] },
		]);
		expect(parseNodeMessage({ type: "agent.status", agent: { ...baseAgent, contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 }, sessionModes: ["swarm"] } }).ok).toBe(true);

		expectPred(isAgentSlashCommand, [
			{ name: "compact", description: "Compact context", source: "builtin" },
			{ name: "selfdrive", source: "extension" },
			{ name: "skill:find-skills", description: "Discover skills", source: "skill" },
			{ name: "review", source: "prompt" },
		], [
			{ name: "/compact", source: "builtin" },
			{ name: "bad name", source: "extension" },
			{ name: "compact", source: "unknown" },
		]);

		const attachResult = {
			generation: 1, sessionId: "sess-1", leafId: "e1", entries: [{ id: "e1", type: "message", parentId: null }],
			hasMoreBefore: false, resync: false, runState: "idle", pendingRequests: [], agent: baseAgent,
			availableCommands: [
				{ name: "compact", description: "Manually compact the session context", source: "builtin" },
				{ name: "selfdrive", description: "Self-driving mode", source: "extension" },
			],
		};
		expectPred(isAgentAttachResult, [attachResult], [
			{ ...attachResult, availableCommands: [{ name: "/leading-slash" }] },
			{ ...attachResult, availableCommands: Array.from({ length: LIMITS.maxAvailableCommands + 1 }, (_, i) => ({ name: `cmd-${i}` })) },
		]);
	});
});

describe("RFC-008 conversation, stopTask, and AgentInfo domain model", () => {
	const legacyAgent = makeAgent();
	const defaultTools: ConversationTools = { ...DEFAULT_CONVERSATION_TOOLS };

	it("validates AgentKind, ConversationTools, StopTaskTarget, and AgentStopTaskResult", () => {
		expect(AGENT_KINDS).toEqual(["agent", "conversation"]);
		const kinds: AgentKind[] = ["agent", "conversation"];
		expectPred(isAgentKind, kinds, ["bot", "subagent", "workspace", "", null, undefined, 1]);

		expect(DEFAULT_CONVERSATION_TOOLS).toEqual({ browser: false, mcp: false, memory: true, web: false });
		expectPred(isConversationTools, [
			defaultTools,
			{ browser: true, mcp: true, memory: false, web: true },
		], [
			null, undefined, [], {},
			{ browser: false, mcp: false, memory: true },
			{ browser: false, mcp: false, memory: "yes", web: false },
			{ browser: false, mcp: false, memory: true, web: false, bash: true },
			{ browser: false, mcp: false, memory: true, web: false, extra: false },
			withGetter({ browser: false, mcp: false, memory: true }, "web"),
		]);

		expect(STOP_TASK_KINDS).toEqual(["herder_launch", "herder_run", "council", "worker"]);
		const validTargets: StopTaskTarget[] = [
			{ kind: "herder_launch", runId: "20261204-075225-ab12" },
			{ kind: "herder_run", runId: "20261204-075225-ab12" },
			{ kind: "council", councilId: "council-1234abcd" },
			{ kind: "worker", workerId: "worker_1" },
		];
		expectPred(isStopTaskTarget, validTargets.map(roundTrip), [
			null, undefined, {},
			{ kind: "herder_step", runId: "20261204-075225-ab12" },
			{ kind: "agent", agentId: "a1" },
			{ kind: "subagent", subagentId: "subagent_1" },
			{ kind: "worker" }, { kind: "worker", subagentId: "w1" }, { kind: "worker", workerId: "../escape" },
			{ kind: "worker", workerId: "-evil" }, { kind: "worker", workerId: "bad id" }, { kind: "worker", workerId: "" },
			{ kind: "worker", workerId: "w1", message: "extra field forbidden" },
			{ kind: "herder_launch", councilId: "c1" }, { kind: "herder_run", runId: "r1", stepId: "step-1" },
			{ kind: "council", runId: "r1" }, { kind: "council", councilId: "bad/id" },
			withGetter({}, "kind"),
		]);

		const stopResults: AgentStopTaskResult[] = [
			{ stopped: true, scope: "worker", abortedIds: ["worker_1", "grandchild-1"] },
			{ stopped: false, scope: "worker", abortedIds: [] },
			{ stopped: true, scope: "herder_launch" },
			{ stopped: true, scope: "herder_run", abortedIds: ["20261204-075225-ab12"] },
			{ stopped: true, scope: "council", abortedIds: ["council-1234abcd"] },
		];
		expectPred(isAgentStopTaskResult, stopResults.map(roundTrip), [
			null, { stopped: "yes", scope: "worker" }, { stopped: true, scope: "subagent" }, { stopped: true, scope: "herder_step" },
			{ stopped: true, scope: "worker", abortedIds: ["../bad"] },
			{ stopped: true, scope: "worker", abortedIds: [""] },
			{ stopped: true, scope: "worker", abortedIds: Array.from({ length: 1_025 }, (_, i) => `w-${i}`) },
		]);
	});

	it("validates polymorphic agent.spawn, conversation.updateTools, and consolidated orchestration.stop", () => {
		const validProfiles: AgentSpawnProfile[] = [
			{ kind: "coding", cwd: "/work/repo" },
			{ kind: "conversation" },
			{ kind: "conversation", tools: { browser: true, mcp: false, memory: true, web: true } },
		];
		expectPred(isAgentSpawnProfile, validProfiles.map(roundTrip), [
			null, {}, { kind: "coding" }, { kind: "coding", cwd: "relative/dir" },
			{ kind: "conversation", tools: { memory: true } }, { kind: "conversation", tools: { ...defaultTools, bash: true } },
			{ kind: "bot" }, { kind: "bot", botId: "bot_01JBOT0001" }, { kind: "bot", botId: "../escape" }, { kind: "subagent", cwd: "/work" },
		]);

		const minimalConvSpawn: Request<"agent.spawn"> = { type: "agent.spawn", id: "cs1", profile: { kind: "conversation" } };
		const fullConvSpawn: Request<"agent.spawn"> = {
			type: "agent.spawn", id: "cs2", profile: { kind: "conversation", tools: { browser: true, mcp: false, memory: true, web: true } },
			name: "Design brainstorming", provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high",
		};
		const updateTools: Request<"conversation.updateTools"> = {
			type: "conversation.updateTools", id: "cu1", agentId: "conv1",
			conversationTools: { browser: false, mcp: true, memory: true, web: false },
		};
		const stopRequests: Request<"agent.command">[] = [
			{ type: "agent.command", id: "st1", agentId: "a1", command: { type: "orchestration", action: "stop", target: { kind: "worker", workerId: "worker-1" } } },
			{ type: "agent.command", id: "st2", agentId: "a1", command: { type: "orchestration", action: "stop", target: { kind: "herder_launch", runId: "20261204-075225-ab12" } } },
			{ type: "agent.command", id: "st3", agentId: "a1", command: { type: "orchestration", action: "stop", target: { kind: "herder_run", runId: "20261204-075225-ab12" } } },
			{ type: "agent.command", id: "st4", agentId: "a1", command: { type: "orchestration", action: "stop", target: { kind: "council", councilId: "council-1234abcd" } } },
		];
		for (const req of [minimalConvSpawn, fullConvSpawn, updateTools, ...stopRequests]) {
			expect(parseClientMessage(roundTrip(req))).toEqual({ ok: true, message: req });
		}
		// Legacy split RPCs are removed (unknown).
		for (const legacyType of ["conversation.spawn", "bot.chat.spawn", "agent.set_service_tier", "agent.stopTask"]) {
			expect(parseClientMessage({ type: legacyType, id: "leg-1" })).toEqual({ ok: false, reason: "unknown", type: legacyType, id: "leg-1" });
		}
		expect(parseClientMessage({ type: "agent.spawn", id: "cs3", profile: { kind: "conversation" }, provider: "anthropic" }))
			.toEqual({ ok: false, reason: "invalid", type: "agent.spawn", id: "cs3" });

		expectParsed(parseClientMessage, [
			{ type: "agent.spawn", id: "cs2b", profile: { kind: "conversation" }, provider: "magpie", model: "~claude-opus-latest" },
			{ type: "agent.spawn", id: "cs2c", profile: { kind: "conversation" }, provider: "magpie", model: "claude-opus-5@us" },
		], [
			{ type: "agent.spawn", profile: { kind: "conversation" } },
			...[
				{ name: "   " }, { name: "a\nb" }, { name: "x".repeat(LIMITS.maxAgentName + 1) },
				{ model: "-evil" }, { model: "../escape" }, { model: "foo..bar" }, { model: "m".repeat(257) },
				{ provider: "-evil", model: "m" }, { thinking: "turbo" },
				{ profile: { kind: "conversation", tools: { memory: true } } },
				{ profile: { kind: "conversation", tools: { ...defaultTools, bash: true } } },
				{ profile: { kind: "bot", botId: "bot_01JBOT0001" } },
			].map(o => ({ type: "agent.spawn", id: "cs3", profile: { kind: "conversation" }, ...o })),
			...[
				{ conversationTools: defaultTools }, { agentId: "bad id", conversationTools: defaultTools },
				{ agentId: "conv1" }, { agentId: "conv1", conversationTools: { browser: false, mcp: false, memory: true } },
				{ agentId: "conv1", conversationTools: { ...defaultTools, bash: true } },
			].map(o => ({ type: "conversation.updateTools", id: "cu2", ...o })),
			...[
				{ target: { kind: "subagent", subagentId: "sub-1" } },
				{ target: { kind: "herder_step", runId: "r1" } },
				{ target: { kind: "worker", workerId: "../escape" } },
				{ target: { kind: "herder_run", runId: "r1", stepId: "s1" } },
			].map(o => ({ type: "agent.command", id: "st5", agentId: "a1", command: { type: "orchestration", action: "stop", ...o } })),
		]);

		const conversationAgent: AgentInfo = {
			...legacyAgent, agentId: "conv1", sessionId: "conv-sess-1", rootSessionId: "conv-sess-1",
			cwd: "/home/u/.pika-node/conversations/conv-sess-1", kind: "conversation",
			conversationTools: { browser: false, mcp: false, memory: true, web: true }, activeDescendants: 0,
		};
		const spawnResult: Results["agent.spawn"] = { agent: conversationAgent };
		const updateResult: Results["conversation.updateTools"] = { agent: { ...conversationAgent, conversationTools: updateTools.conversationTools } };
		const stopCmdResult: Results["agent.command"] = { response: { command: "orchestration", data: { stopped: true, scope: "worker", abortedIds: ["w-1", "w-1-child"] } } };
		for (const [id, result, check] of [
			["cs2", spawnResult, (r: Record<string, unknown>) => "agent" in r && isAgentInfo(r.agent)],
			["cu1", updateResult, (r: Record<string, unknown>) => "agent" in r && isAgentInfo(r.agent)],
			["st1", stopCmdResult, (r: Record<string, unknown>) => "response" in r && isAgentStopTaskResult((r.response as { data?: unknown }).data)],
		] as const) {
			const reply = parseNodeMessage(roundTrip({ type: "reply", id, result }));
			expect(reply.ok).toBe(true);
			if (reply.ok && reply.message.type === "reply" && reply.message.result) {
				expect(check(reply.message.result as Record<string, unknown>)).toBe(true);
			}
		}

		// By design, no direct prompt/steer/message RPC exists for subagents.
		for (const type of ["subagent.prompt", "subagent.steer", "subagent.message", "subagent.send", "subagent.command", "agent.promptSubagent", "agent.commandSubagent"]) {
			expect(parseClientMessage({ type, id: "no-1", agentId: "a1", subagentId: "sub-1", message: "hi" }))
				.toEqual({ ok: false, reason: "unknown", type, id: "no-1" });
		}
		// agent.command strips any subagentId field and only targets the top-level agentId.
		expect(parseClientMessage({ type: "agent.command", id: "cmd-1", agentId: "a1", subagentId: "sub-1", command: { type: "prompt", message: "hello" } }))
			.toEqual({ ok: true, message: { type: "agent.command", id: "cmd-1", agentId: "a1", command: { type: "prompt", message: "hello" } } });
	});

	it("validates additive AgentInfo fields and unified agent.spawn profiles", () => {
		expect(isAgentInfo(roundTrip(legacyAgent))).toBe(true);
		expect(parseNodeMessage(roundTrip({ type: "agent.created", agent: legacyAgent }))).toEqual({ ok: true, message: { type: "agent.created", agent: legacyAgent } });
		expect(parseNodeMessage(roundTrip({ type: "agent.status", agent: legacyAgent }))).toEqual({ ok: true, message: { type: "agent.status", agent: legacyAgent } });

		const remoteCodingAgent: AgentInfo = { ...legacyAgent, kind: "agent", workspaceId: "ws_01JABCDEF1234567890", projectKey: "repo:https://github.com/org/pika", projectName: "pika", projectRoot: "/work/pika", activeDescendants: 2 };
		const localCodingAgent: AgentInfo = { ...legacyAgent, agentId: "a2", kind: "agent", projectKey: "local:node-1:0123456789abcdef", projectName: "client-a/api", projectRoot: "/work/client-a/api", activeDescendants: 0 };
		const conversationAgent: AgentInfo = { ...legacyAgent, agentId: "c1", cwd: "/home/u/.pika-node/conversations/sess-1", kind: "conversation", conversationTools: { browser: false, mcp: false, memory: true, web: true }, activeDescendants: 0 };
		const minimalConversationAgent: AgentInfo = { ...legacyAgent, agentId: "c2", cwd: "/home/u/.pika-node/conversations/sess-2", kind: "conversation" };
		for (const valid of [remoteCodingAgent, localCodingAgent, conversationAgent, minimalConversationAgent]) {
			expect(isAgentInfo(roundTrip(valid)), valid.agentId).toBe(true);
			expect(parseNodeMessage(roundTrip({ type: "agent.status", agent: valid }))).toEqual({ ok: true, message: { type: "agent.status", agent: valid } });
		}

		for (const bad of [
			...[{ kind: "subagent" }, { kind: "agent", conversationTools: defaultTools }, { conversationTools: defaultTools }].map(o => ({ ...legacyAgent, ...o })),
			...[{ workspaceId: "ws_01JABCDEF" }, { projectKey: "repo:https://github.com/org/pika" }, { projectName: "pika" },
				{ projectRoot: "/work/pika" }, { conversationTools: { browser: false, mcp: false, memory: true } },
				{ conversationTools: { ...defaultTools, bash: true } }].map(o => ({ ...conversationAgent, ...o })),
			...[{ workspaceId: "../escape" }, { workspaceId: "" }, { projectKey: "" }, { projectKey: "   " }, { projectKey: "repo:has space" },
				{ projectKey: "repo:bad\nkey" }, { projectName: "   " }, { projectName: "bad\nname" }, { projectRoot: "relative/root" },
				{ activeDescendants: -1 }, { activeDescendants: 1.5 }, { activeDescendants: Number.NaN }].map(o => ({ ...remoteCodingAgent, ...o })),
		]) {
			expect(isAgentInfo(bad), JSON.stringify(bad)).toBe(false);
			expect(parseNodeMessage({ type: "agent.status", agent: bad }).ok, JSON.stringify(bad)).toBe(false);
		}

		const fullCodingSpawn = { type: "agent.spawn", id: "sp-1", profile: { kind: "coding", cwd: "/work/empty-dir" }, name: "Coder", provider: "anthropic", model: "claude-sonnet-4-5", thinking: "medium" };
		expect(parseClientMessage(fullCodingSpawn)).toEqual({ ok: true, message: fullCodingSpawn });
		expect(parseClientMessage({ type: "agent.spawn", id: "sp-3", cwd: "/work/repo" }))
			.toEqual({ ok: false, reason: "invalid", type: "agent.spawn", id: "sp-3" });
	});

	it("advertises core/optional capabilities and rejects unknown future RPCs cleanly", () => {
		expect(CAPABILITIES).toContain("agent");
		expect(CAPABILITIES).not.toContain("bots");
		expect(CAPABILITIES).not.toContain("webhook-run-again");
		const welcome = parseNodeMessage(makeWelcome({ version: "0.3.0" }));
		expect(welcome.ok && welcome.message.type === "welcome" && welcome.message.capabilities.includes("agent")).toBe(true);
		expect(parseClientMessage({ type: "conversation.futureAction", id: "fut-1", agentId: "conv1" }))
			.toEqual({ ok: false, reason: "unknown", type: "conversation.futureAction", id: "fut-1" });
		const unsupportedReply = { type: "reply", id: "fut-1", error: { code: "unsupported", message: "unknown request conversation.futureAction" } };
		expect(parseNodeMessage(roundTrip(unsupportedReply))).toEqual({ ok: true, message: unsupportedReply });
	});
});

describe("Agent HUD telemetry & Service Tier additive wire contract", () => {
	const baseAgent = makeAgent({ agentId: "a-hud-1", sessionId: "sess-hud-1", rootSessionId: "sess-hud-1", runState: "running" });
	const fullTurn: AgentTurnTelemetry = {
		id: "turn-1", turnIndex: 1, ttftMs: 420, thinkingMs: 1400, outputMs: 1100, toolMs: 650,
		tokensPerSec: 84, thinkingTokens: 600, outputTokens: 320, toolCount: 2, costUsd: 0.048,
		detail: "Turn #1  TTFT 0.42s  Thinking 1.4s (600)  Output 1.1s (84 tok/s)  Tools 0.65s (read + bash)  $0.05",
	};
	const fullToolEntry: AgentToolStatEntry = { name: "bash", calls: 3, errors: 1, totalMs: 2450 };
	const fullHotspot: AgentToolHotspot = { callId: "tc-slow-1", name: "bash", summary: "pnpm test", durationMs: 2150, isError: true };
	const fullChatroom: AgentChatroomSummary = { room: "backend-sync", unread: 2, peerCount: 4, lastSender: "alice", lastPreview: "Shipped the protocol update", lastAt: now, isRep: true };
	const fullTelemetry: AgentTelemetrySnapshot = {
		tokensPerSec: 84, sparkline: [42, 65, 88, 76, 84], ttftMs: 420,
		usage: { input: 2400, output: 920, thinking: 1400, cacheRead: 42000, cacheWrite: 1200, totalTokens: 47920, costUsd: 0.19, cacheSavedUsd: 0.11 },
		contextBreakdown: { window: 200000, systemPrompt: 3200, toolDefinitions: 2800, userMessages: 4500, assistantText: 5200, toolCalls: 3100, toolResults: 26520, thinking: 1400 },
		turns: [fullTurn],
		toolStats: { totalCalls: 3, errorCount: 1, totalDurationMs: 2450, byTool: [fullToolEntry], hotspots: [fullHotspot] },
		chatrooms: [fullChatroom],
	};

	it("keeps PROTOCOL_VERSION = 1 and exposes ServiceTier constants", () => {
		expect(PROTOCOL_VERSION).toBe(1);
		expect(PROTOCOL_VERSIONS).toEqual([1]);
		expect(SERVICE_TIERS).toEqual(["standard", "fast", "flex"]);
		expect(CAPABILITIES).toContain("agent");
	});

	it("validates ServiceTier, telemetry sub-structures, and rejects malformed values & accessor traps", () => {
		expectPred(isServiceTier, ["standard", "fast", "flex"] satisfies ServiceTier[], [null, undefined, "", "priority", "default", "turbo", "FAST", 1, {}]);
		expectPred(isAgentTurnTelemetry, [roundTrip(fullTurn)], [
			{ ...fullTurn, id: "" }, { ...fullTurn, turnIndex: -1 }, { ...fullTurn, ttftMs: -5 },
			{ ...fullTurn, thinkingMs: Number.NaN }, { ...fullTurn, tokensPerSec: Number.POSITIVE_INFINITY },
			{ ...fullTurn, toolCount: 1.5 }, { ...fullTurn, costUsd: -0.01 },
		]);
		expectPred(isAgentToolStatEntry, [roundTrip(fullToolEntry)], [
			{ ...fullToolEntry, name: "" }, { ...fullToolEntry, calls: -1 }, { ...fullToolEntry, errors: -1 }, { ...fullToolEntry, totalMs: -10 },
		]);
		expectPred(isAgentToolHotspot, [roundTrip(fullHotspot)], [
			{ ...fullHotspot, callId: "" }, { ...fullHotspot, name: "" }, { ...fullHotspot, durationMs: -1 }, { ...fullHotspot, isError: "yes" },
		]);
		expectPred(isAgentChatroomSummary, [roundTrip(fullChatroom)], [
			{ ...fullChatroom, room: "" }, { ...fullChatroom, unread: -1 }, { ...fullChatroom, peerCount: -1 },
			{ ...fullChatroom, lastAt: -100 }, { ...fullChatroom, isRep: "true" },
		]);
		expectPred(isAgentTelemetrySnapshot, [
			roundTrip(fullTelemetry),
			{},
			withGetter({}, "tokensPerSec"),
		], [
			null, "telemetry", { tokensPerSec: -1 }, { sparkline: [10, -5] },
			{ sparkline: Array.from({ length: 65 }, () => 50) }, { ttftMs: Number.NaN },
			{ usage: { input: -1, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } },
			// Legacy 6-field contextBreakdown is no longer accepted.
			{ contextBreakdown: { system: 6000, cacheRead: 36000, input: 2400, thinking: 1400, output: 920, window: 200000 } },
			{ contextBreakdown: { window: 1000, systemPrompt: 0, toolDefinitions: -5, userMessages: 0, assistantText: 0, toolCalls: 0, toolResults: 0, thinking: 0 } },
			{ contextBreakdown: { window: 1000, systemPrompt: 0, toolDefinitions: 0, userMessages: 0, assistantText: 0, toolCalls: 0, toolResults: 1.5, thinking: 0 } },
			{ contextBreakdown: { window: 1000, systemPrompt: 0, toolDefinitions: 0, userMessages: 0, assistantText: 0, toolCalls: 0, toolResults: 0, thinking: -1 } },
			{ toolStats: { totalCalls: 1, errorCount: 0, totalDurationMs: -1, byTool: [], hotspots: [] } },
		]);
	});

	it("preserves tolerant readers and full backward compatibility on AgentInfo & node events", () => {
		const enrichedAgent: AgentInfo = { ...baseAgent, serviceTier: "fast", telemetry: fullTelemetry };
		for (const agent of [baseAgent, enrichedAgent]) {
			expect(isAgentInfo(roundTrip(agent))).toBe(true);
			expect(parseNodeMessage(roundTrip({ type: "agent.status", agent }))).toEqual({ ok: true, message: { type: "agent.status", agent } });
		}
		// Tolerant reader: unknown future fields inside AgentInfo and nested telemetry are accepted without failure.
		const futureAgent = {
			...enrichedAgent, futureAgentField: "vNext",
			telemetry: {
				...fullTelemetry, futureMetric: 99, turns: [{ ...fullTurn, futureTurnField: "ok" }],
				toolStats: { ...fullTelemetry.toolStats!, futureToolField: true, byTool: [{ ...fullToolEntry, p95Ms: 1200 }], hotspots: [{ ...fullHotspot, parentCallId: "p-1" }] },
				chatrooms: [{ ...fullChatroom, topic: "release" }],
			},
		};
		expect(isAgentInfo(roundTrip(futureAgent))).toBe(true);
		expect(parseNodeMessage(roundTrip({ type: "agent.status", agent: futureAgent })).ok).toBe(true);
		expectPred(isAgentInfo, [], [{ ...baseAgent, serviceTier: "turbo" }, { ...baseAgent, telemetry: { ttftMs: -1 } }]);

		const toolEndEvent: NodeEvent = {
			type: "agent.event", agentId: baseAgent.agentId, generation: 1, seq: 5,
			event: { type: "tool_execution_end", agentId: baseAgent.agentId, toolCallId: "tc-1", toolName: "bash", isError: false, durationMs: 184 },
		};
		expect(parseNodeMessage(roundTrip(toolEndEvent))).toEqual({ ok: true, message: toolEndEvent });
	});

	it("validates serviceTier on polymorphic agent.spawn and consolidated agent.command RPCs", () => {
		const spawnWithTier: Request<"agent.spawn"> = { type: "agent.spawn", id: "sp-tier-1", profile: { kind: "coding", cwd: "/work/repo" }, provider: "openai", model: "gpt-5", serviceTier: "fast" };
		const convSpawnWithTier: Request<"agent.spawn"> = { type: "agent.spawn", id: "cs-tier-1", profile: { kind: "conversation" }, serviceTier: "flex" };
		for (const req of [spawnWithTier, convSpawnWithTier]) {
			expect(parseClientMessage(roundTrip(req))).toEqual({ ok: true, message: req });
		}
		expect(parseClientMessage({ type: "agent.set_service_tier", id: "tier-1", agentId: "a1", serviceTier: "flex" }))
			.toEqual({ ok: false, reason: "unknown", type: "agent.set_service_tier", id: "tier-1" });

		const setModelWithTier: AgentCommand = { type: "set_model", provider: "openai", modelId: "gpt-5", serviceTier: "fast" };
		const setTierCmd: AgentCommand = { type: "set_service_tier", serviceTier: "standard" };
		expectParsed(parseClientMessage, [
			roundTrip({ type: "agent.command", id: "cmd-m1", agentId: "a1", command: setModelWithTier }),
			roundTrip({ type: "agent.command", id: "cmd-t1", agentId: "a1", command: setTierCmd }),
		], [
			{ ...spawnWithTier, serviceTier: "turbo" },
			{ ...convSpawnWithTier, serviceTier: "turbo" },
			{ type: "agent.command", id: "cmd-m2", agentId: "a1", command: { type: "set_model", provider: "openai", modelId: "gpt-5", serviceTier: "turbo" } },
			{ type: "agent.command", id: "cmd-t2", agentId: "a1", command: { type: "set_service_tier", serviceTier: "invalid" } },
		]);
	});
});

describe("Fast spawn, prewarm, and atomic model config", () => {
	const baseAgent = makeAgent({ agentId: "a-p4-1", sessionId: "sess-p4-1", rootSessionId: "sess-p4-1", leafId: null });

	it("keeps PROTOCOL_VERSION = 1 under slimmed CAPABILITIES", () => {
		expect(PROTOCOL_VERSION).toBe(1);
		expect(PROTOCOL_VERSIONS).toEqual([1]);
		expect(CAPABILITIES).toContain("agent");
	});

	it("validates fast_spawn fields on polymorphic agent.spawn, agent.created, and agent.status", () => {
		const initialPrompt: AgentInitialPrompt = { message: "Summarize recent changes", images: [{ type: "image", data: "YWJj", mimeType: "image/png" }] };
		const fastAgentSpawn: Request<"agent.spawn"> = {
			type: "agent.spawn", id: "fs-1", agentId: "01967c2d-8f4e-7a12-9b34-567890abcdef", profile: { kind: "coding", cwd: "/work/repo" }, name: "Fast Thread", provider: "anthropic",
			model: "claude-sonnet-4-5", thinking: "high", serviceTier: "fast", clientNonce: "nonce-1234",
			autoAttach: true, initialPrompt, deferHydration: true,
		};
		const fastConvSpawn: Request<"agent.spawn"> = {
			type: "agent.spawn", id: "fs-2", agentId: "01967c2d-8f4e-7a12-9b34-567890abcde0", profile: { kind: "conversation", tools: { browser: false, mcp: false, memory: true, web: true } },
			name: "Fast Conv", clientNonce: "conv-nonce-1", autoAttach: true, initialPrompt: { message: "Hello conversation" }, deferHydration: true,
		};
		for (const req of [fastAgentSpawn, fastConvSpawn, { type: "agent.spawn", id: "leg-1", profile: { kind: "coding", cwd: "/work/repo" } }, { type: "agent.spawn", id: "leg-2", profile: { kind: "conversation" } }]) {
			expect(parseClientMessage(roundTrip(req))).toEqual({ ok: true, message: req });
		}
		// Retired selfdrive field is stripped cleanly on agent.spawn.
		expect(parseClientMessage({ ...fastAgentSpawn, selfdrive: true })).toEqual({ ok: true, message: fastAgentSpawn });
		expect(parseClientMessage({ ...fastConvSpawn, selfdrive: true })).toEqual({ ok: true, message: fastConvSpawn });

		for (const bad of [
			...[
				{ agentId: "" }, { agentId: "../escape" }, { agentId: "bad id" }, { agentId: "x".repeat(65) },
				{ clientNonce: "../escape" }, { clientNonce: "" }, { autoAttach: "yes" }, { deferHydration: 1 },
				{ initialPrompt: { message: "" } }, { initialPrompt: { message: "x".repeat(LIMITS.maxAgentCommandBytes + 1) } },
				{ initialPrompt: { message: "too many images", images: Array.from({ length: LIMITS.maxAgentImages + 1 }, () => ({ type: "image", data: "YQ", mimeType: "image/png" })) } },
				{ initialPrompt: { message: "bad image", images: [{ type: "image", data: "", mimeType: "image/png" }] } },
			].map(o => ({ ...fastAgentSpawn, ...o })),
			...[{ agentId: "bad:id" }, { clientNonce: "bad space" }, { initialPrompt: { message: "" } }, { deferHydration: "true" }].map(o => ({ ...fastConvSpawn, ...o })),
		]) {
			expect(parseClientMessage(bad), JSON.stringify(bad)).toMatchObject({ ok: false, reason: "invalid" });
		}

		const commands: AgentSlashCommand[] = [
			{ name: "compact", description: "Compact context", source: "builtin" },
			{ name: "selfdrive", description: "Autonomous mode", source: "extension" },
		];
		const spawnResult: Results["agent.spawn"] = { agent: baseAgent, clientNonce: "nonce-1234", attached: true, promptAccepted: true, availableCommands: commands };
		const cmdResult: Results["agent.command"] = { response: { command: "set_service_tier", data: { serviceTier: "fast" } }, agent: baseAgent };
		expect(cmdResult.agent?.agentId).toBe(baseAgent.agentId);
		const convSpawnResult: Results["agent.spawn"] = {
			agent: { ...baseAgent, kind: "conversation", conversationTools: { ...DEFAULT_CONVERSATION_TOOLS } },
			clientNonce: "conv-nonce-1", attached: true, promptAccepted: true,
		};
		expectParsed(parseNodeMessage, [
			roundTrip({ type: "reply", id: "fs-1", result: spawnResult }),
			roundTrip({ type: "reply", id: "fs-2", result: convSpawnResult }),
		], [
			{ type: "agent.created", agent: baseAgent, clientNonce: "../bad" },
			{ type: "agent.status", agent: baseAgent, availableCommands: [{ name: "bad name" }] },
		]);
		for (const evt of [
			{ type: "review.changed", path: "/a" },
			{ type: "agent.created", agent: baseAgent, clientNonce: "nonce-1234" },
			{ type: "agent.created", agent: baseAgent },
			{ type: "agent.status", agent: baseAgent, availableCommands: commands },
			{ type: "agent.status", agent: baseAgent },
		] satisfies NodeEvent[]) {
			expect(parseNodeMessage(roundTrip(evt))).toEqual({ ok: true, message: evt });
		}
	});

	it("validates agent.prewarm requests and results", () => {
		const prewarmReq: Request<"agent.prewarm"> = { type: "agent.prewarm", id: "pw-1", agentId: "a-p4-1" };
		expect(parseClientMessage(roundTrip(prewarmReq))).toEqual({ ok: true, message: prewarmReq });
		for (const bad of [
			{ type: "agent.prewarm", id: "pw-2" },
			{ type: "agent.prewarm", id: "pw-2", agentId: "" },
			{ type: "agent.prewarm", id: "pw-2", agentId: "../bad" },
			{ type: "agent.prewarm", id: "pw-2", agentId: "bad id" },
		]) {
			expect(parseClientMessage(bad), JSON.stringify(bad)).toMatchObject({ ok: false, reason: "invalid", type: "agent.prewarm", id: "pw-2" });
		}

		const statuses: AgentPrewarmStatus[] = ["already_warm", "hydrating", "skipped_headroom", "skipped_state"];
		for (const status of statuses) {
			const res: Results["agent.prewarm"] = { status, agentId: "a-p4-1" };
			expect(isAgentPrewarmResult(roundTrip(res))).toBe(true);
			expect(parseNodeMessage(roundTrip({ type: "reply", id: "pw-1", result: res })).ok).toBe(true);
		}
		expectPred(isAgentPrewarmResult, [], [{ status: "evicted", agentId: "a-p4-1" }, { status: "hydrating", agentId: "bad id" }]);
	});

	it("validates agent.atomic_config optional thinking on AgentCommand set_model", () => {
		for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
			const cmd: AgentCommand = { type: "set_model", provider: "anthropic", modelId: "claude-opus-4-6", thinking, serviceTier: "fast" };
			expect(parseClientMessage(roundTrip({ type: "agent.command", id: "ac-1", agentId: "a1", command: cmd })))
				.toEqual({ ok: true, message: { type: "agent.command", id: "ac-1", agentId: "a1", command: cmd } });
		}
		const thinkingOnly: AgentCommand = { type: "set_model", provider: "openai", modelId: "gpt-5", thinking: "high" };
		expect(parseClientMessage(roundTrip({ type: "agent.command", id: "ac-2", agentId: "a1", command: thinkingOnly })).ok).toBe(true);
		expect(parseClientMessage({ type: "agent.command", id: "ac-3", agentId: "a1", command: { type: "set_model", provider: "openai", modelId: "gpt-5", thinking: "turbo" } }))
			.toEqual({ ok: false, reason: "invalid", type: "agent.command", id: "ac-3" });
	});
});

describe("Unified Orchestration additive wire contract", () => {
	const emptySnapshot: OrchestrationStateSnapshot = {
		version: 1,
		sessionId: "sess-orch-1",
		updatedAt: now,
		swarmActive: false,
		board: { version: 1, sessionId: "sess-orch-1", updatedAt: now, cards: [] },
		workers: [],
		herderRuns: [],
		councils: [],
	};

	const richSnapshot: OrchestrationStateSnapshot = {
		version: 1,
		sessionId: "sess-orch-1",
		updatedAt: now,
		swarmActive: true,
		board: {
			version: 1,
			sessionId: "sess-orch-1",
			updatedAt: now,
			cards: [
				{ id: "c1", title: "Design contract", status: "done", workerId: "w-1", agent: "orch-contract", createdBy: "coordinator", updatedBy: "orch-contract", createdAt: now - 10_000, updatedAt: now },
				{ id: "c2", title: "Resolve merge conflict", status: "blocked", workerId: "w-2", note: "waiting on rebase" },
			],
		},
		workers: [
			{
				id: "w-1",
				kind: "swarm",
				role: "architect",
				description: "Implement unified contract",
				status: "running",
				model: "anthropic/claude-opus-4-6",
				sessionId: "sess-w1",
				sessionFile: "/tmp/sessions/sess-w1.jsonl",
				activeTool: "edit",
				output: "Updated protocol.ts",
				cardId: "c1",
				worktree: {
					path: "/work/repo/.wt/w-1",
					branch: "orch/w-1",
					baseHead: "a".repeat(40),
					status: "conflict",
					conflictFiles: ["packages/protocol/src/protocol.ts"],
					diffStat: "1 file changed, 42 insertions(+)",
				},
				startedAt: now - 5_000,
				updatedAt: now,
			},
			{
				id: "w-2",
				parentId: "w-1",
				kind: "herder",
				role: "verifier",
				status: "done",
				runId: "run-1",
				stepId: "step-1",
				startedAt: now - 4_000,
				updatedAt: now - 1_000,
				finishedAt: now - 1_000,
			},
			{
				id: "w-3",
				kind: "council",
				role: "caspar",
				status: "failed",
				error: "timeout",
				councilId: "council-1",
			},
		],
		herderRuns: [
			{
				runId: "run-1",
				title: "Unified Orchestration",
				status: "running",
				running: true,
				launchActive: true,
				goal: "Ship Stage 1 & Stage 2",
				planSummary: "Contract -> Kernel -> Node -> Web",
				completedSteps: 1,
				totalSteps: 4,
				steps: [
					{
						stepId: "step-1",
						label: "Contract foundation",
						role: "architect",
						status: "done",
						running: false,
						attempt: 1,
						workerId: "w-2",
						sessionId: "sess-step-1",
						summary: "Landed contract",
						worktreeBranch: "herder/run-1/step-1",
					},
				],
			},
		],
		councils: [
			{
				councilId: "council-1",
				title: "API Review",
				status: "deliberating",
				running: true,
				phase: "round-1",
				advisors: [
					{
						advisorId: "council-caspar",
						label: "Caspar",
						role: "security",
						model: "magpie/gemini-4-carbon",
						status: "running",
						running: true,
						workerId: "w-3",
						sessionId: "sess-caspar",
						summary: "Auditing bounds",
					},
				],
			},
		],
	};

	it("keeps PROTOCOL_VERSION = 1 and exposes canonical orchestration enum constants", () => {
		expect(PROTOCOL_VERSION).toBe(1);
		expect(PROTOCOL_VERSIONS).toEqual([1]);
		expect(ORCHESTRATION_CARD_STATUSES).toEqual(["todo", "doing", "blocked", "done", "failed", "dropped"]);
		expect(ORCHESTRATION_WORKER_KINDS).toEqual(["agent", "swarm", "herder", "council"]);
		expect(ORCHESTRATION_WORKER_STATUSES).toEqual(["queued", "running", "waiting", "blocked", "done", "failed", "stopped"]);
		expect(ORCHESTRATION_WORKTREE_STATUSES).toEqual(["active", "merged", "conflict", "kept", "cleaned"]);
		expect(ORCHESTRATION_HERDER_STOP_SCOPES).toEqual(["launch", "run"]);
		expect(ORCHESTRATION_COMMAND_ACTIONS).toEqual([
			"set_swarm", "board_clear", "worker_steer", "worker_stop", "herder_stop", "council_stop", "stop",
		]);
	});

	it("validates every typed orchestration AgentCommand variant and rejects invalid or oversized inputs", () => {
		const validCommands: AgentOrchestrationCommand[] = [
			{ type: "orchestration", action: "set_swarm", enabled: true },
			{ type: "orchestration", action: "set_swarm", enabled: false },
			{ type: "orchestration", action: "board_clear" },
			{ type: "orchestration", action: "worker_steer", workerId: "worker_1", message: "Focus on protocol tests" },
			{ type: "orchestration", action: "worker_stop", workerId: "worker-1:sub" },
			{ type: "orchestration", action: "herder_stop", runId: "20261208-run-1" },
			{ type: "orchestration", action: "herder_stop", runId: "20261208-run-1", scope: "launch" },
			{ type: "orchestration", action: "herder_stop", runId: "20261208-run-1", scope: "run" },
			{ type: "orchestration", action: "council_stop", councilId: "council-abcd1234" },
			{ type: "orchestration", action: "stop", target: { kind: "worker", workerId: "worker-42" } },
			{ type: "orchestration", action: "stop", target: { kind: "herder_launch", runId: "20261208-run-1" } },
			{ type: "orchestration", action: "stop", target: { kind: "herder_run", runId: "20261208-run-1" } },
			{ type: "orchestration", action: "stop", target: { kind: "council", councilId: "council-abcd1234" } },
		];

		// Compile-time assignability check: AgentOrchestrationCommand is assignable to both AgentCommand and OrchestrationControlCommand.
		const asAgentCommands: AgentCommand[] = validCommands;
		const asControlCommands: OrchestrationControlCommand[] = validCommands;
		expect(asAgentCommands).toHaveLength(validCommands.length);
		expect(asControlCommands).toHaveLength(validCommands.length);

		for (const command of validCommands) {
			const wireCmd = roundTrip(command);
			expect(isAgentOrchestrationCommand(wireCmd), JSON.stringify(command)).toBe(true);
			const req: Request<"agent.command"> = { type: "agent.command", id: "orch-1", agentId: "a1", command };
			expect(parseClientMessage(roundTrip(req)), JSON.stringify(command)).toEqual({ ok: true, message: req });
		}

		// Tolerant reader: unknown future fields inside orchestration commands are accepted cleanly.
		expect(
			parseClientMessage({
				type: "agent.command",
				id: "orch-tol",
				agentId: "a1",
				command: { type: "orchestration", action: "set_swarm", enabled: true, futureOption: "v2" },
			}).ok,
		).toBe(true);

		const invalidCommands: unknown[] = [
			{ type: "orchestration" },
			{ type: "orchestration", action: "unknown_action" },
			{ type: "orchestration", action: "worker_kill", workerId: "w1" },
			{ action: "board_clear" },
			{ type: "orchestration", action: "set_swarm" },
			{ type: "orchestration", action: "set_swarm", enabled: "yes" },
			{ type: "orchestration", action: "set_swarm", enabled: 1 },
			{ type: "orchestration", action: "set_selfdrive", enabled: true },
			{ type: "orchestration", action: "set_selfdrive" },
			{ type: "orchestration", action: "worker_steer", workerId: "w1" },
			{ type: "orchestration", action: "worker_steer", message: "hello" },
			{ type: "orchestration", action: "worker_steer", workerId: "", message: "hello" },
			{ type: "orchestration", action: "worker_steer", workerId: "../escape", message: "hello" },
			{ type: "orchestration", action: "worker_steer", workerId: "-evil", message: "hello" },
			{ type: "orchestration", action: "worker_steer", workerId: "bad id", message: "hello" },
			{ type: "orchestration", action: "worker_steer", workerId: "w".repeat(129), message: "hello" },
			{ type: "orchestration", action: "worker_steer", workerId: "w1", message: "" },
			{ type: "orchestration", action: "worker_steer", workerId: "w1", message: "   \n\t  " },
			{ type: "orchestration", action: "worker_steer", workerId: "w1", message: "x".repeat(LIMITS.maxAgentCommandBytes + 1) },
			{ type: "orchestration", action: "worker_stop" },
			{ type: "orchestration", action: "worker_stop", workerId: "" },
			{ type: "orchestration", action: "worker_stop", workerId: "../escape" },
			{ type: "orchestration", action: "worker_stop", workerId: "-evil" },
			{ type: "orchestration", action: "worker_stop", workerId: "bad/id" },
			{ type: "orchestration", action: "herder_stop" },
			{ type: "orchestration", action: "herder_stop", runId: "" },
			{ type: "orchestration", action: "herder_stop", runId: "../escape" },
			{ type: "orchestration", action: "herder_stop", runId: "run-1", scope: "step" },
			{ type: "orchestration", action: "herder_stop", runId: "run-1", scope: 1 },
			{ type: "orchestration", action: "council_stop" },
			{ type: "orchestration", action: "council_stop", councilId: "" },
			{ type: "orchestration", action: "council_stop", councilId: "../escape" },
			{ type: "orchestration", action: "council_stop", councilId: "bad/id" },
			withGetter({ type: "orchestration", action: "set_swarm" }, "enabled"),
			withGetter({ action: "board_clear" }, "type"),
		];

		for (const command of invalidCommands) {
			const ok = isAgentOrchestrationCommand(command);
			expect(ok, ok ? `invalid: ${JSON.stringify(command)}` : undefined).toBe(false);
			expect(parseClientMessage({ type: "agent.command", id: "orch-bad", agentId: "a1", command }))
				.toEqual({ ok: false, reason: "invalid", type: "agent.command", id: "orch-bad" });
		}
	});

	it("validates worker StopTaskTarget on orchestration.stop command and replies", () => {
		const req: Request<"agent.command"> = {
			type: "agent.command", id: "stw-1", agentId: "a1",
			command: { type: "orchestration", action: "stop", target: { kind: "worker", workerId: "worker-42" } },
		};
		expect(parseClientMessage(roundTrip(req))).toEqual({ ok: true, message: req });
		expect(parseClientMessage({
			type: "agent.command", id: "stw-bad", agentId: "a1",
			command: { type: "orchestration", action: "stop", target: { kind: "worker", workerId: "../escape" } },
		})).toEqual({ ok: false, reason: "invalid", type: "agent.command", id: "stw-bad" });

		const stopResult: AgentStopTaskResult = { stopped: true, scope: "worker", abortedIds: ["worker-42"] };
		expect(isAgentStopTaskResult(roundTrip(stopResult))).toBe(true);
		expect(parseNodeMessage(roundTrip({ type: "reply", id: "stw-1", result: { response: { command: "orchestration", data: stopResult } } })).ok).toBe(true);
	});

	it("validates OrchestrationStateSnapshot and agent.event orchestration_state with tolerant readers and bounds", () => {
		const futureSnapshot = {
			...richSnapshot,
			futureTopField: "ok",
			board: {
				...richSnapshot.board,
				futureBoardField: 1,
				cards: [{ ...richSnapshot.board.cards[0]!, futureCardField: true }],
			},
			workers: [
				{
					...richSnapshot.workers[0]!,
					futureWorkerField: "vNext",
					worktree: { ...richSnapshot.workers[0]!.worktree!, futureWorktreeField: 42 },
				},
			],
			herderRuns: [
				{
					...richSnapshot.herderRuns[0]!,
					futureRunField: true,
					steps: [{ ...richSnapshot.herderRuns[0]!.steps[0]!, futureStepField: "x" }],
				},
			],
			councils: [
				{
					...richSnapshot.councils[0]!,
					futureCouncilField: "y",
					advisors: [{ ...richSnapshot.councils[0]!.advisors[0]!, futureAdvisorField: 3 }],
				},
			],
		};

		expectPred(isOrchestrationStateSnapshot, [
			roundTrip(emptySnapshot),
			roundTrip(richSnapshot),
			roundTrip(futureSnapshot),
		], [
			null,
			undefined,
			{},
			{ ...emptySnapshot, version: 2 },
			{ ...emptySnapshot, sessionId: "../escape" },
			{ ...emptySnapshot, updatedAt: -1 },
			{ ...emptySnapshot, swarmActive: "yes" },
			{ ...emptySnapshot, board: { version: 2, cards: [] } },
			{ ...emptySnapshot, board: { version: 1, cards: [{ id: "c1", title: "x", status: "bogus" }] } },
			{ ...emptySnapshot, board: { version: 1, cards: [{ id: "c1", title: "   ", status: "todo" }] } },
			{ ...emptySnapshot, workers: [{ id: "w1", kind: "unknown", role: "r", status: "running" }] },
			{ ...emptySnapshot, workers: [{ id: "w1", kind: "swarm", role: "r", status: "crashed" }] },
			{ ...emptySnapshot, workers: [{ id: "w1", kind: "swarm", role: "r", status: "running", worktree: { path: "rel/path", branch: "b", status: "active" } }] },
			{ ...emptySnapshot, workers: [{ id: "w1", kind: "swarm", role: "r", status: "running", worktree: { path: "/abs/path", branch: "b", status: "deleted" } }] },
			{ ...emptySnapshot, workers: [{ id: "w1", kind: "swarm", role: "r", status: "running", sessionFile: "rel.jsonl" }] },
			{ ...emptySnapshot, herderRuns: [{ runId: "r1", title: "T", status: "running", running: true, launchActive: false, completedSteps: 5, totalSteps: 3, steps: [] }] },
			{ ...emptySnapshot, herderRuns: [{ runId: "../bad", title: "T", status: "running", running: true, launchActive: false, steps: [] }] },
			{ ...emptySnapshot, councils: [{ councilId: "../bad", title: "C", status: "running", running: true, advisors: [] }] },
			{ ...emptySnapshot, councils: [{ councilId: "c1", title: "C", status: "running", running: "yes", advisors: [] }] },
			{
				...emptySnapshot,
				workers: Array.from({ length: 16 }, (_, i) => ({
					id: `w-${i}`,
					kind: "swarm" as const,
					role: "worker",
					status: "running" as const,
					output: "x".repeat(60 * 1024),
				})),
			},
			withGetter({ ...emptySnapshot }, "swarmActive"),
		]);

		const orchEvent: AgentOrchestrationStateEvent = { type: "orchestration_state", agentId: "a1", snapshot: richSnapshot };
		const nodeMsg: NodeEvent = { type: "agent.event", agentId: "a1", generation: 1, seq: 7, event: orchEvent };
		expect(parseNodeMessage(roundTrip(nodeMsg))).toEqual({ ok: true, message: nodeMsg });

		expectParsed(parseNodeMessage, [], [
			// Mismatched agentId must be rejected.
			{ type: "agent.event", agentId: "a1", event: { type: "orchestration_state", agentId: "a2", snapshot: emptySnapshot } },
			// Malformed snapshot must be rejected.
			{ type: "agent.event", agentId: "a1", event: { type: "orchestration_state", agentId: "a1", snapshot: { ...emptySnapshot, version: 2 } } },
		]);
	});
});

describe("base64url fast path", () => {
	it("round-trips empty, subarray, and large buffers identically and strictly rejects non-canonical inputs", () => {
		expect(toBase64Url(new Uint8Array(0))).toBe("");
		expect(fromBase64Url("")).toEqual(new Uint8Array(0));

		// Non-zero byteOffset / byteLength subarrays across all remainder lengths (0, 1, 2)
		const backing = new Uint8Array(4096);
		for (let i = 0; i < backing.length; i++) backing[i] = (i * 131 + 17) & 0xff;
		for (const [offset, len] of [[0, 1], [1, 2], [2, 3], [7, 17], [13, 18], [19, 19], [64, 3000], [511, 3001], [512, 3002]] as const) {
			const slice = backing.subarray(offset, offset + len);
			const encoded = toBase64Url(slice);
			expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
			const decoded = fromBase64Url(encoded);
			expect(decoded).toBeInstanceOf(Uint8Array);
			expect(decoded).toEqual(slice);
		}

		// Reject bad lengths, padding, standard base64 chars, whitespace, and non-zero trailing bits
		expect(fromBase64Url("A")).toBeUndefined();
		expect(fromBase64Url("AA==")).toBeUndefined();
		expect(fromBase64Url("AA+B")).toBeUndefined();
		expect(fromBase64Url("AA/B")).toBeUndefined();
		expect(fromBase64Url("AA B")).toBeUndefined();
		expect(fromBase64Url("AB")).toBeUndefined(); // rem=2, low 4 bits = 0b0001 != 0
		expect(fromBase64Url("AAB")).toBeUndefined(); // rem=3, low 2 bits = 0b01 != 0
		expect(fromBase64Url("AA")).toEqual(new Uint8Array([0]));
		expect(fromBase64Url("AAA")).toEqual(new Uint8Array([0, 0]));
	});
});

describe("outer frame ceiling and inner JSON budgets", () => {
	const SERVER_MAX_FRAME_BYTES = 1_048_576; // 1 MiB (NODE_MAX_FRAME_BYTES)

	async function createSessionPair(channel: string) {
		const client = await generateIdentity();
		const node = await generateIdentity({ extractable: true });
		const ids = { channel, node: "node-frame-budget" };
		const pending = await startHandshake(client, ids, "budget-test");
		const { hs2, pending: nodePending } = await answerHandshake(node, ids, pending.hs1);
		const finished = await finishClientHandshake(pending, hs2, node.fingerprint);
		const nodeSide = await finishNodeHandshake(nodePending, finished.hs3);
		return { clientSession: finished.session, nodeSession: nodeSide.session };
	}

	function outerFrameBytes(channel: string, rec: { t: "rec"; n: number; ct: string }, worstCaseCounter = false): number {
		const body = worstCaseCounter ? { ...rec, n: LIMITS.maxRecords - 1 } : rec;
		return utf8Length(JSON.stringify({ type: "frame", channel, body }));
	}

	it("exports additive channel/producer limits and computes exact dynamic frame budgets", () => {
		expect(LIMITS.maxFrameBytes).toBe(2 * 1024 * 1024);
		expect(LIMITS.maxRecordBytes).toBe(1024 * 1024);
		expect(LIMITS.maxAgentEventBytes).toBe(768 * 1024);
		expect(LIMITS.maxChannelJsonBytes).toBe(760 * 1024);
		expect(LIMITS.maxProducerJsonBytes).toBe(700 * 1024);

		// Default (1 MiB server cap): floor((1_048_576 - 135) * 3 / 4) - 16 - 8_192 = 778_122 B
		expect(maxInnerJsonForFrame()).toBe(778_122);
		expect(maxInnerJsonForFrame(SERVER_MAX_FRAME_BYTES)).toBe(778_122);
		expect(maxInnerJsonForFrame(2 * 1024 * 1024)).toBe(LIMITS.maxRecordBytes);
		expect(maxInnerJsonForFrame(64 * 1024)).toBe(64 * 1024);
		expect(maxInnerJsonForFrame(0)).toBe(64 * 1024);
		expect(maxInnerJsonForFrame(Number.NaN)).toBe(778_122);

		// Producer budget leaves 60 KiB headroom below maxInnerJsonForFrame and caps at 700 KiB.
		expect(producerJsonBudgetForFrame()).toBe(778_122 - 60 * 1024);
		expect(producerJsonBudgetForFrame(SERVER_MAX_FRAME_BYTES)).toBe(716_682);
		expect(producerJsonBudgetForFrame(2 * 1024 * 1024)).toBe(LIMITS.maxProducerJsonBytes);
		expect(producerJsonBudgetForFrame(64 * 1024)).toBe(4 * 1024);

		// Compile-time check for additive `truncated?: boolean` on result shapes.
		const termList: Results["term.list"] = { terminals: [], truncated: true };
		const agentList: Results["agent.list"] = { agents: [], truncated: true };
		const readDir: Results["fs.readDir"] = { entries: [], truncated: true };
		expect([termList.truncated, agentList.truncated, readDir.truncated]).toEqual([true, true, true]);
	});

	it("keeps real Session.seal outer routing frames below 1 MiB across 760 KiB, 700 KiB, and 2x/6x JSON escaping", async () => {
		const worstCaseChannel = "c".repeat(64);
		const { clientSession, nodeSession } = await createSessionPair(worstCaseChannel);

		// Exact-size inner JSON payloads at maxInnerJsonForFrame(1 MiB), 760 KiB, 700 KiB, and producer budget.
		for (const targetBytes of [
			maxInnerJsonForFrame(SERVER_MAX_FRAME_BYTES),
			LIMITS.maxChannelJsonBytes,
			LIMITS.maxProducerJsonBytes,
			producerJsonBudgetForFrame(SERVER_MAX_FRAME_BYTES),
		]) {
			const prefix = '{"type":"reply","id":"r1","result":{"data":"';
			const suffix = '"}}';
			const payload = `${prefix}${"a".repeat(targetBytes - prefix.length - suffix.length)}${suffix}`;
			expect(utf8Length(payload)).toBe(targetBytes);

			const rec = await clientSession.seal(payload);
			expect(await nodeSession.open(rec)).toBe(payload);
			const worstOuter = outerFrameBytes(worstCaseChannel, rec, true);
			expect(worstOuter).toBeLessThan(SERVER_MAX_FRAME_BYTES);
		}

		// 2x JSON escaping ("\n" -> "\\n"): a 400 KiB raw string inflates past 800 KiB JSON and breaches 1 MiB outer frame.
		const unbudgeted2x = JSON.stringify({ type: "reply", id: "r2", result: { encoding: "utf8", data: "\n".repeat(400 * 1024) } });
		expect(utf8Length(unbudgeted2x)).toBeGreaterThan(maxInnerJsonForFrame(SERVER_MAX_FRAME_BYTES));
		const recUnbudgeted2x = await clientSession.seal(unbudgeted2x);
		expect(await nodeSession.open(recUnbudgeted2x)).toBe(unbudgeted2x);
		expect(outerFrameBytes(worstCaseChannel, recUnbudgeted2x, true)).toBeGreaterThan(SERVER_MAX_FRAME_BYTES);

		// Budgeted 2x JSON-escaped payload within producerJsonBudgetForFrame(1 MiB) stays safely under 1 MiB outer frame.
		const producerBudget = producerJsonBudgetForFrame(SERVER_MAX_FRAME_BYTES);
		const budgeted2x = JSON.stringify({ type: "reply", id: "r3", result: { encoding: "utf8", data: "\n".repeat(Math.floor((producerBudget - 256) / 2)) } });
		expect(utf8Length(budgeted2x)).toBeLessThanOrEqual(producerBudget);
		const recBudgeted2x = await clientSession.seal(budgeted2x);
		expect(await nodeSession.open(recBudgeted2x)).toBe(budgeted2x);
		expect(outerFrameBytes(worstCaseChannel, recBudgeted2x, true)).toBeLessThan(SERVER_MAX_FRAME_BYTES);

		// 6x JSON escaping ("\x01" -> "\\u0001"): a 135 KiB raw control-char string inflates past 810 KiB JSON and breaches 1 MiB outer frame.
		const unbudgeted6x = JSON.stringify({ type: "reply", id: "r4", result: { encoding: "utf8", data: "\x01".repeat(135 * 1024) } });
		expect(utf8Length(unbudgeted6x)).toBeGreaterThan(maxInnerJsonForFrame(SERVER_MAX_FRAME_BYTES));
		const recUnbudgeted6x = await clientSession.seal(unbudgeted6x);
		expect(await nodeSession.open(recUnbudgeted6x)).toBe(unbudgeted6x);
		expect(outerFrameBytes(worstCaseChannel, recUnbudgeted6x, true)).toBeGreaterThan(SERVER_MAX_FRAME_BYTES);

		// Budgeted 6x JSON-escaped payload within producerJsonBudgetForFrame(1 MiB) stays safely under 1 MiB outer frame.
		const budgeted6x = JSON.stringify({ type: "reply", id: "r5", result: { encoding: "utf8", data: "\x01".repeat(Math.floor((producerBudget - 256) / 6)) } });
		expect(utf8Length(budgeted6x)).toBeLessThanOrEqual(producerBudget);
		const recBudgeted6x = await clientSession.seal(budgeted6x);
		expect(await nodeSession.open(recBudgeted6x)).toBe(budgeted6x);
		expect(outerFrameBytes(worstCaseChannel, recBudgeted6x, true)).toBeLessThan(SERVER_MAX_FRAME_BYTES);
	});

	it("validates RFC-011 additive lsp.* requests, notices, events, exact 640 KiB envelope boundaries, and runtime reply validators", async () => {
		const H1 = "a".repeat(64);
		const H2 = "b".repeat(64);
		const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } };

		// 1. Exact 655,359 / 655,360 / 655,361 B serialized envelope boundary on `lsp.open` (including 6x `\x01` escaping!)
		const makeOpenEnvelope = (text: string) => ({
			type: "lsp.open" as const,
			id: "r1",
			filePath: "/repo/a.ts",
			languageId: "typescript",
			bindingId: "b1",
			docVersion: 1,
			bufHash: H1,
			text,
		});
		const emptyOpenBytes = utf8Length(JSON.stringify(makeOpenEnvelope("")));
		// Build exact 655,359 / 655,360 / 655,361 B serialized JSON using 6x-escaped `\x01` + ASCII padding (raw UTF-8 << 512 KiB)!
		const ctrlCount = Math.floor((LSP_LIMITS.maxOpenChangeJsonBytes - emptyOpenBytes - 1) / 6);
		const padTo = (targetBytes: number) => {
			const rem = targetBytes - emptyOpenBytes - ctrlCount * 6;
			return `${"\x01".repeat(ctrlCount)}${"a".repeat(rem)}`;
		};
		const exact655359 = makeOpenEnvelope(padTo(655_359));
		const exact655360 = makeOpenEnvelope(padTo(655_360));
		const exact655361 = makeOpenEnvelope(padTo(655_361));
		expect(utf8Length(exact655361.text)).toBeLessThan(512 * 1024);
		expect(utf8Length(JSON.stringify(exact655359))).toBe(655_359);
		expect(utf8Length(JSON.stringify(exact655360))).toBe(655_360);
		expect(utf8Length(JSON.stringify(exact655361))).toBe(655_361);
		expect(parseClientMessage(exact655359).ok).toBe(true);
		expect(parseClientMessage(exact655360).ok).toBe(true);
		expect(parseClientMessage(exact655361)).toEqual({ ok: false, reason: "invalid", type: "lsp.open", id: "r1" });

		// 6x JSON escaping (`\x01` -> `\\u0001`): raw UTF-8 <= 512 KiB, serialized JSON tested at 655,360 vs 655,361 B!
		const maxCtrlCount = Math.floor((LSP_LIMITS.maxOpenChangeJsonBytes - emptyOpenBytes) / 6);
		const ctrlFit = makeOpenEnvelope("\x01".repeat(maxCtrlCount));
		const ctrlOverflow = makeOpenEnvelope("\x01".repeat(maxCtrlCount + 1));
		expect(utf8Length(ctrlOverflow.text)).toBeLessThan(512 * 1024);
		expect(utf8Length(JSON.stringify(ctrlFit))).toBeLessThanOrEqual(655_360);
		expect(utf8Length(JSON.stringify(ctrlOverflow))).toBeGreaterThan(655_360);
		expect(parseClientMessage(ctrlFit).ok).toBe(true);
		expect(parseClientMessage(ctrlOverflow)).toEqual({ ok: false, reason: "invalid", type: "lsp.open", id: "r1" });

		// Real Session.seal outer frame for max 640 KiB `lsp.open` stays well below 1 MiB server cap!
		const worstCaseChannel = "c".repeat(64);
		const { clientSession, nodeSession } = await createSessionPair(worstCaseChannel);
		const sealedOpen = await clientSession.seal(JSON.stringify(exact655360));
		expect(await nodeSession.open(sealedOpen)).toBe(JSON.stringify(exact655360));
		expect(outerFrameBytes(worstCaseChannel, sealedOpen, true)).toBeLessThan(SERVER_MAX_FRAME_BYTES);

		// 2. All 13 lsp.* requests & 2 notices (valid vs invalid)
		expectParsed(parseClientMessage, [
			{ type: "lsp.status", id: "l1" },
			{ type: "lsp.status", id: "l2", rootPath: "/repo" },
			{ type: "lsp.open", id: "l3", filePath: "/repo/a.ts", languageId: "typescript", bindingId: "b1", docVersion: 1, bufHash: H1, expectedDiskHash: H2, visible: true },
			{ type: "lsp.change", id: "l4", projectRoot: "/repo", filePath: "/repo/a.ts", bindingId: "b1", docVersion: 2, text: "hello", resultHash: H2 },
			{ type: "lsp.change", id: "l5", projectRoot: "/repo", filePath: "/repo/a.ts", bindingId: "b1", docVersion: 3, baseHash: H1, changes: [{ range, text: "x" }], resultHash: H2, claimOwnership: true },
			{ type: "lsp.change", id: "l6", projectRoot: "/repo", filePath: "/repo/a.ts", bindingId: "b1", docVersion: 4, baseHash: H1, recheck: true, resultHash: H1 },
			{ type: "lsp.save", id: "l7", projectRoot: "/repo", filePath: "/repo/a.ts", bindingId: "b1", savedDocVersion: 4, savedBufHash: H1, skipDidSave: true },
			{ type: "lsp.close", id: "l8", bindingId: "b1" },
			{ type: "lsp.focus", bindingId: "b1", projectRoot: "/repo", filePath: "/repo/a.ts", visible: true },
			{ type: "lsp.cancel", requestId: "req_1.2-3:4" },
			{ type: "lsp.request", id: "l9", projectRoot: "/repo", filePath: "/repo/a.ts", bindingId: "b1", docVersion: 4, method: "completion", position: { line: 0, character: 2 }, context: { triggerKind: 2, triggerCharacter: "." } },
			{ type: "lsp.request", id: "l10", projectRoot: "/repo", filePath: "/repo/a.ts", bindingId: "b1", docVersion: 4, method: "codeAction", range, context: { only: ["quickfix"], diagnostics: [{ range, severity: 1, message: "m".repeat(4_096) }] } },
			{ type: "lsp.read_target", id: "l11", path: "/usr/lib/lib.dom.d.ts", startLine: 1, maxLines: 200 },
			{ type: "lsp.restart", id: "l12", projectRoot: "/repo", serverId: "vtsls" },
			{ type: "lsp.trust_root", id: "l13", projectRoot: "/repo", serverId: "rust-analyzer", trusted: true },
			{ type: "lsp.config_set", id: "l14", installPolicy: "auto", idleMinutes: 15, maxServers: 6, disabledServers: ["rust-analyzer"] },
			{ type: "lsp.install", id: "l15", serverId: "vtsls" },
			{ type: "lsp.install_cancel", id: "l16", serverId: "vtsls" },
			{ type: "lsp.uninstall", id: "l17", serverId: "vtsls", forceClearQuarantine: true },
		], [
			// lsp.open requires exactly one of expectedDiskHash or text
			{ type: "lsp.open", id: "e1", filePath: "/repo/a.ts", languageId: "typescript", bindingId: "b1", docVersion: 1, bufHash: H1 },
			{ type: "lsp.open", id: "e2", filePath: "/repo/a.ts", languageId: "typescript", bindingId: "b1", docVersion: 1, bufHash: H1, expectedDiskHash: H2, text: "both" },
			// lsp.change invalid combinations
			{ type: "lsp.change", id: "e3", projectRoot: "/repo", filePath: "/repo/a.ts", bindingId: "b1", docVersion: 2, baseHash: H1, recheck: true, resultHash: H2 },
			{ type: "lsp.change", id: "e4", projectRoot: "/repo", filePath: "/repo/a.ts", bindingId: "b1", docVersion: 2, baseHash: H1, recheck: true, claimOwnership: true, resultHash: H1 },
			{ type: "lsp.change", id: "e5", projectRoot: "/repo", filePath: "/repo/a.ts", bindingId: "b1", docVersion: 2, baseHash: H1, changes: [], resultHash: H2 },
			// lsp.request exceeding 64 KiB serialized budget
			{
				type: "lsp.request",
				id: "e6",
				projectRoot: "/repo",
				filePath: "/repo/a.ts",
				bindingId: "b1",
				docVersion: 1,
				method: "codeAction",
				range,
				context: { diagnostics: Array.from({ length: 16 }, () => ({ range, severity: 1, message: "x".repeat(4_096) })) },
			},
			// lsp.config_set invalid policy
			{ type: "lsp.config_set", id: "e7", installPolicy: "future_policy" },
			// lsp.cancel with control char in requestId
			{ type: "lsp.cancel", requestId: "bad\nid" },
		]);

		// 3. Frozen nodeEventSchemas (`lsp.state`, `lsp.diagnostics`, `lsp.doc_state`) + unknown future label(64) tolerance
		expectParsed(parseNodeMessage, [
			{
				type: "lsp.state",
				serverId: "vtsls",
				projectRoot: "/repo",
				state: "future_custom_state",
				source: "managed",
				version: "0.3.0",
				sdkVersion: "5.9.3",
				retryAfterMs: 1_500,
				completionTriggerCharacters: [".", "/"],
				signatureTriggerCharacters: ["(", ","],
				progress: { phase: "downloading", bytesDone: 100, bytesTotal: 200 },
				openDocs: 2,
				pid: 1234,
			},
			{
				type: "lsp.diagnostics",
				projectRoot: "/repo",
				filePath: "/repo/a.ts",
				serverId: "vtsls",
				docInstanceId: 1,
				serverDocVersion: 2,
				diagPubSeq: 1,
				docHash: H1,
				unversioned: true,
				diagnostics: [{ range, severity: 1, message: "m".repeat(4_096), tags: [1, 2] }],
				totalCount: 1,
				truncated: false,
			},
			{
				type: "lsp.doc_state",
				projectRoot: "/repo",
				filePath: "/repo/a.ts",
				bindingId: "b1",
				docInstanceId: 1,
				serverDocVersion: 2,
				isOwner: true,
				inSync: true,
				currentBufHash: H1,
				reason: "diagnostics_evicted",
			},
		], [
			// Diagnostic.message > 4,096 B rejected
			{
				type: "lsp.diagnostics",
				projectRoot: "/repo",
				filePath: "/repo/a.ts",
				serverId: "vtsls",
				docInstanceId: 1,
				serverDocVersion: 1,
				diagPubSeq: 1,
				docHash: H1,
				diagnostics: [{ range, severity: 1, message: "m".repeat(4_097) }],
				totalCount: 1,
				truncated: false,
			},
			// lsp.state version with newline rejected by label(64)
			{ type: "lsp.state", serverId: "vtsls", state: "ready", version: "1.2.3\n" },
		]);

		// 4. Runtime reply & method result validators (`parseLspReply`, `parseLspMethodResult`)
		expect(parseLspReply("lsp.status", {
			provisioningSupported: false,
			supportedMethods: ["hover", "completion"],
			policy: "future_policy_name",
			servers: [],
			catalog: [],
		}).ok).toBe(true);
		expect(parseLspReply("lsp.change", { synced: false, isOwner: true, inSync: false, tooLarge: true }).ok).toBe(true);
		expect(parseLspReply("lsp.open", { status: "opened", serverId: "vtsls", state: "ready" }).ok).toBe(true);
		expect(parseLspReply("lsp.open", { status: "opened", serverId: 123, state: "ready" }).ok).toBe(false);
		expect(parseLspReply("lsp.uninstall", { removed: true, deferredCleanup: true, reason: "leased" }).ok).toBe(true);
		expect(parseLspMethodResult("signatureHelp", {
			signatures: [{ label: "fn(a, b)", parameters: [{ label: [3, 4] }, { label: "b" }] }],
			activeSignature: 0,
			activeParameter: 1,
		}).ok).toBe(true);
		// Parameter tuple length must be exactly 2 (`s.arr(int(0), 2, 2)`)
		expect(parseLspMethodResult("signatureHelp", {
			signatures: [{ label: "fn(a)", parameters: [{ label: [3] }] }],
		}).ok).toBe(false);
		expect(parseLspMethodResult("codeAction", {
			actions: [{ title: "Fix spelling", kind: "quickfix", isPreferred: true, edits: [{ range, newText: "toString" }] }],
		}).ok).toBe(true);
	});

	it("validates additive fs.search and fs.replace requests", () => {
		expectParsed(parseClientMessage, [
			{
				type: "fs.search",
				id: "s1",
				root: "/repo",
				query: "useState",
				caseSensitive: true,
				wholeWord: true,
				regex: false,
				include: "src/**/*.ts, *.tsx",
				exclude: "dist/**",
				useIgnoreFiles: true,
				hidden: false,
				maxResults: 500,
				maxFiles: 100,
			},
			{
				type: "fs.replace",
				id: "r1",
				root: "/repo",
				query: "foo",
				replacement: "bar",
				preserveCase: true,
				paths: ["/repo/a.ts"],
				excludePaths: ["/repo/dirty.ts"],
				target: { path: "/repo/a.ts", line: 10, column: 5, length: 3 },
			},
		], [
			// Empty query rejected
			{ type: "fs.search", id: "s2", root: "/repo", query: "" },
			// Relative root rejected
			{ type: "fs.search", id: "s3", root: "repo", query: "foo" },
			// Negative line in target rejected
			{ type: "fs.replace", id: "r2", root: "/repo", query: "foo", replacement: "bar", target: { path: "/repo/a.ts", line: 0, column: 1, length: 3 } },
		]);
	});

	it("validates additive agent.context_details requests", () => {
		expectParsed(parseClientMessage, [
			{ type: "agent.context_details", id: "cd1", agentId: "ag-1" },
			{ type: "agent.context_details", id: "cd2", agentId: "ag-1", category: "systemPrompt" },
			{ type: "agent.context_details", id: "cd3", agentId: "ag-1", category: "toolDefinitions" },
			{ type: "agent.context_details", id: "cd4", agentId: "ag-1", category: "toolResults" },
			{ type: "agent.context_details", id: "cd5", agentId: "ag-1", category: "thinking" },
		], [
			{ type: "agent.context_details", id: "cd6" },
			{ type: "agent.context_details", id: "cd7", agentId: "bad id" },
			{ type: "agent.context_details", id: "cd8", agentId: "ag-1", category: "unknownCategory" },
		]);
	});

	it("validates additive latex.compileFolder requests and capability constant", () => {
		expect(LATEX_CAPABILITY).toBe("latex");
		expect(LATEX_FOLDER_CAPABILITY).toBe("latex-folder");
		expectParsed(parseClientMessage, [
			{ type: "latex.compileFolder", id: "lf1", document: "folder-doc_1", root: "/work/paper", main: "main.tex" },
			{
				type: "latex.compileFolder",
				id: "lf2",
				document: "folder-doc_1",
				root: "/work/paper",
				main: "sub/main.tex",
				quick: true,
				overlays: [
					{ path: "sub/main.tex", text: "\\documentclass{article}\\begin{document}hi\\end{document}" },
					{ path: "中文/章节.tex", text: "你好" },
				],
			},
			{
				type: "latex.compileFolder",
				id: "lf3",
				document: "folder-doc_1",
				root: "/work/paper",
				main: "main.tex",
				overlays: Array.from({ length: 64 }, (_, i) => ({ path: `p${i}.tex`, text: "x" })),
			},
			{
				type: "latex.compileFolder",
				id: "lf4",
				document: "folder-doc_1",
				root: "/work/paper",
				main: "main.tex",
				overlays: [{ path: "main.tex", text: "a".repeat(LIMITS.maxReadBytes) }],
				client: "win_1",
			},
			{
				type: "latex.compile",
				id: "lc1",
				document: "doc_1",
				main: "main.tex",
				files: [{ path: "main.tex", hash: "a".repeat(64), size: 1 }],
				client: "win_2",
			},
		], [
			// Bad optional client id
			{ type: "latex.compileFolder", id: "lfe0", document: "doc1", root: "/work/paper", main: "main.tex", client: "../bad" },
			{ type: "latex.compile", id: "lce0", document: "doc1", main: "main.tex", files: [{ path: "main.tex", hash: "a".repeat(64), size: 1 }], client: "has space" },
			// Relative root
			{ type: "latex.compileFolder", id: "lfe1", document: "doc1", root: "work/paper", main: "main.tex" },
			// Path traversal in main
			{ type: "latex.compileFolder", id: "lfe2", document: "doc1", root: "/work/paper", main: "../secret.tex" },
			{ type: "latex.compileFolder", id: "lfe3", document: "doc1", root: "/work/paper", main: "a/../b.tex" },
			{ type: "latex.compileFolder", id: "lfe4", document: "doc1", root: "/work/paper", main: "/abs/main.tex" },
			{ type: "latex.compileFolder", id: "lfe5", document: "doc1", root: "/work/paper", main: "a\\b.tex" },
			// Path traversal in overlay
			{
				type: "latex.compileFolder",
				id: "lfe6",
				document: "doc1",
				root: "/work/paper",
				main: "main.tex",
				overlays: [{ path: "../escape.tex", text: "x" }],
			},
			// > 64 overlays
			{
				type: "latex.compileFolder",
				id: "lfe7",
				document: "doc1",
				root: "/work/paper",
				main: "main.tex",
				overlays: Array.from({ length: 65 }, (_, i) => ({ path: `p${i}.tex`, text: "x" })),
			},
			// > 512 KiB overlay text
			{
				type: "latex.compileFolder",
				id: "lfe8",
				document: "doc1",
				root: "/work/paper",
				main: "main.tex",
				overlays: [{ path: "main.tex", text: "a".repeat(LIMITS.maxReadBytes + 1) }],
			},
			// Duplicate overlay paths
			{
				type: "latex.compileFolder",
				id: "lfe9",
				document: "doc1",
				root: "/work/paper",
				main: "main.tex",
				overlays: [
					{ path: "main.tex", text: "one" },
					{ path: "main.tex", text: "two" },
				],
			},
			// Bad document id
			{ type: "latex.compileFolder", id: "lfe10", document: "../bad", root: "/work/paper", main: "main.tex" },
		]);
	});

	it("advertises additive documents capability absent from published v0.9.1 nodes", () => {
		const V0_9_1_CAPABILITIES = [
			"terminal", "files", "agent", "bots", "browser", "desktop", "rtc", "lsp", "search", "magpie-quota",
		];
		expect(DOCUMENTS_CAPABILITY).toBe("documents");
		expect(CAPABILITIES).toContain(DOCUMENTS_CAPABILITY);
		expect(V0_9_1_CAPABILITIES).not.toContain(DOCUMENTS_CAPABILITY);
	});

	it("validates additive fs.readBytes requests and capability constant", () => {
		expect(FS_READ_BYTES_CAPABILITY).toBe("fs-read-bytes");
		expect(CAPABILITIES).toContain(FS_READ_BYTES_CAPABILITY);
		expect(WEB_PAGE_READ_CAPABILITY).toBe("web-page-read");
		expect(CAPABILITIES).toContain(WEB_PAGE_READ_CAPABILITY);
		expectParsed(parseClientMessage, [
			{ type: "fs.readBytes", id: "rb1", path: "/work/paper/fig/plot.png", offset: 0 },
			{ type: "fs.readBytes", id: "rb2", path: "/work/paper/fig/plot.png", offset: 0, length: LATEX_LIMITS.chunkBytes },
			{ type: "fs.readBytes", id: "rb3", path: "/work/paper/fig/plot.png", offset: LATEX_LIMITS.fileBytes, length: 1, root: "/work/paper" },
			{ type: "fs.readBytes", id: "rb4", path: "/work/site/img/pic.png", offset: 0, root: "/work/site", webPage: true },
			{ type: "fs.readBytes", id: "rb5", path: "/work/site/img/pic.png", offset: 0, root: "/work/site", webPage: false },
		], [
			// Relative path
			{ type: "fs.readBytes", id: "rbe1", path: "fig/plot.png", offset: 0 },
			// NUL byte in path
			{ type: "fs.readBytes", id: "rbe2", path: "/work/a\0b.png", offset: 0 },
			// Relative root
			{ type: "fs.readBytes", id: "rbe3", path: "/work/paper/a.png", offset: 0, root: "work/paper" },
			// Negative offset
			{ type: "fs.readBytes", id: "rbe4", path: "/work/paper/a.png", offset: -1 },
			// Over-limit offset (> 20 MiB)
			{ type: "fs.readBytes", id: "rbe5", path: "/work/paper/a.png", offset: LATEX_LIMITS.fileBytes + 1 },
			// Zero length
			{ type: "fs.readBytes", id: "rbe6", path: "/work/paper/a.png", offset: 0, length: 0 },
			// Over chunkBytes length (> 384 KiB)
			{ type: "fs.readBytes", id: "rbe7", path: "/work/paper/a.png", offset: 0, length: LATEX_LIMITS.chunkBytes + 1 },
			// Missing offset
			{ type: "fs.readBytes", id: "rbe8", path: "/work/paper/a.png" },
			// Non-boolean webPage
			{ type: "fs.readBytes", id: "rbe9", path: "/work/site/a.png", offset: 0, root: "/work/site", webPage: "yes" },
		]);
	});

	it("validates additive review-folder capability and review.set file parameter", () => {
		expect(REVIEW_FOLDER_CAPABILITY).toBe("review-folder");
		expect(REVIEW_ABSENT_HASH).toBe("0".repeat(64));
		expect(CAPABILITIES).toContain(REVIEW_FOLDER_CAPABILITY);
		const H1 = "a".repeat(64);
		const H2 = "b".repeat(64);
		expectParsed(parseClientMessage, [
			{
				type: "review.set",
				id: "rf1",
				path: "/work/paper",
				change: { kind: "accept", proposalId: "p1", file: "sections/method.tex", baseHash: H1, copyHash: H2, savedHash: H2, data: "" },
			},
			{
				type: "review.set",
				id: "rf2",
				path: "/work/paper",
				change: { kind: "accept", proposalId: "p1", file: "sections/new.tex", baseHash: REVIEW_ABSENT_HASH, copyHash: H2, savedHash: H2, data: b64(4) },
			},
			{
				type: "review.set",
				id: "rf3",
				path: "/work/paper",
				change: { kind: "reject", proposalId: "p1", file: "sections/deleted.tex", baseHash: H1, copyHash: REVIEW_ABSENT_HASH, data: b64(4) },
			},
			// Omitted file remains valid for single-file Markdown Review
			{
				type: "review.set",
				id: "rf4",
				path: "/work/Note.md",
				change: { kind: "accept", proposalId: "p1", baseHash: H1, copyHash: H2, savedHash: H2, data: b64(4) },
			},
		], [
			// Path traversal in file rejected
			{
				type: "review.set",
				id: "rfe1",
				path: "/work/paper",
				change: { kind: "accept", proposalId: "p1", file: "../escape.tex", baseHash: H1, copyHash: H2, savedHash: H2, data: "" },
			},
			{
				type: "review.set",
				id: "rfe2",
				path: "/work/paper",
				change: { kind: "reject", proposalId: "p1", file: "/abs/path.tex", baseHash: H1, copyHash: H2, data: "" },
			},
			{
				type: "review.set",
				id: "rfe3",
				path: "/work/paper",
				change: { kind: "reject", proposalId: "p1", file: "a\\b.tex", baseHash: H1, copyHash: H2, data: "" },
			},
			// Unknown extra field still rejected by s.exact
			{
				type: "review.set",
				id: "rfe4",
				path: "/work/paper",
				change: { kind: "accept", proposalId: "p1", file: "main.tex", baseHash: H1, copyHash: H2, savedHash: H2, data: "", extra: true },
			},
		]);
	});

	it("validates additive message-id capability and optional ASCII messageId on agent commands and spawn", () => {
		expect(MESSAGE_ID_CAPABILITY).toBe("message-id");
		expect(CAPABILITIES).toContain(MESSAGE_ID_CAPABILITY);
		expect(isMessageId("msg-1")).toBe(true);
		expect(isMessageId("a".repeat(64))).toBe(true);
		expect(isMessageId("bat_01JQ:abc.def")).toBe(true);
		expect(isMessageId("")).toBe(false);
		expect(isMessageId("a".repeat(65))).toBe(false);
		expect(isMessageId("has space")).toBe(false);
		expect(isMessageId("bad\nid")).toBe(false);
		expect(isMessageId("café")).toBe(false);

		expectParsed(parseClientMessage, [
			{ type: "agent.command", id: "m1", agentId: "a1", command: { type: "prompt", message: "hello", messageId: "e-1" } },
			{ type: "agent.command", id: "m2", agentId: "a1", command: { type: "steer", message: "turn", messageId: "e-2" } },
			{ type: "agent.command", id: "m3", agentId: "a1", command: { type: "follow_up", message: "more", messageId: "a".repeat(64) } },
			{ type: "agent.command", id: "m4", agentId: "a1", command: { type: "prompt", message: "legacy without id" } },
			{ type: "agent.spawn", id: "m5", profile: { kind: "coding", cwd: "/work" }, initialPrompt: { message: "start", messageId: "e-start" } },
			{ type: "agent.spawn", id: "m6", profile: { kind: "coding", cwd: "/work" }, initialPrompt: { message: "legacy start" } },
		], [
			{ type: "agent.command", id: "me1", agentId: "a1", command: { type: "prompt", message: "hello", messageId: "" } },
			{ type: "agent.command", id: "me2", agentId: "a1", command: { type: "prompt", message: "hello", messageId: "a".repeat(65) } },
			{ type: "agent.command", id: "me3", agentId: "a1", command: { type: "steer", message: "turn", messageId: "bad id" } },
			{ type: "agent.command", id: "me4", agentId: "a1", command: { type: "follow_up", message: "more", messageId: "non-ascii-é" } },
			{ type: "agent.spawn", id: "me5", profile: { kind: "coding", cwd: "/work" }, initialPrompt: { message: "start", messageId: "bad\nid" } },
		]);
	});

	it("validates RFC-015 Phase 3 cloud_agent_v1 capability, E2E cloud-control/take_over RPCs, and AgentInfo.controller", () => {
		expect(CLOUD_AGENT_CAPABILITY).toBe("cloud_agent_v1");
		expect(CAPABILITIES).toContain(CLOUD_AGENT_CAPABILITY);
		expect(PROTOCOL_VERSION).toBe(1);
		expect(NODE_CLOUD_CONTROL_MODES).toEqual(["off", "propose-only", "full"]);
		expect(AGENT_EXEC_FLOORS).toEqual(["read-only", "propose-only", "full"]);
		expectPred(isNodeCloudControlMode, ["off", "propose-only", "full"], ["read-only", "full-access", "", 1]);
		expectPred(isAgentExecFloor, ["read-only", "propose-only", "full"], ["off", "full-access", "", null]);

		// Local E2E RPCs: node.cloud_control_status, node.cloud_control_set (mode only), agent.take_over
		expectParsed(parseClientMessage, [
			{ type: "node.cloud_control_status", id: "cc1" },
			{ type: "node.cloud_control_set", id: "cc2", mode: "off" },
			{ type: "node.cloud_control_set", id: "cc3", mode: "propose-only" },
			{ type: "node.cloud_control_set", id: "cc4", mode: "full" },
			{ type: "agent.take_over", id: "to1", agentId: "a1" },
			{ type: "agent.take_over", id: "to2", sessionId: "sess-1" },
			{ type: "agent.take_over", id: "to3", agentId: "a1", sessionId: "sess-1" },
		], [
			{ type: "node.cloud_control_set", id: "cce1" },
			{ type: "node.cloud_control_set", id: "cce2", mode: "read-only" },
			{ type: "agent.take_over", id: "toe1" },
			{ type: "agent.take_over", id: "toe2", agentId: "bad id" },
		]);

		// Unknown extra keys (such as removed allowedRoots) are stripped by parseClientMessage.
		const parsedSet = parseClientMessage({
			type: "node.cloud_control_set",
			id: "cc5",
			mode: "propose-only",
			allowedRoots: ["/tmp"],
		});
		expect(parsedSet).toEqual({
			ok: true,
			message: { type: "node.cloud_control_set", id: "cc5", mode: "propose-only" },
		});

		// Trust-boundary split: agent.assign and node.cloud_control_config MUST NOT exist on the local E2E protocol.
		expect(parseClientMessage({ type: "agent.assign", id: "x1", agentId: "a1", botId: "bot_1" })).toEqual({
			ok: false,
			reason: "unknown",
			type: "agent.assign",
			id: "x1",
		});
		expect(parseClientMessage({ type: "node.cloud_control_config", id: "x2", mode: "full" })).toEqual({
			ok: false,
			reason: "unknown",
			type: "node.cloud_control_config",
			id: "x2",
		});

		// Authoritative AgentInfo.controller metadata (including full-access Bot agents).
		const fullBotController = {
			actor: "actor:bot:bot_1",
			actorKind: "bot" as const,
			botId: "bot_1",
			conversationId: "conv-1",
			controllerGeneration: 2,
			botEpoch: 3,
			execFloor: "full" as const,
			scratchRestricted: false,
		};
		const proposeBotController = {
			actor: "actor:bot:bot_2",
			actorKind: "bot" as const,
			botId: "bot_2",
			conversationId: "direct:bot_2:sess-1",
			controllerGeneration: 1,
			botEpoch: 1,
			execFloor: "propose-only" as const,
			scratchRestricted: true,
		};
		const cloudHumanController = {
			actor: "actor:human:owner",
			actorKind: "human" as const,
			conversationId: "cc_1",
			controllerGeneration: 1,
			execFloor: "full" as const,
			scratchRestricted: false,
		};
		expectPred(isAgentControllerInfo, [fullBotController, proposeBotController, cloudHumanController], [
			{ ...fullBotController, actorKind: "system" },
			{ ...fullBotController, controllerGeneration: -1 },
			{ ...fullBotController, botEpoch: -1 },
			{ ...fullBotController, execFloor: "off" },
			{ ...fullBotController, actor: "" },
			{ ...fullBotController, conversationId: "has space" },
		]);
		expect(isAgentInfo(makeAgent({ kind: "agent", controller: fullBotController }))).toBe(true);
		expect(isAgentInfo(makeAgent({ kind: "agent", controller: proposeBotController }))).toBe(true);
		expect(isAgentInfo(makeAgent({ kind: "agent" }))).toBe(true);
		expect(isAgentInfo(makeAgent({ kind: "agent", controller: { ...fullBotController, actorKind: "invalid" as "bot" } }))).toBe(false);
	});

	it("validates tri-state projectId (string, null, omitted) on agent.spawn and AgentInfo", () => {
		expectPred(isProjectId, ["proj_a", "proj-b", "proj.123", "p", "01967c2d-8f4e-7a12-9b34-567890abcdef"], [
			"", "   ", "proj a", "proj\nb", "../escape", "a/b", "a\\b",
			"project:proj_a", "repo:https://github.com/acme/shared", "local:n1:0123456789abcdef",
			"-leading-dash", "a".repeat(129), null, undefined, 42, true, {}, [],
		]);

		const withProject = parseClientMessage({ type: "agent.spawn", id: "p1", profile: { kind: "coding", cwd: "/w/repo" }, projectId: "proj_b" });
		expect(withProject).toEqual({
			ok: true,
			message: { type: "agent.spawn", id: "p1", profile: { kind: "coding", cwd: "/w/repo" }, projectId: "proj_b" },
		});

		const withUnscoped = parseClientMessage({ type: "agent.spawn", id: "p2", profile: { kind: "coding", cwd: "/w/repo" }, projectId: null });
		expect(withUnscoped).toEqual({
			ok: true,
			message: { type: "agent.spawn", id: "p2", profile: { kind: "coding", cwd: "/w/repo" }, projectId: null },
		});

		const omitted = parseClientMessage({ type: "agent.spawn", id: "p3", profile: { kind: "coding", cwd: "/w/repo" } });
		expect(omitted).toEqual({
			ok: true,
			message: { type: "agent.spawn", id: "p3", profile: { kind: "coding", cwd: "/w/repo" } },
		});
		expect(omitted.ok && "projectId" in omitted.message).toBe(false);

		expectParsed(parseClientMessage, [
			{ type: "agent.spawn", id: "pv1", profile: { kind: "coding", cwd: "/w/repo" }, projectId: "proj-b" },
			{ type: "agent.spawn", id: "pv2", profile: { kind: "coding", cwd: "/w/repo" }, projectId: null },
			{ type: "agent.spawn", id: "pv3", profile: { kind: "coding", cwd: "/w/repo" } },
		], [
			{ type: "agent.spawn", id: "pe1", profile: { kind: "coding", cwd: "/w/repo" }, projectId: 123 },
			{ type: "agent.spawn", id: "pe2", profile: { kind: "coding", cwd: "/w/repo" }, projectId: true },
			{ type: "agent.spawn", id: "pe3", profile: { kind: "coding", cwd: "/w/repo" }, projectId: "" },
			{ type: "agent.spawn", id: "pe4", profile: { kind: "coding", cwd: "/w/repo" }, projectId: "project:proj_b" },
			{ type: "agent.spawn", id: "pe5", profile: { kind: "coding", cwd: "/w/repo" }, projectId: "repo:https://github.com/acme/shared" },
			{ type: "agent.spawn", id: "pe6", profile: { kind: "coding", cwd: "/w/repo" }, projectId: "has space" },
			{ type: "agent.spawn", id: "pe7", profile: { kind: "coding", cwd: "/w/repo" }, projectId: "../escape" },
			{ type: "agent.spawn", id: "pe8", profile: { kind: "coding", cwd: "/w/repo" }, projectId: {} },
		]);

		// Authoritative AgentInfo.projectId tri-state validation.
		expect(isAgentInfo(makeAgent({ kind: "agent", projectId: "proj_b" }))).toBe(true);
		expect(isAgentInfo(makeAgent({ kind: "agent", projectId: null }))).toBe(true);
		expect(isAgentInfo(makeAgent({ kind: "agent" }))).toBe(true);
		expect(isAgentInfo(makeAgent({ kind: "agent", projectId: "" }))).toBe(false);
		expect(isAgentInfo(makeAgent({ kind: "agent", projectId: "project:proj_b" }))).toBe(false);
		expect(isAgentInfo(makeAgent({ kind: "agent", projectId: 123 as unknown as string }))).toBe(false);
		expect(isAgentInfo(makeAgent({ kind: "conversation", projectId: "proj_b" }))).toBe(false);
		expect(isAgentInfo(makeAgent({ kind: "conversation", projectId: null }))).toBe(false);
	});

	it("validates RFC-017 node-gc capability, enums, guards, node.gc_scan, and node.gc_run", () => {
		expect(PROTOCOL_VERSION).toBe(1);
		expect(PROTOCOL_VERSIONS).toEqual([1]);
		expect(NODE_GC_CAPABILITY).toBe("node-gc");
		expect(CAPABILITIES).toContain(NODE_GC_CAPABILITY);
		expect(GC_LIMITS).toEqual({ defaultScanLimit: 25, maxScanLimit: 50, maxRunCandidates: 16 });

		expect(GC_KINDS).toEqual([
			"worktree",
			"agent_scratch",
			"agent_tmp",
			"upload",
			"tectonic_cache",
			"lsp_cache",
			"runtime_release",
			"orphan_log",
		]);
		expect(GC_STATES).toEqual(["clean_stale", "dirty_stale", "active_protected"]);
		expect(GC_REASONS).toEqual(["session", "controller", "process", "recent", "unverified", "git_unknown", "locked", "recovery"]);
		expect(GC_RUN_STATUSES).toEqual(["removed", "already_gone", "protected", "needs_force", "failed"]);

		expectPred(isGcKind, GC_KINDS, ["", "cache", "worktrees", "session", null, 42]);
		expectPred(isGcState, GC_STATES, ["", "stale", "dirty", "protected", null, 1]);
		expectPred(isGcReason, GC_REASONS, ["", "active", "dirty", "unknown", null, 0]);
		expectPred(isGcRunStatus, GC_RUN_STATUSES, ["", "deleted", "skipped", "error", null, false]);

		// node.gc_scan: empty, cursor+limit bounds, tolerant extra-field stripping, and rejections.
		expect(parseClientMessage({ type: "node.gc_scan", id: "gc1", futureFlag: true })).toEqual({
			ok: true,
			message: { type: "node.gc_scan", id: "gc1" },
		});
		expect(parseClientMessage({ type: "node.gc_scan", id: "gc2", cursor: "tok_1:2.3-a", limit: 25 })).toEqual({
			ok: true,
			message: { type: "node.gc_scan", id: "gc2", cursor: "tok_1:2.3-a", limit: 25 },
		});
		expectParsed(parseClientMessage, [
			{ type: "node.gc_scan", id: "gcs1" },
			{ type: "node.gc_scan", id: "gcs2", limit: 1 },
			{ type: "node.gc_scan", id: "gcs3", limit: 50 },
			{ type: "node.gc_scan", id: "gcs4", cursor: "c".repeat(128), limit: 25 },
			{ type: "node.gc_scan", id: "gcs5", cursor: "A-Z_0.9:x" },
		], [
			{ type: "node.gc_scan", id: "gce1", limit: 0 },
			{ type: "node.gc_scan", id: "gce2", limit: -1 },
			{ type: "node.gc_scan", id: "gce3", limit: 51 },
			{ type: "node.gc_scan", id: "gce4", limit: 1.5 },
			{ type: "node.gc_scan", id: "gce5", limit: "25" },
			{ type: "node.gc_scan", id: "gce6", cursor: "" },
			{ type: "node.gc_scan", id: "gce7", cursor: "c".repeat(129) },
			{ type: "node.gc_scan", id: "gce8", cursor: "bad/cursor" },
			{ type: "node.gc_scan", id: "gce9", cursor: "bad cursor" },
			{ type: "node.gc_scan", id: "gce10", cursor: "bad\ncursor" },
			{ type: "node.gc_scan", id: "gce11", cursor: 42 },
		]);

		// node.gc_run: 1..16 distinct opaque candidateIds, single-item forceDirty rule, no path chars.
		const sixteenIds = Array.from({ length: 16 }, (_, i) => `cand_${i}-token`);
		const seventeenIds = [...sixteenIds, "cand_16-token"];
		expect(parseClientMessage({ type: "node.gc_run", id: "gcr0", candidateIds: ["cand_1"], forceDirty: true, extra: 1 })).toEqual({
			ok: true,
			message: { type: "node.gc_run", id: "gcr0", candidateIds: ["cand_1"], forceDirty: true },
		});
		expectParsed(parseClientMessage, [
			{ type: "node.gc_run", id: "gcr1", candidateIds: ["cand_1"] },
			{ type: "node.gc_run", id: "gcr2", candidateIds: ["cand_1", "cand-2"] },
			{ type: "node.gc_run", id: "gcr3", candidateIds: sixteenIds },
			{ type: "node.gc_run", id: "gcr4", candidateIds: ["cand_1"], forceDirty: true },
			{ type: "node.gc_run", id: "gcr5", candidateIds: ["cand_1", "cand_2"], forceDirty: false },
			{ type: "node.gc_run", id: "gcr6", candidateIds: ["A".repeat(128)] },
		], [
			{ type: "node.gc_run", id: "gcre1" },
			{ type: "node.gc_run", id: "gcre2", candidateIds: [] },
			{ type: "node.gc_run", id: "gcre3", candidateIds: seventeenIds },
			{ type: "node.gc_run", id: "gcre4", candidateIds: ["cand_1", "cand_1"] },
			{ type: "node.gc_run", id: "gcre5", candidateIds: ["cand_1", "cand_2", "cand_1"] },
			{ type: "node.gc_run", id: "gcre6", candidateIds: ["cand_1", "cand_2"], forceDirty: true },
			{ type: "node.gc_run", id: "gcre7", candidateIds: ["/tmp/worktree"] },
			{ type: "node.gc_run", id: "gcre8", candidateIds: ["foo/bar"] },
			{ type: "node.gc_run", id: "gcre9", candidateIds: ["../escape"] },
			{ type: "node.gc_run", id: "gcre10", candidateIds: ["cand.dot"] },
			{ type: "node.gc_run", id: "gcre11", candidateIds: ["cand:colon"] },
			{ type: "node.gc_run", id: "gcre12", candidateIds: [""] },
			{ type: "node.gc_run", id: "gcre13", candidateIds: ["A".repeat(129)] },
			{ type: "node.gc_run", id: "gcre14", candidateIds: ["cand_1"], forceDirty: "yes" },
		]);

		// Compile-time + structural sanity checks for Result types.
		const owner: GcCandidateOwner = { agentId: "a1", sessionId: "s1", botId: "b1", conversationId: "c1" };
		const git: GcCandidateGit = { head: "a".repeat(40), branch: "feat/x", dirty: false, untracked: false, ignored: false, unpushed: false };
		const kind: GcKind = "worktree";
		const state: GcState = "clean_stale";
		const reason: GcReason = "recent";
		const status: GcRunStatus = "removed";
		const candidate: GcCandidate = {
			candidateId: "cand_1",
			kind,
			purpose: "user",
			path: "/repo/.git/pika/worktrees/user/feat-x",
			state,
			reason,
			bytes: 4096,
			lastActivityMs: now,
			ageMs: 60_000,
			owner,
			git,
		};
		const summary: GcSummary = { totalBytes: 4096, cleanBytes: 4096, dirtyBytes: 0, protectedBytes: 0 };
		const scanResult: Results["node.gc_scan"] = {
			asOfMs: now,
			summary,
			items: [candidate],
			nextCursor: "cur_2",
			expiresAtMs: now + 300_000,
		} satisfies NodeGcScanResult;
		const runItem: NodeGcRunItemResult = { candidateId: "cand_1", status, reclaimedBytes: 4096 };
		const runResult: Results["node.gc_run"] = { results: [runItem] } satisfies NodeGcRunResult;
		const scanReq: Request<"node.gc_scan"> = { type: "node.gc_scan", id: "r1", limit: 25 };
		const runReq: Request<"node.gc_run"> = { type: "node.gc_run", id: "r2", candidateIds: ["cand_1"], forceDirty: false };
		expect(scanResult.items).toHaveLength(1);
		expect(runResult.results).toHaveLength(1);
		expect(parseClientMessage(scanReq).ok).toBe(true);
		expect(parseClientMessage(runReq).ok).toBe(true);
	});
});

describe("room_updated frames", () => {
	it("round-trips room_updated with room alone", () => {
		const frame = { type: "room_updated", room: "ops" };
		expect(parseServerToClient(roundTrip({ ...frame, extraFuture: true }))).toEqual({ ok: true, message: frame });
		expect(parseServerToClient({ type: "room_updated", room: "" })).toMatchObject({ ok: false });
		expect(parseServerToClient({ type: "room_updated", room: "x".repeat(66) })).toMatchObject({ ok: false });
	});
});

describe("unified AttentionItem projection & attention_updated frames", () => {
	const wsLimits = { heartbeatSeconds: 20, maxFrameBytes: LIMITS.maxFrameBytes, maxChannels: 64 };

	it("parses welcome frames with and without optional attentionSeq", () => {
		const withoutSeq = parseServerToClient(roundTrip({
			type: "welcome",
			serverVersion: "0.11.0",
			limits: wsLimits,
			transportVersion: 2,
		}));
		expect(withoutSeq).toEqual({
			ok: true,
			message: {
				type: "welcome",
				serverVersion: "0.11.0",
				limits: wsLimits,
				transportVersion: 2,
			},
		});

		const withSeq = parseServerToClient(roundTrip({
			type: "welcome",
			serverVersion: "0.11.0",
			limits: wsLimits,
			transportVersion: 2,
			attentionSeq: 42,
			futureField: "ignored",
		}));
		expect(withSeq).toEqual({
			ok: true,
			message: {
				type: "welcome",
				serverVersion: "0.11.0",
				limits: wsLimits,
				transportVersion: 2,
				attentionSeq: 42,
			},
		});

		expect(parseServerToClient({
			type: "welcome",
			serverVersion: "0.11.0",
			limits: wsLimits,
			transportVersion: 2,
			attentionSeq: -1,
		})).toMatchObject({ ok: false, reason: "invalid", type: "welcome" });
	});

	it("round-trips attention_updated WS frames with tolerant kind/state parsing", () => {
		const fullFrame: AttentionUpdated = {
			type: "attention_updated",
			attentionSeq: 17,
			itemId: "apr_0123456789abcdef",
			kind: "host_approval",
			state: "open",
			convId: "cc_bot_1",
			botId: "bot_1",
			updatedAt: now,
		};
		expect(parseServerToClient(roundTrip({ ...fullFrame, extraFuture: true }))).toEqual({
			ok: true,
			message: fullFrame,
		});

		expectParsed(parseServerToClient, [
			fullFrame,
			{ type: "attention_updated", attentionSeq: 0, itemId: "doc_prop:doc_1:prop_1", kind: "doc_proposal", state: "resolved", updatedAt: now },
			// Forward-compatible unknown kind/state values remain valid on outer WS wakeup frames
			{ type: "attention_updated", attentionSeq: 99, itemId: "future_1", kind: "future_kind_v2", state: "future_state", updatedAt: now },
		], [
			{ type: "attention_updated", attentionSeq: -1, itemId: "apr_1", kind: "host_approval", state: "open", updatedAt: now },
			{ type: "attention_updated", attentionSeq: 1, itemId: "", kind: "host_approval", state: "open", updatedAt: now },
			{ type: "attention_updated", attentionSeq: 1, itemId: "apr_1", kind: "", state: "open", updatedAt: now },
			{ type: "attention_updated", attentionSeq: 1, itemId: "apr_1", kind: "host_approval", state: "", updatedAt: now },
			{ type: "attention_updated", attentionSeq: 1, itemId: "apr_1", kind: "host_approval", state: "open", updatedAt: -5 },
			{ type: "attention_updated", attentionSeq: 1, itemId: "apr_1", kind: "host_approval", state: "open" },
		]);
	});

	it("round-trips bot_items_updated WS frames", () => {
		const frame: BotItemsUpdated = { type: "bot_items_updated", botId: "bot_1" };
		expect(parseServerToClient(roundTrip({ ...frame, extraFuture: true }))).toEqual({
			ok: true,
			message: frame,
		});
		expectParsed(parseServerToClient, [frame], [
			{ type: "bot_items_updated" },
			{ type: "bot_items_updated", botId: "" },
			{ type: "bot_items_updated", botId: 7 },
		]);
	});

	it("validates AttentionItem, AttentionClosedEntry, AttentionListResponse, and AttentionResolveRequest", () => {
		expect(ATTENTION_ITEM_KINDS).toEqual([
			"host_approval",
			"bot_question",
			"bot_need",
			"bot_memory_proposal",
			"isolated_quota_full",
			"bot_paused",
			"bot_failure",
			"node_offline",
			"doc_proposal",
			"doc_mention",
			"agent_question",
		]);
		expect(ATTENTION_ITEM_STATES).toEqual([
			"open",
			"approved",
			"executing",
			"completed",
			"denied",
			"expired",
			"cancelled",
			"unknown",
			"resolved",
			"dismissed",
			"with_bot",
			"answered",
		]);
		expect(ATTENTION_ITEM_SOURCES).toEqual(["conv", "pika", "docs", "node"]);
		expect(ATTENTION_ITEM_PRIORITIES).toEqual(["normal", "high"]);

		for (const k of ATTENTION_ITEM_KINDS) expect(isAttentionItemKind(k)).toBe(true);
		for (const st of ATTENTION_ITEM_STATES) expect(isAttentionItemState(st)).toBe(true);
		for (const src of ATTENTION_ITEM_SOURCES) expect(isAttentionItemSource(src)).toBe(true);
		for (const p of ATTENTION_ITEM_PRIORITIES) expect(isAttentionItemPriority(p)).toBe(true);
		expect(isAttentionItemKind("bogus")).toBe(false);
		expect(isAttentionItemState("bogus")).toBe(false);
		expect(isAttentionItemSource("bogus")).toBe(false);
		expect(isAttentionItemPriority("urgent")).toBe(false);

		const approvalItem: AttentionItem = {
			id: "apr_1",
			itemId: "apr_1",
			kind: "host_approval",
			source: "conv",
			state: "open",
			priority: "normal",
			attentionSeq: 5,
			projRev: 1,
			convId: "cc_bot_1",
			botId: "bot_1",
			nodeId: null,
			docId: null,
			toolName: "agent_spawn",
			title: "Approve agent_spawn",
			body: null,
			targetSummary: "Spawn worker on node_1",
			frozenPolicyTarget: { toolName: "agent_spawn", nodeId: "node_1" },
			metadata: null,
			resolution: null,
			expiresAt: now + 86_400_000,
			createdAt: now,
			updatedAt: now,
			resolvedAt: null,
		};
		const minimalDocProposal: AttentionItem = {
			id: "doc_prop:doc_1:prop_1",
			itemId: "doc_prop:doc_1:prop_1",
			kind: "doc_proposal",
			source: "docs",
			state: "open",
			priority: "normal",
			attentionSeq: 6,
			projRev: 1,
			docId: "doc_1",
			title: "Review proposed edit",
			createdAt: now,
			updatedAt: now,
		};
		expect(attentionItemSchema.check(roundTrip(approvalItem))).toBe(true);
		expect(isAttentionItem(roundTrip(minimalDocProposal))).toBe(true);
		const agentQuestion: AttentionItem = {
			id: "agentq_0123456789abcdef",
			itemId: "agentq_0123456789abcdef",
			kind: "agent_question",
			source: "node",
			state: "with_bot",
			priority: "normal",
			attentionSeq: 9,
			projRev: 1,
			convId: "cc_bot_1",
			botId: "bot_1",
			nodeId: "node_01J9Z3K4M5N6P7Q8R9S0T1V2W3",
			title: "Which branch?",
			createdAt: now,
			updatedAt: now,
			questions: [{ question: "Which branch?", options: [{ label: "main" }, { label: "feature" }] }],
			agent: {
				nodeId: "node_01J9Z3K4M5N6P7Q8R9S0T1V2W3",
				agentId: "agent_01J9Z3K4M5N6P7Q8R9S0T1V2W3",
				requestId: "req_01J9Z3K4M5N6P7Q8R9S0T1V2W3",
				name: "Builder",
				online: true,
			},
		};
		expect(attentionItemSchema.check(roundTrip(agentQuestion))).toBe(true);
		expect(isAttentionItem(roundTrip(agentQuestion))).toBe(true);
		expect(
			attentionListResponseSchema.check(
				roundTrip({ attentionSeq: 9, items: [agentQuestion], closed: [], hasMore: false }),
			),
		).toBe(true);
		expect(isAttentionItem(roundTrip({ ...agentQuestion, agent: { ...agentQuestion.agent!, nodeId: "" } }))).toBe(false);
		expect(isAttentionItem(roundTrip({ ...agentQuestion, agent: { ...agentQuestion.agent!, agentId: "" } }))).toBe(false);
		expect(isAttentionItem(roundTrip({ ...agentQuestion, agent: { ...agentQuestion.agent!, requestId: "" } }))).toBe(false);
		expect(isAttentionItem(roundTrip({ ...agentQuestion, agent: { nodeId: "node_1", agentId: "agent_1", requestId: "req_1", online: true } }))).toBe(true);
		expectPred(isAttentionItem, [approvalItem, minimalDocProposal], [
			{ ...minimalDocProposal, kind: "unknown_kind" },
			{ ...minimalDocProposal, source: "unknown_source" },
			{ ...minimalDocProposal, state: "pending" },
			{ ...minimalDocProposal, priority: "critical" },
			{ ...minimalDocProposal, projRev: 0 },
			{ ...minimalDocProposal, attentionSeq: -1 },
		]);

		const closedEntry: AttentionClosedEntry = {
			itemId: "apr_1",
			kind: "host_approval",
			convId: "cc_bot_1",
			botId: "bot_1",
			closedState: "completed",
			attentionSeq: 7,
			closedAt: now + 1_000,
		};
		expect(attentionClosedEntrySchema.check(roundTrip(closedEntry))).toBe(true);
		expectPred(isAttentionClosedEntry, [
			closedEntry,
			{ itemId: "doc_prop:doc_1:prop_1", kind: "doc_proposal", closedState: "resolved", attentionSeq: 8, closedAt: now },
		], [
			{ ...closedEntry, closedState: "not_a_state" },
			{ ...closedEntry, attentionSeq: -1 },
			{ ...closedEntry, itemId: "" },
		]);

		const listResponse: AttentionListResponse = {
			attentionSeq: 8,
			items: [approvalItem, minimalDocProposal],
			closed: [closedEntry],
			hasMore: false,
		};
		expect(attentionListResponseSchema.check(roundTrip(listResponse))).toBe(true);
		expect(isAttentionListResponse(roundTrip({ attentionSeq: 0, items: [] }))).toBe(true);
		expect(isAttentionListResponse({ attentionSeq: -1, items: [] })).toBe(false);

		const resolveReq: AttentionResolveRequest = { action: "answer", answers: ["Use branch main"], from: "chat" };
		expect(attentionResolveRequestSchema.check(roundTrip(resolveReq))).toBe(true);
		expectPred(isAttentionResolveRequest, [
			{ action: "approve" },
			{ action: "deny", reason: "Not needed" },
			{ action: "resolve", resolution: "Done" },
			{ action: "dismiss" },
			resolveReq,
		], [
			{ action: "invalid" },
			{},
			{ action: "answer", answers: "not an array", from: "chat" },
			{ action: "answer", answers: ["x"], from: "" },
		]);
	});
});

describe("file history (git.log, commit fs.gitShow, draft snapshots)", () => {
	it("advertises file-history and validates git.log requests and cursors", () => {
		expect(FILE_HISTORY_CAPABILITY).toBe("file-history");
		expect(CAPABILITIES).toContain(FILE_HISTORY_CAPABILITY);
		expect(GIT_LOG_DEFAULT_LIMIT).toBe(50);
		expect(GIT_LOG_MAX_LIMIT).toBe(200);
		expect(LIMITS.maxDraftSnapshotBytes).toBe(512 * 1024);
		expect(LIMITS.maxDraftStoreBytes).toBe(32 * 1024 * 1024);
		expect(LIMITS.maxDraftTrackedFiles).toBe(500);
		const head = "a".repeat(40);
		const head256 = "b".repeat(64);
		expect(formatGitLogCursor(head, 50)).toBe(`${head}:50`);
		expect(parseGitLogCursor(`${head}:50`)).toEqual({ headCommit: head, offset: 50 });
		expect(parseGitLogCursor(`${head256}:0`)).toEqual({ headCommit: head256, offset: 0 });
		for (const bad of [
			"", `${head}`, `${head}:`, `${head}:-1`, `${head}:01`, `${head}:1.5`, `${head.toUpperCase()}:0`,
			`${"a".repeat(39)}:0`, `${head}:${GIT_LOG_MAX_OFFSET + 1}`,
		]) {
			expect(isGitLogCursor(bad), bad).toBe(false);
			expect(parseGitLogCursor(bad), bad).toBeUndefined();
		}
		expect(isGitLogCursor(`${head}:${GIT_LOG_MAX_OFFSET}`)).toBe(true);
		expect(() => formatGitLogCursor("abc", 0)).toThrow();
		expect(() => formatGitLogCursor(head, -1)).toThrow();
		expectParsed(parseClientMessage, [
			{ type: "git.log", id: "gl1", path: "/repo/a.txt" },
			{ type: "git.log", id: "gl2", path: "/repo/a.txt", limit: 1 },
			{ type: "git.log", id: "gl3", path: "/repo/a.txt", limit: GIT_LOG_MAX_LIMIT, cursor: `${head}:50` },
			{ type: "git.log", id: "gl4", path: "/repo/a.txt", cursor: `${head256}:0` },
		], [
			{ type: "git.log", id: "gl5", path: "/repo/a.txt", limit: 0 },
			{ type: "git.log", id: "gl5", path: "/repo/a.txt", limit: GIT_LOG_MAX_LIMIT + 1 },
			{ type: "git.log", id: "gl5", path: "/repo/a.txt", cursor: "main:0" },
			{ type: "git.log", id: "gl5", path: "/repo/a.txt", cursor: `${head}:01` },
			{ type: "git.log", id: "gl5", path: "/repo/a.txt", cursor: `${head}:${GIT_LOG_MAX_OFFSET + 1}` },
			{ type: "git.log", id: "gl5", path: "relative/a.txt" },
			{ type: "git.log", id: "gl5" },
		]);
	});

	it("validates fs.gitShow commit refs, strict commit SHAs, and safe pathAtCommit", () => {
		expect(isGitCommit("abc1234")).toBe(true);
		expect(isGitCommit("A".repeat(40))).toBe(true);
		expectPred(isGitCommit, ["abc1234", "0123456789abcdef0123456789abcdef01234567"], [
			"abc123", "a".repeat(41), "main", "-n1", "--exec=touch /tmp/x", "abc123g", "", "a".repeat(40) + "\n",
		]);
		expectParsed(parseClientMessage, [
			{ type: "fs.gitShow", id: "gs1", path: "/repo/a.txt" },
			{ type: "fs.gitShow", id: "gs2", path: "/repo/a.txt", ref: "HEAD" },
			{ type: "fs.gitShow", id: "gs3", path: "/repo/a.txt", ref: "index" },
			{ type: "fs.gitShow", id: "gs4", path: "/repo/a.txt", commit: "abc1234" },
			{ type: "fs.gitShow", id: "gs5", path: "/repo/a.txt", commit: "A".repeat(40), pathAtCommit: "old/dir name.txt" },
		], [
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", ref: "main" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "main" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "-n1" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "--exec=touch /tmp/x" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc123" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "a".repeat(41) },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc1234", ref: "HEAD" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", pathAtCommit: "a.txt" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc1234", pathAtCommit: "../secret" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc1234", pathAtCommit: "/etc/passwd" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc1234", pathAtCommit: "a//b" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc1234", pathAtCommit: "a/./b" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc1234", pathAtCommit: "" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc1234", pathAtCommit: "-leading.txt" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc1234", pathAtCommit: "a:b" },
			{ type: "fs.gitShow", id: "gs6", path: "/repo/a.txt", commit: "abc1234", pathAtCommit: "a\0b" },
		]);
	});

	it("validates fs.draftList, fs.draftSnapshot, and fs.draftRead requests", () => {
		const draftId = "0123456789abcdef";
		expectParsed(parseClientMessage, [
			{ type: "fs.draftList", id: "dl1", path: "/repo/a.txt" },
			{ type: "fs.draftSnapshot", id: "ds1", path: "/repo/a.txt" },
			{ type: "fs.draftSnapshot", id: "ds2", path: "/repo/a.txt", content: "hello\n", summary: "Edited intro", actor: "You" },
			{ type: "fs.draftSnapshot", id: "ds3", path: "/repo/a.txt", content: "x".repeat(LIMITS.maxDraftSnapshotBytes) },
			{ type: "fs.draftRead", id: "dr1", path: "/repo/a.txt", draftId },
		], [
			{ type: "fs.draftList", id: "dl2", path: "relative/a.txt" },
			{ type: "fs.draftSnapshot", id: "ds4", path: "/repo/a.txt", content: "x".repeat(LIMITS.maxDraftSnapshotBytes + 1) },
			{ type: "fs.draftSnapshot", id: "ds4", path: "/repo/a.txt", content: "x".repeat(1024 * 1024) },
			{ type: "fs.draftSnapshot", id: "ds4", path: "/repo/a.txt", summary: "two\nlines" },
			{ type: "fs.draftSnapshot", id: "ds4", path: "/repo/a.txt", summary: "x".repeat(201) },
			{ type: "fs.draftSnapshot", id: "ds4", path: "/repo/a.txt", actor: "x".repeat(121) },
			{ type: "fs.draftRead", id: "dr2", path: "/repo/a.txt", draftId: "xyz" },
			{ type: "fs.draftRead", id: "dr2", path: "/repo/a.txt", draftId: "0123456789abcde" },
			{ type: "fs.draftRead", id: "dr2", path: "/repo/a.txt", draftId: "0123456789ABCDEF" },
			{ type: "fs.draftRead", id: "dr2", path: "/repo/a.txt" },
		]);
		// The request envelope id stays the request id while `draftId` names the snapshot.
		const parsed = parseClientMessage({ type: "fs.draftRead", id: "dr3", path: "/repo/a.txt", draftId });
		expect(parsed).toMatchObject({ ok: true, message: { id: "dr3", draftId } });
	});

	it("validates git.log and draft result schemas", () => {
		const commit = "a".repeat(40);
		const entry = { id: "0123456789abcdef", timestamp: now, size: 12, sha256: "b".repeat(64), summary: "Edit", actor: "You" };
		expectPred(isGitLogResult, [
			{ ok: true, inRepo: false, headCommit: null, entries: [] },
			{ ok: true, inRepo: true, headCommit: commit, entries: [{ commit, timestamp: now, author: "A U Thor", subject: "Initial", path: "src/a.txt" }], nextCursor: `${commit}:1` },
			{ ok: true, inRepo: true, headCommit: commit, entries: [{ commit, timestamp: now, author: "A", subject: "Colon", path: "src/a:b.txt" }] },
		], [
			{ ok: false, inRepo: false, headCommit: null, entries: [] },
			{ inRepo: false, headCommit: null, entries: [] },
			{ ok: true, inRepo: true, headCommit: "abc", entries: [] },
			{ ok: true, inRepo: true, headCommit: commit, entries: [{ commit, timestamp: now, author: "A", subject: "S", path: "../escape" }] },
			{ ok: true, inRepo: true, headCommit: commit, entries: [], nextCursor: "main:0" },
			{ ok: true, inRepo: true, headCommit: commit, entries: [{ commit: "abc", timestamp: now, author: "A", subject: "S", path: "a" }] },
		]);
		expectPred(isDraftListResult, [
			{ headCommit: null, drafts: [] },
			{ headCommit: commit, drafts: [entry] },
		], [
			{ headCommit: "main", drafts: [] },
			{ headCommit: null, drafts: [{ ...entry, id: "bad" }] },
			{ headCommit: null, drafts: [{ ...entry, sha256: "xyz" }] },
			{ headCommit: null, drafts: [{ ...entry, size: LIMITS.maxDraftSnapshotBytes + 1 }] },
			{ headCommit: null, drafts: [{ ...entry, summary: "x".repeat(201) }] },
		]);
		expectPred(isDraftSnapshotResult, [
			{ recorded: false, headCommit: null },
			{ recorded: false, headCommit: commit, draft: entry },
			{ recorded: true, headCommit: commit, draft: entry },
		], [
			{ recorded: "yes", headCommit: null },
			{ headCommit: null },
			{ recorded: true, headCommit: commit, draft: { ...entry, timestamp: -1 } },
		]);
		expectPred(isDraftReadResult, [
			{ content: "hello\n", timestamp: now, sha256: "c".repeat(64) },
			{ content: "hello\n", timestamp: now, sha256: "c".repeat(64), summary: "Edit", actor: "You" },
		], [
			{ content: "hello\n", timestamp: now },
			{ content: "hello\n", timestamp: -1, sha256: "c".repeat(64) },
			{ content: "hello\n", timestamp: now, sha256: "bad" },
			{ content: "hello\n", timestamp: now, sha256: "c".repeat(64), actor: "x".repeat(121) },
		]);
	});
});
