import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppToastProvider } from "../src/components/ui";
import type { NodesClient } from "../src/nodes/client";
import type { GcCandidate, NodeGcRunResult, NodeGcScanResult } from "../src/nodes/contract";
import { MachineCanvas } from "../src/nodes/workspace/MachineCanvas";

import { makeNodeView } from "./support/workspace";

afterEach(cleanup);

const baseScan: NodeGcScanResult = {
	asOfMs: Date.now() - 60_000,
	summary: { totalBytes: 900, cleanBytes: 300, dirtyBytes: 200, protectedBytes: 400 },
	expiresAtMs: Date.now() + 300_000,
	items: [],
};

function candidate(overrides: Partial<GcCandidate>): GcCandidate {
	return {
		candidateId: "cand-1",
		kind: "worktree",
		purpose: "user",
		path: "/repo/pika/worktrees/user/feature",
		state: "clean_stale",
		bytes: 100,
		lastActivityMs: Date.now() - 8 * 24 * 60 * 60 * 1000,
		ageMs: 8 * 24 * 60 * 60 * 1000,
		git: { head: "abc1234", branch: "feature", dirty: false, untracked: false, ignored: false, unpushed: false },
		...overrides,
	};
}

function makeClient(scanItems: GcCandidate[], runResult: NodeGcRunResult) {
	return {
		nodeDiagnostics: vi.fn(async () => ({
			diagnostics: {
				os: "linux",
				arch: "x64",
				nodeVersion: "v24.0.0",
				uptimeMs: 60_000,
				disks: [{ path: "/home/minhu/.pika-node", freeBytes: 10, totalBytes: 100, freePercent: 50, lowSpace: false }],
				workers: [],
				activeProcessesCount: 0,
			},
			requestId: "req-diag",
		})),
		gcScan: vi.fn(async () => ({ ...baseScan, items: scanItems })),
		gcRun: vi.fn(async () => runResult),
	} as unknown as NodesClient & {
		gcScan: ReturnType<typeof vi.fn>;
		gcRun: ReturnType<typeof vi.fn>;
	};
}

function renderCanvas(nodeId = "homelab", capabilities = ["terminal", "files", "agent", "node-gc"], client?: unknown) {
	const view = makeNodeView(nodeId, [], {
		name: nodeId,
		capabilities,
	});
	return render(
		<MachineCanvas
			nodeView={view}
			client={(client ?? makeClient([], { results: [] })) as NodesClient}
			home="/home/minhu"
			canAgent
			pollIntervalMs={0}
			onSelectAgent={vi.fn()}
		/>,
	);
}

describe("NodeStoragePanel (RFC-017)", () => {
	it("does not call gc_scan and shows a calm notice when the node lacks node-gc", async () => {
		const client = makeClient([], { results: [] });
		const { container } = renderCanvas("homelab", ["terminal", "files", "agent"], client);
		await waitFor(() => expect(container.textContent).toContain("Storage cleanup unavailable"));
		expect(client.gcScan).not.toHaveBeenCalled();
		expect(container.querySelector("[data-node-storage-scan]")).toBeNull();
		expect(screen.queryByRole("button", { name: /clean selected/i })).toBeNull();
	});

	it("bulk select-all-safe and clean excludes dirty and protected items", async () => {
		const items = [
			candidate({ candidateId: "clean-1", path: "/repo/pika/worktrees/user/clean-one", state: "clean_stale" }),
			candidate({
				candidateId: "dirty-1",
				path: "/repo/pika/worktrees/user/dirty-one",
				state: "dirty_stale",
				git: { head: "def5678", branch: "dirty-branch", dirty: true, untracked: true, ignored: false, unpushed: true },
			}),
			candidate({
				candidateId: "prot-1",
				path: "/repo/pika/worktrees/cloud/active-one",
				purpose: "cloud",
				state: "active_protected",
				reason: "session",
				owner: { agentId: "ag-1" },
			}),
		];
		const client = makeClient(items, {
			results: [{ candidateId: "clean-1", status: "removed", reclaimedBytes: 100 }],
		});
		const { container } = renderCanvas("homelab", undefined, client);
		fireEvent.click(container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='clean-1']")).not.toBeNull());
		expect(client.gcScan).toHaveBeenCalledWith("homelab", { limit: 50 });

		// Dirty and protected rows have no bulk checkbox and are not in this tab.
		expect(container.querySelector("[data-node-storage-checkbox='dirty-1']")).toBeNull();
		expect(container.querySelector("[data-node-storage-checkbox='prot-1']")).toBeNull();
		expect(container.querySelector("[data-node-storage-row='dirty-1']")).toBeNull();

		fireEvent.click(container.querySelector("[data-node-storage-select-all]")!);
		const cleanRow = container.querySelector("[data-node-storage-row='clean-1']")!;
		expect(cleanRow.querySelector("[role='checkbox']")?.getAttribute("aria-checked")).toBe("true");

		fireEvent.click(container.querySelector("[data-node-storage-clean]")!);
		await waitFor(() => expect(screen.getByText("Clean selected items?")).toBeTruthy());
		expect(document.body.textContent).toContain("Git branches, main checkouts, and active agents are not touched.");
		fireEvent.click(screen.getByRole("button", { name: "Clean" }));

		await waitFor(() => expect(client.gcRun).toHaveBeenCalledWith("homelab", { candidateIds: ["clean-1"], forceDirty: false }));
		// Auto-refresh after the run.
		await waitFor(() => expect(client.gcScan.mock.calls.length).toBeGreaterThanOrEqual(2));
	});

	it("dirty item requires a target-specific confirm and sends a single-item force run", async () => {
		const items = [
			candidate({
				candidateId: "dirty-1",
				path: "/repo/pika/worktrees/user/dirty-one",
				state: "dirty_stale",
				bytes: 200,
				git: { head: "def5678", branch: "dirty-branch", dirty: true, untracked: false, ignored: false, unpushed: true },
			}),
		];
		const client = makeClient(items, {
			results: [{ candidateId: "dirty-1", status: "removed", reclaimedBytes: 200 }],
		});
		const { container } = renderCanvas("homelab", undefined, client);
		fireEvent.click(container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='dirty-1']")).toBeNull());
		// Switch to Needs review, then open the discard confirmation.
		fireEvent.click(screen.getByRole("button", { name: /Needs review/i }));
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='dirty-1']")).not.toBeNull());
		expect(container.querySelector("[data-node-storage-checkbox='dirty-1']")).toBeNull();
		fireEvent.click(container.querySelector("[data-node-storage-discard='dirty-1']")!);
		await waitFor(() => expect(screen.getByText("Discard this item?")).toBeTruthy());
		expect(document.body.textContent).toContain("/repo/pika/worktrees/user/dirty-one");
		expect(document.body.textContent).toContain("dirty-branch");
		expect(document.body.textContent).toContain("unpushed");
		expect(client.gcRun).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: "Discard & delete" }));
		await waitFor(() =>
			expect(client.gcRun).toHaveBeenCalledWith("homelab", { candidateIds: ["dirty-1"], forceDirty: true }),
		);
	});

	it("protected items render read-only with no delete action", async () => {
		const items = [
			candidate({
				candidateId: "prot-1",
				path: "/repo/pika/worktrees/cloud/active-one",
				purpose: "cloud",
				state: "active_protected",
				reason: "controller",
				owner: { botId: "bot-1" },
			}),
			candidate({
				candidateId: "prot-2",
				path: "/repo/agent-scratch/ag-1",
				kind: "agent_scratch",
				purpose: undefined,
				state: "active_protected",
				reason: "unverified",
			}),
		];
		const client = makeClient(items, { results: [] });
		const { container } = renderCanvas("homelab", undefined, client);
		fireEvent.click(container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(container.querySelector("[data-node-storage-empty]")?.textContent).toContain("Nothing clean"));
		fireEvent.click(screen.getByRole("button", { name: /Protected \(2\)/ }));
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='prot-1']")).not.toBeNull());
		const protRow = container.querySelector("[data-node-storage-row='prot-1']")!;
		expect(protRow.textContent).toContain("Bot in control");
		expect(protRow.querySelector("button")).toBeNull();
		expect(container.querySelector("[data-node-storage-row='prot-2']")?.textContent).toContain("Unverified");
		expect(container.querySelector("[data-node-storage-checkbox='prot-1']")).toBeNull();
		expect(client.gcRun).not.toHaveBeenCalled();
	});

	it("shows reclaimed bytes and a humanized skip notice, then refreshes", async () => {
		const items = [
			candidate({ candidateId: "clean-1", state: "clean_stale" }),
			candidate({ candidateId: "clean-2", path: "/repo/pika/worktrees/user/clean-two", state: "clean_stale" }),
		];
		const client = makeClient(items, {
			results: [
				{ candidateId: "clean-1", status: "removed", reclaimedBytes: 100 },
				{ candidateId: "clean-2", status: "protected", reason: "session" },
			],
		});
		const view = makeNodeView("homelab", [], { name: "homelab", capabilities: ["terminal", "node-gc"] });
		const { container } = render(
			<AppToastProvider>
				<MachineCanvas nodeView={view} client={client} home="/home/minhu" canAgent pollIntervalMs={0} onSelectAgent={vi.fn()} />
			</AppToastProvider>,
		);
		fireEvent.click(container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='clean-1']")).not.toBeNull());
		fireEvent.click(container.querySelector("[data-node-storage-select-all]")!);
		fireEvent.click(container.querySelector("[data-node-storage-clean]")!);
		await waitFor(() => expect(screen.getByText("Clean selected items?")).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "Clean" }));
		await waitFor(() => expect(client.gcRun).toHaveBeenCalled());
		await waitFor(() => expect(document.body.textContent).toContain("Removed 1 item"));
		await waitFor(() => expect(document.body.textContent).toContain("Some items are now in use and were kept."));
		await waitFor(() => expect(client.gcScan.mock.calls.length).toBeGreaterThanOrEqual(2));
		// Raw internal codes never reach visible copy.
		expect(document.body.textContent).not.toContain("clean_stale");
		expect(document.body.textContent).not.toContain("active_protected");
	});

	it("re-enables cleanup after a successful bulk run and allows a second clean without remounting", async () => {
		let scanCall = 0;
		const client = makeClient([], { results: [] });
		client.gcScan.mockImplementation(async () => {
			scanCall += 1;
			const items =
				scanCall === 1
					? [candidate({ candidateId: "clean-1" })]
					: scanCall === 2
						? [candidate({ candidateId: "clean-2", path: "/repo/pika/worktrees/user/clean-two" })]
						: [];
			return { ...baseScan, items };
		});
		client.gcRun.mockImplementation(async (_node: string, params: { candidateIds: string[] }) => ({
			results: params.candidateIds.map((candidateId) => ({ candidateId, status: "removed", reclaimedBytes: 100 })),
		}));
		const { container } = renderCanvas("homelab", undefined, client);
		fireEvent.click(container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='clean-1']")).not.toBeNull());
		fireEvent.click(container.querySelector("[data-node-storage-select-all]")!);
		fireEvent.click(container.querySelector("[data-node-storage-clean]")!);
		await waitFor(() => expect(screen.getByText("Clean selected items?")).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "Clean" }));
		await waitFor(() => expect(client.gcRun).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='clean-2']")).not.toBeNull());

		// The run guard cleared `running` after the post-run refresh, so the controls work again.
		const rescan = container.querySelector<HTMLButtonElement>("[data-node-storage-scan]")!;
		const selectAll = container.querySelector<HTMLButtonElement>("[data-node-storage-select-all]")!;
		await waitFor(() => expect(rescan.disabled).toBe(false));
		await waitFor(() => expect(selectAll.disabled).toBe(false));
		fireEvent.click(selectAll);
		fireEvent.click(container.querySelector("[data-node-storage-clean]")!);
		await waitFor(() => expect(screen.getByText("Clean selected items?")).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "Clean" }));
		await waitFor(() => expect(client.gcRun).toHaveBeenCalledTimes(2));
		expect(client.gcRun).toHaveBeenLastCalledWith("homelab", { candidateIds: ["clean-2"], forceDirty: false });
	});

	it("re-enables destructive cleanup after a single discard and allows a second discard", async () => {
		const dirtyGit = {
			head: "def5678",
			branch: "dirty-branch",
			dirty: true,
			untracked: false,
			ignored: false,
			unpushed: true,
		};
		let scanCall = 0;
		const client = makeClient([], { results: [] });
		client.gcScan.mockImplementation(async () => {
			scanCall += 1;
			const items =
				scanCall === 1
					? [candidate({ candidateId: "dirty-1", state: "dirty_stale", git: dirtyGit })]
					: scanCall === 2
						? [candidate({ candidateId: "dirty-2", path: "/repo/pika/worktrees/user/dirty-two", state: "dirty_stale", git: dirtyGit })]
						: [];
			return { ...baseScan, items };
		});
		client.gcRun.mockImplementation(async (_node: string, params: { candidateIds: string[] }) => ({
			results: params.candidateIds.map((candidateId) => ({ candidateId, status: "removed", reclaimedBytes: 200 })),
		}));
		const { container } = renderCanvas("homelab", undefined, client);
		fireEvent.click(container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(screen.getByRole("button", { name: /Needs review/i })).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: /Needs review/i }));
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='dirty-1']")).not.toBeNull());
		fireEvent.click(container.querySelector("[data-node-storage-discard='dirty-1']")!);
		await waitFor(() => expect(screen.getByText("Discard this item?")).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "Discard & delete" }));
		await waitFor(() => expect(client.gcRun).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='dirty-2']")).not.toBeNull());

		// `running` cleared cleanly after the post-run refresh; the remaining row can be discarded.
		const discardNext = container.querySelector<HTMLButtonElement>("[data-node-storage-discard='dirty-2']")!;
		await waitFor(() => expect(discardNext.disabled).toBe(false));
		fireEvent.click(discardNext);
		await waitFor(() => expect(screen.getByText("Discard this item?")).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "Discard & delete" }));
		await waitFor(() => expect(client.gcRun).toHaveBeenCalledTimes(2));
		expect(client.gcRun).toHaveBeenLastCalledWith("homelab", { candidateIds: ["dirty-2"], forceDirty: true });
	});

	it("splits bulk clean into sequential protocol-sized chunks with one aggregated summary and refresh", async () => {
		const items = Array.from({ length: 18 }, (_, index) =>
			candidate({
				candidateId: `clean-${index + 1}`,
				path: `/repo/pika/worktrees/user/clean-${index + 1}`,
				state: "clean_stale",
				bytes: 10,
			}),
		);
		const client = makeClient(items, { results: [] });
		let inFlight = 0;
		let maxInFlight = 0;
		client.gcRun.mockImplementation(async (_node: string, params: { candidateIds: string[] }) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await Promise.resolve();
			inFlight -= 1;
			return {
				results: params.candidateIds.map((candidateId) =>
					candidateId === "clean-18"
						? { candidateId, status: "failed", message: "expired" }
						: { candidateId, status: "removed", reclaimedBytes: 10 },
				),
			};
		});
		const view = makeNodeView("homelab", [], { name: "homelab", capabilities: ["terminal", "node-gc"] });
		const { container } = render(
			<AppToastProvider>
				<MachineCanvas nodeView={view} client={client} home="/home/minhu" canAgent pollIntervalMs={0} onSelectAgent={vi.fn()} />
			</AppToastProvider>,
		);
		fireEvent.click(container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='clean-18']")).not.toBeNull());
		fireEvent.click(container.querySelector("[data-node-storage-select-all]")!);
		fireEvent.click(container.querySelector("[data-node-storage-clean]")!);
		await waitFor(() => expect(screen.getByText("Clean selected items?")).toBeTruthy());
		fireEvent.click(screen.getByRole("button", { name: "Clean" }));
		await waitFor(() => expect(client.gcRun).toHaveBeenCalledTimes(2));

		const batches = client.gcRun.mock.calls.map((call) => (call[1] as { candidateIds: string[]; forceDirty: boolean }).candidateIds);
		expect(batches.map((batch) => batch.length)).toEqual([16, 2]);
		expect(new Set(batches.flat()).size).toBe(18);
		expect(maxInFlight).toBe(1);
		for (const call of client.gcRun.mock.calls) {
			expect((call[1] as { forceDirty: boolean }).forceDirty).toBe(false);
		}
		await waitFor(() => expect(document.body.textContent).toContain("Removed 17 items · 170 B"));
		await waitFor(() => expect(document.body.textContent).toContain("Some items could not be removed."));
		// Exactly one initial scan plus one post-run refresh across both batches.
		await waitFor(() => expect(client.gcScan).toHaveBeenCalledTimes(2));
	});

	it("fetches one scan page at a time and resets selection when paging", async () => {
		const pageOne = [
			candidate({ candidateId: "page-1-clean", path: "/repo/pika/worktrees/user/page-1", state: "clean_stale" }),
		];
		const pageTwo = [
			candidate({ candidateId: "page-2-clean", path: "/repo/pika/worktrees/user/page-2", state: "clean_stale" }),
		];
		const client = makeClient([], { results: [] });
		client.gcScan.mockImplementation(async (_node: string, params?: { cursor?: string; limit?: number }) => {
			if (!params?.cursor) return { ...baseScan, items: pageOne, nextCursor: "cursor-page-2" };
			expect(params.cursor).toBe("cursor-page-2");
			return { ...baseScan, items: pageTwo };
		});
		const { container } = renderCanvas("homelab", undefined, client);
		// Nothing is fetched eagerly on mount.
		expect(client.gcScan).not.toHaveBeenCalled();
		fireEvent.click(container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='page-1-clean']")).not.toBeNull());
		// Only page one is fetched; nextCursor is not drained eagerly.
		expect(client.gcScan).toHaveBeenCalledTimes(1);
		expect(client.gcScan).toHaveBeenCalledWith("homelab", { limit: 50 });
		expect(container.querySelector("[data-node-storage-page]")?.textContent).toBe("Page 1");

		fireEvent.click(container.querySelector("[data-node-storage-select-all]")!);
		expect(container.querySelector<HTMLButtonElement>("[data-node-storage-clean]")!.disabled).toBe(false);
		fireEvent.click(container.querySelector("[data-node-storage-next]")!);
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='page-2-clean']")).not.toBeNull());
		expect(client.gcScan).toHaveBeenCalledTimes(2);
		expect(client.gcScan).toHaveBeenLastCalledWith("homelab", { cursor: "cursor-page-2", limit: 50 });
		expect(container.querySelector("[data-node-storage-row='page-1-clean']")).toBeNull();
		expect(container.querySelector("[data-node-storage-page]")?.textContent).toBe("Page 2");
		// Selection is reset and scoped to the displayed page.
		expect(container.querySelector<HTMLButtonElement>("[data-node-storage-clean]")!.disabled).toBe(true);
		expect(container.querySelector("[data-node-storage-checkbox='page-2-clean']")?.getAttribute("aria-checked")).toBe("false");

		fireEvent.click(container.querySelector("[data-node-storage-prev]")!);
		await waitFor(() => expect(container.querySelector("[data-node-storage-row='page-1-clean']")).not.toBeNull());
		expect(client.gcScan).toHaveBeenCalledTimes(3);
		expect(client.gcScan).toHaveBeenLastCalledWith("homelab", { limit: 50 });
		expect(container.querySelector("[data-node-storage-page]")?.textContent).toBe("Page 1");
	});

	it("switching nodes resets state and ignores a stale in-flight scan reply", async () => {
		let resolveFirst: ((value: NodeGcScanResult) => void) | undefined;
		const firstScan = new Promise<NodeGcScanResult>((resolve) => {
			resolveFirst = resolve;
		});
		const clientA = makeClient([candidate({ candidateId: "a-clean", path: "/a/worktrees/user/a-item" })], { results: [] });
		clientA.gcScan.mockImplementationOnce(() => firstScan);
		const viewA = makeNodeView("node-a", [], { name: "node-a", capabilities: ["terminal", "node-gc"] });
		const viewB = makeNodeView("node-b", [], { name: "node-b", capabilities: ["terminal", "node-gc"] });
		const clientB = makeClient([candidate({ candidateId: "b-clean", path: "/b/worktrees/user/b-item" })], { results: [] });

		const first = render(
			<MachineCanvas nodeView={viewA} client={clientA} home="/home/minhu" canAgent pollIntervalMs={0} onSelectAgent={vi.fn()} />,
		);
		fireEvent.click(first.container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(clientA.gcScan).toHaveBeenCalled());
		first.unmount();

		const second = render(
			<MachineCanvas nodeView={viewB} client={clientB} home="/home/minhu" canAgent pollIntervalMs={0} onSelectAgent={vi.fn()} />,
		);
		// Fresh canvas for node B starts empty: no leaked row from node A.
		expect(second.container.querySelector("[data-node-storage-row='a-clean']")).toBeNull();
		fireEvent.click(second.container.querySelector("[data-node-storage-scan]")!);
		await waitFor(() => expect(second.container.querySelector("[data-node-storage-row='b-clean']")).not.toBeNull());
		// The stale reply for node A lands late and must not overwrite node B state.
		resolveFirst?.({ ...baseScan, items: [candidate({ candidateId: "a-clean", path: "/a/worktrees/user/a-item" })] });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(second.container.querySelector("[data-node-storage-row='a-clean']")).toBeNull();
		expect(second.container.querySelector("[data-node-storage-row='b-clean']")).not.toBeNull();
	});
});
