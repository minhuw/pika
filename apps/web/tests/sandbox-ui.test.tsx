/**
 * RFC-013 §9 command-sandbox UI: composer pill states + popover actions,
 * the five-level precedence ladder in Settings, node config writes,
 * capability gating, and degraded diagnostics. Pure props + stub clients;
 * no timers or network.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NodeSandboxSettingsPanel } from "../src/components/settings/NodeSandboxSettingsPanel";
import { PikaApi } from "../src/lib/api";
import type { NodesClient, NodesSnapshot, NodeView } from "../src/nodes/client";
import type { AgentSandboxState, NodeSandboxDiagnostic, NodeSandboxStatusResult, Requests } from "../src/nodes/contract";
import { AgentSpawnDialog } from "../src/nodes/workspace/AgentSpawnDialog";
import { SandboxStatusPill } from "../src/nodes/workspace/SandboxStatusPill";
import { WorkspaceHub } from "../src/nodes/workspace/store";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { WorkspaceDialogsLayer } from "../src/pages/workspace/WorkspaceDialogsLayer";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { DEFAULT_HOME, makeNodeView } from "./support/workspace";

const NODE_ID = "node-sandbox-1";
const ON_OK: AgentSandboxState = { enabled: true, source: "user", backend: "seatbelt" };
const OFF: AgentSandboxState = { enabled: false, source: "user", backend: "seatbelt" };
const BLOCKED: AgentSandboxState = {
	enabled: true,
	source: "default",
	backend: "unsupported",
	blocked: true,
	reason: "No supported sandbox backend on this node.",
};
const LOCKED: AgentSandboxState = { enabled: true, source: "exec_floor", backend: "bubblewrap", locked: true };
const INSTALL_HINT = "Install bubblewrap: sudo apt install bubblewrap";

function diagnostic(overrides: Partial<NodeSandboxDiagnostic> = {}): NodeSandboxDiagnostic {
	return {
		platformSupported: true,
		backend: "seatbelt",
		defaultEnabled: true,
		defaultSource: "platform",
		probeStatus: "ok",
		binaryPath: "/usr/bin/sandbox-exec",
		binaryVersion: "seatbelt-1",
		...overrides,
	};
}

function statusResult(overrides: Partial<NodeSandboxStatusResult> = {}): NodeSandboxStatusResult {
	return {
		diagnostic: diagnostic(),
		overrideFilePath: "/home/user/.pika/sandbox.json",
		overrideFilePresent: false,
		...overrides,
	};
}

function stubClient(overrides: { status?: NodeSandboxStatusResult | Error; configResult?: NodeSandboxStatusResult } = {}) {
	const status = vi.fn(async () => {
		const value = overrides.status ?? statusResult();
		if (value instanceof Error) throw value;
		return value;
	});
	const config = vi.fn(async () => overrides.configResult ?? statusResult());
	const client = { nodeSandboxStatus: status, nodeSandboxConfig: config } as unknown as NodesClient;
	return { client, status, config };
}

async function renderPanel(
	overrides: {
		status?: NodeSandboxStatusResult | Error;
		configResult?: NodeSandboxStatusResult;
		clientRole?: "admin" | "member";
		sandboxSupported?: boolean;
	} = {},
) {
	const stub = stubClient(overrides);
	const onFeedback = vi.fn();
	render(
		<NodeSandboxSettingsPanel
			nodeId={NODE_ID}
			nodeName="dev-box"
			client={stub.client}
			{...(overrides.clientRole ? { clientRole: overrides.clientRole } : {})}
			{...(overrides.sandboxSupported !== undefined ? { sandboxSupported: overrides.sandboxSupported } : {})}
			onFeedback={onFeedback}
		/>,
	);
	return { ...stub, onFeedback };
}

describe("SandboxStatusPill resting states", () => {
	it("renders the quiet ON state with Shield icon and Sandbox text", () => {
		render(<SandboxStatusPill sandbox={ON_OK} supported />);
		const pill = screen.getByRole("button", { name: /Command sandbox: Sandbox$/i });
		expect(pill.textContent).toContain("Sandbox");
		expect(pill.getAttribute("data-sandbox-state")).toBe("neutral");
		expect(pill.querySelector("svg")).not.toBeNull();
	});

	it("renders the OFF amber state", () => {
		render(<SandboxStatusPill sandbox={OFF} supported />);
		const pill = screen.getByRole("button", { name: /Sandbox off/i });
		expect(pill.getAttribute("data-sandbox-state")).toBe("off");
		expect(pill.className).toContain("bg-yellow-soft");
		expect(pill.className).toContain("text-yellow");
	});

	it("renders the BLOCKED red state with reason", () => {
		render(<SandboxStatusPill sandbox={BLOCKED} supported />);
		const pill = screen.getByRole("button", { name: /Sandbox blocked/i });
		expect(pill.getAttribute("data-sandbox-state")).toBe("blocked");
		expect(pill.className).toContain("bg-red-soft");
		expect(pill.className).toContain("text-red");
		expect(pill.getAttribute("title")).toContain("No supported sandbox backend");
	});

	it("renders the exec-floor LOCKED state", () => {
		render(<SandboxStatusPill sandbox={LOCKED} supported />);
		const pill = screen.getByRole("button", { name: /Sandbox locked/i });
		expect(pill.getAttribute("data-sandbox-state")).toBe("locked");
		expect(pill.getAttribute("data-sandbox-source")).toBe("exec_floor");
		expect(pill.getAttribute("title")).toContain("exec floor");
	});

	it("renders nothing without sandbox support or state", () => {
		const { rerender } = render(<SandboxStatusPill sandbox={ON_OK} supported={false} />);
		expect(screen.queryByRole("button", { name: /Sandbox/i })).toBeNull();
		rerender(<SandboxStatusPill supported />);
		expect(screen.queryByRole("button", { name: /Sandbox/i })).toBeNull();
	});
});

describe("SandboxStatusPill popover", () => {
	it("shows backend, winning source, and calls onSetEnabled(false) from the toggle", async () => {
		const onSetEnabled = vi.fn(async () => {});
		render(<SandboxStatusPill sandbox={ON_OK} supported onSetEnabled={onSetEnabled} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox$/i }));
		expect(await screen.findByText("This session")).not.toBeNull();
		expect(screen.getByText(/seatbelt/)).not.toBeNull();
		const toggle = screen.getByRole("switch", { name: /Command sandbox for this session/i });
		fireEvent.click(toggle);
		await waitFor(() => expect(onSetEnabled).toHaveBeenCalledWith(false));
	});

	it("disables the toggle when locked by the exec floor and never calls onSetEnabled", async () => {
		const onSetEnabled = vi.fn(async () => {});
		render(<SandboxStatusPill sandbox={LOCKED} supported onSetEnabled={onSetEnabled} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox locked/i }));
		const lockedNote = document.querySelector("[data-sandbox-locked-note]");
		expect(lockedNote?.textContent).toContain("Locked on");
		expect(lockedNote?.textContent).not.toContain("exec floor");
		expect(screen.getByText("Exec floor (locked)")).not.toBeNull();
		const toggle = screen.getByRole("switch", { name: /Command sandbox for this session/i });
		expect(toggle.getAttribute("data-disabled")).toBe("");
		expect(toggle.getAttribute("aria-disabled")).not.toBe("false");
		fireEvent.click(toggle);
		expect(onSetEnabled).not.toHaveBeenCalled();
	});

	it("shows the blocked reason, install guidance, and a probe re-check", async () => {
		const onRefreshProbe = vi.fn(async () => {});
		render(<SandboxStatusPill sandbox={BLOCKED} supported onSetEnabled={vi.fn()} onRefreshProbe={onRefreshProbe} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox blocked/i }));
		expect(await screen.findByText("No supported sandbox backend on this node.")).not.toBeNull();
		expect(screen.getAllByText(/no supported sandbox backend/i).length).toBeGreaterThan(0);
		fireEvent.click(screen.getByRole("button", { name: /Re-check probe/i }));
		await waitFor(() => expect(onRefreshProbe).toHaveBeenCalledTimes(1));
	});

	it("approves and revokes external paths via callbacks", async () => {
		const onAllow = vi.fn(async () => {});
		const onDeny = vi.fn(async () => {});
		const onLoadStatus = vi.fn(async () => ({
			status: ON_OK,
			projectGrants: [{ path: "/tmp/shared", kind: "directory" }],
			sessionGrants: [],
			legacyPaths: ["/legacy/old"],
		}));
		render(<SandboxStatusPill sandbox={ON_OK} supported onAllow={onAllow} onDeny={onDeny} onLoadStatus={onLoadStatus} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox$/i }));
		expect(await screen.findByText("/tmp/shared")).not.toBeNull();
		expect(screen.getByText("/legacy/old")).not.toBeNull();

		const input = screen.getByLabelText(/Path to approve/i);
		fireEvent.change(input, { target: { value: "/srv/data" } });
		fireEvent.click(screen.getByRole("button", { name: /^Approve$/i }));
		await waitFor(() => expect(onAllow).toHaveBeenCalledWith("/srv/data", "project"));

		fireEvent.click(screen.getByRole("button", { name: /Revoke \/tmp\/shared/i }));
		await waitFor(() => expect(onDeny).toHaveBeenCalledWith("/tmp/shared"));
	});

	it("surfaces mutation errors inline", async () => {
		const onSetEnabled = vi.fn(async () => {
			throw new Error("forbidden by exec floor");
		});
		render(<SandboxStatusPill sandbox={ON_OK} supported onSetEnabled={onSetEnabled} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox$/i }));
		await screen.findByText("This session");
		fireEvent.click(screen.getByRole("switch", { name: /Command sandbox for this session/i }));
		expect(await screen.findByRole("alert")).not.toBeNull();
		expect(screen.getByRole("alert").textContent).toContain("forbidden by exec floor");
	});
});

describe("NodeSandboxSettingsPanel ladder", () => {
	const cases: Array<{
		name: string;
		result: NodeSandboxStatusResult;
		winning: RegExp;
	}> = [
		{
			name: "platform default wins",
			result: statusResult(),
			winning: /Platform default/,
		},
		{
			name: "config.json wins",
			result: statusResult({ diagnostic: diagnostic({ defaultSource: "config.json", defaultEnabled: false }) }),
			winning: /This node's default/,
		},
		{
			name: "sandbox.json wins",
			result: statusResult({
				diagnostic: diagnostic({ defaultSource: "sandbox.json", defaultEnabled: false }),
				overrideFilePresent: true,
			}),
			winning: /Operator override/,
		},
		{
			name: "invalid config falls back to platform",
			result: statusResult({ diagnostic: diagnostic({ defaultSource: "invalid" }) }),
			winning: /Platform default/,
		},
	];

	for (const { name, result, winning } of cases) {
		it(`highlights the winning level: ${name}`, async () => {
			await renderPanel({ status: result, clientRole: "admin" });
			fireEvent.click(await screen.findByRole("button", { name: /How the default is decided/i }));
			expect(await screen.findByText(/Effective for new sessions/)).not.toBeNull();
			expect(screen.getByText("Applies")).not.toBeNull();
			const ladder = document.querySelector("[data-sandbox-ladder]");
			expect(ladder?.querySelector("[data-sandbox-winning-label]")?.textContent).toMatch(winning);
			const winningRow = ladder?.querySelector("[data-sandbox-winning='true']");
			expect(winningRow?.textContent).toMatch(winning);
		});
	}

	it("renders all five ladder levels including exec floor and session", async () => {
		await renderPanel({ status: statusResult(), clientRole: "admin" });
		fireEvent.click(await screen.findByRole("button", { name: /How the default is decided/i }));
		for (const level of ["exec_floor", "session", "sandbox_json", "config", "platform"]) {
			expect(document.querySelector(`[data-sandbox-level="${level}"]`)).not.toBeNull();
		}
		expect(screen.getByText(/Read-only and propose-only sessions always run sandboxed/)).not.toBeNull();
		expect(screen.getByText(/per-session switch in the composer/)).not.toBeNull();
	});

	it("keeps the Platform default fallback row invariant when toggling the node's own default Off <-> On", async () => {
		const config = vi.fn(async (_nodeId: string, body: { enabled?: boolean | null }) =>
			statusResult({
				diagnostic: diagnostic({
					platformSupported: true,
					defaultSource: body.enabled === null ? "platform" : "config.json",
					defaultEnabled: body.enabled === null ? true : Boolean(body.enabled),
				}),
			}),
		);
		const client = {
			nodeSandboxStatus: vi.fn(async () =>
				statusResult({
					diagnostic: diagnostic({
						platformSupported: true,
						defaultSource: "config.json",
						defaultEnabled: false,
					}),
				}),
			),
			nodeSandboxConfig: config,
		} as unknown as NodesClient;

		render(<NodeSandboxSettingsPanel nodeId={NODE_ID} nodeName="QA Mac" client={client} clientRole="admin" />);
		const sandboxSwitch = await screen.findByRole("switch", { name: /OS sandbox by default/i });
		fireEvent.click(await screen.findByRole("button", { name: /How the default is decided/i }));

		const platformRow = () => document.querySelector("[data-sandbox-level='platform']")!;
		const configRow = () => document.querySelector("[data-sandbox-level='config']")!;

		// Node default Off: this node's default applies and reports off, Platform default remains "Defaults to on"
		expect(configRow().textContent).toContain("Set to off for this node.");
		expect(platformRow().textContent).toContain("Defaults to on on this platform.");
		expect(platformRow().textContent).not.toContain("Defaults to off");

		// Flip to On via the switch: Platform default row stays invariant
		fireEvent.click(sandboxSwitch);
		await waitFor(() => expect(configRow().textContent).toContain("Set to on for this node."));
		expect(platformRow().textContent).toContain("Defaults to on on this platform.");

		// Flip back to Off: Platform default row STILL stays invariant
		fireEvent.click(sandboxSwitch);
		await waitFor(() => expect(configRow().textContent).toContain("Set to off for this node."));

		// Back to the platform default removes this node's own setting entirely
		fireEvent.click(screen.getByRole("button", { name: /Use platform default/i }));
		await waitFor(() => expect(config).toHaveBeenCalledWith(NODE_ID, { enabled: null }));
	});
});

describe("NodeSandboxSettingsPanel mutations", () => {
	it("pins this node's own default to the displayed effective value instead of flipping it (Astra 6.3 P1-1)", async () => {
		const { config } = await renderPanel({ status: statusResult(), clientRole: "admin" });
		const sandboxSwitch = await screen.findByRole("switch", { name: /OS sandbox by default/i });
		// While following the platform the switch shows the effective value (on);
		// toggling it writes that node's own default, and the button below pins the same value.
		expect(sandboxSwitch.getAttribute("aria-checked")).toBe("true");
		expect(sandboxSwitch.getAttribute("data-disabled")).toBeNull();
		expect(document.querySelector("[data-sandbox-action='set-node-default']")).not.toBeNull();
		// "Set this node's own default" writes the displayed value (true), never a silent OFF.
		fireEvent.click(screen.getByRole("button", { name: /Set this node's own default/i }));
		await waitFor(() => expect(config).toHaveBeenCalledWith(NODE_ID, { enabled: true }));
		expect(config).not.toHaveBeenCalledWith(NODE_ID, { enabled: false });
	});

	it("blocks every default change while the node setting is invalid (Astra 6.3 P1-1)", async () => {
		const { config } = await renderPanel({
			status: statusResult({ diagnostic: diagnostic({ defaultSource: "invalid", defaultEnabled: true }) }),
			clientRole: "admin",
		});
		expect(await screen.findByText(/Blocked — invalid setting/)).not.toBeNull();
		expect(screen.getByText(/changes are blocked/)).not.toBeNull();
		const sandboxSwitch = screen.getByRole("switch", { name: /OS sandbox by default/i });
		expect(sandboxSwitch.getAttribute("data-disabled")).not.toBeNull();
		const setOwn = screen.getByRole("button", { name: /Set this node's own default/i });
		expect((setOwn as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(setOwn);
		fireEvent.click(sandboxSwitch);
		expect(config).not.toHaveBeenCalled();
	});

	it("calls node.sandbox_config {enabled:null} for Use platform default and {enabled:false} for Off", async () => {
		const { config } = await renderPanel({
			status: statusResult({ diagnostic: diagnostic({ defaultSource: "config.json", defaultEnabled: true }) }),
			configResult: statusResult(),
			clientRole: "admin",
		});
		const sandboxSwitch = await screen.findByRole("switch", { name: /OS sandbox by default/i });
		fireEvent.click(screen.getByRole("button", { name: /Use platform default/i }));
		await waitFor(() => expect(config).toHaveBeenCalledWith(NODE_ID, { enabled: null }));

		fireEvent.click(sandboxSwitch);
		await waitFor(() => expect(config).toHaveBeenCalledWith(NODE_ID, { enabled: false }));
	});

	it("calls node.sandbox_config {clearOverrideFile:true} and disables it when absent", async () => {
		const { config } = await renderPanel({
			status: statusResult({ overrideFilePresent: true }),
			configResult: statusResult({ overrideFilePresent: false }),
			clientRole: "admin",
		});
		const sandboxSwitch = await screen.findByRole("switch", { name: /OS sandbox by default/i });
		expect(sandboxSwitch.getAttribute("data-disabled")).not.toBeNull();
		fireEvent.click(await screen.findByRole("button", { name: /How the default is decided/i }));
		fireEvent.click(screen.getByRole("button", { name: /Clear override file/i }));
		await waitFor(() => expect(config).toHaveBeenCalledWith(NODE_ID, { clearOverrideFile: true }));
		cleanup();

		const absent = stubClient({ status: statusResult({ overrideFilePresent: false }) });
		render(<NodeSandboxSettingsPanel nodeId={NODE_ID} nodeName="dev-box" client={absent.client} clientRole="admin" />);
		await screen.findByRole("switch", { name: /OS sandbox by default/i });
		fireEvent.click(await screen.findByRole("button", { name: /How the default is decided/i }));
		expect(screen.queryByRole("button", { name: /Clear override file/i })).toBeNull();
	});

	it("re-checks the probe via node.sandbox_status {refreshProbe:true}", async () => {
		const { status } = await renderPanel({ status: statusResult(), clientRole: "admin" });
		await screen.findByRole("switch", { name: /OS sandbox by default/i });
		fireEvent.click(await screen.findByRole("button", { name: /Backend check/i }));
		fireEvent.click(screen.getByRole("button", { name: /Re-check probe/i }));
		await waitFor(() => expect(status).toHaveBeenCalledWith(NODE_ID, true));
	});

	it("blocks mutations for non-admins with a reason", async () => {
		const { config } = await renderPanel({
			status: statusResult({ overrideFilePresent: true }),
			clientRole: "member",
		});
		await screen.findByText(/Admin access is required/);
		const sandboxSwitch = screen.getByRole("switch", { name: /OS sandbox by default/i });
		expect(sandboxSwitch.getAttribute("data-disabled")).not.toBeNull();
		fireEvent.click(await screen.findByRole("button", { name: /How the default is decided/i }));
		const clear = screen.getByRole("button", { name: /Clear override file/i });
		expect((clear as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(sandboxSwitch);
		expect(config).not.toHaveBeenCalled();
	});
});

describe("NodeSandboxSettingsPanel degradation", () => {
	it("shows the unavailable notice when the capability is missing", async () => {
		await renderPanel({ sandboxSupported: false, clientRole: "admin" });
		expect(await screen.findByText(/Command sandbox status unavailable on this node/)).not.toBeNull();
	});

	it("shows the unavailable notice when the RPC is unsupported", async () => {
		await renderPanel({ status: new Error("unsupported method node.sandbox_status"), clientRole: "admin" });
		expect(await screen.findByText(/Command sandbox status unavailable on this node/)).not.toBeNull();
		expect(screen.getByText(/Upgrade pika-node/)).not.toBeNull();
	});

	it("shows the probe failure callout with install hint", async () => {
		await renderPanel({
			status: statusResult({
				diagnostic: diagnostic({
					probeStatus: "failed",
					backend: "bubblewrap",
					error: "bubblewrap probe failed",
					installHint: INSTALL_HINT,
				}),
			}),
			clientRole: "admin",
		});
		await screen.findByRole("switch", { name: /OS sandbox by default/i });
		expect(screen.getAllByText("Failed").length).toBeGreaterThan(0);
		fireEvent.click(await screen.findByRole("button", { name: /Backend check/i }));
		expect(screen.getByText("bubblewrap probe failed")).not.toBeNull();
		expect(screen.getByText(INSTALL_HINT)).not.toBeNull();
	});
});

// --- P1 regressions (Astra review) -------------------------------------------------------------

function pillButton() {
	return document.querySelector<HTMLButtonElement>(`[data-sandbox-status-pill]`)!;
}

describe("P1-1 sandbox_status does not loop when replies churn agent identity", () => {
	it("fetches exactly once per open even if onLoadStatus identity churns on every reply", async () => {
		const loadStatus = vi.fn(async () => ({ status: ON_OK, projectGrants: [], sessionGrants: [], legacyPaths: [] }));
		const { rerender } = render(<SandboxStatusPill sandbox={ON_OK} supported onLoadStatus={loadStatus} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox$/i }));
		expect(await screen.findByText("This session")).not.toBeNull();
		await waitFor(() => expect(loadStatus).toHaveBeenCalledTimes(1));
		// Simulate the production loop driver: each agent.command reply replaces
		// the projected agent, so ThreadTabShell/AgentThreadView rebuild the
		// onLoadStatus closure with a fresh identity. Re-render with new
		// closures (and a churned sandbox object) repeatedly — no refetch.
		for (let i = 0; i < 5; i++) {
			rerender(<SandboxStatusPill sandbox={{ ...ON_OK, reason: `churn ${i}` }} supported onLoadStatus={loadStatus} />);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(loadStatus).toHaveBeenCalledTimes(1);
	});
});

describe("P1-3 pill consumes refreshed sandbox_status", () => {
	it("renders refreshed status (blocked + reason) from onLoadStatus, not the stale prop", async () => {
		const fresh = { ...BLOCKED, reason: "Probe failed on this node." };
		const onLoadStatus = vi.fn(async () => ({ status: fresh, projectGrants: [], sessionGrants: [], legacyPaths: [] }));
		render(<SandboxStatusPill sandbox={{ ...ON_OK }} supported onLoadStatus={onLoadStatus} />);
		fireEvent.click(pillButton());
		expect(await screen.findByText(/Probe failed on this node/)).not.toBeNull();
		expect(pillButton().getAttribute("data-sandbox-state")).toBe("blocked");
		expect(pillButton().getAttribute("data-sandbox-source")).toBe("default");
	});

	it("preserves grants and source from the refreshed reply in the popover", async () => {
		const onLoadStatus = vi.fn(async () => ({
			status: { ...ON_OK, source: "config" as const },
			projectGrants: [{ path: "/data/shared", kind: "directory" }],
			sessionGrants: [],
			legacyPaths: [],
		}));
		render(<SandboxStatusPill sandbox={OFF} supported onLoadStatus={onLoadStatus} />);
		fireEvent.click(pillButton());
		expect(await screen.findByText("/data/shared")).not.toBeNull();
		expect(screen.getByText("Node config")).not.toBeNull();
	});
});

describe("P1-2 spawn dialog reflects the real node default", () => {
	it("default-On node renders checked inheriting On, omits sandbox when untouched, and sends sandbox:false when toggled Off", async () => {
		const onSpawn = vi.fn(async (_params: Requests["agent.spawn"]) => {});
		const { unmount } = render(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				sandboxDefault={true}
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		const sw = screen.getByRole("switch", { name: /Command sandbox/i });
		expect(sw.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByText(/On by node default/)).not.toBeNull();
		fireEvent.click(document.querySelector("[data-spawn-submit]")!);
		await waitFor(() => expect(onSpawn).toHaveBeenCalledTimes(1));
		expect("sandbox" in onSpawn.mock.calls[0]![0]).toBe(false);
		unmount();

		onSpawn.mockClear();
		render(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				sandboxDefault={true}
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		const sw2 = screen.getByRole("switch", { name: /Command sandbox/i });
		fireEvent.click(sw2);
		expect(sw2.getAttribute("aria-checked")).toBe("false");
		expect(screen.getByText(/Off for this session \(explicit\)/)).not.toBeNull();
		fireEvent.click(document.querySelector("[data-spawn-submit]")!);
		await waitFor(() => expect(onSpawn).toHaveBeenCalledTimes(1));
		expect(onSpawn.mock.calls[0]![0]).toMatchObject({ sandbox: false });
	});

	it("default-Off node never looks On (switch off + Off-by-default copy) and sends sandbox:true when toggled On", async () => {
		const onSpawn = vi.fn(async (_params: Requests["agent.spawn"]) => {});
		render(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				sandboxDefault={false}
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		const sw = screen.getByRole("switch", { name: /Command sandbox/i });
		expect(sw.getAttribute("aria-checked")).toBe("false");
		expect(screen.getByText(/Off by node default/)).not.toBeNull();

		fireEvent.click(sw);
		expect(sw.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByText(/On for this session \(explicit\)/)).not.toBeNull();
		fireEvent.click(document.querySelector("[data-spawn-submit]")!);
		await waitFor(() => expect(onSpawn).toHaveBeenCalledTimes(1));
		expect(onSpawn.mock.calls[0]![0]).toMatchObject({ sandbox: true });
	});

	it("unknown default never looks On (switch off + inherit copy)", () => {
		const onSpawn = vi.fn(async (_params: Requests["agent.spawn"]) => {});
		render(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		const sw = screen.getByRole("switch", { name: /Command sandbox/i });
		expect(sw.getAttribute("aria-checked")).toBe("false");
		expect(screen.getByText(/Uses the node default/)).not.toBeNull();
	});

	it("updates untouched switch when sandboxDefault resolves asynchronously, but never clobbers a user toggle", async () => {
		const onSpawn = vi.fn(async (_params: Requests["agent.spawn"]) => {});
		const { rerender, unmount } = render(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		const sw = screen.getByRole("switch", { name: /Command sandbox/i });
		expect(sw.getAttribute("aria-checked")).toBe("false");

		// Async node default resolves to On while untouched -> switch becomes checked and inherits On.
		rerender(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				sandboxDefault={true}
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		expect(sw.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByText(/On by node default/)).not.toBeNull();
		fireEvent.click(document.querySelector("[data-spawn-submit]")!);
		await waitFor(() => expect(onSpawn).toHaveBeenCalledTimes(1));
		expect("sandbox" in onSpawn.mock.calls[0]![0]).toBe(false);
		unmount();

		// User toggles On BEFORE async default resolves to Off -> user choice is preserved!
		onSpawn.mockClear();
		const second = render(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		const sw2 = screen.getByRole("switch", { name: /Command sandbox/i });
		fireEvent.click(sw2);
		expect(sw2.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByText(/On for this session \(explicit\)/)).not.toBeNull();

		second.rerender(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				sandboxDefault={false}
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		expect(sw2.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByText(/On for this session \(explicit\)/)).not.toBeNull();
		fireEvent.click(document.querySelector("[data-spawn-submit]")!);
		await waitFor(() => expect(onSpawn).toHaveBeenCalledTimes(1));
		expect(onSpawn.mock.calls[0]![0]).toMatchObject({ sandbox: true });
	});

	it("WorkspaceDialogsLayer fetches live nodeSandboxStatus and wires sandboxDefault for both On and Off nodes", async () => {
		let resolveStatus!: (val: NodeSandboxStatusResult) => void;
		const nodeSandboxStatus = vi.fn(
			() =>
				new Promise<NodeSandboxStatusResult>((resolve) => {
					resolveStatus = resolve;
				}),
		);
		const node: NodeView = makeNodeView(NODE_ID, [], {
			name: "QA Mac",
			home: DEFAULT_HOME,
			capabilities: ["terminal", "files", "agent", "sandbox"],
		});
		const snapshot: NodesSnapshot = { status: "open", nodes: [node] };
		const clientStub = {
			clientRole: () => "admin",
			channel: () => undefined,
			files: () => undefined,
			identitySpki: () => "spki-test",
			identitySpkiBytes: () => new Uint8Array([1, 2, 3]),
			nodeSandboxStatus,
			spawnAgent: vi.fn(),
			attachAgent: vi.fn(async () => {}),
		} as unknown as NodesClient;
		const store = new WorkspaceShellStore({ routeView: "workspace", hasNodeTarget: true });
		store.setSpawningAgent({ node: NODE_ID, place: `chk:${DEFAULT_HOME}/repo` });

		const fakeFetch = createFakeServer({}).fetch;
		const api = new PikaApi("/", fakeFetch);
		const hub = new WorkspaceHub();
		renderWithApi(
			<WorkspaceShellProvider store={store}>
				<WorkspaceDialogsLayer
					api={api}
					client={clientStub}
					hub={hub}
					snapshot={snapshot}
					darwinDesktop={false}
					aggregatedModelProviders={[]}
					refreshAllModels={vi.fn()}
					permission="default"
					requestPermission={vi.fn()}
					rendererFallback={undefined}
					healthVersion="0.11.0"
					healthRevision="rev"
					navigate={vi.fn()}
					signOut={undefined}
					placeMenuNode={null}
					ready={node}
					readyFiles={undefined}
					onScreenInfo={undefined}
					place={`chk:${DEFAULT_HOME}/repo`}
					roots={[{ path: DEFAULT_HOME, label: "Home" }]}
					home={DEFAULT_HOME}
					railNodes={new Map()}
					agentMap={new Map()}
					modelCatalogs={new Map()}
					viewOf={(id) => (id === NODE_ID ? node : undefined)}
					checkoutOf={() => undefined}
					homeOf={() => DEFAULT_HOME}
					folderPickerProps={() => ({ nodeName: "QA Mac", home: DEFAULT_HOME, quickRoots: [] })}
					nodeClient={() => clientStub}
					openPlace={vi.fn()}
					openEditor={vi.fn(() => "tab-1")}
					onSelectThread={vi.fn()}
					onSelectConversation={vi.fn()}
					newTerminal={vi.fn()}
					refreshWorkspaces={vi.fn(async () => {})}
					workspaceSyncSeqRef={{ current: 0 }}
					setAgentWorkspaceOverrides={vi.fn()}
					onConfirmRemoveProject={vi.fn()}
					discardUnsaved={vi.fn()}
				/>
			</WorkspaceShellProvider>,
			fakeFetch,
		);

		await waitFor(() => expect(nodeSandboxStatus).toHaveBeenCalledWith(NODE_ID));
		const sw = screen.getByRole("switch", { name: /Command sandbox/i });
		expect(sw.getAttribute("aria-checked")).toBe("false");

		await act(async () => {
			resolveStatus(statusResult({ diagnostic: diagnostic({ defaultEnabled: true, defaultSource: "config.json" }) }));
		});
		await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("true"));
		expect(screen.getByText(/On by node default/)).not.toBeNull();

		// Close and reopen after node default changes to Off -> dialog reflects Off!
		act(() => store.setSpawningAgent(null));
		nodeSandboxStatus.mockImplementationOnce(async () =>
			statusResult({ diagnostic: diagnostic({ defaultEnabled: false, defaultSource: "config.json" }) }),
		);
		act(() => store.setSpawningAgent({ node: NODE_ID, place: `chk:${DEFAULT_HOME}/repo` }));
		await waitFor(() => expect(screen.getByText(/Off by node default/)).not.toBeNull());
		expect(screen.getByRole("switch", { name: /Command sandbox/i }).getAttribute("aria-checked")).toBe("false");
	});
});
