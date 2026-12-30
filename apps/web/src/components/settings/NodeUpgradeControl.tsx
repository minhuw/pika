import { useCallback, useEffect, useState } from "react";
import { NodeRequestError } from "../../nodes/channel";
import type { NodesClient } from "../../nodes/client";
import type { NodeUpgradeResult, NodeUpgradeStatusResult } from "../../nodes/contract";
import { errorMessage } from "../../nodes/workspace/threadCanvasHooks";
import { Callout, Switch } from "../ui";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Row, RowList } from "../ui/section";

export interface NodeUpgradeControlProps {
	nodeId: string;
	nodeName: string;
	currentVersion?: string;
	client: NodesClient;
	onFeedback?: (message: string) => void;
}

/**
 * Node software update and idle auto-upgrade controls for Settings -> Nodes.
 * Degrades cleanly against N-1 daemons that do not yet implement `node.upgrade_status` /
 * `node.upgrade_config` while keeping manual `node.upgrade` available.
 */
export function NodeUpgradeControl({ nodeId, nodeName, currentVersion, client, onFeedback }: NodeUpgradeControlProps) {
	const [status, setStatus] = useState<NodeUpgradeStatusResult | null>(null);
	const [statusUnsupported, setStatusUnsupported] = useState(false);
	const [checking, setChecking] = useState(false);
	const [upgrading, setUpgrading] = useState(false);
	const [savingAuto, setSavingAuto] = useState(false);
	const [upgradeResult, setUpgradeResult] = useState<NodeUpgradeResult | null>(null);
	const [error, setError] = useState<string | null>(null);

	const loadStatus = useCallback(
		async (checkNow: boolean) => {
			setChecking(true);
			setError(null);
			try {
				const res = await client.nodeUpgradeStatus(nodeId, checkNow);
				setStatus(res);
				setStatusUnsupported(false);
			} catch (cause) {
				if (cause instanceof NodeRequestError && cause.code === "unsupported") {
					setStatusUnsupported(true);
					setStatus(null);
				} else {
					setError(errorMessage(cause));
				}
			} finally {
				setChecking(false);
			}
		},
		[client, nodeId],
	);

	useEffect(() => {
		setStatus(null);
		setStatusUnsupported(false);
		setUpgradeResult(null);
		setError(null);
		void loadStatus(false);
	}, [loadStatus]);

	const runUpgrade = async (force = false) => {
		setUpgrading(true);
		setError(null);
		setUpgradeResult(null);
		try {
			const res = await client.upgradeNode(nodeId, force ? { force: true } : {});
			setUpgradeResult(res);
			if (res.status === "upgrading") {
				onFeedback?.(
					res.targetVersion
						? `Updating ${nodeName} to v${res.targetVersion}. It will reconnect shortly.`
						: `Updating ${nodeName}. It will reconnect shortly.`,
				);
			} else if (res.status === "up_to_date") {
				onFeedback?.(`${nodeName} is already up to date (v${res.currentVersion}).`);
			}
			if (!statusUnsupported) {
				void loadStatus(false);
			}
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setUpgrading(false);
		}
	};

	const toggleAutoUpgrade = async (next: boolean) => {
		setSavingAuto(true);
		setError(null);
		try {
			const updated = await client.setNodeUpgradeConfig(nodeId, { autoUpgrade: next });
			setStatus(updated);
			onFeedback?.(
				next
					? `Enabled idle auto-upgrade on ${nodeName}.`
					: `Disabled idle auto-upgrade on ${nodeName}.`,
			);
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setSavingAuto(false);
		}
	};

	const displayVersion = status?.currentVersion ?? currentVersion;
	const hasUpdate = Boolean(
		status &&
			((status.availableBuildNumber !== undefined && status.availableBuildNumber > status.currentBuildNumber) ||
				(status.stagedBuildNumber !== undefined && status.stagedBuildNumber > status.currentBuildNumber)),
	);
	const targetVersion = status?.stagedVersion ?? status?.availableVersion;

	const statusBadge = (() => {
		if (upgrading || status?.state === "upgrading" || upgradeResult?.status === "upgrading") {
			return <Badge variant="accent">Updating…</Badge>;
		}
		if (status?.state === "staged" && status.stagedVersion) {
			return <Badge variant="accent">v{status.stagedVersion} staged · waiting for idle</Badge>;
		}
		if (hasUpdate && targetVersion) {
			return <Badge variant="accent">v{targetVersion} available</Badge>;
		}
		if (status?.state === "checking" || checking) {
			return <Badge variant="neutral">Checking…</Badge>;
		}
		if (upgradeResult?.status === "up_to_date" || (status && status.lastCheckedAt && status.state === "idle")) {
			return <Badge variant="green">Up to date</Badge>;
		}
		return null;
	})();

	return (
		<RowList data-node-upgrade-section={nodeId}>
			<Row
				stackOnMobile
				title="Node software"
				description={
					<div className="flex flex-wrap items-center gap-2">
						<span className="font-mono text-meta text-muted">
							{displayVersion ? `v${displayVersion}` : "Connected"}
							{status ? ` · build ${status.currentBuildNumber}` : ""}
						</span>
						{statusBadge}
					</div>
				}
				right={
					<div className="flex shrink-0 flex-wrap items-center gap-1.5">
						{!statusUnsupported && (
							<Button
								type="button"
								variant="outline"
								disabled={checking || upgrading}
								onClick={() => void loadStatus(true)}
								data-node-upgrade-check={nodeId}
							>
								{checking ? "Checking…" : "Check"}
							</Button>
						)}
						<Button
							type="button"
							variant={hasUpdate ? "default" : "outline"}
							disabled={upgrading}
							onClick={() => void runUpgrade(false)}
							data-node-upgrade-now={nodeId}
						>
							{upgrading ? "Updating…" : targetVersion ? `Update to v${targetVersion}` : "Update now"}
						</Button>
					</div>
				}
			>
				{error && (
					<div className="mt-2.5" data-node-upgrade-error="">
						<Callout tone="red">{error}</Callout>
					</div>
				)}
				{upgradeResult?.status === "aborted" && (
					<div className="mt-2.5" data-node-upgrade-aborted="">
						<Callout tone="yellow">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span>
									Update deferred because {upgradeResult.activeRuns ?? "active"} agent run(s) did not drain in time.
								</span>
								<Button
									type="button"
									variant="outline"
									disabled={upgrading}
									onClick={() => void runUpgrade(true)}
									data-node-upgrade-force={nodeId}
								>
									Force update
								</Button>
							</div>
						</Callout>
					</div>
				)}
				{status?.lastError && !error && (
					<div className="mt-2.5 text-meta text-muted" data-node-upgrade-last-error="">
						Last check error: {status.lastError}
					</div>
				)}
				{status?.lastFailedBuildNumber !== undefined && (
					<div className="mt-2.5" data-node-upgrade-rollback-notice="">
						<Callout tone="yellow">
							Automatic retry is paused for build {status.lastFailedBuildNumber} after a rollback
							{status.lastResult?.reason ? ` (${status.lastResult.reason})` : ""}. You can retry manually with{" "}
							<strong className="text-ink">Update now</strong>.
						</Callout>
					</div>
				)}
			</Row>

			{!statusUnsupported && status && (
				<Row
					title="Auto-upgrade when idle"
					description={
						status.managedRuntime
							? "Downloads signed updates in the background and restarts only when no agents, terminals, or live sessions are active."
							: "Running from a local/unmanaged checkout. Auto-upgrade applies only to managed runtime/current installations."
					}
					right={
						<div data-node-auto-upgrade={status.autoUpgradeEnabled ? "on" : "off"}>
							<Switch
								checked={status.autoUpgradeEnabled}
								disabled={!status.managedRuntime || savingAuto}
								aria-label={`Auto-upgrade when idle on ${nodeName}`}
								onCheckedChange={(next) => void toggleAutoUpgrade(next)}
							/>
						</div>
					}
				/>
			)}
		</RowList>
	);
}
