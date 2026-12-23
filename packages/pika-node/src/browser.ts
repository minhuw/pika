/**
 * Zero-display CDP `BrowserTab` manager and `Human Browser Lease` coordination (RFC-005 §3.4 & §3.6).
 *
 * Connects strictly to loopback (`127.0.0.1` / `localhost` / `::1`) `agent-browser` CDP endpoints owned
 * by known `agentId` sessions, streams `<= 256 KiB` JPEG frames at `<= 12 fps` over Plane 1 (`NodeSocket`)
 * or opportunistically over Plane 2 (`pika-browser/1`), isolates slow/frozen viewers with per-viewer credit
 * windows and non-blocking `Page.screencastFrameAck` timeouts, and enforces full-surface drain-then-fence
 * takeover privacy via atomic `$PIKA_NODE_HOME/run/leases/browser-<sessionId>.json` lease files.
 */
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type BrowserInputEvent,
	type BrowserInspectBox,
	type BrowserInspectResult,
	type ClientRole,
	type ControlMode,
	LIMITS,
	type NodeEvent,
	type Results,
	sanitize,
} from "@pika/protocol/protocol";
import WebSocket from "ws";
import { NodeError } from "./errors.ts";
import { type Paths, writeAtomic } from "./paths.ts";

export const BROWSER_LEASE_TTL_MS = 5 * 60_000;
export const BROWSER_LEASE_DRAIN_MS = 3_000;
export const BROWSER_ACK_TIMEOUT_MS = 1_500;
export const BROWSER_VIEWER_CREDITS = 2;
const BROWSER_LEASE_DISK_REFRESH_MS = 15_000;

const MAX_BROWSER_FPS = 12;
const MIN_FRAME_INTERVAL_MS = Math.ceil(1_000 / MAX_BROWSER_FPS);
const DEFAULT_MAX_WIDTH = 1_280;
const DEFAULT_MAX_HEIGHT = 800;
const DEFAULT_QUALITY = 75;
const MIN_QUALITY = 10;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;
const CDP_REQUEST_TIMEOUT_MS = 10_000;
const INSPECT_MAX_SELECTOR = 256;
const INSPECT_MAX_ID = 128;
const INSPECT_MAX_CLASS_LEN = 128;
const INSPECT_MAX_CLASSES = 8;
const INSPECT_MAX_TEXT = 200;
const INSPECT_MAX_ARIA_LABEL = 160;
const INSPECT_TAG_RE = /^[a-z][a-z0-9:._-]{0,63}$/;

export interface BrowserPeer {
	readonly name: string;
	readonly closed: boolean;
	readonly channelId?: string;
	readonly clientFingerprint?: string;
	readonly clientLabel?: string;
	readonly role?: ClientRole;
	send(message: NodeEvent): void;
}

export interface BrowserLeaseRecord {
	active: boolean;
	sessionId: string;
	browserSession: string;
	holderFingerprint?: string;
	holderLabel?: string;
	acquiredAt?: number;
	expiresAt?: number;
	reason?: string;
}

export interface BrowserCdpClient {
	send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
	onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void;
	close(): void;
}

export interface BrowserManagerOptions {
	paths: Paths;
	resolveAgent: (agentId: string) => { agentId: string; sessionId: string; cdpUrl?: string } | undefined;
	drainAgentBrowserCalls?: (sessionId: string, timeoutMs: number) => Promise<void>;
	onLeaseChanged?: (sessionId: string, lease: BrowserLeaseRecord | undefined) => void;
	sendRtcBrowserFrame?: (peer: BrowserPeer, frame: Extract<NodeEvent, { type: "browser.frame" }>) => boolean;
	connectCdp?: (wsUrl: string) => Promise<BrowserCdpClient>;
	discoverCdpTarget?: (sessionId: string) => Promise<{ wsUrl: string; url?: string; title?: string } | undefined>;
	leaseDiskRefreshMs?: number;
	log?: (line: string) => void;
}

interface ViewerState {
	peer: BrowserPeer;
	credits: number;
	inFlightSeqs: Set<number>;
	lastAckedSeq: number;
}

interface PendingCdpAck {
	frameSeq: number;
	cdpSessionId: number;
	acked: boolean;
	timer: NodeJS.Timeout | undefined;
}

interface BrowserSession {
	agentId: string;
	sessionId: string;
	cdp: BrowserCdpClient;
	unsubscribeEvent: () => void;
	viewers: Map<BrowserPeer, ViewerState>;
	pendingAcks: Map<number, PendingCdpAck>;
	frameSeq: number;
	lastDeliveredAt: number | undefined;
	maxWidth: number;
	maxHeight: number;
	quality: number;
	width: number | undefined;
	height: number | undefined;
	url: string | undefined;
	title: string | undefined;
	reconfiguring: boolean;
	closed: boolean;
}

interface ActiveLease {
	agentId: string;
	sessionId: string;
	leasePath: string;
	holderPeer: BrowserPeer;
	record: BrowserLeaseRecord;
	readyForInput: boolean;
	nonce: number;
	expiryTimer: NodeJS.Timeout | undefined;
	lastDiskWriteAt: number;
	diskRefreshTimer: NodeJS.Timeout | undefined;
	diskWriteInFlight: boolean;
}

function sanitizeLeaseSegment(raw: string): string {
	return raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
}

function toBrowserSessionName(sessionId: string): string {
	return sessionId.startsWith("pi-") ? sessionId : `pi-${sessionId}`;
}

function isLoopbackHostname(hostname: string): boolean {
	const normalized = hostname.toLowerCase();
	return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

function assertLoopbackCdpUrl(rawUrl: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new NodeError("permission_denied", `invalid CDP URL: ${rawUrl}`);
	}
	if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:" && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new NodeError("permission_denied", `unsupported CDP URL protocol: ${parsed.protocol}`);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new NodeError("permission_denied", "CDP URL must not contain embedded credentials");
	}
	if (!isLoopbackHostname(parsed.hostname)) {
		throw new NodeError("permission_denied", `non-loopback CDP URL is forbidden: ${parsed.hostname}`);
	}
	return parsed;
}

function base64DecodedBytes(b64: string): number {
	const trimmed = b64.replace(/=+$/, "");
	return Math.floor((trimmed.length * 3) / 4);
}

function sanitizeSingleLine(value: unknown, maxLen: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const clean = sanitize(value)
		.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, maxLen)
		.trim();
	return clean.length > 0 ? clean : undefined;
}

function clampRatio(value: number): number {
	const clamped = Math.min(1, Math.max(0, value));
	const rounded = Math.round(clamped * 1_000_000) / 1_000_000;
	return rounded === 0 ? 0 : rounded;
}

function normalizeInspectBox(value: unknown): BrowserInspectBox | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const rec = value as Record<string, unknown>;
	const rawX = rec.x;
	const rawY = rec.y;
	const rawW = rec.width;
	const rawH = rec.height;
	if (
		typeof rawX !== "number" ||
		typeof rawY !== "number" ||
		typeof rawW !== "number" ||
		typeof rawH !== "number" ||
		!Number.isFinite(rawX) ||
		!Number.isFinite(rawY) ||
		!Number.isFinite(rawW) ||
		!Number.isFinite(rawH)
	) {
		return undefined;
	}
	const x = clampRatio(rawX);
	const y = clampRatio(rawY);
	const width = clampRatio(Math.min(Math.max(0, rawW), Math.max(0, 1 - x)));
	const height = clampRatio(Math.min(Math.max(0, rawH), Math.max(0, 1 - y)));
	return { x, y, width, height };
}

function normalizeInspectResult(value: unknown): BrowserInspectResult {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { found: false };
	}
	const rec = value as Record<string, unknown>;
	if (rec.found !== true) {
		return { found: false };
	}

	const selector = sanitizeSingleLine(rec.selector, INSPECT_MAX_SELECTOR);
	const rawTag = typeof rec.tagName === "string" ? rec.tagName.trim().toLowerCase() : "";
	const tagName = INSPECT_TAG_RE.test(rawTag) ? rawTag : undefined;
	const id = sanitizeSingleLine(rec.id, INSPECT_MAX_ID);
	const text = sanitizeSingleLine(rec.text, INSPECT_MAX_TEXT);
	const ariaLabel = sanitizeSingleLine(rec.ariaLabel, INSPECT_MAX_ARIA_LABEL);
	const box = normalizeInspectBox(rec.box);

	let classes: string[] | undefined;
	if (Array.isArray(rec.classes)) {
		const cleaned: string[] = [];
		for (const item of rec.classes) {
			const token = sanitizeSingleLine(item, INSPECT_MAX_CLASS_LEN);
			if (token && !/\s/.test(token)) {
				cleaned.push(token);
				if (cleaned.length >= INSPECT_MAX_CLASSES) break;
			}
		}
		if (cleaned.length > 0) classes = cleaned;
	}

	return {
		found: true,
		...(selector !== undefined ? { selector } : {}),
		...(tagName !== undefined ? { tagName } : {}),
		...(id !== undefined ? { id } : {}),
		...(classes !== undefined ? { classes } : {}),
		...(text !== undefined ? { text } : {}),
		...(ariaLabel !== undefined ? { ariaLabel } : {}),
		...(box !== undefined ? { box } : {}),
	};
}

/**
 * Builds the read-only in-page `Runtime.evaluate` script for `browser.inspect`.
 * Maps normalized viewport ratios `(xRatio, yRatio)` in `[0, 1]` to CSS viewport pixels `(px, py)`,
 * calls `document.elementFromPoint(px, py)`, and builds a concise deterministic CSS selector + geometry.
 */
export function buildInspectExpression(xRatio: number, yRatio: number, fallbackWidth: number, fallbackHeight: number): string {
	const nx = Number.isFinite(xRatio) ? Math.min(1, Math.max(0, xRatio)) : 0;
	const ny = Number.isFinite(yRatio) ? Math.min(1, Math.max(0, yRatio)) : 0;
	const fw = Number.isFinite(fallbackWidth) && fallbackWidth > 0 ? Math.round(fallbackWidth) : DEFAULT_MAX_WIDTH;
	const fh = Number.isFinite(fallbackHeight) && fallbackHeight > 0 ? Math.round(fallbackHeight) : DEFAULT_MAX_HEIGHT;
	return `((nx, ny, fw, fh) => {
try {
	if (typeof document === "undefined" || typeof document.elementFromPoint !== "function") return { found: false };
	const docEl = document.documentElement;
	const vw = (typeof window !== "undefined" && typeof window.innerWidth === "number" && window.innerWidth > 0)
		? window.innerWidth
		: (docEl && typeof docEl.clientWidth === "number" && docEl.clientWidth > 0 ? docEl.clientWidth : fw);
	const vh = (typeof window !== "undefined" && typeof window.innerHeight === "number" && window.innerHeight > 0)
		? window.innerHeight
		: (docEl && typeof docEl.clientHeight === "number" && docEl.clientHeight > 0 ? docEl.clientHeight : fh);
	if (!(vw > 0 && vh > 0)) return { found: false };
	const px = Math.min(Math.max(0, nx * vw), Math.max(0, vw - 1));
	const py = Math.min(Math.max(0, ny * vh), Math.max(0, vh - 1));
	const el = document.elementFromPoint(px, py);
	if (!el || typeof el.tagName !== "string") return { found: false };
	const cleanLine = (v, max) => {
		if (typeof v !== "string" || v.length === 0) return "";
		const trimmed = v.trim();
		if (!trimmed) return "";
		const bounded = trimmed.length > max * 4 ? trimmed.slice(0, max * 4) : trimmed;
		return bounded.replace(/[\\x00-\\x1f\\x7f-\\x9f]/g, " ").replace(/\\s+/g, " ").trim().slice(0, max).trim();
	};
	const escapeCss = (raw) => {
		if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(raw);
		return String(raw).replace(/(^[0-9]|^-[0-9]|[^a-zA-Z0-9_-])/g, (ch) => "\\\\" + ch);
	};
	const isUnique = (sel) => {
		if (!sel || typeof document.querySelectorAll !== "function") return false;
		try {
			return document.querySelectorAll(sel).length === 1;
		} catch {
			return false;
		}
	};
	const getClasses = (node) => {
		const out = [];
		if (node.classList && typeof node.classList.length === "number") {
			for (let i = 0; i < node.classList.length; i++) {
				const token = cleanLine(String(node.classList[i] ?? ""), 128);
				if (token && !/\\s/.test(token)) out.push(token);
			}
			return out;
		}
		const raw = typeof node.className === "string"
			? node.className
			: (node.className && typeof node.className.baseVal === "string" ? node.className.baseVal : "");
		for (const part of raw.trim().split(/\\s+/)) {
			const token = cleanLine(part, 128);
			if (token && !/\\s/.test(token)) out.push(token);
		}
		return out;
	};
	const nthOfType = (node) => {
		const parent = node.parentElement;
		if (!parent || !parent.children) return 0;
		const tag = String(node.tagName || "").toLowerCase();
		let index = 0;
		let total = 0;
		for (let i = 0; i < parent.children.length; i++) {
			const sibling = parent.children[i];
			if (sibling && String(sibling.tagName || "").toLowerCase() === tag) {
				total++;
				if (sibling === node) index = total;
			}
		}
		return total > 1 && index > 0 ? index : 0;
	};
	const buildSegment = (node, maxClasses) => {
		const t = String(node.tagName || "").toLowerCase();
		const cls = getClasses(node).slice(0, maxClasses);
		return t + cls.map((c) => "." + escapeCss(c)).join("");
	};
	const buildSelector = (target) => {
		const targetTag = String(target.tagName || "").toLowerCase();
		const rawTargetId = typeof target.id === "string" ? target.id : "";
		if (rawTargetId && rawTargetId === rawTargetId.trim() && !/\\s/.test(rawTargetId)) {
			const idSel = "#" + escapeCss(rawTargetId);
			if (idSel.length <= 256 && isUnique(idSel)) return idSel;
		}
		const targetClasses = getClasses(target);
		if (targetClasses.length >= 1) {
			const oneClass = targetTag + "." + escapeCss(targetClasses[0]);
			if (oneClass.length <= 256 && isUnique(oneClass)) return oneClass;
		}
		const selfSeg = buildSegment(target, 2);
		if (selfSeg.length <= 256 && isUnique(selfSeg)) return selfSeg;
		const chain = [{ node: target, seg: selfSeg, anchored: false }];
		let cur = target.parentElement;
		while (cur && chain.length < 4) {
			const curTag = String(cur.tagName || "").toLowerCase();
			if (curTag === "html") break;
			const rawCurId = typeof cur.id === "string" ? cur.id : "";
			if (rawCurId && rawCurId === rawCurId.trim() && !/\\s/.test(rawCurId)) {
				const idSel = "#" + escapeCss(rawCurId);
				if (idSel.length <= 256 && isUnique(idSel)) {
					chain.unshift({ node: cur, seg: idSel, anchored: true });
					break;
				}
			}
			chain.unshift({ node: cur, seg: buildSegment(cur, 2), anchored: false });
			const candidate = chain.map((item) => item.seg).join(" > ");
			if (candidate.length <= 256 && isUnique(candidate)) return candidate;
			if (curTag === "body") break;
			cur = cur.parentElement;
		}
		let candidate = chain.map((item) => item.seg).join(" > ");
		if (!isUnique(candidate)) {
			for (let i = chain.length - 1; i >= 0; i--) {
				if (chain[i].anchored) continue;
				const nth = nthOfType(chain[i].node);
				if (nth > 0) {
					chain[i].seg = chain[i].seg + ":nth-of-type(" + nth + ")";
					candidate = chain.map((item) => item.seg).join(" > ");
					if (candidate.length <= 256 && isUnique(candidate)) return candidate;
				}
			}
		}
		while (chain.length > 1 && chain.map((item) => item.seg).join(" > ").length > 256) {
			chain.shift();
		}
		candidate = chain.map((item) => item.seg).join(" > ");
		if (candidate.length <= 256) return candidate;
		if (targetClasses.length >= 1) {
			const fallbackOne = targetTag + "." + escapeCss(targetClasses[0]);
			if (fallbackOne.length <= 256) return fallbackOne;
		}
		return targetTag.slice(0, 256);
	};
	const tagName = String(el.tagName || "").toLowerCase();
	const id = cleanLine(typeof el.id === "string" ? el.id : "", 128);
	const classes = getClasses(el).slice(0, 8);
	const ariaLabel = typeof el.getAttribute === "function" ? cleanLine(el.getAttribute("aria-label") ?? "", 160) : "";
	const isPassword = tagName === "input" && typeof el.type === "string" && el.type.toLowerCase() === "password";
	let rawText = "";
	if (!isPassword && (tagName === "input" || tagName === "textarea") && typeof el.value === "string" && el.value.trim()) {
		rawText = el.value;
	} else if (tagName === "select" && el.options && typeof el.selectedIndex === "number" && el.options[el.selectedIndex]) {
		rawText = String(el.options[el.selectedIndex].text || el.value || "");
	} else if (typeof el.innerText === "string" && el.innerText.trim()) {
		rawText = el.innerText;
	} else if (typeof el.textContent === "string" && el.textContent.trim()) {
		rawText = el.textContent;
	}
	const text = cleanLine(rawText, 200);
	let box;
	if (typeof el.getBoundingClientRect === "function") {
		const rect = el.getBoundingClientRect();
		if (rect) {
			const rLeft = Number.isFinite(rect.left) ? rect.left : rect.x;
			const rTop = Number.isFinite(rect.top) ? rect.top : rect.y;
			const rRight = Number.isFinite(rect.right) ? rect.right : (Number.isFinite(rLeft) && Number.isFinite(rect.width) ? rLeft + rect.width : NaN);
			const rBottom = Number.isFinite(rect.bottom) ? rect.bottom : (Number.isFinite(rTop) && Number.isFinite(rect.height) ? rTop + rect.height : NaN);
			if (Number.isFinite(rLeft) && Number.isFinite(rTop) && Number.isFinite(rRight) && Number.isFinite(rBottom)) {
				const left = Math.max(0, Math.min(vw, rLeft));
				const top = Math.max(0, Math.min(vh, rTop));
				const right = Math.max(left, Math.min(vw, rRight));
				const bottom = Math.max(top, Math.min(vh, rBottom));
				box = {
					x: left / vw,
					y: top / vh,
					width: (right - left) / vw,
					height: (bottom - top) / vh,
				};
			}
		}
	}
	const selector = buildSelector(el);
	return {
		found: true,
		...(selector ? { selector } : {}),
		...(tagName ? { tagName } : {}),
		...(id ? { id } : {}),
		...(classes.length > 0 ? { classes } : {}),
		...(text ? { text } : {}),
		...(ariaLabel ? { ariaLabel } : {}),
		...(box ? { box } : {}),
	};
} catch {
	return { found: false };
}
})(${nx}, ${ny}, ${fw}, ${fh})`;
}

async function awaitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			promise,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

class WebSocketBrowserCdpClient implements BrowserCdpClient {
	#ws: WebSocket;
	#nextId = 1;
	#pending = new Map<
		number,
		{ resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
	>();
	#listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
	#closed = false;

	constructor(ws: WebSocket) {
		this.#ws = ws;
		ws.on("message", (raw) => {
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(raw.toString()) as Record<string, unknown>;
			} catch {
				return;
			}
			if (typeof msg.id === "number") {
				const pending = this.#pending.get(msg.id);
				if (!pending) return;
				this.#pending.delete(msg.id);
				clearTimeout(pending.timer);
				const err = msg.error as { message?: unknown } | undefined;
				if (err && typeof err === "object") {
					pending.reject(new Error(typeof err.message === "string" ? err.message : "CDP error"));
				} else {
					pending.resolve((msg.result as Record<string, unknown> | undefined) ?? {});
				}
				return;
			}
			if (typeof msg.method === "string") {
				const params = (msg.params as Record<string, unknown> | undefined) ?? {};
				for (const listener of [...this.#listeners]) {
					try {
						listener(msg.method, params);
					} catch {
						// Isolate listener errors.
					}
				}
			}
		});
		ws.on("close", () => this.#rejectAll(new Error("CDP WebSocket closed")));
		ws.on("error", (error) => this.#rejectAll(error instanceof Error ? error : new Error(String(error))));
	}

	send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (this.#closed || this.#ws.readyState !== WebSocket.OPEN) {
			return Promise.reject(new Error("CDP WebSocket is not open"));
		}
		const id = this.#nextId++;
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`CDP request timed out: ${method}`));
			}, CDP_REQUEST_TIMEOUT_MS);
			timer.unref?.();
			this.#pending.set(id, { resolve, reject, timer });
			try {
				this.#ws.send(JSON.stringify({ id, method, params: params ?? {} }));
			} catch (error) {
				clearTimeout(timer);
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#rejectAll(new Error("CDP client closed"));
		try {
			this.#ws.close();
		} catch {
			// Ignore close errors.
		}
	}

	#rejectAll(error: Error): void {
		for (const [, pending] of this.#pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#pending.clear();
	}
}

async function defaultConnectCdp(wsUrl: string): Promise<BrowserCdpClient> {
	const parsed = assertLoopbackCdpUrl(wsUrl);
	if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
		throw new NodeError("permission_denied", `expected ws(s) CDP URL, got ${parsed.protocol}`);
	}
	return await new Promise<BrowserCdpClient>((resolve, reject) => {
		const ws = new WebSocket(parsed.toString());
		const onOpen = () => {
			ws.off("error", onError);
			resolve(new WebSocketBrowserCdpClient(ws));
		};
		const onError = (error: Error) => {
			ws.off("open", onOpen);
			reject(new NodeError("io", `failed to connect to CDP target: ${error.message}`));
		};
		ws.once("open", onOpen);
		ws.once("error", onError);
	});
}

async function queryLoopbackCdpHttpTarget(
	baseHttpUrl: URL,
	browserSession: string,
): Promise<{ wsUrl: string; url?: string; title?: string } | undefined> {
	const listUrl = new URL("/json/list", baseHttpUrl);
	const response = await fetch(listUrl.toString());
	if (!response.ok) return undefined;
	const targets = (await response.json()) as Array<{
		type?: string;
		url?: string;
		title?: string;
		webSocketDebuggerUrl?: string;
	}>;
	if (!Array.isArray(targets)) return undefined;
	const pages = targets.filter((t) => typeof t?.webSocketDebuggerUrl === "string" && (t.type === "page" || !t.type));
	const preferred = pages.find((t) => t.title?.includes(browserSession) || t.url?.includes(browserSession)) ?? pages[0];
	if (!preferred?.webSocketDebuggerUrl) return undefined;
	assertLoopbackCdpUrl(preferred.webSocketDebuggerUrl);
	return {
		wsUrl: preferred.webSocketDebuggerUrl,
		...(typeof preferred.url === "string" ? { url: preferred.url } : {}),
		...(typeof preferred.title === "string" ? { title: preferred.title } : {}),
	};
}

export class BrowserManager {
	#options: BrowserManagerOptions;
	#log: (line: string) => void;
	#sessions = new Map<string, BrowserSession>();
	#connecting = new Map<string, Promise<BrowserSession>>();
	#leases = new Map<string, ActiveLease>();
	#leaseNonce = 0;

	constructor(options: BrowserManagerOptions) {
		this.#options = options;
		this.#log = options.log ?? (() => {});
	}

	/** Returns true while any BrowserTab viewer, connection attempt, or interactive lease is active. */
	hasActiveSession(): boolean {
		return this.#leases.size > 0 || this.#sessions.size > 0 || this.#connecting.size > 0;
	}

	async attach(
		peer: BrowserPeer,
		params: { agentId: string; maxWidth?: number; maxHeight?: number; quality?: number },
	): Promise<Results["browser.attach"]> {
		const resolved = this.#options.resolveAgent(params.agentId);
		if (!resolved) {
			throw new NodeError("not_found", `unknown or unowned agent: ${params.agentId}`);
		}

		let session = this.#sessions.get(params.agentId);
		if (!session) {
			let pending = this.#connecting.get(params.agentId);
			if (!pending) {
				pending = this.#openSession(resolved, params);
				this.#connecting.set(params.agentId, pending);
			}
			try {
				session = await pending;
			} finally {
				if (this.#connecting.get(params.agentId) === pending) {
					this.#connecting.delete(params.agentId);
				}
			}
		}

		if (session.closed) {
			throw new NodeError("io", `browser session closed during attach: ${params.agentId}`);
		}

		if (!session.viewers.has(peer)) {
			session.viewers.set(peer, {
				peer,
				credits: BROWSER_VIEWER_CREDITS,
				inFlightSeqs: new Set<number>(),
				lastAckedSeq: 0,
			});
		}

		const lease = this.#getValidLease(resolved.sessionId);
		const leaseHeldBySelf = lease ? this.#isLeaseHeldByPeer(lease, peer) : false;

		return {
			agentId: params.agentId,
			attached: true,
			mode: "view_only",
			...(session.width !== undefined ? { width: session.width } : {}),
			...(session.height !== undefined ? { height: session.height } : {}),
			...(session.url !== undefined ? { url: session.url } : {}),
			...(session.title !== undefined ? { title: session.title } : {}),
			leaseActive: Boolean(lease?.record.active),
			leaseHeldBySelf,
		};
	}

	detach(peer: BrowserPeer, agentId: string): void {
		const session = this.#sessions.get(agentId);
		if (!session) {
			const resolved = this.#options.resolveAgent(agentId);
			if (resolved) {
				const lease = this.#leases.get(resolved.sessionId);
				if (lease && this.#isLeaseHeldByPeer(lease, peer)) {
					this.#releaseLease(resolved.sessionId, "viewer_detached");
				}
			}
			return;
		}

		session.viewers.delete(peer);
		const lease = this.#leases.get(session.sessionId);
		if (lease && this.#isLeaseHeldByPeer(lease, peer)) {
			this.#releaseLease(session.sessionId, "viewer_detached");
		}

		if (session.viewers.size === 0) {
			this.#closeSession(session);
		}
	}

	detachPeer(peer: BrowserPeer): void {
		for (const [agentId, session] of [...this.#sessions]) {
			if (session.viewers.has(peer)) {
				this.detach(peer, agentId);
			}
		}
		for (const [sessionId, lease] of [...this.#leases]) {
			if (this.#isLeaseHeldByPeer(lease, peer)) {
				this.#releaseLease(sessionId, "viewer_detached");
			}
		}
	}

	ack(peer: BrowserPeer, agentId: string, frameSeq: number): void {
		const session = this.#sessions.get(agentId);
		if (!session || session.closed) return;
		const viewer = session.viewers.get(peer);
		if (!viewer) return;

		let restored = 0;
		for (const seq of [...viewer.inFlightSeqs]) {
			if (seq <= frameSeq) {
				viewer.inFlightSeqs.delete(seq);
				restored++;
			}
		}
		if (restored > 0) {
			viewer.credits = Math.min(BROWSER_VIEWER_CREDITS, viewer.credits + restored);
		} else if (frameSeq > viewer.lastAckedSeq && viewer.credits < BROWSER_VIEWER_CREDITS) {
			viewer.credits = Math.min(BROWSER_VIEWER_CREDITS, viewer.credits + 1);
		}
		if (frameSeq > viewer.lastAckedSeq) {
			viewer.lastAckedSeq = frameSeq;
		}

		for (const [pendingSeq, pending] of [...session.pendingAcks]) {
			if (pendingSeq <= frameSeq) {
				this.#ackCdpFrame(session, pending);
			}
		}
	}

	async control(
		peer: BrowserPeer,
		params: { agentId: string; mode: ControlMode; pauseRun?: boolean },
	): Promise<Results["browser.control"]> {
		const resolved = this.#options.resolveAgent(params.agentId);
		if (!resolved) {
			throw new NodeError("not_found", `unknown or unowned agent: ${params.agentId}`);
		}
		const { sessionId } = resolved;

		if (params.mode === "view_only") {
			const existing = this.#getValidLease(sessionId);
			if (existing && !this.#isLeaseHeldByPeer(existing, peer)) {
				throw new NodeError("permission_denied", "interactive browser lease is held by another viewer");
			}
			if (existing) {
				this.#releaseLease(sessionId, "released");
			} else {
				this.#broadcastLeaseState(
					params.agentId,
					{
						type: "browser.lease_state",
						agentId: params.agentId,
						mode: "view_only",
						active: false,
						reason: "released",
					},
					peer,
				);
			}
			return { agentId: params.agentId, mode: "view_only" };
		}

		// mode === "interactive"
		const existing = this.#getValidLease(sessionId);
		if (existing && !this.#isLeaseHeldByPeer(existing, peer)) {
			throw new NodeError("busy", "another viewer already holds interactive browser control");
		}
		if (existing?.expiryTimer !== undefined) {
			clearTimeout(existing.expiryTimer);
		}
		if (existing?.diskRefreshTimer !== undefined) {
			clearTimeout(existing.diskRefreshTimer);
		}

		const now = Date.now();
		const expiresAt = now + BROWSER_LEASE_TTL_MS;
		const record: BrowserLeaseRecord = {
			active: true,
			sessionId,
			browserSession: toBrowserSessionName(sessionId),
			...(peer.clientFingerprint ? { holderFingerprint: peer.clientFingerprint } : {}),
			...(peer.clientLabel ? { holderLabel: peer.clientLabel } : {}),
			acquiredAt: now,
			expiresAt,
		};

		const leasePath = this.#leasePath(sessionId);
		writeAtomic(leasePath, `${JSON.stringify(record, null, 2)}\n`, 0o600);

		const nonce = ++this.#leaseNonce;
		const lease: ActiveLease = {
			agentId: params.agentId,
			sessionId,
			leasePath,
			holderPeer: peer,
			record,
			readyForInput: false,
			nonce,
			expiryTimer: undefined,
			lastDiskWriteAt: now,
			diskRefreshTimer: undefined,
			diskWriteInFlight: false,
		};
		this.#leases.set(sessionId, lease);

		// Fence immediately so no new agent_browser calls start while in-flight calls drain.
		this.#options.onLeaseChanged?.(sessionId, { ...record });

		if (this.#options.drainAgentBrowserCalls) {
			await awaitWithTimeout(this.#options.drainAgentBrowserCalls(sessionId, BROWSER_LEASE_DRAIN_MS), BROWSER_LEASE_DRAIN_MS);
		}

		const current = this.#leases.get(sessionId);
		if (!current || current.nonce !== nonce || peer.closed) {
			throw new NodeError("permission_denied", "browser lease was revoked before control became active");
		}

		current.readyForInput = true;
		this.#armLeaseExpiry(current);

		this.#broadcastLeaseState(
			params.agentId,
			{
				type: "browser.lease_state",
				agentId: params.agentId,
				mode: "interactive",
				active: true,
				...(record.holderFingerprint ? { holderFingerprint: record.holderFingerprint } : {}),
				...(record.holderLabel ? { holderLabel: record.holderLabel } : {}),
				expiresAt: record.expiresAt,
			},
			peer,
		);

		const leaseHolder = record.holderLabel ?? record.holderFingerprint;
		return {
			agentId: params.agentId,
			mode: "interactive",
			...(leaseHolder ? { leaseHolder } : {}),
			expiresAt: record.expiresAt,
		};
	}

	async input(peer: BrowserPeer, agentId: string, event: BrowserInputEvent): Promise<void> {
		const session = this.#sessions.get(agentId);
		const resolved = this.#options.resolveAgent(agentId);
		if (!resolved || !session || session.closed) {
			throw new NodeError("not_found", `no active browser session for agent: ${agentId}`);
		}

		const lease = this.#getValidLease(resolved.sessionId);
		if (!lease?.readyForInput || !this.#isLeaseHeldByPeer(lease, peer)) {
			throw new NodeError("permission_denied", "interactive browser lease is required for input");
		}

		this.#refreshLeaseActivity(lease);

		if (event.kind === "mouse") {
			const modifiers = event.modifiers ?? 0;
			const base = { x: event.x, y: event.y, modifiers };
			const btn = { ...base, button: event.button ?? "left", clickCount: event.clickCount ?? 1 };
			if (event.action === "move") {
				await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...base });
			} else if (event.action === "down" || event.action === "up") {
				await session.cdp.send("Input.dispatchMouseEvent", {
					type: event.action === "down" ? "mousePressed" : "mouseReleased",
					...btn,
				});
			} else if (event.action === "click") {
				await session.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...btn });
				await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...btn });
			}
			return;
		}

		if (event.kind === "wheel") {
			await session.cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x: event.x,
				y: event.y,
				deltaX: event.deltaX,
				deltaY: event.deltaY,
				modifiers: event.modifiers ?? 0,
			});
			return;
		}

		if (event.kind === "key") {
			const cdpType = event.action === "down" ? "keyDown" : event.action === "up" ? "keyUp" : event.action === "char" ? "char" : undefined;
			if (cdpType) {
				const text = event.action === "char" ? (event.text ?? event.key) : event.action === "down" ? event.text : undefined;
				await session.cdp.send("Input.dispatchKeyEvent", {
					type: cdpType,
					key: event.key,
					...(event.code ? { code: event.code } : {}),
					...(text !== undefined ? { text } : {}),
					modifiers: event.modifiers ?? 0,
				});
			}
			return;
		}

		if (event.kind === "navigate") {
			if (event.action === "goto") {
				if (!event.url) {
					throw new NodeError("invalid", "navigate goto requires url");
				}
				await session.cdp.send("Page.navigate", { url: event.url });
			} else if (event.action === "reload") {
				await session.cdp.send("Page.reload", {});
			} else if (event.action === "back" || event.action === "forward") {
				const history = await session.cdp.send("Page.getNavigationHistory", {});
				const currentIndex = typeof history.currentIndex === "number" ? history.currentIndex : -1;
				const entries = Array.isArray(history.entries) ? (history.entries as Array<{ id?: number }>) : [];
				const targetIndex = event.action === "back" ? currentIndex - 1 : currentIndex + 1;
				const entry = targetIndex >= 0 && targetIndex < entries.length ? entries[targetIndex] : undefined;
				if (entry && typeof entry.id === "number") {
					await session.cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id });
				}
			}
		}
	}

	async inspect(peer: BrowserPeer, params: { agentId: string; x: number; y: number }): Promise<Results["browser.inspect"]> {
		if (
			typeof params.x !== "number" ||
			typeof params.y !== "number" ||
			!Number.isFinite(params.x) ||
			!Number.isFinite(params.y) ||
			params.x < 0 ||
			params.x > 1 ||
			params.y < 0 ||
			params.y > 1
		) {
			throw new NodeError("invalid", "browser.inspect coordinates x and y must be finite ratios in [0, 1]");
		}

		const resolved = this.#options.resolveAgent(params.agentId);
		if (!resolved) {
			throw new NodeError("not_found", `unknown or unowned agent: ${params.agentId}`);
		}

		const session = this.#sessions.get(params.agentId);
		if (!session || session.closed) {
			return { found: false };
		}

		if (!session.viewers.has(peer)) {
			throw new NodeError("permission_denied", `peer must be attached to browser session: ${params.agentId}`);
		}

		const expression = buildInspectExpression(
			params.x,
			params.y,
			session.width ?? session.maxWidth,
			session.height ?? session.maxHeight,
		);

		try {
			const response = await session.cdp.send("Runtime.evaluate", {
				expression,
				returnByValue: true,
				awaitPromise: false,
				userGesture: false,
				silent: true,
			});
			if (response.exceptionDetails !== undefined) {
				return { found: false };
			}
			const resultObj = response.result as { value?: unknown } | undefined;
			return normalizeInspectResult(resultObj?.value);
		} catch (error) {
			this.#log(`browser[${params.agentId}]: inspect failed: ${error instanceof Error ? error.message : String(error)}`);
			return { found: false };
		}
	}

	#evictMatchingPeers(
		matchLease: (lease: ActiveLease) => boolean,
		matchPeer: (peer: BrowserPeer) => boolean,
		reason: string,
	): void {
		for (const [sessionId, lease] of [...this.#leases]) {
			if (matchLease(lease)) this.#releaseLease(sessionId, reason);
		}
		for (const [agentId, session] of [...this.#sessions]) {
			for (const viewerPeer of [...session.viewers.keys()]) {
				if (matchPeer(viewerPeer)) this.detach(viewerPeer, agentId);
			}
		}
	}

	revokeFingerprint(fingerprint: string, reason: string): void {
		this.#evictMatchingPeers(
			(lease) => lease.record.holderFingerprint === fingerprint || lease.holderPeer.clientFingerprint === fingerprint,
			(peer) => peer.clientFingerprint === fingerprint,
			reason,
		);
	}

	suspendChannel(channelId: string, reason: string): void {
		this.#evictMatchingPeers(
			(lease) => lease.holderPeer.channelId === channelId,
			(peer) => peer.channelId === channelId,
			reason,
		);
	}

	getActiveLease(sessionId: string): BrowserLeaseRecord | undefined {
		const lease = this.#getValidLease(sessionId);
		return lease ? { ...lease.record } : undefined;
	}

	getAllActiveLeases(): Map<string, BrowserLeaseRecord> {
		const result = new Map<string, BrowserLeaseRecord>();
		for (const sessionId of [...this.#leases.keys()]) {
			const lease = this.#getValidLease(sessionId);
			if (lease) {
				result.set(sessionId, { ...lease.record });
			}
		}
		return result;
	}

	dispose(): void {
		for (const sessionId of [...this.#leases.keys()]) {
			this.#releaseLease(sessionId, "disposed");
		}
		for (const session of [...this.#sessions.values()]) {
			this.#closeSession(session);
		}
		this.#sessions.clear();
		this.#connecting.clear();
	}

	// -----------------------------------------------------------------------------------------------------------
	// Internals

	#leasePath(sessionId: string): string {
		return join(this.#options.paths.leasesDir, `browser-${sanitizeLeaseSegment(sessionId)}.json`);
	}

	#isLeaseHeldByPeer(lease: ActiveLease, peer: BrowserPeer): boolean {
		if (lease.holderPeer === peer) return true;
		if (peer.clientFingerprint && lease.record.holderFingerprint && peer.clientFingerprint === lease.record.holderFingerprint) {
			if (!peer.channelId || !lease.holderPeer.channelId || peer.channelId === lease.holderPeer.channelId) {
				return true;
			}
		}
		return false;
	}

	#getValidLease(sessionId: string): ActiveLease | undefined {
		const lease = this.#leases.get(sessionId);
		if (!lease) return undefined;
		if (lease.record.expiresAt !== undefined && lease.record.expiresAt <= Date.now()) {
			this.#releaseLease(sessionId, "expired");
			return undefined;
		}
		return lease;
	}

	#armLeaseExpiry(lease: ActiveLease): void {
		if (lease.expiryTimer !== undefined) {
			clearTimeout(lease.expiryTimer);
		}
		const delay = Math.max(0, (lease.record.expiresAt ?? Date.now() + BROWSER_LEASE_TTL_MS) - Date.now());
		const timer = setTimeout(() => {
			const current = this.#leases.get(lease.sessionId);
			if (current && current.nonce === lease.nonce) {
				this.#releaseLease(lease.sessionId, "expired");
			}
		}, delay);
		timer.unref?.();
		lease.expiryTimer = timer;
	}

	#refreshLeaseActivity(lease: ActiveLease): void {
		const now = Date.now();
		const nextExpiry = now + BROWSER_LEASE_TTL_MS;
		lease.record = {
			...lease.record,
			expiresAt: nextExpiry,
		};
		this.#armLeaseExpiry(lease);
		const refreshMs = this.#options.leaseDiskRefreshMs ?? BROWSER_LEASE_DISK_REFRESH_MS;
		const elapsed = now - lease.lastDiskWriteAt;
		if (elapsed >= refreshMs) {
			if (lease.diskRefreshTimer !== undefined) {
				clearTimeout(lease.diskRefreshTimer);
				lease.diskRefreshTimer = undefined;
			}
			this.#persistLeaseAsync(lease);
		} else if (lease.diskRefreshTimer === undefined) {
			const timer = setTimeout(() => {
				lease.diskRefreshTimer = undefined;
				const current = this.#leases.get(lease.sessionId);
				if (current && current.nonce === lease.nonce) {
					this.#persistLeaseAsync(current);
				}
			}, refreshMs - elapsed);
			timer.unref?.();
			lease.diskRefreshTimer = timer;
		}
	}

	#persistLeaseAsync(lease: ActiveLease): void {
		if (lease.diskWriteInFlight) return;
		const current = this.#leases.get(lease.sessionId);
		if (!current || current.nonce !== lease.nonce) return;
		lease.diskWriteInFlight = true;
		lease.lastDiskWriteAt = Date.now();
		const payload = `${JSON.stringify(lease.record, null, 2)}\n`;
		const tmp = `${lease.leasePath}.${process.pid}.${lease.nonce}.${lease.lastDiskWriteAt}.tmp`;
		void (async () => {
			try {
				await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
				const live = this.#leases.get(lease.sessionId);
				if (!live || live.nonce !== lease.nonce) {
					await unlink(tmp).catch(() => {});
					return;
				}
				// Perform the final rename synchronously right after the nonce check so `#releaseLease`
				// / `#acquireLease` cannot interleave and resurrect or overwrite a released/newer lease.
				renameSync(tmp, lease.leasePath);
			} catch {
				await unlink(tmp).catch(() => {});
			} finally {
				lease.diskWriteInFlight = false;
			}
		})();
	}

	#releaseLease(sessionId: string, reason: string): void {
		const lease = this.#leases.get(sessionId);
		if (!lease) return;
		this.#leases.delete(sessionId);
		if (lease.expiryTimer !== undefined) {
			clearTimeout(lease.expiryTimer);
			lease.expiryTimer = undefined;
		}
		if (lease.diskRefreshTimer !== undefined) {
			clearTimeout(lease.diskRefreshTimer);
			lease.diskRefreshTimer = undefined;
		}
		try {
			rmSync(lease.leasePath, { force: true });
		} catch {
			// Ignore ENOENT / unlink races.
		}
		this.#options.onLeaseChanged?.(sessionId, undefined);
		this.#broadcastLeaseState(
			lease.agentId,
			{
				type: "browser.lease_state",
				agentId: lease.agentId,
				mode: "view_only",
				active: false,
				reason,
			},
			lease.holderPeer,
		);
	}

	#broadcastLeaseState(agentId: string, event: Extract<NodeEvent, { type: "browser.lease_state" }>, extraPeer?: BrowserPeer): void {
		const notified = new Set<BrowserPeer>();
		const session = this.#sessions.get(agentId);
		if (session) {
			for (const viewerPeer of session.viewers.keys()) {
				notified.add(viewerPeer);
				if (!viewerPeer.closed) {
					viewerPeer.send(event);
				}
			}
		}
		if (extraPeer && !notified.has(extraPeer) && !extraPeer.closed) {
			extraPeer.send(event);
		}
	}

	async #discoverTarget(resolved: {
		agentId: string;
		sessionId: string;
		cdpUrl?: string;
	}): Promise<{ wsUrl: string; url?: string; title?: string }> {
		const browserSession = toBrowserSessionName(resolved.sessionId);

		if (resolved.cdpUrl) {
			const parsed = assertLoopbackCdpUrl(resolved.cdpUrl);
			if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
				return { wsUrl: parsed.toString() };
			}
			const discovered = await queryLoopbackCdpHttpTarget(parsed, browserSession);
			if (!discovered) {
				throw new NodeError("not_found", `no loopback CDP page target at ${resolved.cdpUrl}`);
			}
			return discovered;
		}

		if (this.#options.discoverCdpTarget) {
			const discovered = await this.#options.discoverCdpTarget(resolved.sessionId);
			if (!discovered) {
				throw new NodeError("not_found", `no active browser CDP target for agent ${resolved.agentId}`);
			}
			assertLoopbackCdpUrl(discovered.wsUrl);
			return discovered;
		}

		// Fallback: read agent-browser's loopback CDP record at $PIKA_NODE_HOME/run/browsers/<sessionId>.json.
		const browsersDir = join(this.#options.paths.run, "browsers");
		const candidates = [
			join(browsersDir, `${sanitizeLeaseSegment(resolved.sessionId)}.json`),
			join(browsersDir, `${sanitizeLeaseSegment(browserSession)}.json`),
		];
		for (const filePath of candidates) {
			if (!existsSync(filePath)) continue;
			let raw: Record<string, unknown>;
			try {
				raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (typeof raw.wsUrl === "string") {
				assertLoopbackCdpUrl(raw.wsUrl);
				return { wsUrl: raw.wsUrl };
			}
			const host = typeof raw.host === "string" ? raw.host : "127.0.0.1";
			const port = typeof raw.port === "number" ? raw.port : 0;
			if (!isLoopbackHostname(host)) {
				throw new NodeError("permission_denied", `non-loopback CDP host in browser record: ${host}`);
			}
			if (port > 0) {
				const base = assertLoopbackCdpUrl(`http://${host}:${port}`);
				const target = await queryLoopbackCdpHttpTarget(base, browserSession);
				if (target) return target;
			}
		}

		throw new NodeError("not_found", `no active browser CDP target for agent ${resolved.agentId}`);
	}

	async #openSession(
		resolved: { agentId: string; sessionId: string; cdpUrl?: string },
		params: { maxWidth?: number; maxHeight?: number; quality?: number },
	): Promise<BrowserSession> {
		const target = await this.#discoverTarget(resolved);
		const parsedWs = assertLoopbackCdpUrl(target.wsUrl);
		if (parsedWs.protocol !== "ws:" && parsedWs.protocol !== "wss:") {
			throw new NodeError("permission_denied", `CDP target must be a ws(s) loopback URL: ${target.wsUrl}`);
		}

		const connect = this.#options.connectCdp ?? defaultConnectCdp;
		const cdp = await connect(parsedWs.toString());

		const maxWidth = params.maxWidth ?? DEFAULT_MAX_WIDTH;
		const maxHeight = params.maxHeight ?? DEFAULT_MAX_HEIGHT;
		const quality = params.quality ?? DEFAULT_QUALITY;

		const session: BrowserSession = {
			agentId: resolved.agentId,
			sessionId: resolved.sessionId,
			cdp,
			unsubscribeEvent: () => {},
			viewers: new Map<BrowserPeer, ViewerState>(),
			pendingAcks: new Map<number, PendingCdpAck>(),
			frameSeq: 0,
			lastDeliveredAt: undefined,
			maxWidth,
			maxHeight,
			quality,
			width: undefined,
			height: undefined,
			url: target.url,
			title: target.title,
			reconfiguring: false,
			closed: false,
		};

		session.unsubscribeEvent = cdp.onEvent((method, eventParams) => {
			if (method === "Page.screencastFrame") {
				this.#onScreencastFrame(session, eventParams);
			} else if (method === "Page.frameNavigated") {
				const frame = eventParams.frame as { url?: unknown } | undefined;
				if (frame && typeof frame.url === "string") {
					session.url = frame.url;
				}
			}
		});

		try {
			await cdp.send("Page.startScreencast", {
				format: "jpeg",
				quality,
				maxWidth,
				maxHeight,
				everyNthFrame: 1,
			});
		} catch (error) {
			session.closed = true;
			session.unsubscribeEvent();
			cdp.close();
			throw error;
		}

		this.#sessions.set(resolved.agentId, session);
		return session;
	}

	#onScreencastFrame(session: BrowserSession, params: Record<string, unknown>): void {
		if (session.closed) return;
		const data = typeof params.data === "string" ? params.data : "";
		const cdpSessionId = typeof params.sessionId === "number" ? params.sessionId : 0;

		// Remove closed viewers opportunistically.
		for (const viewerPeer of [...session.viewers.keys()]) {
			if (viewerPeer.closed) {
				this.detach(viewerPeer, session.agentId);
			}
		}
		if (session.closed || session.viewers.size === 0) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: cdpSessionId }).catch(() => {});
			return;
		}

		if (!data) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: cdpSessionId }).catch(() => {});
			return;
		}

		// Enforce <= 256 KiB cap: step JPEG quality (and dimensions if already at min quality) down and drop oversized frames.
		const byteLength = base64DecodedBytes(data);
		if (byteLength > LIMITS.maxBrowserFrameBytes) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: cdpSessionId }).catch(() => {});
			this.#stepDownQuality(session, byteLength);
			return;
		}

		// Enforce <= 12 fps pacing.
		const now = Date.now();
		if (session.lastDeliveredAt !== undefined && now - session.lastDeliveredAt < MIN_FRAME_INTERVAL_MS) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: cdpSessionId }).catch(() => {});
			return;
		}

		const metadata = (params.metadata as Record<string, unknown> | undefined) ?? {};
		const clampDim = (val: unknown, fallback: number) =>
			Math.max(1, Math.min(8_192, Math.round(typeof val === "number" && val > 0 ? val : fallback)));
		const width = clampDim(metadata.deviceWidth, session.width ?? session.maxWidth);
		const height = clampDim(metadata.deviceHeight, session.height ?? session.maxHeight);
		session.width = width;
		session.height = height;

		const frameSeq = ++session.frameSeq;
		session.lastDeliveredAt = now;

		const frame: Extract<NodeEvent, { type: "browser.frame" }> = {
			type: "browser.frame",
			agentId: session.agentId,
			frameSeq,
			mimeType: "image/jpeg",
			data,
			width,
			height,
			timestamp: now,
			...(session.url !== undefined ? { url: session.url } : {}),
			...(session.title !== undefined ? { title: session.title } : {}),
		};

		for (const viewer of session.viewers.values()) {
			if (viewer.peer.closed || viewer.credits <= 0) {
				// Skip frozen/unacked viewers so fast viewers never stall.
				continue;
			}
			viewer.credits -= 1;
			viewer.inFlightSeqs.add(frameSeq);
			const deliveredViaRtc = this.#options.sendRtcBrowserFrame?.(viewer.peer, frame) ?? false;
			if (!deliveredViaRtc) {
				viewer.peer.send(frame);
			}
		}

		// Arm non-blocking 1,500 ms CDP ack timeout while >= 1 active viewer remains.
		const pending: PendingCdpAck = {
			frameSeq,
			cdpSessionId,
			acked: false,
			timer: undefined,
		};
		pending.timer = setTimeout(() => {
			if (!session.closed && session.viewers.size >= 1) {
				this.#ackCdpFrame(session, pending);
			}
		}, BROWSER_ACK_TIMEOUT_MS);
		pending.timer.unref?.();
		session.pendingAcks.set(frameSeq, pending);
	}

	#ackCdpFrame(session: BrowserSession, pending: PendingCdpAck): void {
		if (pending.acked) return;
		pending.acked = true;
		if (pending.timer !== undefined) {
			clearTimeout(pending.timer);
			pending.timer = undefined;
		}
		session.pendingAcks.delete(pending.frameSeq);
		if (!session.closed) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: pending.cdpSessionId }).catch(() => {});
		}
	}

	#stepDownQuality(session: BrowserSession, byteLength: number): void {
		if (session.reconfiguring || session.closed) return;
		let nextQuality = session.quality;
		let nextWidth = session.maxWidth;
		let nextHeight = session.maxHeight;

		if (session.quality > MIN_QUALITY) {
			nextQuality = Math.max(MIN_QUALITY, Math.floor(session.quality * 0.7));
			if (nextQuality === session.quality) nextQuality = Math.max(MIN_QUALITY, session.quality - 10);
		} else {
			nextWidth = Math.max(MIN_WIDTH, Math.floor(session.maxWidth * 0.75));
			nextHeight = Math.max(MIN_HEIGHT, Math.floor(session.maxHeight * 0.75));
		}

		if (nextQuality === session.quality && nextWidth === session.maxWidth && nextHeight === session.maxHeight) {
			this.#log(`browser[${session.agentId}]: dropped oversized frame (${byteLength} bytes) at minimum quality`);
			return;
		}

		session.quality = nextQuality;
		session.maxWidth = nextWidth;
		session.maxHeight = nextHeight;
		session.reconfiguring = true;
		this.#log(
			`browser[${session.agentId}]: frame ${byteLength}B > ${LIMITS.maxBrowserFrameBytes}B; stepping screencast to q=${nextQuality} ${nextWidth}x${nextHeight}`,
		);
		void session.cdp
			.send("Page.startScreencast", {
				format: "jpeg",
				quality: nextQuality,
				maxWidth: nextWidth,
				maxHeight: nextHeight,
				everyNthFrame: 1,
			})
			.catch(() => {})
			.finally(() => {
				session.reconfiguring = false;
			});
	}

	#closeSession(session: BrowserSession): void {
		if (session.closed) return;
		session.closed = true;
		this.#sessions.delete(session.agentId);
		for (const pending of session.pendingAcks.values()) {
			if (pending.timer !== undefined) {
				clearTimeout(pending.timer);
			}
		}
		session.pendingAcks.clear();
		session.unsubscribeEvent();
		void session.cdp.send("Page.stopScreencast", {}).catch(() => {});
		session.cdp.close();
	}
}
