/**
 * Per-node Language Server (LSP) settings panel (`RFC-011` §4.3.2 & §5).
 * Displays install policy (`prompt` / `auto` / `manual`), idle timeout, server cap, and catalog controls.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import type { NodesClient } from "../../nodes/client";
import type { NodeLspSnapshot } from "../../nodes/client/lsp";
import type { ClientRole, LspCatalogEntry } from "../../nodes/contract";
import { errorMessage } from "../../nodes/workspace/threadCanvasHooks";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Row, RowList } from "../ui/section";
import { SegmentedControl } from "../ui/segmented-control";

const NOOP = () => () => {};
const EMPTY_SNAP: NodeLspSnapshot = {
	supported: false,
	connected: false,
	provisioningSupported: false,
	supportedMethods: [],
	policy: "prompt",
	idleMinutes: 15,
	maxServers: 2,
	servers: [],
	catalog: [],
	installProgress: new Map(),
};
const GET_EMPTY_SNAP = () => EMPTY_SNAP;

export interface NodeLspSettingsPanelProps {
	nodeId: string;
	nodeName: string;
	client: NodesClient;
	clientRole?: ClientRole;
	onFeedback?: (message: string) => void;
}

export function NodeLspSettingsPanel({ nodeId, nodeName, client, clientRole, onFeedback }: NodeLspSettingsPanelProps) {
	const lsp = client.lsp(nodeId);
	const snap = useSyncExternalStore(lsp?.subscribe ?? NOOP, lsp?.getSnapshot ?? GET_EMPTY_SNAP);
	const [loading, setLoading] = useState(false);
	const [loadedOnce, setLoadedOnce] = useState(false);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const isAdmin = clientRole === "admin";

	useEffect(() => {
		if (!lsp?.supported) return;
		let cancelled = false;
		setLoading(true);
		setError(null);
		void lsp
			.status()
			.then(() => {
				if (!cancelled) setLoadedOnce(true);
			})
			.catch((cause) => {
				if (!cancelled) setError(errorMessage(cause));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [lsp, lsp?.supported]);

	const run = async (key: string, fn: () => Promise<void>, successMessage?: string) => {
		if (!lsp) return;
		setBusyKey(key);
		setError(null);
		try {
			await fn();
			await lsp.status();
			if (successMessage) onFeedback?.(successMessage);
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setBusyKey(null);
		}
	};

	const updatePolicy = (installPolicy: "prompt" | "auto" | "manual") =>
		void run(
			"policy",
			async () => {
				await lsp!.configSet({ installPolicy });
			},
			`Updated LSP install policy on ${nodeName} to ${installPolicy}.`,
		);

	const updateIdle = (idleMinutes: number) =>
		void run(
			"idle",
			async () => {
				await lsp!.configSet({ idleMinutes });
			},
			`Updated LSP idle timeout on ${nodeName} to ${idleMinutes} min.`,
		);

	const updateMaxServers = (maxServers: number) =>
		void run(
			"maxServers",
			async () => {
				await lsp!.configSet({ maxServers });
			},
			`Updated max LSP servers on ${nodeName} to ${maxServers}.`,
		);

	const catalog: readonly LspCatalogEntry[] = snap.catalog;
	const policy = snap.policy === "auto" || snap.policy === "manual" ? snap.policy : "prompt";
	const idleMinutes = snap.idleMinutes;
	const maxServers = snap.maxServers;
	const provisioningSupported = snap.provisioningSupported;

	return (
		<div className="space-y-3 py-1" data-node-lsp-settings={nodeId}>
			{error && (
				<p role="alert" className="rounded-xs bg-red-soft px-2.5 py-1.5 text-meta text-red">
					{error}
				</p>
			)}

			{loading && !loadedOnce ? (
				<p className="text-meta text-muted">Loading language server status…</p>
			) : snap.supported ? (
				<>
					<RowList>
						<Row
							title="Auto-install policy"
							description="Controls how Pika installs bundled language servers when opening supported files."
							right={
								<SegmentedControl
									label="Auto-install policy"
									value={policy}
									options={[
										["prompt", "Prompt"],
										["auto", "Auto"],
										["manual", "Manual"],
									]}
									onChange={(value) => {
										if (!isAdmin || busyKey !== null) return;
										updatePolicy(value as "prompt" | "auto" | "manual");
									}}
								/>
							}
						/>

						<Row
							title="Idle shutdown"
							description="Stop inactive language servers after this many minutes without edits or queries."
							right={
								<SegmentedControl
									label="Idle shutdown"
									value={String(idleMinutes)}
									options={[
										["5", "5m"],
										["15", "15m"],
										["30", "30m"],
									]}
									onChange={(value) => {
										if (!isAdmin || busyKey !== null) return;
										updateIdle(Number(value));
									}}
								/>
							}
						/>

						<Row
							title="Concurrent server limit"
							description="Maximum active language server instances on this node (agents always take memory priority)."
							right={
								<SegmentedControl
									label="Concurrent server limit"
									value={String(maxServers)}
									options={[
										["1", "1"],
										["2", "2"],
										["3", "3"],
										["4", "4"],
									]}
									onChange={(value) => {
										if (!isAdmin || busyKey !== null) return;
										updateMaxServers(Number(value));
									}}
								/>
							}
						/>
					</RowList>

					<div className="pt-1">
						<div className="text-meta font-medium text-ink">Language server catalog</div>
						<div className="mt-2 space-y-1.5">
							{catalog.map((entry) => {
								const running = snap.servers.filter((s) => s.serverId === entry.serverId);
								const progress = snap.installProgress.get(entry.serverId);
								const activeServer = running[0];
								const hasManaged = Boolean(entry.installedVersion);
								const isAvailable =
									hasManaged ||
									entry.hostDetected ||
									Boolean(activeServer && activeServer.state !== "missing" && activeServer.state !== "not_installed");
								return (
									<div
										key={entry.serverId}
										data-lsp-catalog-row={entry.serverId}
										className="flex flex-wrap items-center justify-between gap-2 rounded-sm bg-soft px-2.5 py-2 text-meta"
									>
										<div className="min-w-0">
											<div className="flex items-center gap-2">
												<span className="font-medium text-ink">{entry.displayName}</span>
												<span className="font-mono text-meta text-subtle">{entry.serverId}</span>
												{progress ? (
													<Badge variant="blue">
														Installing{progress.percent !== undefined ? ` ${Math.round(progress.percent)}%` : "…"}
													</Badge>
												) : activeServer ? (
													<Badge variant={activeServer.state === "ready" ? "green" : "neutral"}>
														{activeServer.state}
													</Badge>
												) : isAvailable ? (
													<Badge variant="green">{hasManaged ? "Installed" : "Host detected"}</Badge>
												) : (
													<Badge variant="neutral">Not installed</Badge>
												)}
											</div>
											<div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-meta text-muted">
												<span>{entry.languageIds.join(", ")}</span>
												{(activeServer?.version ?? entry.installedVersion) && (
													<span className="font-mono text-subtle">
														v{activeServer?.version ?? entry.installedVersion}
													</span>
												)}
												{activeServer?.updateAvailable && <span className="text-yellow">update available</span>}
											</div>
										</div>
										<div className="flex shrink-0 items-center gap-1.5">
											{provisioningSupported && entry.installSupported && !hasManaged && (
												<Button
													type="button"
													variant="outline"
													disabled={!isAdmin || busyKey !== null || Boolean(progress)}
													onClick={() =>
														void run(
															`install:${entry.serverId}`,
															async () => {
																await lsp!.install(entry.serverId);
															},
															`Installed ${entry.displayName} on ${nodeName}.`,
														)
													}
													data-lsp-install={entry.serverId}
												>
													{busyKey === `install:${entry.serverId}` ? "Installing…" : "Install"}
												</Button>
											)}
											{activeServer?.projectRoot && (
												<Button
													type="button"
													variant="outline"
													disabled={!isAdmin || busyKey !== null}
													onClick={() =>
														void run(
															`restart:${entry.serverId}`,
															async () => {
																await lsp!.restart({
																	projectRoot: activeServer.projectRoot!,
																	serverId: entry.serverId,
																});
															},
															`Restarted ${entry.displayName} on ${nodeName}.`,
														)
													}
													data-lsp-restart={entry.serverId}
												>
													Restart
												</Button>
											)}
											{provisioningSupported && hasManaged && (
												<Button
													type="button"
													variant="ghost"
													disabled={!isAdmin || busyKey !== null}
													onClick={() =>
														void run(
															`uninstall:${entry.serverId}`,
															async () => {
																await lsp!.uninstall(entry.serverId);
															},
															`Removed managed ${entry.displayName} from ${nodeName}.`,
														)
													}
													data-lsp-uninstall={entry.serverId}
													className="text-red hover:bg-red-soft hover:text-red"
												>
													Uninstall
												</Button>
											)}
										</div>
									</div>
								);
							})}
						</div>
					</div>

					{!isAdmin && (
						<p className="text-meta text-subtle">Admin access is required to change LSP policies or install/remove servers.</p>
					)}
				</>
			) : (
				<p className="text-meta text-muted">Language server status unavailable.</p>
			)}
		</div>
	);
}
