import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodesClient, NodeView } from "../src/nodes/client";
import type { AgentInfo, Checkout, NodeDiagnosticsResult, TerminalInfo } from "../src/nodes/contract";
import { MachineCanvas } from "../src/nodes/workspace/MachineCanvas";

import { gitCheckout } from "./support/checkouts";
import { makeAgent, makeNodeView as makeBaseNodeView, makeTerminal } from "./support/workspace";

afterEach(cleanup);

function makeNodeView(overrides: Partial<NodeView> = {}): NodeView {
	const agents: AgentInfo[] = [
		makeAgent("ag-run", {
			name: "Refactor router",
			cwd: "/home/minhu/code/pika",
			projectName: "pika",
			checkoutId: "chk-1",
			model: "claude-sonnet-4",
			runState: "running",
			createdAt: Date.now() - 120_000,
			updatedAt: Date.now() - 5_000,
		}),
		makeAgent("ag-idle", {
			name: "Old thread",
			cwd: "/home/minhu/code/carrel",
			projectName: "carrel",
			checkoutId: "chk-2",
			runState: "idle",
			createdAt: Date.now() - 600_000,
			updatedAt: Date.now() - 300_000,
		}),
	];
	const checkouts: Checkout[] = [gitCheckout("a", "/home/minhu/code/pika", { id: "chk-1", name: "pika" })];
	const terminals: TerminalInfo[] = [
		makeTerminal("term-1", {
			pid: 4242,
			cwd: "/home/minhu/code/pika",
			argv: ["/bin/bash", "-l"],
			title: "bash",
			createdAt: Date.now() - 30_000,
		}),
	];
	const base = makeBaseNodeView("homelab", agents, {
		name: "minhu-homelab",
		host: "192.168.0.1",
		home: "/home/minhu",
		terminals,
		checkouts,
	});
	return {
		...base,
		...overrides,
	};
}

describe("MachineCanvas", () => {
	it("renders host resource usage, running agents paired with worker PID/RSS, repositories, terminals, and actions", async () => {
		const diagnostics: NodeDiagnosticsResult = {
			os: "linux",
			arch: "x64",
			nodeVersion: "v24.16.0",
			daemonVersion: "0.8.0",
			uptimeMs: 7_200_000,
			daemonRssBytes: 170 * 1024 ** 2,
			hostTotalMemBytes: 32 * 1024 ** 3,
			hostFreeMemBytes: 18 * 1024 ** 3,
			cpuCount: 8,
			cpuModel: "Intel(R) Xeon(R) CPU E-2288G @ 3.70GHz",
			loadAvg: [1.25, 0.9, 0.72],
			hostUptimeSec: 86_400 * 3,
			disks: [
				{
					path: "/home/minhu/.pika-node",
					freeBytes: 180 * 1024 ** 3,
					totalBytes: 500 * 1024 ** 3,
					freePercent: 36,
					lowSpace: false,
				},
			],
			workers: [
				{
					agentId: "ag-run",
					rootSessionId: "sess-1",
					pid: 9911,
					rssBytes: 240 * 1024 ** 2,
					heapUsedBytes: 96 * 1024 ** 2,
					runState: "running",
					uptimeMs: 120_000,
				},
			],
			activeProcessesCount: 3,
			rttMs: 14,
			iceCandidateType: "host",
			lingerStatus: "enabled",
		};
		const nodeDiagnostics = vi.fn(async (_id: string, includeLogs?: boolean) => ({
			diagnostics: includeLogs
				? { ...diagnostics, logs: { daemonLog: "2026-12-23 server link: online\n", truncated: false, byteLength: 31 } }
				: diagnostics,
			requestId: "req-1",
		}));
		const client = { nodeDiagnostics } as unknown as NodesClient;
		const onSelectAgent = vi.fn();
		const onStopAgent = vi.fn();
		const onSelectCheckout = vi.fn();
		const onSelectTerminal = vi.fn();
		const onNewThread = vi.fn();

		const { container } = render(
			<MachineCanvas
				nodeView={makeNodeView()}
				client={client}
				home="/home/minhu"
				canAgent
				clientRole="admin"
				pollIntervalMs={0}
				onSelectAgent={onSelectAgent}
				onStopAgent={onStopAgent}
				onSelectCheckout={onSelectCheckout}
				onSelectTerminal={onSelectTerminal}
				onNewThread={onNewThread}
			/>,
		);

		await waitFor(() => expect(container.querySelector("[data-metric='memory']")?.textContent).toContain("of 32.0 GiB total"));
		expect(container.querySelector("[data-metric='cpu']")?.textContent).toContain("1.25 · 0.90 · 0.72");
		expect(container.querySelector("[data-metric='cpu']")?.textContent).toContain("8 cores");
		expect(container.querySelector("[data-metric='disk']")?.textContent).toContain("180.0 GiB free");
		expect(container.querySelector("[data-metric='network']")?.textContent).toContain("14 ms");

		// Running agent paired with worker PID & RSS
		const runRow = container.querySelector("[data-machine-agent-row='ag-run']")!;
		expect(runRow.textContent).toContain("Refactor router");
		expect(runRow.textContent).toContain("PID 9911");
		expect(runRow.textContent).toContain("240 MiB");

		// Click agent row -> opens thread
		fireEvent.click(runRow.querySelector("button")!);
		expect(onSelectAgent).toHaveBeenCalledWith("homelab\nagent:ag-run");

		// Click Stop on running agent
		fireEvent.click(container.querySelector("[data-machine-agent-stop='ag-run']")!);
		expect(onStopAgent).toHaveBeenCalledWith("homelab", "ag-run");

		// Click repo -> opens repo workspace
		fireEvent.click(container.querySelector("[data-machine-checkout='chk-1'] button")!);
		expect(onSelectCheckout).toHaveBeenCalledWith("homelab", expect.objectContaining({ id: "chk-1" }));

		// Click live terminal -> opens terminal
		fireEvent.click(container.querySelector("[data-machine-terminal='term-1'] button")!);
		expect(onSelectTerminal).toHaveBeenCalledWith("homelab", "term-1");

		// Calm metrics: 20px KPI numerals with hairline bars, no Idle pill on the idle row.
		const idleRow = container.querySelector("[data-machine-agent-row='ag-idle']")!;
		expect(idleRow.textContent).not.toContain("Idle");
		for (const metric of ["memory", "cpu", "disk"] as const) {
			const kpi = container.querySelector(`[data-metric='${metric}'] .text-heading`);
			expect(kpi).not.toBeNull();
			expect(kpi!.className).toContain("tabular-nums");
		}
		const meter = container.querySelector("[data-meter-bar]");
		expect(meter).not.toBeNull();
		expect(meter!.className).toContain("h-[2px]");
		// Agent filter is the canonical segmented control, not a hand-rolled tablist.
		expect(container.querySelector('[role="tablist"]')).toBeNull();
		expect(container.querySelector('[aria-label="Filter agents"]')).not.toBeNull();
		// Sandbox diagnostic owns its single heading (no duplicate above it).
		expect([...container.querySelectorAll("h2")].filter((h) => h.textContent === "Command sandbox")).toHaveLength(0);

		// Expand admin redacted daemon logs on demand
		fireEvent.click(container.querySelector("[data-machine-logs-toggle]")!);
		await waitFor(() => expect(nodeDiagnostics).toHaveBeenCalledWith("homelab", true));
		await waitFor(() => expect(container.textContent).toContain("server link: online"));
	});

	it("degrades cleanly on N-1 daemons omitting host memory/CPU fields and surfaces linger warning", async () => {
		const nMinus1Diagnostics: NodeDiagnosticsResult = {
			os: "linux",
			arch: "x64",
			nodeVersion: "v22.19.0",
			daemonVersion: "0.7.0",
			uptimeMs: 60_000,
			daemonRssBytes: 150 * 1024 ** 2,
			disks: [{ path: "/home/minhu/.pika-node", freeBytes: 5 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, freePercent: 5, lowSpace: true }],
			workers: [],
			activeProcessesCount: 1,
			lingerStatus: "disabled",
		};
		const client = {
			nodeDiagnostics: vi.fn(async () => ({ diagnostics: nMinus1Diagnostics, requestId: "req-2" })),
		} as unknown as NodesClient;

		const { container } = render(
			<MachineCanvas
				nodeView={makeNodeView({ agents: [], checkouts: [], terminals: [] })}
				client={client}
				home="/home/minhu"
				canAgent
				pollIntervalMs={0}
				onSelectAgent={vi.fn()}
			/>,
		);

		await waitFor(() => expect(container.querySelector("[data-metric='memory']")?.textContent).toContain("150 MiB"));
		expect(container.querySelector("[data-metric='cpu']")?.textContent).toContain("0 workers");
		expect(container.textContent).toContain("Low disk space");
		expect(container.textContent).toContain("Linux user linger is disabled");
	});

	it("renders — instead of misleading 0 B when worker RSS is unavailable and aggregates only known positive RSS values", async () => {
		const allUnavailableDiagnostics: NodeDiagnosticsResult = {
			os: "darwin",
			arch: "arm64",
			nodeVersion: "v24.16.0",
			daemonVersion: "0.10.0",
			uptimeMs: 60_000,
			daemonRssBytes: 170 * 1024 ** 2,
			hostTotalMemBytes: 32 * 1024 ** 3,
			hostFreeMemBytes: 16 * 1024 ** 3,
			disks: [{ path: "/Users/me/.pika-node", freeBytes: 100 * 1024 ** 3, totalBytes: 500 * 1024 ** 3, freePercent: 20, lowSpace: false }],
			workers: [
				{ agentId: "ag-run", rootSessionId: "sess-1", pid: 7001, rssBytes: 0, runState: "running", uptimeMs: 10_000 },
				{ agentId: "ag-idle", rootSessionId: "sess-2", pid: 7002, rssBytes: Number.NaN, runState: "idle", uptimeMs: 20_000 },
			],
			activeProcessesCount: 2,
		};
		const client1 = {
			nodeDiagnostics: vi.fn(async () => ({ diagnostics: allUnavailableDiagnostics, requestId: "req-unavail" })),
		} as unknown as NodesClient;

		const first = render(
			<MachineCanvas nodeView={makeNodeView()} client={client1} home="/home/minhu" canAgent pollIntervalMs={0} onSelectAgent={vi.fn()} />,
		);

		await waitFor(() => expect(first.container.querySelector("[data-machine-agent-rss='ag-run']")?.textContent).toBe("—"));
		expect(first.container.querySelector("[data-machine-agent-rss='ag-idle']")?.textContent).toBe("—");
		expect(first.container.querySelector("[data-machine-agent-rss='ag-run']")?.getAttribute("data-tip")).toBe("Worker RSS unavailable");
		expect(first.container.querySelector("[data-machine-agent-row='ag-run']")?.textContent).not.toContain("0 B");
		expect(first.container.querySelector("[data-metric='memory']")?.textContent).toContain("Workers —");
		expect(first.container.querySelector("[data-metric='memory']")?.textContent).not.toContain("0 B");
		first.unmount();

		// Mixed: 1 known positive RSS + 1 unavailable (0) -> sums only positive RSS and renders — for the unavailable row.
		const mixedDiagnostics: NodeDiagnosticsResult = {
			...allUnavailableDiagnostics,
			workers: [
				{ agentId: "ag-run", rootSessionId: "sess-1", pid: 7001, rssBytes: 160 * 1024 ** 2, runState: "running", uptimeMs: 10_000 },
				{ agentId: "ag-idle", rootSessionId: "sess-2", pid: 7002, rssBytes: -1, runState: "idle", uptimeMs: 20_000 },
			],
		};
		const client2 = {
			nodeDiagnostics: vi.fn(async () => ({ diagnostics: mixedDiagnostics, requestId: "req-mixed" })),
		} as unknown as NodesClient;

		const second = render(
			<MachineCanvas nodeView={makeNodeView()} client={client2} home="/home/minhu" canAgent pollIntervalMs={0} onSelectAgent={vi.fn()} />,
		);

		await waitFor(() => expect(second.container.querySelector("[data-machine-agent-rss='ag-run']")?.textContent).toBe("160 MiB"));
		expect(second.container.querySelector("[data-machine-agent-rss='ag-idle']")?.textContent).toBe("—");
		expect(second.container.querySelector("[data-metric='memory']")?.textContent).toContain("Workers 160 MiB");
	});

	it("stays up when a node answers without its disks and workers", async () => {
		const client = {
			nodeDiagnostics: vi.fn(async () => ({ diagnostics: { os: "linux", arch: "x64" } as NodeDiagnosticsResult, requestId: "req-bare" })),
		} as unknown as NodesClient;
		const { container } = render(
			<MachineCanvas nodeView={makeNodeView()} client={client} home="/home/minhu" canAgent pollIntervalMs={0} onSelectAgent={vi.fn()} />,
		);
		await waitFor(() => expect(container.querySelector("[data-metric='cpu']")?.textContent).toContain("0 workers"));
		expect(container.querySelector("[data-metric='cpu']")?.textContent).toContain("0 active processes");
	});
});
