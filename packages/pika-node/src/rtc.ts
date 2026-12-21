/**
 * E2E-authenticated parallel WebRTC (`rtc.*`) manager, `0 s` revocation fence, on-demand `pika-rtc-helper`
 * sidecar lifecycle, and `Human Input Lease` coordination (RFC-005 §3.1–3.4).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type ClientRole,
	type ControlMode,
	type DesktopCapability,
	type NodeEvent,
	type Results,
	type RtcIceServer,
	type RtcSessionState,
	type RtcTarget,
	verifySdpSingleFingerprint,
} from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";
import { type Paths, writeAtomic } from "./paths.ts";
import type { Config } from "./store.ts";

export const DESKTOP_LEASE_TTL_MS = 5 * 60_000;
export const DESKTOP_LEASE_DRAIN_MS = 3_000;
export const MAX_HUB_PONG_AGE_MS = 60_000;
export const TRANSIENT_RESUME_WINDOW_MS = 30_000;
export const MAX_RTC_SESSIONS = 32;

const DESKTOP_LEASE_DISK_REFRESH_MS = 15_000;
const MAX_HELPER_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_HELPER_STDERR_BYTES = 256 * 1024;
const DEFAULT_MAX_RELAY_BITRATE_BPS = 8_000_000;
const DEFAULT_IDLE_TIMEOUT_SEC = 3_600;
const HELPER_IDLE_EXIT_MS = 3_000;
const HELPER_SHUTDOWN_KILL_GRACE_MS = 5_000;

export type RtcDataChannelName = "pika-term/1" | "pika-browser/1" | "desktop-input/1";

export interface RtcPeer {
	readonly name: string;
	readonly closed: boolean;
	readonly channelId: string;
	readonly clientFingerprint: string;
	readonly clientLabel?: string;
	readonly role: ClientRole;
	send(message: NodeEvent): void;
}

export interface DesktopLeaseRecord {
	active: boolean;
	holderFingerprint?: string;
	holderLabel?: string;
	acquiredAt?: number;
	expiresAt?: number;
	reason?: string;
}

export interface RtcHelperTransport {
	send(msg: Record<string, unknown>): void;
	onMessage(listener: (msg: Record<string, unknown>) => void): () => void;
	onExit(listener: (code: number | null, signal: string | null) => void): () => void;
	kill(signal?: NodeJS.Signals): void;
	buffered?(): number;
	readonly pid?: number;
}

export interface RtcKeysReleasedEvent {
	rtcId: string;
	reason: string;
	keys: string[];
	buttons: string[];
}

export interface RtcStats {
	activeCount: number;
	candidateType?: string;
	p2pBytes: number;
	turnBytes: number;
	helperPid?: number;
}

export interface RtcManagerOptions {
	paths: Paths;
	config: () => Config;
	lastHubPongAt: () => number;
	drainAgentDesktopCalls?: (timeoutMs: number) => Promise<void>;
	onDesktopLeaseChanged?: (lease: DesktopLeaseRecord | undefined) => void;
	onTerminalDataChannel?: (peer: RtcPeer, rtcId: string, data: Buffer) => void;
	onKeysReleased?: (event: RtcKeysReleasedEvent) => void;
	spawnHelper?: () => RtcHelperTransport;
	leaseDiskRefreshMs?: number;
	log?: (line: string) => void;
}

interface RtcSession {
	rtcId: string;
	parentChannelId: string;
	clientFingerprint: string;
	peer: RtcPeer;
	generation: number;
	permittedTargets: RtcTarget[];
	state: RtcSessionState;
	desktopMode: ControlMode;
	suspended: boolean;
	suspendedAt: number | undefined;
	revoked: boolean;
	graceTimer: NodeJS.Timeout | undefined;
	localDtlsSha256: string | undefined;
	remoteDtlsSha256: string | undefined;
	candidateType: string | undefined;
	p2pBytes: number;
	turnBytes: number;
	openChannels: Set<string>;
}

interface ActiveDesktopLease {
	rtcId: string;
	leasePath: string;
	record: DesktopLeaseRecord;
	readyForInput: boolean;
	nonce: number;
	expiryTimer: NodeJS.Timeout | undefined;
	lastDiskWriteAt: number;
	diskRefreshTimer: NodeJS.Timeout | undefined;
	diskWriteInFlight: boolean;
}

interface HelperBinding {
	transport: RtcHelperTransport;
	unsubMessage: () => void;
	unsubExit: () => void;
}

const newRtcId = (): string => randomBytes(9).toString("base64url");

function toTransportKind(candidateType: string | undefined): "p2p" | "relay" | "unknown" | undefined {
	if (!candidateType) return undefined;
	if (candidateType === "relay") return "relay";
	if (candidateType === "host" || candidateType === "tailscale" || candidateType === "srflx") return "p2p";
	return "unknown";
}

function mapHelperState(raw: unknown): RtcSessionState | undefined {
	if (raw === "new") return "opening";
	if (raw === "connecting" || raw === "connected" || raw === "suspended" || raw === "closed" || raw === "failed") {
		return raw;
	}
	return undefined;
}

function asNonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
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

class ChildProcessRtcHelperTransport implements RtcHelperTransport {
	#child: ChildProcess;
	#messageListeners = new Set<(msg: Record<string, unknown>) => void>();
	#exitListeners = new Set<(code: number | null, signal: string | null) => void>();
	#stdoutBuffer = "";
	#stderrBuffer = "";
	#discardingStdoutLine = false;
	#discardingStderrLine = false;
	#log: (line: string) => void;

	constructor(binaryPath: string, log: (line: string) => void) {
		this.#log = log;
		this.#child = spawn(binaryPath, ["--idle-exit-ms", String(HELPER_IDLE_EXIT_MS)], {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});

		this.#child.stdin?.on("error", () => {});

		this.#child.stdout?.on("data", (chunk: Buffer) => {
			let text = chunk.toString("utf8");
			if (this.#discardingStdoutLine) {
				const nl = text.indexOf("\n");
				if (nl === -1) return;
				this.#discardingStdoutLine = false;
				text = text.slice(nl + 1);
			}
			this.#stdoutBuffer += text;
			for (;;) {
				const nl = this.#stdoutBuffer.indexOf("\n");
				if (nl === -1) {
					if (Buffer.byteLength(this.#stdoutBuffer, "utf8") > MAX_HELPER_STDOUT_BYTES) {
						this.#log(`rtc-helper: stdout line exceeded ${MAX_HELPER_STDOUT_BYTES} bytes; discarding oversized line`);
						this.#stdoutBuffer = "";
						this.#discardingStdoutLine = true;
					}
					break;
				}
				const line = this.#stdoutBuffer.slice(0, nl).trim();
				this.#stdoutBuffer = this.#stdoutBuffer.slice(nl + 1);
				if (!line) continue;
				if (Buffer.byteLength(line, "utf8") > MAX_HELPER_STDOUT_BYTES) {
					this.#log(`rtc-helper: discarded oversized stdout JSON line (> ${MAX_HELPER_STDOUT_BYTES} bytes)`);
					continue;
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch {
					this.#log(`rtc-helper: ignored malformed stdout JSON line`);
					continue;
				}
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				const record = parsed as Record<string, unknown>;
				for (const listener of [...this.#messageListeners]) {
					try {
						listener(record);
					} catch {
						// Isolate listener errors.
					}
				}
			}
		});

		this.#child.stderr?.on("data", (chunk: Buffer) => {
			let text = chunk.toString("utf8");
			if (this.#discardingStderrLine) {
				const nl = text.indexOf("\n");
				if (nl === -1) return;
				this.#discardingStderrLine = false;
				text = text.slice(nl + 1);
			}
			this.#stderrBuffer += text;
			for (;;) {
				const nl = this.#stderrBuffer.indexOf("\n");
				if (nl === -1) {
					if (Buffer.byteLength(this.#stderrBuffer, "utf8") > MAX_HELPER_STDERR_BYTES) {
						this.#log(`rtc-helper: ${this.#stderrBuffer.slice(0, 4096)}… (stderr truncated)`);
						this.#stderrBuffer = "";
						this.#discardingStderrLine = true;
					}
					break;
				}
				const line = this.#stderrBuffer.slice(0, nl).trimEnd();
				this.#stderrBuffer = this.#stderrBuffer.slice(nl + 1);
				if (line) this.#log(`rtc-helper: ${line.length > 8192 ? `${line.slice(0, 8192)}…` : line}`);
			}
		});

		this.#child.on("exit", (code, signal) => {
			for (const listener of [...this.#exitListeners]) {
				try {
					listener(code, signal);
				} catch {
					// Ignore exit listener errors.
				}
			}
		});
		this.#child.on("error", (error) => {
			this.#log(`rtc-helper spawn error: ${error.message}`);
			for (const listener of [...this.#exitListeners]) {
				try {
					listener(null, null);
				} catch {
					// Ignore exit listener errors.
				}
			}
		});
	}

	get pid(): number | undefined {
		return this.#child.pid;
	}

	buffered(): number {
		return this.#child.stdin?.writableLength ?? 0;
	}

	send(msg: Record<string, unknown>): void {
		if (!this.#child.stdin || this.#child.stdin.destroyed) return;
		try {
			this.#child.stdin.write(`${JSON.stringify(msg)}\n`);
		} catch {
			// Ignore broken pipe writes during shutdown.
		}
	}

	onMessage(listener: (msg: Record<string, unknown>) => void): () => void {
		this.#messageListeners.add(listener);
		return () => {
			this.#messageListeners.delete(listener);
		};
	}

	onExit(listener: (code: number | null, signal: string | null) => void): () => void {
		this.#exitListeners.add(listener);
		return () => {
			this.#exitListeners.delete(listener);
		};
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): void {
		try {
			this.#child.kill(signal);
		} catch {
			// Ignore if already exited.
		}
	}
}

export class RtcManager {
	#options: RtcManagerOptions;
	#log: (line: string) => void;
	#sessions = new Map<string, RtcSession>();
	#helper: HelperBinding | undefined;
	#desktopLease: ActiveDesktopLease | undefined;
	#generation = 0;
	#leaseNonce = 0;
	#closedP2pBytes = 0;
	#closedTurnBytes = 0;
	#lastCandidateType: string | undefined;

	constructor(options: RtcManagerOptions) {
		this.#options = options;
		this.#log = options.log ?? (() => {});
	}

	buffered(rtcId: string): number {
		if (!this.#sessions.has(rtcId)) return 0;
		return this.#helper?.transport.buffered?.() ?? 0;
	}

	open(peer: RtcPeer, params: { iceServers?: RtcIceServer[]; targets: RtcTarget[]; desktopMode?: ControlMode }): Results["rtc.open"] {
		const now = Date.now();
		if (now - this.#options.lastHubPongAt() > MAX_HUB_PONG_AGE_MS) {
			throw new NodeError("permission_denied", "hub heartbeat stale");
		}
		if (this.#sessions.size >= MAX_RTC_SESSIONS) {
			throw new NodeError("limit", `at most ${MAX_RTC_SESSIONS} concurrent rtc sessions`);
		}

		const desktopCapability: DesktopCapability = this.#options.config().desktop ?? "off";
		const wantsDesktop = params.targets.some((target) => target.kind === "desktop");
		if (wantsDesktop) {
			if (desktopCapability === "off") {
				throw new NodeError("forbidden", "desktop streaming is disabled on this node");
			}
			if (params.desktopMode === "interactive") {
				if (desktopCapability !== "control") {
					throw new NodeError("forbidden", "desktop interactive control is disabled on this node");
				}
				if (peer.role !== "admin") {
					throw new NodeError("forbidden", "interactive desktop control requires admin role");
				}
			}
		}

		const rtcId = newRtcId();
		const generation = ++this.#generation;
		const permittedTargets = params.targets.map((target) => ({ ...target }));

		const session: RtcSession = {
			rtcId,
			parentChannelId: peer.channelId,
			clientFingerprint: peer.clientFingerprint,
			peer,
			generation,
			permittedTargets,
			state: "opening",
			desktopMode: "view_only",
			suspended: false,
			suspendedAt: undefined,
			revoked: false,
			graceTimer: undefined,
			localDtlsSha256: undefined,
			remoteDtlsSha256: undefined,
			candidateType: undefined,
			p2pBytes: 0,
			turnBytes: 0,
			openChannels: new Set<string>(),
		};

		const helper = this.#ensureHelper();
		this.#sessions.set(rtcId, session);

		const normalizedIceServers = params.iceServers?.map((server) => ({
			urls: Array.isArray(server.urls) ? [...server.urls] : [server.urls],
			...(server.username !== undefined ? { username: server.username } : {}),
			...(server.credential !== undefined ? { credential: server.credential } : {}),
		}));

		helper.transport.send({
			type: "session.open",
			rtcId,
			role: "answerer",
			...(normalizedIceServers ? { iceServers: normalizedIceServers } : {}),
			maxRelayBitrateBps: DEFAULT_MAX_RELAY_BITRATE_BPS,
			idleTimeoutSec: DEFAULT_IDLE_TIMEOUT_SEC,
			desktop: wantsDesktop ? desktopCapability : "off",
			clientRole: peer.role,
		});

		return {
			rtcId,
			generation,
			permittedTargets,
			desktopCapability,
		};
	}

	handleOffer(peer: RtcPeer, msg: { rtcId: string; sdp: string; dtlsSha256: string }): void {
		this.#handleSdp(peer, "rtc.offer", msg);
	}

	handleAnswer(peer: RtcPeer, msg: { rtcId: string; sdp: string; dtlsSha256: string }): void {
		this.#handleSdp(peer, "rtc.answer", msg);
	}

	handleIce(peer: RtcPeer, msg: { rtcId: string; candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }): void {
		const session = this.#requireAuthorizedSession(peer, msg.rtcId);
		this.#assertHubFreshOrSuspend(session);
		this.#helper?.transport.send({
			type: "rtc.ice",
			rtcId: session.rtcId,
			candidate: msg.candidate,
			...(msg.sdpMid !== undefined && msg.sdpMid !== null ? { sdpMid: msg.sdpMid } : {}),
			...(msg.sdpMLineIndex !== undefined && msg.sdpMLineIndex !== null ? { sdpMLineIndex: msg.sdpMLineIndex } : {}),
		});
	}

	async control(
		peer: RtcPeer,
		params: { rtcId: string; mode: ControlMode; pauseRun?: boolean; displayId?: string },
	): Promise<Results["rtc.control"]> {
		const session = this.#requireAuthorizedSession(peer, params.rtcId);
		const hasDesktopTarget = session.permittedTargets.some((target) => target.kind === "desktop");
		if (!hasDesktopTarget) {
			throw new NodeError("forbidden", "desktop target is not permitted for this rtc session");
		}

		if (params.mode === "view_only") {
			if (this.#desktopLease && this.#desktopLease.rtcId === session.rtcId) {
				this.#releaseDesktopLease("released");
			}
			session.desktopMode = "view_only";
			this.#helper?.transport.send({
				type: "desktop.control",
				rtcId: session.rtcId,
				mode: "view_only",
				leaseActive: false,
			});
			this.#emitRtcState(session);
			return { rtcId: session.rtcId, mode: "view_only" };
		}

		// mode === "interactive"
		const desktopCapability: DesktopCapability = this.#options.config().desktop ?? "off";
		if (desktopCapability !== "control") {
			throw new NodeError("forbidden", "desktop interactive control is disabled on this node");
		}
		if (peer.role !== "admin") {
			throw new NodeError("forbidden", "interactive desktop control requires admin role");
		}
		this.#assertHubFreshOrSuspend(session);

		const existing = this.#getValidDesktopLease();
		if (existing && existing.rtcId !== session.rtcId) {
			throw new NodeError("busy", "another session already holds interactive desktop control");
		}
		if (existing?.expiryTimer !== undefined) {
			clearTimeout(existing.expiryTimer);
		}
		if (existing?.diskRefreshTimer !== undefined) {
			clearTimeout(existing.diskRefreshTimer);
		}

		const now = Date.now();
		const expiresAt = now + DESKTOP_LEASE_TTL_MS;
		const record: DesktopLeaseRecord = {
			active: true,
			holderFingerprint: peer.clientFingerprint,
			...(peer.clientLabel ? { holderLabel: peer.clientLabel } : {}),
			acquiredAt: now,
			expiresAt,
		};

		const leasePath = this.#desktopLeasePath();
		writeAtomic(leasePath, `${JSON.stringify(record, null, 2)}\n`, 0o600);

		const nonce = ++this.#leaseNonce;
		const lease: ActiveDesktopLease = {
			rtcId: session.rtcId,
			leasePath,
			record,
			readyForInput: false,
			nonce,
			expiryTimer: undefined,
			lastDiskWriteAt: now,
			diskRefreshTimer: undefined,
			diskWriteInFlight: false,
		};
		this.#desktopLease = lease;

		// Fence immediately so no new agent_desktop calls start while in-flight calls drain.
		this.#options.onDesktopLeaseChanged?.({ ...record });

		if (this.#options.drainAgentDesktopCalls) {
			await awaitWithTimeout(this.#options.drainAgentDesktopCalls(DESKTOP_LEASE_DRAIN_MS), DESKTOP_LEASE_DRAIN_MS);
		}

		const currentLease = this.#desktopLease;
		const currentSession = this.#sessions.get(session.rtcId);
		if (
			!currentLease ||
			currentLease.nonce !== nonce ||
			!currentSession ||
			currentSession.suspended ||
			currentSession.revoked ||
			peer.closed
		) {
			throw new NodeError("permission_denied", "desktop lease was revoked before control became active");
		}

		currentLease.readyForInput = true;
		currentSession.desktopMode = "interactive";
		this.#armDesktopLeaseExpiry(currentLease);

		this.#helper?.transport.send({
			type: "desktop.control",
			rtcId: currentSession.rtcId,
			mode: "interactive",
			leaseActive: true,
		});
		this.#emitRtcState(currentSession);

		return {
			rtcId: currentSession.rtcId,
			mode: "interactive",
			leaseHolder: peer.clientLabel ?? peer.clientFingerprint,
			expiresAt,
		};
	}

	clipboard(peer: RtcPeer, params: { rtcId: string; text: string }): Results["rtc.clipboard"] {
		const session = this.#requireAuthorizedSession(peer, params.rtcId);
		if (peer.role !== "admin") {
			throw new NodeError("forbidden", "desktop clipboard requires admin role");
		}
		const lease = this.#getValidDesktopLease();
		if (!lease?.readyForInput || lease.rtcId !== session.rtcId) {
			throw new NodeError("permission_denied", "active interactive desktop lease is required for clipboard");
		}
		this.#assertHubFreshOrSuspend(session);
		this.#refreshDesktopLeaseActivity(lease);

		const payload = JSON.stringify({ type: "clipboard", text: params.text });
		this.#helper?.transport.send({
			type: "channel.send",
			rtcId: session.rtcId,
			channel: "desktop-input/1",
			dataBase64: Buffer.from(payload, "utf8").toString("base64"),
			binary: false,
		});
		return {};
	}

	close(peer: RtcPeer, rtcId: string, reason?: string): Results["rtc.close"] {
		const session = this.#sessions.get(rtcId);
		if (!session) {
			throw new NodeError("not_found", `unknown rtc session: ${rtcId}`);
		}
		if (session.parentChannelId !== peer.channelId || session.clientFingerprint !== peer.clientFingerprint) {
			throw new NodeError("permission_denied", "rtc session belongs to a different peer");
		}
		this.#closeSession(session, reason ?? "closed", true);
		return {};
	}

	#revokeMatching(matchLease: (lease: ActiveDesktopLease) => boolean, matchSession: (session: RtcSession) => boolean): void {
		if (this.#desktopLease && matchLease(this.#desktopLease)) {
			this.#releaseDesktopLease("revoked");
		}
		for (const session of [...this.#sessions.values()]) {
			if (matchSession(session)) {
				this.#terminateSession(session, {
					reason: "revoked",
					state: "closed",
					revoked: true,
					sendSuspend: true,
					sendClose: true,
					notifyPeer: true,
					teardownIfIdle: false,
				});
			}
		}
		this.#teardownHelperIfIdle();
	}

	/**
	 * 0 s revocation fence: immediately suspends & closes all RTC sessions for `fingerprint`,
	 * releases `desktop.json`, notifies helper (which synthesizes keyup/mouseup), and blocks resume.
	 */
	onClientRemoved(fingerprint: string): void {
		this.#revokeMatching(
			(lease) => lease.record.holderFingerprint === fingerprint,
			(session) => session.clientFingerprint === fingerprint,
		);
	}

	/** 0 s revocation fence for hub `4401` node revocation: immediately kills every active session & lease. */
	onHubRevoked(): void {
		this.#revokeMatching(() => true, () => true);
	}

	/**
	 * 0 s suspension on Plane 1 channel disconnect: immediately halts media/input/shell output and
	 * releases any desktop lease, starting a 30 s grace window for same-fingerprint Plane 1 reconnect.
	 */
	onPlane1Disconnect(channelId: string): void {
		const now = Date.now();
		for (const session of [...this.#sessions.values()]) {
			if (session.parentChannelId !== channelId || session.revoked) continue;
			this.#suspendSession(session, "plane1_disconnect", now, true);
		}
	}

	/** Resumes suspended (non-revoked) sessions matching `peer.clientFingerprint` within the 30 s grace window. */
	onPlane1Reconnect(peer: RtcPeer): string[] {
		return this.tryResumeForPeer(peer);
	}

	tryResumeForPeer(peer: RtcPeer): string[] {
		const now = Date.now();
		if (now - this.#options.lastHubPongAt() > MAX_HUB_PONG_AGE_MS) {
			return [];
		}

		const resumed: string[] = [];
		for (const session of [...this.#sessions.values()]) {
			if (!session.suspended || session.revoked) continue;
			if (session.clientFingerprint !== peer.clientFingerprint) continue;
			if (session.suspendedAt !== undefined && now - session.suspendedAt > TRANSIENT_RESUME_WINDOW_MS) {
				this.#closeSession(session, "plane1_timeout", false);
				continue;
			}
			if (session.graceTimer !== undefined) {
				clearTimeout(session.graceTimer);
				session.graceTimer = undefined;
			}
			session.parentChannelId = peer.channelId;
			session.peer = peer;
			session.suspended = false;
			session.suspendedAt = undefined;
			session.state = "connected";
			this.#helper?.transport.send({
				type: "session.resume",
				rtcId: session.rtcId,
			});
			this.#emitRtcState(session);
			resumed.push(session.rtcId);
		}
		return resumed;
	}

	/** Suspends active sessions with `reason: "auth_stale"` if `now - lastHubPongAt() > 60 s`. */
	checkHubPongStaleness(now = Date.now()): number {
		if (now - this.#options.lastHubPongAt() <= MAX_HUB_PONG_AGE_MS) {
			return 0;
		}
		let suspendedCount = 0;
		for (const session of [...this.#sessions.values()]) {
			if (session.suspended || session.revoked) continue;
			this.#suspendSession(session, "auth_stale", now, true);
			suspendedCount++;
		}
		return suspendedCount;
	}

	sendChannelData(rtcId: string, channel: RtcDataChannelName, data: Buffer | string, binary = false): boolean {
		const session = this.#sessions.get(rtcId);
		if (!session || session.suspended || session.revoked) return false;
		if (!session.openChannels.has(channel)) return false;

		if (Date.now() - this.#options.lastHubPongAt() > MAX_HUB_PONG_AGE_MS) {
			this.#suspendSession(session, "auth_stale", Date.now(), true);
			return false;
		}

		if (channel === "pika-term/1" && !session.permittedTargets.some((t) => t.kind === "terminal")) {
			return false;
		}
		if (channel === "pika-browser/1" && !session.permittedTargets.some((t) => t.kind === "browser")) {
			return false;
		}
		if (channel === "desktop-input/1") {
			const lease = this.#getValidDesktopLease();
			if (!lease?.readyForInput || lease.rtcId !== session.rtcId) return false;
		}

		const dataBase64 = typeof data === "string" ? Buffer.from(data, "utf8").toString("base64") : data.toString("base64");
		this.#helper?.transport.send({
			type: "channel.send",
			rtcId,
			channel,
			dataBase64,
			binary,
		});
		return true;
	}

	/** Opportunistically delivers a `browser.frame` over `pika-browser/1` if `peer` has one open (never spawns helper). */
	sendBrowserFrameToPeer(
		peer: { channelId?: string; clientFingerprint?: string },
		frame: Extract<NodeEvent, { type: "browser.frame" }>,
	): boolean {
		if (!peer.channelId) return false;
		for (const session of this.#sessions.values()) {
			if (session.suspended || session.revoked) continue;
			if (session.parentChannelId !== peer.channelId) continue;
			if (peer.clientFingerprint && session.clientFingerprint !== peer.clientFingerprint) continue;
			if (!session.openChannels.has("pika-browser/1")) continue;
			if (!session.permittedTargets.some((t) => t.kind === "browser")) continue;
			return this.sendChannelData(session.rtcId, "pika-browser/1", JSON.stringify(frame), false);
		}
		return false;
	}

	queryStats(rtcId: string): void {
		if (!this.#sessions.has(rtcId)) return;
		this.#helper?.transport.send({ type: "stats.query", rtcId });
	}

	stats(): RtcStats {
		let p2pBytes = this.#closedP2pBytes;
		let turnBytes = this.#closedTurnBytes;
		let candidateType = this.#lastCandidateType;
		for (const session of this.#sessions.values()) {
			p2pBytes += session.p2pBytes;
			turnBytes += session.turnBytes;
			if (session.candidateType) candidateType = session.candidateType;
		}
		const helperPid = this.#helper?.transport.pid;
		return {
			activeCount: this.#sessions.size,
			...(candidateType ? { candidateType } : {}),
			p2pBytes,
			turnBytes,
			...(helperPid !== undefined ? { helperPid } : {}),
		};
	}

	getActiveDesktopLease(): DesktopLeaseRecord | undefined {
		const lease = this.#getValidDesktopLease();
		return lease ? { ...lease.record } : undefined;
	}

	dispose(): void {
		if (this.#desktopLease) {
			this.#releaseDesktopLease("disposed");
		}
		for (const session of [...this.#sessions.values()]) {
			if (session.graceTimer !== undefined) {
				clearTimeout(session.graceTimer);
				session.graceTimer = undefined;
			}
			this.#helper?.transport.send({
				type: "session.close",
				rtcId: session.rtcId,
				reason: "disposed",
			});
			this.#bankStats(session);
		}
		this.#sessions.clear();
		this.#teardownHelper();
		for (const cleanup of [...this.#teardownCleanups]) {
			cleanup();
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Internals

	#requireAuthorizedSession(peer: RtcPeer, rtcId: string): RtcSession {
		const session = this.#sessions.get(rtcId);
		if (!session) {
			throw new NodeError("not_found", `unknown rtc session: ${rtcId}`);
		}
		if (
			session.revoked ||
			session.suspended ||
			session.parentChannelId !== peer.channelId ||
			session.clientFingerprint !== peer.clientFingerprint
		) {
			throw new NodeError("permission_denied", "rtc session is not authorized for this peer");
		}
		return session;
	}

	#assertHubFreshOrSuspend(session: RtcSession): void {
		const now = Date.now();
		if (now - this.#options.lastHubPongAt() > MAX_HUB_PONG_AGE_MS) {
			this.#suspendSession(session, "auth_stale", now, true);
			throw new NodeError("permission_denied", "hub heartbeat stale");
		}
	}

	#handleSdp(peer: RtcPeer, type: "rtc.offer" | "rtc.answer", msg: { rtcId: string; sdp: string; dtlsSha256: string }): void {
		const session = this.#requireAuthorizedSession(peer, msg.rtcId);
		this.#assertHubFreshOrSuspend(session);

		if (!verifySdpSingleFingerprint(msg.sdp, msg.dtlsSha256)) {
			this.#abortForDtlsMismatch(session);
			throw new NodeError("permission_denied", "SDP DTLS sha-256 fingerprint verification failed");
		}

		session.remoteDtlsSha256 = msg.dtlsSha256;
		this.#helper?.transport.send({
			type,
			rtcId: session.rtcId,
			sdp: msg.sdp,
			dtlsSha256: msg.dtlsSha256,
		});
	}

	#clearGraceTimer(session: RtcSession): void {
		if (session.graceTimer !== undefined) {
			clearTimeout(session.graceTimer);
			session.graceTimer = undefined;
		}
	}

	#terminateSession(
		session: RtcSession,
		opts: {
			reason: string;
			state: "closed" | "failed";
			revoked?: boolean;
			sendSuspend?: boolean;
			sendClose: boolean;
			notifyPeer: boolean;
			teardownIfIdle: boolean;
		},
	): void {
		if (opts.revoked) {
			session.revoked = true;
			session.suspended = true;
		}
		this.#clearGraceTimer(session);
		if (this.#desktopLease?.rtcId === session.rtcId) {
			this.#releaseDesktopLease(opts.reason);
		}
		session.desktopMode = "view_only";
		session.state = opts.state;
		// Send session.suspend BEFORE session.close on revoke so helper synthesizes keyup/mouseup and emits desktop.keys_released.
		if (opts.sendSuspend) {
			this.#helper?.transport.send({ type: "session.suspend", rtcId: session.rtcId, reason: opts.reason });
		}
		if (opts.sendClose) {
			this.#helper?.transport.send({ type: "session.close", rtcId: session.rtcId, reason: opts.reason });
		}
		if (opts.notifyPeer) {
			this.#emitRtcState(session, opts.reason);
			if (!session.peer.closed) {
				session.peer.send({ type: "rtc.close", rtcId: session.rtcId, reason: opts.reason });
			}
		}
		this.#bankStats(session);
		this.#sessions.delete(session.rtcId);
		if (opts.teardownIfIdle) this.#teardownHelperIfIdle();
	}

	#abortForDtlsMismatch(session: RtcSession): void {
		this.#terminateSession(session, {
			reason: "dtls_fingerprint_mismatch",
			state: "failed",
			revoked: true,
			sendClose: true,
			notifyPeer: true,
			teardownIfIdle: true,
		});
	}

	#suspendSession(session: RtcSession, reason: "plane1_disconnect" | "auth_stale", now: number, startGraceTimer: boolean): void {
		session.suspended = true;
		session.suspendedAt = now;
		session.desktopMode = "view_only";
		session.state = "suspended";

		if (this.#desktopLease?.rtcId === session.rtcId) {
			this.#releaseDesktopLease(reason);
		}

		this.#helper?.transport.send({ type: "session.suspend", rtcId: session.rtcId, reason });
		this.#emitRtcState(session, reason);
		this.#clearGraceTimer(session);

		if (startGraceTimer) {
			const timer = setTimeout(() => {
				const current = this.#sessions.get(session.rtcId);
				if (current?.suspended && !current.revoked) {
					this.#closeSession(current, reason === "plane1_disconnect" ? "plane1_timeout" : "auth_stale", true);
				}
			}, TRANSIENT_RESUME_WINDOW_MS);
			timer.unref?.();
			session.graceTimer = timer;
		}
	}

	#closeSession(session: RtcSession, reason: string, notifyPeer: boolean): void {
		this.#terminateSession(session, { reason, state: "closed", sendClose: true, notifyPeer, teardownIfIdle: true });
	}

	#bankStats(session: RtcSession): void {
		this.#closedP2pBytes += session.p2pBytes;
		this.#closedTurnBytes += session.turnBytes;
		session.p2pBytes = 0;
		session.turnBytes = 0;
	}

	#emitRtcState(session: RtcSession, reason?: string): void {
		if (session.peer.closed) return;
		const transport = toTransportKind(session.candidateType);
		const leaseActive = this.#desktopLease?.rtcId === session.rtcId && this.#desktopLease.readyForInput;
		session.peer.send({
			type: "rtc.state",
			rtcId: session.rtcId,
			state: session.state,
			...(transport ? { transport } : {}),
			desktopMode: session.desktopMode,
			leaseActive,
			...(reason ? { reason } : {}),
			p2pBytes: session.p2pBytes,
			turnBytes: session.turnBytes,
		});
	}

	// -----------------------------------------------------------------------------------------------------------
	// Desktop lease management

	#desktopLeasePath(): string {
		return join(this.#options.paths.leasesDir, "desktop.json");
	}

	#getValidDesktopLease(): ActiveDesktopLease | undefined {
		const lease = this.#desktopLease;
		if (!lease) return undefined;
		if (lease.record.expiresAt !== undefined && lease.record.expiresAt <= Date.now()) {
			this.#releaseDesktopLease("expired");
			return undefined;
		}
		return lease;
	}

	#armDesktopLeaseExpiry(lease: ActiveDesktopLease): void {
		if (lease.expiryTimer !== undefined) {
			clearTimeout(lease.expiryTimer);
		}
		const delay = Math.max(0, (lease.record.expiresAt ?? Date.now() + DESKTOP_LEASE_TTL_MS) - Date.now());
		const timer = setTimeout(() => {
			if (this.#desktopLease && this.#desktopLease.nonce === lease.nonce) {
				const rtcId = lease.rtcId;
				this.#releaseDesktopLease("expired");
				const session = this.#sessions.get(rtcId);
				if (session && !session.revoked) {
					session.desktopMode = "view_only";
					this.#helper?.transport.send({
						type: "desktop.control",
						rtcId,
						mode: "view_only",
						leaseActive: false,
					});
					this.#emitRtcState(session, "lease_expired");
				}
			}
		}, delay);
		timer.unref?.();
		lease.expiryTimer = timer;
	}

	#refreshDesktopLeaseActivity(lease: ActiveDesktopLease): void {
		const now = Date.now();
		const expiresAt = now + DESKTOP_LEASE_TTL_MS;
		lease.record = {
			...lease.record,
			expiresAt,
		};
		this.#armDesktopLeaseExpiry(lease);
		const refreshMs = this.#options.leaseDiskRefreshMs ?? DESKTOP_LEASE_DISK_REFRESH_MS;
		const elapsed = now - lease.lastDiskWriteAt;
		if (elapsed >= refreshMs) {
			if (lease.diskRefreshTimer !== undefined) {
				clearTimeout(lease.diskRefreshTimer);
				lease.diskRefreshTimer = undefined;
			}
			this.#persistDesktopLeaseAsync(lease);
		} else if (lease.diskRefreshTimer === undefined) {
			const timer = setTimeout(() => {
				lease.diskRefreshTimer = undefined;
				if (this.#desktopLease && this.#desktopLease.nonce === lease.nonce) {
					this.#persistDesktopLeaseAsync(this.#desktopLease);
				}
			}, refreshMs - elapsed);
			timer.unref?.();
			lease.diskRefreshTimer = timer;
		}
	}

	#persistDesktopLeaseAsync(lease: ActiveDesktopLease): void {
		if (lease.diskWriteInFlight) return;
		if (!this.#desktopLease || this.#desktopLease.nonce !== lease.nonce) return;
		lease.diskWriteInFlight = true;
		lease.lastDiskWriteAt = Date.now();
		const payload = `${JSON.stringify(lease.record, null, 2)}\n`;
		const tmp = `${lease.leasePath}.${process.pid}.${lease.nonce}.${lease.lastDiskWriteAt}.tmp`;
		void (async () => {
			try {
				await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
				if (!this.#desktopLease || this.#desktopLease.nonce !== lease.nonce) {
					await unlink(tmp).catch(() => {});
					return;
				}
				// Perform the final rename synchronously right after the nonce check so `#releaseDesktopLease`
				// / `#acquireDesktopLease` cannot interleave and resurrect or overwrite a released/newer lease.
				renameSync(tmp, lease.leasePath);
			} catch {
				await unlink(tmp).catch(() => {});
			} finally {
				lease.diskWriteInFlight = false;
			}
		})();
	}

	#releaseDesktopLease(reason: string): void {
		const lease = this.#desktopLease;
		if (!lease) return;
		this.#desktopLease = undefined;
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
		this.#options.onDesktopLeaseChanged?.(undefined);
		this.#log(`rtc[${lease.rtcId}]: desktop lease released (${reason})`);
	}

	// -----------------------------------------------------------------------------------------------------------
	// On-demand pika-rtc-helper lifecycle & IPC dispatch

	#ensureHelper(): HelperBinding {
		if (this.#helper) return this.#helper;
		const transport = this.#options.spawnHelper ? this.#options.spawnHelper() : this.#spawnDefaultHelper();
		const unsubMessage = transport.onMessage((msg) => this.#onHelperMessage(msg));
		const unsubExit = transport.onExit((code, signal) => this.#onHelperExit(transport, code, signal));
		this.#helper = { transport, unsubMessage, unsubExit };
		return this.#helper;
	}

	#spawnDefaultHelper(): RtcHelperTransport {
		const binaryPath = this.#options.config().rtcHelperPath ?? process.env.PIKA_RTC_HELPER_BIN ?? "pika-rtc-helper";
		return new ChildProcessRtcHelperTransport(binaryPath, this.#log);
	}

	#teardownHelperIfIdle(): void {
		if (this.#sessions.size === 0) {
			this.#teardownHelper();
		}
	}

	#teardownCleanups = new Set<() => void>();

	#teardownHelper(): void {
		const binding = this.#helper;
		if (!binding) return;
		this.#helper = undefined;
		binding.unsubExit();
		let cleaned = false;
		let unsubTeardownExit: (() => void) | undefined;
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			clearTimeout(killTimer);
			this.#teardownCleanups.delete(cleanup);
			unsubTeardownExit?.();
			binding.unsubMessage();
		};
		const killTimer = setTimeout(() => {
			binding.transport.kill("SIGTERM");
			cleanup();
		}, HELPER_SHUTDOWN_KILL_GRACE_MS);
		killTimer.unref?.();
		this.#teardownCleanups.add(cleanup);
		unsubTeardownExit = binding.transport.onExit(() => {
			cleanup();
		});
		binding.transport.send({ type: "shutdown" });
	}

	#onHelperExit(transport: RtcHelperTransport, code: number | null, signal: string | null): void {
		if (this.#helper?.transport !== transport) return;
		this.#helper.unsubMessage();
		this.#helper.unsubExit();
		this.#helper = undefined;
		this.#log(`rtc-helper exited (code=${String(code)}, signal=${String(signal)})`);

		if (this.#desktopLease) this.#releaseDesktopLease("helper_exited");
		for (const session of [...this.#sessions.values()]) {
			this.#terminateSession(session, {
				reason: "helper_exited",
				state: "closed",
				sendClose: false,
				notifyPeer: true,
				teardownIfIdle: false,
			});
		}
	}

	#onHelperMessage(msg: Record<string, unknown>): void {
		const type = typeof msg.type === "string" ? msg.type : "";
		if (!type) return;

		if (type === "helper.ready") {
			this.#log(`rtc-helper ready (${String(msg.version ?? "unknown")}, ${String(msg.platform ?? "unknown")})`);
			return;
		}

		if (type === "helper.exiting") {
			this.#log(`rtc-helper exiting (${String(msg.reason ?? "unknown")})`);
			return;
		}

		const rtcId = typeof msg.rtcId === "string" ? msg.rtcId : "";
		const session = rtcId ? this.#sessions.get(rtcId) : undefined;

		if (type === "session.opened") {
			if (!session) return;
			if (typeof msg.dtlsSha256 === "string") {
				session.localDtlsSha256 = msg.dtlsSha256;
			}
			return;
		}

		if (type === "rtc.offer" || type === "rtc.answer") {
			if (!session || session.suspended || session.revoked) return;
			const sdp = typeof msg.sdp === "string" ? msg.sdp : "";
			const dtlsSha256 = typeof msg.dtlsSha256 === "string" ? msg.dtlsSha256 : "";
			const validSelf = verifySdpSingleFingerprint(sdp, dtlsSha256);
			const validOpened = !session.localDtlsSha256 || verifySdpSingleFingerprint(sdp, session.localDtlsSha256);
			if (!validSelf || !validOpened) {
				this.#abortForDtlsMismatch(session);
				return;
			}
			if (!session.peer.closed) {
				session.peer.send({ type, rtcId: session.rtcId, sdp, dtlsSha256 });
			}
			return;
		}

		if (type === "rtc.ice") {
			if (!session || session.suspended || session.revoked) return;
			const candidate = typeof msg.candidate === "string" ? msg.candidate : "";
			if (typeof msg.candidateType === "string") {
				session.candidateType = msg.candidateType;
				this.#lastCandidateType = msg.candidateType;
			}
			if (!session.peer.closed) {
				session.peer.send({
					type: "rtc.ice",
					rtcId: session.rtcId,
					candidate,
					...(typeof msg.sdpMid === "string" || msg.sdpMid === null ? { sdpMid: msg.sdpMid } : {}),
					...(typeof msg.sdpMLineIndex === "number" || msg.sdpMLineIndex === null ? { sdpMLineIndex: msg.sdpMLineIndex } : {}),
				});
			}
			return;
		}

		if (type === "rtc.state") {
			if (!session) return;
			const p2p = asNonNegativeInt(msg.rtc_p2p_bytes);
			const turn = asNonNegativeInt(msg.rtc_turn_bytes);
			if (p2p !== undefined) session.p2pBytes = Math.max(session.p2pBytes, p2p);
			if (turn !== undefined) session.turnBytes = Math.max(session.turnBytes, turn);
			if (typeof msg.candidateType === "string") {
				session.candidateType = msg.candidateType;
				this.#lastCandidateType = msg.candidateType;
			}
			const mapped = mapHelperState(msg.state);
			if (mapped && !(session.suspended && mapped === "connected") && !session.revoked) {
				session.state = mapped;
			}
			this.#emitRtcState(session);
			return;
		}

		if (type === "channel.open") {
			if (!session || typeof msg.channel !== "string") return;
			session.openChannels.add(msg.channel);
			return;
		}

		if (type === "channel.close") {
			if (!session || typeof msg.channel !== "string") return;
			session.openChannels.delete(msg.channel);
			return;
		}

		if (type === "channel.data") {
			if (!session || session.suspended || session.revoked) return;
			if (Date.now() - this.#options.lastHubPongAt() > MAX_HUB_PONG_AGE_MS) {
				this.#suspendSession(session, "auth_stale", Date.now(), true);
				return;
			}
			const channel = typeof msg.channel === "string" ? msg.channel : "";
			const dataBase64 = typeof msg.dataBase64 === "string" ? msg.dataBase64 : "";
			const buf = Buffer.from(dataBase64, "base64");
			if (channel === "pika-term/1") {
				if (!session.permittedTargets.some((t) => t.kind === "terminal")) return;
				this.#options.onTerminalDataChannel?.(session.peer, session.rtcId, buf);
			} else if (channel === "desktop-input/1") {
				const lease = this.#getValidDesktopLease();
				if (lease?.readyForInput && lease.rtcId === session.rtcId && session.peer.role === "admin") {
					this.#refreshDesktopLeaseActivity(lease);
				}
			}
			return;
		}

		if (type === "desktop.keys_released") {
			const reason = typeof msg.reason === "string" ? msg.reason : "unknown";
			const keys = Array.isArray(msg.keys) ? msg.keys.filter((k): k is string => typeof k === "string") : [];
			const buttons = Array.isArray(msg.buttons) ? msg.buttons.filter((b): b is string => typeof b === "string") : [];
			this.#log(`rtc[${rtcId}]: desktop.keys_released (${reason}) keys=${keys.join(",")} buttons=${buttons.join(",")}`);
			this.#options.onKeysReleased?.({ rtcId, reason, keys, buttons });
			return;
		}

		if (type === "session.closed") {
			if (!session) return;
			const p2p = asNonNegativeInt(msg.rtc_p2p_bytes);
			const turn = asNonNegativeInt(msg.rtc_turn_bytes);
			if (p2p !== undefined) session.p2pBytes = Math.max(session.p2pBytes, p2p);
			if (turn !== undefined) session.turnBytes = Math.max(session.turnBytes, turn);
			const reason = typeof msg.reason === "string" ? msg.reason : "closed";
			this.#terminateSession(session, { reason, state: "closed", sendClose: false, notifyPeer: true, teardownIfIdle: true });
			return;
		}

		if (type === "error") {
			const code = typeof msg.code === "string" ? msg.code : "io";
			const message = typeof msg.message === "string" ? msg.message : "rtc helper error";
			this.#log(`rtc-helper error [${rtcId || "global"}] ${code}: ${message}`);
			if (session && !session.peer.closed) {
				session.peer.send({ type: "error", code, message });
			}
		}
	}
}
