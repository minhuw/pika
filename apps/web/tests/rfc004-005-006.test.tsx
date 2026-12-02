import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PIKA_REQ_ID_RE, PikaApi } from "../src/lib/api";
import type { TelemetryReport } from "../src/lib/types";
import { NodeDiagnosticsModal } from "../src/nodes/NodeDiagnosticsModal";
import { NodesPage } from "../src/pages/Devices";
import { NodesClient } from "../src/nodes/client";
import type { ClientMessage, NodeMessage } from "../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { BrowserTab } from "../src/nodes/panes/BrowserTab";
import { DesktopTab, RtcTransportBadge } from "../src/nodes/panes/DesktopTab";
import { classifyCandidateType, extractSdpDtlsSha256, RtcSession, TermInputWriter } from "../src/nodes/rtc";
import { NodeSocket, type WebSocketLike } from "../src/nodes/socket";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

function makeTelemetry(overrides: Partial<TelemetryReport> = {}): TelemetryReport {
	const prov = { unit: "bytes", observer: "do_sqlite", quality: "exact" as const };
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
				provenance: prov,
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
				provenance: { unit: "bytes", observer: "r2_commit", quality: "exact" },
			},
			reconciledR2: {
				physicalR2Bytes: 270_000_000,
				stagingBytes: 4_000_000,
				retiredBytes: 5_000_000,
				reconciledAtMs: Date.parse("2026-12-01T06:00:00Z"),
				provenance: { unit: "bytes", observer: "r2_reconcile", quality: "best_effort" },
			},
			ratios: {
				transcriptCompression: 3.5,
				searchIndexMultiplier: 0.22,
				compactionWriteAmplification: 1.15,
				stagingRetiredShare: 0.033,
			},
		},
		compute: {
			queryTags: {
				"sessions.list": { rowsRead: 12_000, rowsWritten: 0, vmSteps: 45_000, provenance: { unit: "rows", observer: "do_sqlite", quality: "exact" } },
			},
			doWakesTotal: {
				wsClient: 100,
				wsNode: 50,
				wsRelay: 25,
				httpIngest: 300,
				httpQuery: 200,
				alarmGc: 5,
				alarmWs: 10,
				provenance: { unit: "wakes", observer: "do_runtime", quality: "exact" },
			},
			doActiveWallMs: 120_000,
			doActiveGbS: 15.4,
			workerCpuMs: { value: 4200, provenance: { unit: "ms", observer: "worker_cpu", quality: "estimated" } },
			queueCpuMs: { value: 1800, provenance: { unit: "ms", observer: "queue_cpu", quality: "estimated" } },
			queueBatchesOk: 120,
			queueRetries: 1,
			memPoolShed503Total: 0,
			heapPeakKb: { value: 38_400, provenance: { unit: "kb", observer: "cap_alloc", quality: "exact" } },
			wasmMb: { value: 42.5, provenance: { unit: "mb", observer: "wasm_mem", quality: "exact" } },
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
			traceOwnerMs: { count: 50, p50Ms: 12, p95Ms: 38, p99Ms: 65 },
			tracePublicMs: { count: 20, p50Ms: 10, p95Ms: 28, p99Ms: 42 },
			searchTotalMs: { count: 40, p50Ms: 25, p95Ms: 70, p99Ms: 110 },
			searchCollectMs: { count: 40, p50Ms: 15, p95Ms: 45, p99Ms: 80 },
			searchProjectMs: { count: 40, p50Ms: 10, p95Ms: 25, p99Ms: 35 },
			ingestStageR2Ms: { count: 100, p50Ms: 18, p95Ms: 55, p99Ms: 90 },
			nodeSessionRehydrateMs: { count: 10, p50Ms: 40, p95Ms: 95, p99Ms: 140 },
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
			provenance: { unit: "usd", observer: "estimator", quality: "estimated" },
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
	send(data: string): void {
		this.sent.push(data);
	}
	close(code = 1000, reason = ""): void {
		this.readyState = 3;
		this.onclose?.({ code, reason });
	}
	open(): void {
		this.readyState = 1;
		this.onopen?.();
	}
	receive(frame: unknown): void {
		this.onmessage?.({ data: JSON.stringify(frame) });
	}
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("RFC-004 NodeSocket ?v=2 client-initiated literal ping", () => {
	it("sends literal {\"type\":\"ping\"} every 20s on ?v=2 and replies pong to v1 server ping", () => {
		vi.useFakeTimers();
		const ws = new FakeRawSocket();
		const sock = new NodeSocket("wss://pika.example.com/api/v1/node/connect?v=2", { create: () => ws });
		ws.open();
		ws.receive({ type: "welcome", serverVersion: "0.9.0", transportVersion: 2, limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 } });

		// Client sends literal {"type":"ping"} every 20s
		vi.advanceTimersByTime(20_000);
		expect(ws.sent).toEqual(['{"type":"ping"}']);
		ws.receive({ type: "pong" });

		// Also remains compatible with v1 server ping
		ws.receive({ type: "ping", at: 123 });
		expect(ws.sent.at(-1)).toBe('{"type":"pong"}');

		sock.dispose();
	});
});

describe("RFC-006 PikaApi X-Pika-Req-Id header & v2 endpoints", () => {
	it("attaches validated X-Pika-Req-Id on owner calls and omits it on public calls", async () => {
		const seenHeaders: Array<{ url: string; reqId: string | null }> = [];
		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			seenHeaders.push({ url: String(input), reqId: headers.get("X-Pika-Req-Id") });
			return new Response(JSON.stringify({ items: [], iceServers: [], ttl: 3600, provider: "stun_only" }), { status: 200 });
		}) as typeof fetch;

		const ownerApi = new PikaApi("/", mockFetch, false);
		await ownerApi.listNodes();
		await ownerApi.mintIceServers();
		expect(seenHeaders[0]!.reqId).toMatch(PIKA_REQ_ID_RE);
		expect(seenHeaders[1]!.reqId).toMatch(PIKA_REQ_ID_RE);

		const publicApi = new PikaApi("/", mockFetch, true);
		await publicApi.facets();
		expect(seenHeaders[2]!.reqId).toBeNull();
	});
});

describe("RFC-004 NodesClient chunked agent.entry_read reassembly", () => {
	it("reassembles multiple <= 512 KiB chunks into the full entry payload", async () => {
		const fake = await FakeNode.create("n1");
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg: ClientMessage, node: FakeNode) => {
			if ("id" in msg && msg.type === "agent.entry_read") {
				const offset = msg.offset ?? 0;
				const part = offset === 0 ? "CHUNK_ONE_" : "CHUNK_TWO";
				const eof = offset !== 0;
				void node.send({
					type: "reply",
					id: msg.id,
					result: {
						entryId: msg.entryId,
						data: part,
						encoding: "utf8",
						offset,
						byteLength: part.length,
						totalBytes: 19,
						eof,
					},
				} as NodeMessage);
				return;
			}
			baseOnMessage(msg, node);
		};
		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake.allowed.add(id.fingerprint);
		await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });

		const client = new NodesClient({ socketUrl: "ws://local", store, label: "test", socket: { create: socketTo(fake) } });
		await client.start();
		await waitFor(() => expect(client.channel("n1")).toBeDefined());

		const assembled = await client.readAgentEntry("n1", "ag-1", "entry-big");
		expect(assembled).toBe("CHUNK_ONE_CHUNK_TWO");
		client.dispose();
	});
});

describe("RFC-005 BrowserTab, DesktopTab, & WebRTC rtc.ts", () => {
	it("defaults BrowserTab to view_only, renders CDP frames + browser.ack, and toggles Human Browser Lease", async () => {
		const fake = await FakeNode.create("n1");
		const received: ClientMessage[] = [];
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg, node) => {
			received.push(msg);
			if ("id" in msg) {
				if (msg.type === "browser.attach") {
					return void node.send({ type: "reply", id: msg.id, result: { attached: true, mode: "view_only", url: "https://example.com", title: "Example" } } as NodeMessage);
				}
				if (msg.type === "browser.control") {
					return void node.send({ type: "reply", id: msg.id, result: { mode: msg.mode } } as NodeMessage);
				}
				if (msg.type === "browser.detach") {
					return void node.send({ type: "reply", id: msg.id, result: {} } as NodeMessage);
				}
			}
			baseOnMessage(msg, node);
		};
		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake.allowed.add(id.fingerprint);
		await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });
		const client = new NodesClient({ socketUrl: "ws://local", store, label: "test", socket: { create: socketTo(fake) } });
		await client.start();
		await waitFor(() => expect(client.channel("n1")).toBeDefined());

		const channel = client.channel("n1")!;
		render(<BrowserTab node="n1" nodeName="mac" agentId="ag-1" channel={channel} agentRunning />);
		await waitFor(() => expect(document.querySelector("[data-control-mode='view_only']")).not.toBeNull());

		// Receive CDP JPEG frame and verify browser.ack credit is sent
		await act(async () => {
			await fake.send({ type: "browser.frame", agentId: "ag-1", frameSeq: 7, mimeType: "image/jpeg", data: "AAAA", width: 800, height: 600, timestamp: 1 });
			await settle(20);
		});
		expect(document.querySelector("[data-browser-frame]")).not.toBeNull();
		await waitFor(() => expect(received).toContainEqual(expect.objectContaining({ type: "browser.ack", agentId: "ag-1", frameSeq: 7 })));

		// Pause Run & Take Control -> browser.control { mode: "interactive", pauseRun: true }
		fireEvent.click(document.querySelector("[data-browser-pause-take-control]")!);
		await waitFor(() =>
			expect(received).toContainEqual(expect.objectContaining({ type: "browser.control", agentId: "ag-1", mode: "interactive", pauseRun: true })),
		);
		expect(document.querySelector("[data-control-mode='interactive']")).not.toBeNull();

		// Hand Back to Agent -> browser.control { mode: "view_only" }
		fireEvent.click(document.querySelector("[data-browser-hand-back]")!);
		await waitFor(() =>
			expect(received).toContainEqual(expect.objectContaining({ type: "browser.control", agentId: "ag-1", mode: "view_only" })),
		);
		client.dispose();
	});

	it("enforces DTLS single-fingerprint pinning, candidate classification, and TermInputWriter (writerEpoch, inSeq) failover dedupe", async () => {
		const fp = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
		expect(extractSdpDtlsSha256(`v=0\r\na=fingerprint:sha-256 ${fp}\r\n`)).toBe(fp);
		expect(classifyCandidateType("relay")).toBe("relay");
		expect(classifyCandidateType("host")).toBe("p2p");
		expect(classifyCandidateType("srflx")).toBe("p2p");

		// TermInputWriter: (writerEpoch, inSeq) + term.input_ack dedupe + failover replay
		const writer = new TermInputWriter(1);
		const first = writer.enqueue("ls\n");
		const second = writer.enqueue("pwd\n");
		expect(first).toEqual({ data: "ls\n", writerEpoch: 1, inSeq: 1 });
		expect(second).toEqual({ data: "pwd\n", writerEpoch: 1, inSeq: 2 });
		// Ack seq 1; seq 2 remains unacked -> switching epoch replays ONLY seq 2
		writer.ack(1, 1);
		const replayed = writer.switchEpoch(2);
		expect(replayed).toEqual([{ data: "pwd\n", writerEpoch: 2, inSeq: 1 }]);

		// Verify RtcTransportBadge renders P2P and TURN Relay badges
		const { rerender } = render(<RtcTransportBadge transport="p2p" />);
		expect(screen.getByText("P2P")).toBeTruthy();
		rerender(<RtcTransportBadge transport="relay" />);
		expect(screen.getByText("TURN Relay")).toBeTruthy();

		// Verify RtcSession starts in view_only mode and binds to parent Plane 1 channel
		const fake = await FakeNode.create("n1");
		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake.allowed.add(id.fingerprint);
		await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });
		const client = new NodesClient({ socketUrl: "ws://local", store, label: "test", socket: { create: socketTo(fake) } });
		await client.start();
		await waitFor(() => expect(client.channel("n1")).toBeDefined());
		const session = new RtcSession({
			channel: client.channel("n1")!,
			mintIceServers: async () => ({ iceServers: [], ttl: 60, provider: "stun_only" }),
			targets: [{ kind: "desktop" }],
		});
		expect(session.getSnapshot().desktopMode).toBe("view_only");
		session.close();
		client.dispose();
	});

	it("renders DesktopTab with view_only default and gates interactive controls on admin role", () => {
		const { rerender } = render(
			<DesktopTab
				node="n1"
				nodeName="mac"
				clientRole="member"
				mintIceServers={async () => ({ iceServers: [], ttl: 60, provider: "stun_only" })}
			/>,
		);
		expect(document.querySelector("[data-control-mode='view_only']")).not.toBeNull();
		expect(document.querySelector("[data-desktop-admin-only]")).not.toBeNull();
		expect(document.querySelector("[data-desktop-take-control]")).toBeNull();

		rerender(
			<DesktopTab
				node="n1"
				nodeName="mac"
				clientRole="admin"
				mintIceServers={async () => ({ iceServers: [], ttl: 60, provider: "stun_only" })}
			/>,
		);
		expect(document.querySelector("[data-desktop-take-control]")).not.toBeNull();
		expect(document.querySelector("[data-desktop-pause-take-control]")).not.toBeNull();
		// Explicit Send Clipboard stays hidden until interactive Human Input Lease is active
		expect(document.querySelector("[data-desktop-send-clipboard]")).toBeNull();
	});
});

describe("RFC-006 Statistics System & Cost view and NodeDiagnosticsModal", () => {
	it("NEVER mounts System & Cost toggle or fetches /api/v1/telemetry on /public/statistics", async () => {
		const server = createFakeServer({ telemetry: makeTelemetry() });
		renderApp("/public/statistics", server.fetch);
		await screen.findByRole("heading", { name: "Statistics" });
		expect(screen.queryByRole("radio", { name: "System & Cost" })).toBeNull();
		expect(server.calls.some((c) => c.includes("/telemetry"))).toBe(false);
	});

	it("renders owner-only System & Cost with 10 GB warn badge, 4 R2 ratios, provenance, anomalies, Gross USD, and Net USD gating", async () => {
		const server = createFakeServer({ telemetry: makeTelemetry() });
		renderApp("/statistics?view=system", server.fetch);

		await waitFor(() => expect(document.querySelector("[data-system-cost-view]")).not.toBeNull());
		expect(document.querySelector("[data-capacity-warn-badge]")).not.toBeNull();
		expect(document.querySelector("[data-r2-ratios]")!.textContent).toContain("3.50×");
		expect(document.querySelector("[data-r2-ratios]")!.textContent).toContain("0.22×");
		expect(document.querySelector("[data-r2-ratios]")!.textContent).toContain("1.15×");
		expect(document.querySelector("[data-r2-ratios]")!.textContent).toContain("3.3%");
		expect(document.querySelectorAll("[data-provenance]").length).toBeGreaterThanOrEqual(4);
		expect(document.querySelector("[data-anomalies-table]")!.textContent).toContain("req_abc12345");
		expect(document.querySelector("[data-gross-usd-card]")!.textContent).toContain("$4.82");
		// Net USD card MUST be absent when netUsdEnabled === false
		expect(document.querySelector("[data-net-usd-card]")).toBeNull();
	});

	it("renders Net USD card ONLY when costEstimate.netUsdEnabled === true", async () => {
		const report = makeTelemetry();
		report.costEstimate.netUsdEnabled = true;
		const server = createFakeServer({ telemetry: report });
		renderApp("/statistics?view=system", server.fetch);

		await waitFor(() => expect(document.querySelector("[data-net-usd-card]")).not.toBeNull());
		expect(document.querySelector("[data-net-usd-card]")!.textContent).toContain("$1.25");
	});

	it("renders NodeDiagnosticsModal with < 10% free disk warning, workers RSS/heap, admin-only logs, and E2E Request.id", async () => {
		const fake = await FakeNode.create("n1");
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({ ...baseWelcome(), clientRole: "admin" });
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg, node) => {
			if ("id" in msg && msg.type === "node.diagnostics") {
				return void node.send({
					type: "reply",
					id: msg.id,
					result: {
						os: "darwin",
						arch: "arm64",
						nodeVersion: "v22.19.0",
						daemonVersion: "0.4.0",
						uptimeMs: 3_600_000,
						daemonRssBytes: 64 * 1024 * 1024,
						disks: [{ path: "/Users/me/.pika-node", freeBytes: 5 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, freePercent: 5.0, lowSpace: true }],
						workers: [{ agentId: "ag-1", rootSessionId: "sess-1", pid: 9991, rssBytes: 120 * 1024 * 1024, heapUsedBytes: 45 * 1024 * 1024, runState: "running", uptimeMs: 60_000 }],
						activeProcessesCount: 3,
						rttMs: 14,
						iceCandidateType: "host",
						rtcP2pBytes: 1024 * 1024,
						rtcTurnBytes: 0,
						rawSdkDeltas: 500,
						coalescedWsFrames: 50,
						...(msg.includeLogs ? { logs: { daemonLog: "[INFO] pika-node started [REDACTED]", truncated: true, byteLength: 42 } } : {}),
					},
				} as NodeMessage);
			}
			baseOnMessage(msg, node);
		};
		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake.allowed.add(id.fingerprint);
		await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });
		const client = new NodesClient({ socketUrl: "ws://local", store, label: "admin", socket: { create: socketTo(fake) } });
		await client.start();
		await waitFor(() => expect(client.channel("n1")).toBeDefined());

		// Non-admin: log checkbox is locked
		const { rerender } = render(<NodeDiagnosticsModal nodeId="n1" nodeName="mac" client={client} clientRole="member" onClose={() => {}} />);
		await waitFor(() => expect(document.querySelector("[data-low-space-warning]")).not.toBeNull());
		expect(document.querySelector("[data-diagnostics-request-id]")).not.toBeNull();
		expect(document.querySelector("[data-diagnostics-logs-locked]")).not.toBeNull();
		expect(document.querySelector("[data-diagnostics-workers]")!.textContent).toContain("9991");

		// Admin: can include redacted logs
		rerender(<NodeDiagnosticsModal nodeId="n1" nodeName="mac" client={client} clientRole="admin" onClose={() => {}} />);
		fireEvent.click(document.querySelector("[data-diagnostics-include-logs]")!);
		await waitFor(() => expect(document.querySelector("[data-diagnostics-logs]")!.textContent).toContain("[REDACTED]"));

		client.dispose();
	});

	it("renders Linux loginctl enable-linger banner when lingerStatus is 'disabled' or 'no' or 'Linger=no'", () => {
		const server = createFakeServer({});
		const first = renderWithApi(<NodesPage lingerStatus="disabled" />, server.fetch, "/devices");
		expect(document.querySelector("[data-linger-banner]")).not.toBeNull();
		expect(document.querySelector("[data-linger-banner]")!.textContent).toContain("loginctl enable-linger");
		first.unmount();

		const second = renderWithApi(<NodesPage lingerStatus="Linger=no" />, server.fetch, "/devices");
		expect(document.querySelector("[data-linger-banner]")).not.toBeNull();
		second.unmount();

		const third = renderWithApi(<NodesPage lingerStatus="enabled" />, server.fetch, "/devices");
		expect(document.querySelector("[data-linger-banner]")).toBeNull();
		third.unmount();
	});
});
