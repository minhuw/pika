import type { IceServersResponse } from "../lib/types";
import type { NodeChannel } from "./channel";
import {
	verifySdpSingleFingerprint,
	type ControlMode,
	type DesktopCapability,
	type NodeEvent,
	type RtcIceServer,
	type RtcSessionState,
	type RtcTarget,
} from "./contract";

export type RtcTransportKind = "p2p" | "relay" | "unknown";

export interface RtcSessionSnapshot {
	rtcId?: string;
	generation?: number;
	state: RtcSessionState;
	transport: RtcTransportKind;
	desktopCapability?: DesktopCapability;
	desktopMode: ControlMode;
	leaseActive: boolean;
	leaseHolder?: string;
	leaseExpiresAt?: number;
	p2pBytes?: number;
	turnBytes?: number;
	error?: string;
	suspendedReason?: string;
}

export interface RtcSessionOptions {
	channel: NodeChannel;
	mintIceServers: () => Promise<IceServersResponse>;
	targets: RtcTarget[];
	desktopMode?: ControlMode;
	/** Injectable factory for unit tests without native RTCPeerConnection. */
	createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
}

/** Extracts the SHA-256 DTLS fingerprint from a local SDP, verifying single-fingerprint uniformity. */
export function extractSdpDtlsSha256(sdp: string): string | undefined {
	if (typeof sdp !== "string" || !sdp) return undefined;
	for (const rawLine of sdp.split(/\r?\n/)) {
		const line = rawLine.trim();
		const match = /^a=fingerprint:sha-256\s+([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){31})$/i.exec(line);
		if (match) {
			const fp = match[1]!.toUpperCase();
			return verifySdpSingleFingerprint(sdp, fp) ? fp : undefined;
		}
	}
	return undefined;
}

/** Classifies WebRTC stats candidate pair into `"p2p"`, `"relay"`, or `"unknown"`. */
export function classifyCandidateType(candidateType: string | undefined): RtcTransportKind {
	if (!candidateType) return "unknown";
	const lower = candidateType.toLowerCase();
	if (lower === "relay") return "relay";
	if (lower === "host" || lower === "srflx" || lower === "prflx") return "p2p";
	return "unknown";
}

/**
 * RFC-005 Plane 2 WebRTC session strictly bound to a parent Plane 1 `NodeChannel`.
 * - Mints owner-only ICE/TURN credentials (`POST /api/v1/rtc/ice-servers`)
 * - Signals `rtc.open` / `rtc.offer` / `rtc.answer` / `rtc.ice` strictly inside Plane 1 `crypto.ts`
 * - Verifies every remote SDP with `verifySdpSingleFingerprint` before applying `setRemoteDescription`
 * - Immediately (`0 s`) suspends media & input on Plane 1 disconnect or `rtc.close` / `rtc.state: suspended`
 */
export class RtcSession {
	readonly #channel: NodeChannel;
	readonly #mintIceServers: () => Promise<IceServersResponse>;
	readonly #targets: RtcTarget[];
	readonly #initialDesktopMode: ControlMode;
	readonly #createPeerConnection: (config: RTCConfiguration) => RTCPeerConnection;
	#pc: RTCPeerConnection | undefined;
	#channels = new Map<string, RTCDataChannel>();
	#listeners = new Set<() => void>();
	#trackListeners = new Set<(stream: MediaStream) => void>();
	#dataChannelListeners = new Set<(label: string, dc: RTCDataChannel) => void>();
	#offEvents: (() => void) | undefined;
	#offChannelState: (() => void) | undefined;
	#statsTimer: ReturnType<typeof setInterval> | undefined;
	#closed = false;
	#snapshot: RtcSessionSnapshot = {
		state: "opening",
		transport: "unknown",
		desktopMode: "view_only",
		leaseActive: false,
	};

	constructor(options: RtcSessionOptions) {
		this.#channel = options.channel;
		this.#mintIceServers = options.mintIceServers;
		this.#targets = options.targets;
		this.#initialDesktopMode = options.desktopMode ?? "view_only";
		this.#createPeerConnection = options.createPeerConnection ?? ((config) => new RTCPeerConnection(config));
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): RtcSessionSnapshot => this.#snapshot;

	onTrack(listener: (stream: MediaStream) => void): () => void {
		this.#trackListeners.add(listener);
		return () => this.#trackListeners.delete(listener);
	}

	onDataChannel(listener: (label: string, dc: RTCDataChannel) => void): () => void {
		this.#dataChannelListeners.add(listener);
		return () => this.#dataChannelListeners.delete(listener);
	}

	dataChannel(label: string): RTCDataChannel | undefined {
		return this.#channels.get(label);
	}

	async start(): Promise<void> {
		if (this.#closed) return;
		this.#update({ state: "opening", error: undefined, suspendedReason: undefined });

		// Bind immediately to Plane 1 channel state: any loss suspends Plane 2 at 0 s.
		this.#offChannelState = this.#channel.onState((state) => {
			if (state.kind !== "ready") {
				this.#suspend("Parent Plane 1 channel disconnected");
			}
		});
		this.#offEvents = this.#channel.onEvent((event) => {
			void this.#handleNodeEvent(event);
		});

		try {
			const iceResp = await this.#mintIceServers();
			if (this.#closed) return;
			const iceServers: RtcIceServer[] = iceResp.iceServers.map((entry) => ({
				urls: entry.urls,
				...(entry.username ? { username: entry.username } : {}),
				...(entry.credential ? { credential: entry.credential } : {}),
			}));

			const opened = await this.#channel.request("rtc.open", {
				iceServers,
				targets: this.#targets,
				desktopMode: this.#initialDesktopMode,
			});
			if (this.#closed) {
				void this.#channel.request("rtc.close", { rtcId: opened.rtcId, reason: "cancelled" }).catch(() => {});
				return;
			}
			this.#update({
				rtcId: opened.rtcId,
				generation: opened.generation,
				state: "connecting",
				...(opened.desktopCapability ? { desktopCapability: opened.desktopCapability } : {}),
			});

			const pc = this.#createPeerConnection({ iceServers: iceServers as RTCIceServer[] });
			this.#pc = pc;

			const wantsTarget = (kind: RtcTarget["kind"]) => this.#targets.some((t) => t.kind === kind);
			if (wantsTarget("terminal")) {
				this.#registerDataChannel(pc.createDataChannel("pika-term/1", { ordered: true }));
			}
			if (wantsTarget("browser")) {
				this.#registerDataChannel(pc.createDataChannel("pika-browser/1", { ordered: true }));
			}
			if (wantsTarget("desktop")) {
				this.#registerDataChannel(pc.createDataChannel("desktop-input/1", { ordered: true }));
				if (typeof pc.addTransceiver === "function") {
					pc.addTransceiver("video", { direction: "recvonly" });
				}
			}

			pc.ondatachannel = (event) => {
				this.#registerDataChannel(event.channel);
			};
			pc.ontrack = (event) => {
				const stream = event.streams?.[0] ?? (typeof MediaStream !== "undefined" ? new MediaStream([event.track]) : undefined);
				if (stream) {
					for (const listener of this.#trackListeners) listener(stream);
				}
			};
			pc.onicecandidate = (event) => {
				const rtcId = this.#snapshot.rtcId;
				if (!rtcId || !event.candidate || this.#closed) return;
				void this.#channel
					.notify({
						type: "rtc.ice",
						rtcId,
						candidate: event.candidate.candidate,
						...(event.candidate.sdpMid !== undefined ? { sdpMid: event.candidate.sdpMid } : {}),
						...(event.candidate.sdpMLineIndex !== undefined ? { sdpMLineIndex: event.candidate.sdpMLineIndex } : {}),
					})
					.catch(() => {});
			};
			pc.onconnectionstatechange = () => {
				if (this.#closed) return;
				const st = pc.connectionState;
				if (st === "connected") {
					this.#update({ state: "connected" });
					void this.#pollTransportStats();
				} else if (st === "failed") {
					this.#update({ state: "failed", error: "WebRTC peer connection failed" });
				} else if (st === "disconnected") {
					this.#update({ state: "suspended", suspendedReason: "WebRTC transport disconnected" });
				} else if (st === "closed") {
					this.#update({ state: "closed" });
				}
			};

			const offer = await pc.createOffer();
			if (this.#closed) return;
			await pc.setLocalDescription(offer);
			const sdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
			const dtlsSha256 = extractSdpDtlsSha256(sdp);
			if (!dtlsSha256) {
				throw new Error("Local WebRTC SDP did not contain a valid single SHA-256 DTLS fingerprint");
			}
			await this.#channel.notify({
				type: "rtc.offer",
				rtcId: opened.rtcId,
				sdp,
				dtlsSha256,
			});

			this.#statsTimer = setInterval(() => {
				void this.#pollTransportStats();
			}, 4_000);
		} catch (error) {
			if (this.#closed) return;
			this.#update({
				state: "failed",
				error: error instanceof Error ? error.message : String(error),
			});
			this.#teardownPc();
		}
	}

	async setControl(mode: ControlMode, options: { pauseRun?: boolean; displayId?: string } = {}): Promise<void> {
		const rtcId = this.#snapshot.rtcId;
		if (!rtcId) throw new Error("RTC session is not open");
		const res = await this.#channel.request("rtc.control", {
			rtcId,
			mode,
			...(options.pauseRun !== undefined ? { pauseRun: options.pauseRun } : {}),
			...(options.displayId ? { displayId: options.displayId } : {}),
		});
		this.#update({
			desktopMode: res.mode,
			leaseActive: res.mode === "interactive",
			...(res.leaseHolder ? { leaseHolder: res.leaseHolder } : {}),
			...(res.expiresAt !== undefined ? { leaseExpiresAt: res.expiresAt } : {}),
		});
	}

	async sendClipboard(text: string): Promise<void> {
		const rtcId = this.#snapshot.rtcId;
		if (!rtcId) throw new Error("RTC session is not open");
		if (this.#snapshot.desktopMode !== "interactive") {
			throw new Error("Clipboard transfer requires active interactive control");
		}
		await this.#channel.request("rtc.clipboard", { rtcId, text });
	}

	sendDesktopInput(event: Record<string, unknown>): boolean {
		if (this.#closed || this.#snapshot.state !== "connected" || this.#snapshot.desktopMode !== "interactive") {
			return false;
		}
		const dc = this.#channels.get("desktop-input/1");
		if (!dc || dc.readyState !== "open") return false;
		dc.send(JSON.stringify(event));
		return true;
	}

	close(reason?: string): void {
		if (this.#closed) return;
		this.#closed = true;
		const rtcId = this.#snapshot.rtcId;
		this.#offEvents?.();
		this.#offEvents = undefined;
		this.#offChannelState?.();
		this.#offChannelState = undefined;
		this.#teardownPc();
		if (rtcId) {
			void this.#channel.request("rtc.close", { rtcId, ...(reason ? { reason } : {}) }).catch(() => {});
		}
		this.#update({ state: "closed", desktopMode: "view_only", leaseActive: false });
	}

	#registerDataChannel(dc: RTCDataChannel): void {
		this.#channels.set(dc.label, dc);
		for (const listener of this.#dataChannelListeners) listener(dc.label, dc);
	}

	#suspend(reason: string): void {
		if (this.#closed) return;
		// 0 s suspension: drop input lease immediately and stop local DataChannels.
		this.#teardownPc();
		this.#update({
			state: "suspended",
			desktopMode: "view_only",
			leaseActive: false,
			suspendedReason: reason,
		});
	}

	#teardownPc(): void {
		clearInterval(this.#statsTimer);
		this.#statsTimer = undefined;
		for (const dc of this.#channels.values()) {
			try {
				dc.close();
			} catch {
				// Ignore close errors.
			}
		}
		this.#channels.clear();
		if (this.#pc) {
			try {
				this.#pc.close();
			} catch {
				// Ignore close errors.
			}
			this.#pc = undefined;
		}
	}

	async #handleNodeEvent(event: NodeEvent): Promise<void> {
		const rtcId = this.#snapshot.rtcId;
		if (!rtcId || this.#closed) return;

		if (event.type === "rtc.answer" && event.rtcId === rtcId) {
			if (!verifySdpSingleFingerprint(event.sdp, event.dtlsSha256)) {
				const reason = "dtls_fingerprint_mismatch";
				this.#update({
					state: "failed",
					desktopMode: "view_only",
					leaseActive: false,
					error: "Remote SDP failed single-fingerprint SHA-256 DTLS verification",
				});
				this.#teardownPc();
				void this.#channel.request("rtc.close", { rtcId, reason }).catch(() => {});
				return;
			}
			if (this.#pc) {
				await this.#pc.setRemoteDescription({ type: "answer", sdp: event.sdp });
			}
			return;
		}

		if (event.type === "rtc.offer" && event.rtcId === rtcId) {
			if (!verifySdpSingleFingerprint(event.sdp, event.dtlsSha256)) {
				const reason = "dtls_fingerprint_mismatch";
				this.#update({
					state: "failed",
					desktopMode: "view_only",
					leaseActive: false,
					error: "Remote SDP offer failed single-fingerprint SHA-256 DTLS verification",
				});
				this.#teardownPc();
				void this.#channel.request("rtc.close", { rtcId, reason }).catch(() => {});
				return;
			}
			if (this.#pc) {
				await this.#pc.setRemoteDescription({ type: "offer", sdp: event.sdp });
				const answer = await this.#pc.createAnswer();
				await this.#pc.setLocalDescription(answer);
				const sdp = this.#pc.localDescription?.sdp ?? answer.sdp ?? "";
				const dtlsSha256 = extractSdpDtlsSha256(sdp);
				if (!dtlsSha256) {
					this.#update({ state: "failed", error: "Local SDP answer missing SHA-256 DTLS fingerprint" });
					this.#teardownPc();
					return;
				}
				await this.#channel.notify({ type: "rtc.answer", rtcId, sdp, dtlsSha256 });
			}
			return;
		}

		if (event.type === "rtc.ice" && event.rtcId === rtcId) {
			if (this.#pc && event.candidate) {
				await this.#pc
					.addIceCandidate({
						candidate: event.candidate,
						...(event.sdpMid !== undefined ? { sdpMid: event.sdpMid } : {}),
						...(event.sdpMLineIndex !== undefined ? { sdpMLineIndex: event.sdpMLineIndex } : {}),
					})
					.catch(() => {});
			}
			return;
		}

		if (event.type === "rtc.state" && event.rtcId === rtcId) {
			if (event.state === "suspended") {
				this.#suspend(event.reason ?? "Suspended by node");
				return;
			}
			this.#update({
				state: event.state,
				...(event.transport ? { transport: event.transport } : {}),
				...(event.desktopMode ? { desktopMode: event.desktopMode } : {}),
				...(event.leaseActive !== undefined ? { leaseActive: event.leaseActive } : {}),
				...(event.p2pBytes !== undefined ? { p2pBytes: event.p2pBytes } : {}),
				...(event.turnBytes !== undefined ? { turnBytes: event.turnBytes } : {}),
				...(event.reason && event.state === "failed" ? { error: event.reason } : {}),
			});
			return;
		}

		if (event.type === "rtc.close" && event.rtcId === rtcId) {
			this.#teardownPc();
			this.#update({
				state: "closed",
				desktopMode: "view_only",
				leaseActive: false,
				...(event.reason ? { suspendedReason: event.reason } : {}),
			});
		}
	}

	async #pollTransportStats(): Promise<void> {
		const pc = this.#pc;
		if (!pc || typeof pc.getStats !== "function" || this.#closed) return;
		try {
			const stats = await pc.getStats();
			const candidates = new Map<string, { candidateType?: string }>();
			let selectedPair: { localCandidateId?: string; remoteCandidateId?: string } | undefined;
			stats.forEach((report: Record<string, unknown>) => {
				if (report.type === "local-candidate" || report.type === "remote-candidate") {
					if (typeof report.id === "string") {
						candidates.set(report.id, {
							candidateType: typeof report.candidateType === "string" ? report.candidateType : undefined,
						});
					}
				} else if (
					report.type === "candidate-pair" &&
					(report.selected === true || report.nominated === true || report.state === "succeeded")
				) {
					selectedPair = {
						localCandidateId: typeof report.localCandidateId === "string" ? report.localCandidateId : undefined,
						remoteCandidateId: typeof report.remoteCandidateId === "string" ? report.remoteCandidateId : undefined,
					};
				}
			});
			if (selectedPair) {
				const localType = selectedPair.localCandidateId ? candidates.get(selectedPair.localCandidateId)?.candidateType : undefined;
				const remoteType = selectedPair.remoteCandidateId ? candidates.get(selectedPair.remoteCandidateId)?.candidateType : undefined;
				const transport: RtcTransportKind =
					classifyCandidateType(localType) === "relay" || classifyCandidateType(remoteType) === "relay"
						? "relay"
						: classifyCandidateType(localType) !== "unknown"
							? classifyCandidateType(localType)
							: classifyCandidateType(remoteType);
				if (transport !== "unknown" && transport !== this.#snapshot.transport) {
					this.#update({ transport });
				}
			}
		} catch {
			// Ignore transient getStats failures.
		}
	}

	#update(patch: Partial<RtcSessionSnapshot>): void {
		this.#snapshot = { ...this.#snapshot, ...patch };
		for (const listener of this.#listeners) listener();
	}
}

export interface PendingTermInput {
	writerEpoch: number;
	inSeq: number;
	data: string;
}

/**
 * RFC-005 §3.5 single-writer `(writerEpoch, inSeq)` input tracker & deduplicator for `ShellTab`
 * Plane 2 (`pika-term/1`) ↔ Plane 1 (`NodeChannel`) failover.
 */
export class TermInputWriter {
	#writerEpoch: number;
	#nextInSeq = 0;
	#unacked: PendingTermInput[] = [];

	constructor(initialEpoch = 1) {
		this.#writerEpoch = initialEpoch;
	}

	get writerEpoch(): number {
		return this.#writerEpoch;
	}

	get unackedCount(): number {
		return this.#unacked.length;
	}

	/** Records an outbound input chunk and returns its `(writerEpoch, inSeq)` envelope. */
	enqueue(data: string): PendingTermInput {
		const entry: PendingTermInput = {
			writerEpoch: this.#writerEpoch,
			inSeq: ++this.#nextInSeq,
			data,
		};
		this.#unacked.push(entry);
		return entry;
	}

	/** Processes `term.input_ack { writerEpoch, upToInSeq }` and drops acknowledged chunks. */
	ack(writerEpoch: number, upToInSeq: number): void {
		if (writerEpoch !== this.#writerEpoch) return;
		this.#unacked = this.#unacked.filter((entry) => entry.inSeq > upToInSeq);
	}

	/**
	 * Adopts a new `writerEpoch` returned by `term.attach` after transport failover, keeping any
	 * still-unacknowledged input chunks ready for at-most-once replay under the active epoch.
	 */
	switchEpoch(nextEpoch: number): PendingTermInput[] {
		if (nextEpoch !== this.#writerEpoch) {
			this.#writerEpoch = nextEpoch;
			this.#nextInSeq = 0;
			this.#unacked = this.#unacked.map((entry) => ({
				writerEpoch: this.#writerEpoch,
				inSeq: ++this.#nextInSeq,
				data: entry.data,
			}));
		}
		return [...this.#unacked];
	}

	/** Returns a snapshot of currently unacknowledged input frames for replay on the same epoch. */
	pending(): PendingTermInput[] {
		return [...this.#unacked];
	}
}
