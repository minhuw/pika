/**
 * Per-node command-sandbox settings panel. The node's own default leads, in plain
 * language; how that default is decided, and the backend probe behind it, sit in
 * collapsed disclosures below. Mutations are admin-only.
 */
import { useCallback, useEffect, useState } from "react";
import type { NodesClient } from "../../nodes/client";
import type { ClientRole, NodeSandboxDiagnostic, NodeSandboxStatusResult } from "../../nodes/contract";
import { errorMessage } from "../../nodes/workspace/threadCanvasHooks";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Disclosure, Row, RowList } from "../ui/section";
import { Switch } from "../ui/switch";

export interface NodeSandboxSettingsPanelProps {
	nodeId: string;
	nodeName: string;
	client: NodesClient;
	clientRole?: ClientRole;
	sandboxSupported?: boolean;
	onFeedback?: (message: string) => void;
}

type LadderLevel = "exec_floor" | "session" | "sandbox_json" | "config" | "platform";

const LADDER_META: Readonly<Record<LadderLevel, { label: string; description: string }>> = {
	exec_floor: {
		label: "Read-only sessions",
		description: "Read-only and propose-only sessions always run sandboxed. This cannot be turned off.",
	},
	session: {
		label: "This session",
		description: "The per-session switch in the composer. It wins over every node-level default.",
	},
	sandbox_json: {
		label: "Operator override",
		description: "An operator override file pins the default for new sessions.",
	},
	config: {
		label: "This node's default",
		description: "The default set above for this node.",
	},
	platform: {
		label: "Platform default",
		description: "On by default on macOS and Linux; unsupported elsewhere.",
	},
};

function diagnosticWinningLevel(diagnostic: NodeSandboxDiagnostic): LadderLevel {
	switch (diagnostic.defaultSource) {
		case "sandbox.json":
			return "sandbox_json";
		case "config.json":
			return "config";
		default:
			return "platform";
	}
}

function backendLabel(backend: NodeSandboxDiagnostic["backend"]): string {
	if (backend === "seatbelt") return "Seatbelt (macOS)";
	if (backend === "bubblewrap") return "Bubblewrap (Linux)";
	return "Unsupported";
}

function defaultSourceLabel(diagnostic: NodeSandboxDiagnostic): string {
	switch (diagnostic.defaultSource) {
		case "platform":
			return "Platform default";
		case "config.json":
			return "This node's default";
		case "sandbox.json":
			return "Operator override";
		case "invalid":
			return "Invalid setting — platform default";
	}
}

/** Winning-ladder label for a diagnostic (`invalid` falls back to the platform row). */
export function sandboxWinningLevelLabel(diagnostic: NodeSandboxDiagnostic): string {
	return LADDER_META[diagnosticWinningLevel(diagnostic)].label;
}

/** Read-only sandbox health row reused by the diagnostics modal and machine canvas. */
export function SandboxDiagnosticRow({ diagnostic }: { diagnostic: NodeSandboxDiagnostic }) {
	const failed = diagnostic.probeStatus === "failed";
	const unsupported = diagnostic.probeStatus === "unsupported" || !diagnostic.platformSupported;
	return (
		<div className="space-y-1 rounded-sm bg-soft px-2.5 py-2 text-meta" data-sandbox-diagnostic-row="">
			<div className="flex flex-wrap items-center gap-2">
				<span className="font-medium text-ink">Command sandbox</span>
				<Badge variant={failed || unsupported ? "red" : diagnostic.defaultEnabled ? "green" : "yellow"}>
					{failed ? "Probe failed" : unsupported ? "Unsupported" : diagnostic.defaultEnabled ? "On by default" : "Off by default"}
				</Badge>
				<span className="text-muted">{backendLabel(diagnostic.backend)}</span>
			</div>
			<div className="flex flex-wrap items-center gap-x-2 text-muted">
				<span>Probe: {diagnostic.probeStatus}</span>
				<span>·</span>
				<span>Default: {defaultSourceLabel(diagnostic)}</span>
				{diagnostic.binaryVersion && (
					<>
						<span>·</span>
						<span className="font-mono text-subtle">{diagnostic.binaryVersion}</span>
					</>
				)}
			</div>
			{diagnostic.error && (
				<p className="text-red" role="alert">
					{diagnostic.error}
				</p>
			)}
			{diagnostic.installHint && <p className="font-mono text-subtle">{diagnostic.installHint}</p>}
		</div>
	);
}

export function NodeSandboxSettingsPanel({
	nodeId,
	nodeName,
	client,
	clientRole,
	sandboxSupported,
	onFeedback,
}: NodeSandboxSettingsPanelProps) {
	const [result, setResult] = useState<NodeSandboxStatusResult | null>(null);
	const [loading, setLoading] = useState(true);
	const [unavailable, setUnavailable] = useState(false);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const isAdmin = clientRole === "admin";

	const load = useCallback(
		async (refreshProbe = false) => {
			setLoading(true);
			setError(null);
			try {
				const fresh = await client.nodeSandboxStatus(nodeId, refreshProbe);
				setResult(fresh);
				setUnavailable(false);
			} catch (cause) {
				const message = errorMessage(cause);
				if (/unsupported|not.?found|unknown|not connected/i.test(message)) {
					setUnavailable(true);
				} else {
					setError(message);
				}
			} finally {
				setLoading(false);
			}
		},
		[client, nodeId],
	);

	useEffect(() => {
		if (sandboxSupported === false) {
			setLoading(false);
			setUnavailable(true);
			return;
		}
		void load();
	}, [load, sandboxSupported]);

	const run = async (key: string, fn: () => Promise<NodeSandboxStatusResult>, successMessage?: string) => {
		setBusyKey(key);
		setError(null);
		try {
			const fresh = await fn();
			setResult(fresh);
			setUnavailable(false);
			if (successMessage) onFeedback?.(successMessage);
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setBusyKey(null);
		}
	};

	if (sandboxSupported === false || unavailable) {
		return (
			<div className="space-y-3 py-1" data-node-sandbox-settings={nodeId}>
				<p className="text-meta text-muted" data-sandbox-unavailable="">
					Command sandbox status unavailable on this node. Upgrade pika-node to enable the command sandbox.
				</p>
			</div>
		);
	}

	if (loading && !result) {
		return (
			<div className="space-y-3 py-1" data-node-sandbox-settings={nodeId}>
				<p className="text-meta text-muted">Loading command sandbox status…</p>
			</div>
		);
	}

	if (!result) {
		return (
			<div className="space-y-3 py-1" data-node-sandbox-settings={nodeId}>
				{error && (
					<p role="alert" className="rounded-xs bg-red-soft px-2.5 py-1.5 text-meta text-red">
						{error}
					</p>
				)}
				<p className="text-meta text-muted">Command sandbox status unavailable on this node.</p>
				<Button type="button" variant="outline" disabled={loading} onClick={() => void load()}>
					Re-check probe
				</Button>
			</div>
		);
	}

	const { diagnostic, overrideFilePath, overrideFilePresent } = result;
	const winning: LadderLevel = diagnosticWinningLevel(diagnostic);
	const probeFailed = diagnostic.probeStatus === "failed" || Boolean(diagnostic.error);
	const probeUnsupported = diagnostic.probeStatus === "unsupported" || !diagnostic.platformSupported;
	const invalidSetting = diagnostic.defaultSource === "invalid";
	const followsPlatform = diagnostic.defaultSource === "platform" || invalidSetting;
	// While following the platform, the toggle only *shows* the effective value;
	// changing it writes this node's own default with that same value (never a silent flip).
	const canChangeDefault = isAdmin && busyKey === null && !overrideFilePresent && !invalidSetting;

	const ladderLevels: readonly LadderLevel[] = ["exec_floor", "session", "sandbox_json", "config", "platform"];

	return (
		<div className="space-y-3 py-1" data-node-sandbox-settings={nodeId}>
			{error && (
				<p role="alert" className="rounded-xs bg-red-soft px-2.5 py-1.5 text-meta text-red" data-sandbox-error="">
					{error}
				</p>
			)}

			{/* The preference itself first: one plain-language row, no engineering internals. */}
			<RowList>
				<Row
					title="Run commands in the OS sandbox by default"
					description={
						invalidSetting
							? "This node's setting is invalid, so changes are blocked and new sessions follow the platform default. Fix the setting on the node to change it here."
							: followsPlatform
								? "New sessions on this node follow the platform default, which is on for macOS and Linux. Set this node's own default to change it."
								: overrideFilePresent
									? "An operator override file is pinning this node's default. Clear it below to change the default here."
									: "New sessions on this node start with the command sandbox on or off, as set here. Each session can still change it."
					}
					right={
						<span className="flex shrink-0 items-center gap-2">
							{overrideFilePresent && (
								<Badge variant="yellow" title={overrideFilePath ?? undefined}>
									Operator override
								</Badge>
							)}
							{invalidSetting && <Badge variant="red">Blocked — invalid setting</Badge>}
							<Switch
								checked={diagnostic.defaultEnabled}
								disabled={!canChangeDefault}
								aria-label="Run commands in the OS sandbox by default on this node"
								data-sandbox-default-switch=""
								onCheckedChange={(next) => {
									if (!canChangeDefault) return;
									void run(
										"config",
										() => client.nodeSandboxConfig(nodeId, { enabled: next }),
										`Updated the command sandbox default on ${nodeName}.`,
									);
								}}
							/>
							{followsPlatform ? (
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={!canChangeDefault}
									onClick={() =>
										void run(
											"config",
											() => client.nodeSandboxConfig(nodeId, { enabled: diagnostic.defaultEnabled }),
											`Set this node's own command sandbox default on ${nodeName}.`,
										)
									}
									data-sandbox-action="set-node-default"
								>
									Set this node's own default
								</Button>
							) : (
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={!canChangeDefault}
									onClick={() =>
										void run(
										"config",
										() => client.nodeSandboxConfig(nodeId, { enabled: null }),
										`Set the command sandbox default on ${nodeName} back to the platform default.`,
									)
								}
								data-sandbox-action="use-platform-default"
								>
									Use platform default
								</Button>
							)}
						</span>
					}
				/>
			</RowList>

			{/* How the default is decided, and what the node runs underneath — details, collapsed. */}
			<Disclosure
				variant="row"
				title="How the default is decided"
				subtitle={`New sessions start ${diagnostic.defaultEnabled ? "on" : "off"} — decided by ${LADDER_META[winning].label.toLowerCase()}.`}
				panelAttrs={{ "data-sandbox-ladder": "" }}
			>
				<div className="space-y-1" data-sandbox-precedence="">
					<p className="text-meta text-subtle">The first that applies wins.</p>
					{ladderLevels.map((level) => {
						const isWinning = level === winning;
						const meta = LADDER_META[level];
						return (
							<div
								key={level}
								data-sandbox-level={level}
								data-sandbox-winning={isWinning ? "true" : undefined}
								className={
									isWinning
										? "flex flex-wrap items-center gap-2 rounded-sm bg-soft px-2.5 py-1.5 text-meta ring-1 ring-line"
										: "flex flex-wrap items-center gap-2 rounded-sm px-2.5 py-1.5 text-meta text-subtle"
								}
							>
								<span className={isWinning ? "font-medium text-ink" : "font-medium"}>{meta.label}</span>
								{isWinning && <Badge variant="green">Applies</Badge>}
								<span className="min-w-0 flex-1">{levelDescription(level, diagnostic, overrideFilePresent)}</span>
							</div>
						);
					})}
					<p className="px-2.5 text-meta text-subtle">
						Effective for new sessions: <span className="font-medium text-ink">{diagnostic.defaultEnabled ? "On" : "Off"}</span> via{" "}
						<span data-sandbox-winning-label="">{LADDER_META[winning].label}</span>.
						{diagnostic.defaultSource === "invalid" && " This node's setting was invalid, so the platform default applies."}
					</p>
					{overrideFilePresent && (
						<div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pt-2">
							<span className="min-w-0">
								<span className="block text-ui font-medium text-ink">Operator override file</span>
								<span className="block text-meta text-muted">Pins the default for new sessions until cleared.</span>
								{overrideFilePath && <span className="mt-0.5 block font-mono text-meta break-all text-subtle">{overrideFilePath}</span>}
							</span>
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={!isAdmin || busyKey !== null}
								onClick={() =>
									void run(
										"clearOverride",
										() => client.nodeSandboxConfig(nodeId, { clearOverrideFile: true }),
										`Cleared the operator override file on ${nodeName}.`,
									)
								}
								data-sandbox-action="clear-override"
							>
								{busyKey === "clearOverride" ? "Clearing…" : "Clear override file"}
							</Button>
						</div>
					)}
				</div>
			</Disclosure>

			<Disclosure
				variant="row"
				title="Backend check"
				subtitle={
					probeFailed
						? "The last check failed."
						: probeUnsupported
							? "No supported sandbox on this platform."
							: `${backendLabel(diagnostic.backend)} is working.`
				}
				badge={
					<Badge variant={probeFailed || probeUnsupported ? "red" : "green"}>
						{probeFailed ? "Failed" : probeUnsupported ? "Unsupported" : "Working"}
					</Badge>
				}
				panelAttrs={{ "data-sandbox-probe": "" }}
			>
				<div className="space-y-1 text-meta">
					<div className="flex flex-wrap items-center gap-x-2 text-muted">
						<span>Decided by: {defaultSourceLabel(diagnostic)}</span>
						{diagnostic.binaryPath && (
							<>
								<span>·</span>
								<span className="font-mono text-subtle">{diagnostic.binaryPath}</span>
							</>
						)}
						{diagnostic.binaryVersion && (
							<>
								<span>·</span>
								<span className="font-mono text-subtle">{diagnostic.binaryVersion}</span>
							</>
						)}
					</div>
					{diagnostic.error && (
						<p className="text-red" role="alert" data-sandbox-probe-error="">
							{diagnostic.error}
						</p>
					)}
					{diagnostic.installHint && <p className="font-mono text-subtle">{diagnostic.installHint}</p>}
					<div className="pt-1">
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={busyKey !== null || loading}
							onClick={() => void run("probe", () => client.nodeSandboxStatus(nodeId, true))}
							data-sandbox-action="refresh-probe"
						>
							{busyKey === "probe" ? "Re-checking…" : "Re-check probe"}
						</Button>
					</div>
				</div>
			</Disclosure>

			{!isAdmin && (
				<p className="text-meta text-subtle">Admin access is required to change the sandbox default or clear the override file.</p>
			)}
		</div>
	);
}

function levelDescription(level: LadderLevel, diagnostic: NodeSandboxDiagnostic, overrideFilePresent: boolean): string {
	switch (level) {
		case "exec_floor":
			return LADDER_META.exec_floor.description;
		case "session":
			return LADDER_META.session.description;
		case "sandbox_json":
			return overrideFilePresent
				? "Present — new sessions start from this override until it is cleared."
				: "Absent — no operator override is pinning the default.";
		case "config":
			return diagnostic.defaultSource === "config.json"
				? `Set to ${diagnostic.defaultEnabled ? "on" : "off"} for this node.`
				: "Not set for this node.";
		case "platform":
			return diagnostic.platformSupported
				? "Defaults to on on this platform."
				: "This platform has no supported sandbox backend.";
	}
}
