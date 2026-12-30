import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NodesSettingsSection } from "../src/components/settings/NodesSettingsSection";
import { PIKA_REQ_ID_RE, PikaApi } from "../src/lib/api";
import type { TelemetryReport } from "../src/lib/types";
import { NodeDiagnosticsModal } from "../src/nodes/NodeDiagnosticsModal";
import { BrowserTab } from "../src/nodes/panes/BrowserTab";
import { DesktopTab, RtcTransportBadge } from "../src/nodes/panes/DesktopTab";
import { classifyCandidateType, extractSdpDtlsSha256, RtcSession, TermInputWriter } from "../src/nodes/rtc";
import { NodeSocket, type WebSocketLike } from "../src/nodes/socket";
import { nodeCrypto, settle } from "./support/fakeNode";
import { firstRender, renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { connectFakeClient, jsonResponse, reply } from "./support/workspace";

beforeAll(() => vi.stubGlobal("crypto", nodeCrypto));
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const prov = (unit: string, observer: string, quality: "exact" | "best_effort" | "estimated" = "exact") => ({ unit, observer, quality });
const lat = (count: number, p50Ms: number, p95Ms: number, p99Ms: number) => ({ count, p50Ms, p95Ms, p99Ms });
const mintStun = async () => ({ iceServers: [], ttl: 60, provider: "stun_only" as const });

function makeTelemetry(overrides: Partial<TelemetryReport> = {}): TelemetryReport {
	return {
		days: 30,
		generatedAtMs: Date.parse("2026-12-01T12:00:00Z"),
		storage: {
			doSqlite: {
				dbSizeBytes: 7_500_000_000,
				capBytes: 10_000_000_000,
				pctOf10Gb: 75.0,
				slopeBytesPerDay7d: 50_000_000,
				projectedDaysTo10Gb: 50,
				warn: true,
				tableRows: { sessions: 4200, entries: 180_000 },
				provenance: prov("bytes", "do_sqlite"),
			},
			committedR2: {
				pjlBytes: 200_000_000,
				pdxBytes: 10_000_000,
				pixBytes: 40_000_000,
				pposBytes: 5_000_000,
				pdcBytes: 2_000_000,
				stagedBytes: 3_000_000,
				documentBytes: 1_000_000,
				totalBytes: 261_000_000,
				rawJsonlBytes: 913_500_000,
				bytesUnmeasuredCount: 0,
				provenance: prov("bytes", "r2_commit"),
			},
			reconciledR2: {
				physicalR2Bytes: 270_000_000,
				stagingBytes: 4_000_000,
				retiredBytes: 5_000_000,
				reconciledAtMs: Date.parse("2026-12-01T06:00:00Z"),
				provenance: prov("bytes", "r2_reconcile", "best_effort"),
			},
			ratios: { transcriptCompression: 3.5, searchIndexMultiplier: 0.22, compactionWriteAmplification: 1.15, stagingRetiredShare: 0.033 },
		},
		compute: {
			queryTags: { "sessions.list": { rowsRead: 12_000, rowsWritten: 0, vmSteps: 45_000, provenance: prov("rows", "do_sqlite") } },
			doWakesTotal: {
				wsClient: 100,
				wsNode: 50,
				wsRelay: 25,
				httpIngest: 300,
				httpQuery: 200,
				alarmGc: 5,
				alarmWs: 10,
				provenance: prov("wakes", "do_runtime"),
			},
			doActiveWallMs: 120_000,
			doActiveGbS: 15.4,
			workerCpuMs: { value: 4200, provenance: prov("ms", "worker_cpu", "estimated") },
			queueCpuMs: { value: 1800, provenance: prov("ms", "queue_cpu", "estimated") },
			queueBatchesOk: 120,
			queueRetries: 1,
			memPoolShed503Total: 0,
			heapPeakKb: { value: 38_400, provenance: prov("kb", "cap_alloc") },
			wasmMb: { value: 42.5, provenance: prov("mb", "wasm_mem") },
		},
		network: {
			wsFramesIn: { node: 2000, client: 1500, relay: 500, billedDoRequests20To1: 200 },
			wsFramesOut: { node: 1800, client: 1600, relay: 400 },
			wsBytesIn: { node: 500_000, client: 200_000, relay: 100_000 },
			wsBytesOut: { node: 400_000, client: 300_000, relay: 90_000 },
			wsDrops: { code1008: 1, code4429: 2 },
			r2ClassAOps: 1200,
			r2ClassBOps: 8400,
			isolateFooterCacheHitRatio: 0.94,
			rtcP2pBytes: 85_000_000,
			rtcTurnBytes: 2_500_000,
		},
		latency: {
			traceOwnerMs: lat(50, 12, 38, 65),
			tracePublicMs: lat(20, 10, 28, 42),
			searchTotalMs: lat(40, 25, 70, 110),
			searchCollectMs: lat(40, 15, 45, 80),
			searchProjectMs: lat(40, 10, 25, 35),
			ingestStageR2Ms: lat(100, 18, 55, 90),
			nodeSessionRehydrateMs: lat(10, 40, 95, 140),
		},
		topProjects: [{ project: "pika", sessions: 42, cost: 12.34, entries: 5000 }],
		anomalies: [
			{
				seq: 1,
				atMs: Date.parse("2026-12-01T11:30:00Z"),
				kind: "slow_query",
				entry: "GET /api/v1/search",
				detail: { req_id: "req_abc12345", status: 200, wall_ms: 820, rows_read: 9000 },
			},
		],
		costEstimate: {
			ratesEffectiveDate: "2026-04-01",
			netUsdEnabled: false,
			grossUsd: 4.82,
			netUsd: 1.25,
			breakdownGrossUsd: {
				doDuration: 1.1,
				doSqlRead: 0.42,
				doSqlWrite: 0.3,
				r2Storage: 0.5,
				r2Ops: 0.25,
				workerQueueCpu: 0.75,
				rtcTurn: 1.5,
			},
			provenance: prov("usd", "estimator", "estimated"),
		},
		series: [],
		...overrides,
	};
}

class FakeRawSocket implements WebSocketLike {
	readyState = 0;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	send(data: string) {
		this.sent.push(data);
	}
	close(code = 1000, reason = "") {
		this.readyState = 3;
		this.onclose?.({ code, reason });
	}
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
	receive(frame: unknown) {
		this.onmessage?.({ data: JSON.stringify(frame) });
	}
}

describe("RFC-004 NodeSocket ?v=2 client-initiated literal ping", () => {
	it('sends literal {"type":"ping"} every 20s on ?v=2', () => {
		vi.useFakeTimers();
		const ws = new FakeRawSocket();
		const sock = new NodeSocket("wss://pika.example.com/api/v1/node/connect?v=2", { create: () => ws });
		ws.open();
		ws.receive({
			type: "welcome",
			serverVersion: "0.9.0",
			transportVersion: 2,
			limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 },
		});
		vi.advanceTimersByTime(20_000);
		expect(ws.sent).toEqual(['{"type":"ping"}']);
		ws.receive({ type: "pong" });
		sock.dispose();
	});
});

describe("RFC-006 PikaApi X-Pika-Req-Id header & v2 endpoints", () => {
	it("attaches validated X-Pika-Req-Id on owner calls and omits it on public calls", async () => {
		const seen: Array<string | null> = [];
		const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			seen.push(new Headers(init?.headers).get("X-Pika-Req-Id"));
			return jsonResponse({ items: [], iceServers: [], ttl: 3600, provider: "stun_only" });
		}) as typeof fetch;
		const ownerApi = new PikaApi("/", mockFetch, false);
		await ownerApi.listNodes();
		await ownerApi.mintIceServers();
		expect(seen[0]).toMatch(PIKA_REQ_ID_RE);
		expect(seen[1]).toMatch(PIKA_REQ_ID_RE);
		await new PikaApi("/", mockFetch, true).facets();
		expect(seen[2]).toBeNull();
	});
});

describe("RFC-004 NodesClient chunked agent.entry_read reassembly", () => {
	it("reassembles multiple <= 512 KiB chunks into the full entry payload", async () => {
		const { client } = await connectFakeClient({
			nodeId: "n1",
			onMessage: (msg, node) => {
				if ("id" in msg && msg.type === "agent.entry_read") {
					const offset = msg.offset ?? 0;
					const data = offset === 0 ? "CHUNK_ONE_" : "CHUNK_TWO";
					reply(node, msg.id, {
						entryId: msg.entryId,
						data,
						encoding: "utf8",
						offset,
						byteLength: data.length,
						totalBytes: 19,
						eof: offset !== 0,
					});
					return true;
				}
			},
		});
		expect(await client.readAgentEntry("n1", "ag-1", "entry-big")).toBe("CHUNK_ONE_CHUNK_TWO");
		client.dispose();
	});

	it("advances offset by UTF-8 bytes of res.data (not total res.byteLength) across multi-chunk UTF-8 payloads and guards zero-progress loops", async () => {
		const encoder = new TextEncoder();
		const decoder = new TextDecoder("utf-8");
		// Multi-byte UTF-8 + JSON-dense payload (> 512 KiB) where daemon sets `byteLength = totalBytes`
		// and shrinks chunks to ~180 KiB (simulating both N-1 and N JSON-escaping daemons).
		const raw = `{"text":"${'\\"\\\\\n😀中文'.repeat(50_000)}"}`;
		const rawBytes = encoder.encode(raw);
		expect(rawBytes.byteLength).toBeGreaterThan(600_000);

		const seenOffsets: number[] = [];
		const { client } = await connectFakeClient({
			nodeId: "n1",
			onMessage: (msg, node) => {
				if ("id" in msg && msg.type === "agent.entry_read") {
					if (msg.entryId === "entry-zero-progress") {
						reply(node, msg.id, { entryId: msg.entryId, data: "", encoding: "utf8", offset: msg.offset, byteLength: 999, eof: false });
						return true;
					}
					seenOffsets.push(msg.offset);
					let end = Math.min(rawBytes.byteLength, msg.offset + 180_000);
					while (end > msg.offset && end < rawBytes.byteLength && (rawBytes[end]! & 0xc0) === 0x80) end--;
					const data = decoder.decode(rawBytes.subarray(msg.offset, end));
					reply(node, msg.id, {
						entryId: msg.entryId,
						offset: msg.offset,
						byteLength: rawBytes.byteLength, // Real daemon returns total entry byte length!
						data,
						encoding: "utf8",
						eof: end >= rawBytes.byteLength,
					});
					return true;
				}
			},
		});

		const full = await client.readAgentEntry("n1", "ag-1", "entry-utf8-dense");
		expect(full).toBe(raw);
		expect(seenOffsets.length).toBeGreaterThanOrEqual(4);
		expect(seenOffsets[0]).toBe(0);
		expect(seenOffsets[1]!).toBeLessThanOrEqual(180_000);

		// Zero-progress guard: empty data with eof=false must terminate in 1 call instead of looping.
		expect(await client.readAgentEntry("n1", "ag-1", "entry-zero-progress")).toBe("");
		client.dispose();
	});
});

describe("RFC-005 BrowserTab, DesktopTab, & WebRTC rtc.ts", () => {
	it("defaults BrowserTab to view_only, renders CDP frames + browser.ack, and toggles Human Browser Lease", async () => {
		const { fake, client, rpcCalls } = await connectFakeClient({
			nodeId: "n1",
			onMessage: (msg, node) => {
				if (!("id" in msg)) return;
				if (msg.type === "browser.attach") {
					reply(node, msg.id, { attached: true, mode: "view_only", url: "https://example.com", title: "Example" });
					return true;
				}
				if (msg.type === "browser.control") {
					reply(node, msg.id, { mode: msg.mode });
					return true;
				}
				if (msg.type === "browser.detach") {
					reply(node, msg.id, {});
					return true;
				}
			},
		});
		render(<BrowserTab node="n1" nodeName="mac" agentId="ag-1" channel={client.channel("n1")!} agentRunning />);
		await waitFor(() => expect(q("[data-control-mode='view_only']")).not.toBeNull());
		await act(async () => {
			await fake.send({
				type: "browser.frame",
				agentId: "ag-1",
				frameSeq: 7,
				mimeType: "image/jpeg",
				data: "AAAA",
				width: 800,
				height: 600,
				timestamp: 1,
			});
			await settle(20);
		});
		expect(q("[data-browser-frame]")).not.toBeNull();
		await waitFor(() => expect(rpcCalls).toContainEqual(expect.objectContaining({ type: "browser.ack", agentId: "ag-1", frameSeq: 7 })));

		fireEvent.click(q("[data-browser-pause-take-control]")!);
		await waitFor(() =>
			expect(rpcCalls).toContainEqual(
				expect.objectContaining({ type: "browser.control", agentId: "ag-1", mode: "interactive", pauseRun: true }),
			),
		);
		expect(q("[data-control-mode='interactive']")).not.toBeNull();

		fireEvent.click(q("[data-browser-hand-back]")!);
		await waitFor(() =>
			expect(rpcCalls).toContainEqual(expect.objectContaining({ type: "browser.control", agentId: "ag-1", mode: "view_only" })),
		);
		client.dispose();
	});

	it("enforces DTLS single-fingerprint pinning, candidate classification, and TermInputWriter (writerEpoch, inSeq) failover dedupe", async () => {
		const fp = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
		expect(extractSdpDtlsSha256(`v=0\r\na=fingerprint:sha-256 ${fp}\r\n`)).toBe(fp);
		expect([classifyCandidateType("relay"), classifyCandidateType("host"), classifyCandidateType("srflx")]).toEqual([
			"relay",
			"p2p",
			"p2p",
		]);

		const writer = new TermInputWriter(1);
		expect(writer.enqueue("ls\n")).toEqual({ data: "ls\n", writerEpoch: 1, inSeq: 1 });
		expect(writer.enqueue("pwd\n")).toEqual({ data: "pwd\n", writerEpoch: 1, inSeq: 2 });
		writer.ack(1, 1);
		expect(writer.switchEpoch(2)).toEqual([{ data: "pwd\n", writerEpoch: 2, inSeq: 1 }]);

		const { rerender } = render(<RtcTransportBadge transport="p2p" />);
		expect(screen.getByText("P2P")).toBeTruthy();
		rerender(<RtcTransportBadge transport="relay" />);
		// A relayed connection works and calls nobody.
		expect(screen.getByText("TURN Relay").className).not.toContain("yellow");

		const { client } = await connectFakeClient({ nodeId: "n1" });
		const session = new RtcSession({ channel: client.channel("n1")!, mintIceServers: mintStun, targets: [{ kind: "desktop" }] });
		expect(session.getSnapshot().desktopMode).toBe("view_only");
		session.close();
		client.dispose();
	});

	it("renders DesktopTab with view_only default and gates interactive controls on admin role", () => {
		const { rerender } = render(<DesktopTab node="n1" nodeName="mac" clientRole="member" mintIceServers={mintStun} />);
		expect(q("[data-control-mode='view_only']")).not.toBeNull();
		expect(q("[data-desktop-admin-only]")).not.toBeNull();
		expect(q("[data-desktop-take-control]")).toBeNull();
		rerender(<DesktopTab node="n1" nodeName="mac" clientRole="admin" mintIceServers={mintStun} />);
		expect(q("[data-desktop-take-control]")).not.toBeNull();
		expect(q("[data-desktop-pause-take-control]")).not.toBeNull();
		expect(q("[data-desktop-send-clipboard]")).toBeNull();
	});
});

describe("RFC-006 Statistics System & Cost view and NodeDiagnosticsModal", () => {
	it("NEVER mounts System & Cost toggle or fetches /api/v1/telemetry on /public/statistics", async () => {
		const server = createFakeServer({ telemetry: makeTelemetry() });
		renderApp("/public/statistics", server.fetch);
		await screen.findByRole("heading", { name: "Statistics" }, firstRender);
		expect(screen.queryByRole("radio", { name: "System & Cost" })).toBeNull();
		expect(server.calls.some((c) => c.includes("/telemetry"))).toBe(false);
	});

	it("renders owner-only System & Cost with 10 GB warn badge, 4 R2 ratios, provenance, anomalies, Gross USD, and Net USD gating", async () => {
		renderApp("/statistics?view=system", createFakeServer({ telemetry: makeTelemetry() }).fetch);
		await waitFor(() => expect(q("[data-system-cost-view]")).not.toBeNull(), firstRender);
		expect(q("[data-capacity-warn-badge]")).not.toBeNull();
		const ratios = q("[data-r2-ratios]")!.textContent;
		for (const expected of ["3.50×", "0.22×", "1.15×", "3.3%"]) expect(ratios).toContain(expected);
		expect(document.querySelectorAll("[data-provenance]").length).toBeGreaterThanOrEqual(4);
		expect(q("[data-anomalies-table]")!.textContent).toContain("req_abc12345");
		expect(q("[data-gross-usd-card]")!.textContent).toContain("$4.82");
		expect(q("[data-net-usd-card]")).toBeNull();
	});

	it("renders Net USD card ONLY when costEstimate.netUsdEnabled === true", async () => {
		const report = makeTelemetry();
		report.costEstimate.netUsdEnabled = true;
		renderApp("/statistics?view=system", createFakeServer({ telemetry: report }).fetch);
		await waitFor(() => expect(q("[data-net-usd-card]")).not.toBeNull(), firstRender);
		expect(q("[data-net-usd-card]")!.textContent).toContain("$1.25");
	});

	it("renders NodeDiagnosticsModal with < 10% free disk warning, workers RSS/heap, admin-only logs, and E2E Request.id", async () => {
		const { client } = await connectFakeClient({
			nodeId: "n1",
			clientRole: "admin",
			onMessage: (msg, node) => {
				if ("id" in msg && msg.type === "node.diagnostics") {
					reply(node, msg.id, {
						os: "darwin",
						arch: "arm64",
						nodeVersion: "v22.19.0",
						daemonVersion: "0.4.0",
						uptimeMs: 3_600_000,
						daemonRssBytes: 64 * 1024 * 1024,
						disks: [
							{ path: "/Users/me/.pika-node", freeBytes: 5 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, freePercent: 5.0, lowSpace: true },
						],
						workers: [
							{
								agentId: "ag-1",
								rootSessionId: "sess-1",
								pid: 9991,
								rssBytes: 120 * 1024 * 1024,
								heapUsedBytes: 45 * 1024 * 1024,
								runState: "running",
								uptimeMs: 60_000,
							},
						],
						activeProcessesCount: 3,
						rttMs: 14,
						iceCandidateType: "host",
						rtcP2pBytes: 1024 * 1024,
						rtcTurnBytes: 0,
						rawSdkDeltas: 500,
						coalescedWsFrames: 50,
						...(msg.includeLogs ? { logs: { daemonLog: "[INFO] pika-node started [REDACTED]", truncated: true, byteLength: 42 } } : {}),
					});
					return true;
				}
			},
		});
		const { rerender } = render(<NodeDiagnosticsModal nodeId="n1" nodeName="mac" client={client} clientRole="member" onClose={() => {}} />);
		await waitFor(() => expect(q("[data-low-space-warning]")).not.toBeNull());
		expect(q("[data-diagnostics-request-id]")).not.toBeNull();
		expect(q("[data-diagnostics-logs-locked]")).not.toBeNull();
		expect(q("[data-diagnostics-workers]")!.textContent).toContain("9991");
		rerender(<NodeDiagnosticsModal nodeId="n1" nodeName="mac" client={client} clientRole="admin" onClose={() => {}} />);
		fireEvent.click(q("[data-diagnostics-include-logs]")!);
		await waitFor(() => expect(q("[data-diagnostics-logs]")!.textContent).toContain("[REDACTED]"));
		client.dispose();
	});

	it.each([
		["disabled", true],
		["Linger=no", true],
		["enabled", false],
	] as const)("renders Linux loginctl enable-linger banner when lingerStatus is %s (visible=%s)", (lingerStatus, visible) => {
		const view = renderWithApi(<NodesSettingsSection lingerStatus={lingerStatus} />, createFakeServer({}).fetch, "/settings/nodes");
		const banner = q("[data-linger-banner]");
		if (visible) {
			expect(banner).not.toBeNull();
			if (lingerStatus === "disabled") expect(banner!.textContent).toContain("loginctl enable-linger");
		} else expect(banner).toBeNull();
		view.unmount();
	});
});
