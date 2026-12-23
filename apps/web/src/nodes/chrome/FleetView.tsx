/**
 * Dedicated full-canvas Live Fleet view (`domain === "fleet"`).
 *
 * Unifies real-time operational telemetry — WebSocket transport status, paired nodes presence,
 * live attention/error/working counters, terminal renderer diagnostics, and live relay sessions —
 * into one owner-private surface completely separate from historical `Pika Archive`.
 */

import { useState } from "react";
import { Icon } from "../../components/icons";
import { ScrollRootContext } from "../../components/Layout";
import { Callout, cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import { ActiveSessionsPage } from "../../pages/ActiveSessions";
import type { Renderer } from "../renderer";
import { tip } from "./Tooltips";

export interface FleetNodeItem {
	id: string;
	name: string;
	detail?: string;
	online?: boolean;
}

export interface FleetCanvasProps {
	/** Live WebSocket connection status for the workspace transport. */
	socket: "loading" | "open" | "closed" | "insecure" | "failed" | string;
	/** Count of online paired nodes. */
	online: number;
	/** Total configured paired nodes. */
	nodes: number;
	/** Agents waiting for user input or approval. */
	needs?: number;
	/** Failed agents or panes. */
	failed?: number;
	/** Currently working agents or panes. */
	working?: number;
	/** Individual paired nodes to display in the fleet presence list. */
	nodeItems?: readonly FleetNodeItem[];
	/** Shown while desktop notifications have not been enabled. */
	onNotify?: () => void;
	/** Terminal fallback renderer notice when WebGL is unavailable or lost. */
	renderer?: Renderer;
	/** Server build version. */
	version?: string;
	/** Optional server git revision shown in the version tooltip. */
	revision?: string;
	/** Whether server relay is enabled (controls the embedded live relay sessions section). */
	relayOn?: boolean;
	/** Route target used by `ActiveSessionsPage` for its Chatrooms link (defaults to `"/workspace/chatrooms"`). */
	chatroomsPath?: string;
	/** Opens `Settings → Nodes` for pairing, renaming, or revoking machines. */
	onManageNodes?: () => void;
	/** Opens the dedicated Machine Overview page when a node row is clicked. */
	onSelectNode?: (nodeId: string) => void;
	className?: string;
}

const DOM_RENDERER: Partial<Record<Renderer, string>> = {
	"no-webgl": "WebGL is unavailable here, so terminals draw with the DOM renderer, which is slower for heavy output.",
	"webgl-failed": "WebGL failed to start, so this terminal draws with the DOM renderer, which is slower for heavy output.",
	"context-lost": "The WebGL context was lost, so this terminal draws with the DOM renderer until it shows again.",
};

export type FleetHealthTone = "connected" | "reconnecting" | "needs" | "failed";

export function connectionLabel(socket: string): string {
	if (socket === "open") return "Connected";
	if (socket === "closed") return "Reconnecting…";
	if (socket === "failed" || socket === "insecure") return "Disconnected";
	return "Connecting…";
}

export function resolveFleetHealthTone(socket: string, needs: number, failed: number): FleetHealthTone {
	if (socket !== "open") return "reconnecting";
	if (failed > 0) return "failed";
	if (needs > 0) return "needs";
	return "connected";
}

function StatusDot({ tone, allNodesOffline }: { tone: FleetHealthTone; allNodesOffline: boolean }) {
	return (
		<span
			className={cx(
				"block size-[8px] shrink-0 rounded-full transition-colors duration-[140ms]",
				tone === "reconnecting"
					? "border-[1.5px] border-dashed border-subtle"
					: tone === "failed"
						? "bg-red-glyph ring-[3px] ring-red-soft"
						: tone === "needs"
							? "bg-yellow-glyph ring-[3px] ring-yellow-soft"
							: allNodesOffline
								? "bg-muted"
								: "bg-green-glyph ring-[3px] ring-green-soft",
			)}
			data-fleet-health-dot={tone}
			aria-hidden="true"
		/>
	);
}

export function FleetCanvas({
	socket,
	online,
	nodes,
	needs = 0,
	failed = 0,
	working = 0,
	nodeItems,
	onNotify,
	renderer,
	version,
	revision,
	relayOn = true,
	chatroomsPath = "/workspace/chatrooms",
	onManageNodes,
	onSelectNode,
	className,
}: FleetCanvasProps) {
	const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
	const connected = socket === "open";
	const healthTone = resolveFleetHealthTone(socket, needs, failed);
	const statusText = connectionLabel(socket);
	const allNodesOffline = connected && nodes > 0 && online === 0;
	const rendererNote = renderer ? DOM_RENDERER[renderer] : undefined;

	const nodesText =
		nodes === 0
			? "0 nodes online"
			: online === nodes
				? `${nodes} ${nodes === 1 ? "node" : "nodes"} online`
				: `${online} of ${nodes} nodes online`;

	return (
		<div
			ref={setScrollRoot}
			className={cx("min-h-0 flex-1 overflow-y-auto bg-page text-ink", className)}
			data-fleet-canvas=""
			data-scroll-root=""
		>
			<ScrollRootContext.Provider value={scrollRoot}>
				<div className="mx-auto w-full max-w-[1120px] px-6 py-6 pb-24">
					<section aria-labelledby="fleet-heading" data-fleet-health="" data-socket-status={socket} data-health-tone={healthTone}>
						<div className="flex flex-wrap items-center justify-between gap-3">
							<div className="flex min-w-0 flex-wrap items-center gap-3">
								<h1 id="fleet-heading" className="text-[18px] font-semibold tracking-[-0.015em] text-ink">
									Active fleet
								</h1>
								<span className="inline-flex items-center gap-2 text-[12px] font-medium text-muted" role="status">
									<StatusDot tone={healthTone} allNodesOffline={allNodesOffline} />
									<span className="text-ink">{statusText}</span>
								</span>
								{version && (
									<span
										className="font-mono text-[11px] text-subtle"
										data-selectable=""
										data-server-version=""
										{...tip(revision ? `Built from commit ${revision}` : `pika ${version}`)}
									>
										pika {version}
									</span>
								)}
							</div>

							{(onNotify || onManageNodes) && (
								<div className="flex shrink-0 items-center gap-2">
									{onNotify && (
										<Button type="button" variant="outline" size="sm" onClick={onNotify} data-notify-enable="">
											<Icon name="bell" size={13} />
											<span>Turn on notifications</span>
										</Button>
									)}
									{onManageNodes && (
										<Button type="button" variant="outline" size="sm" onClick={onManageNodes} data-fleet-manage-nodes="">
											<Icon name="server" size={13} />
											<span>Manage nodes</span>
										</Button>
									)}
								</div>
							)}
						</div>

						<div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1.5 border-b border-line pb-4 text-[12px] tnum">
							<span className="inline-flex items-center gap-1.5">
								<span className="text-muted">Nodes</span>
								<span className="font-medium text-ink" data-status-nodes="">
									{connected ? nodesText : "Waiting for connection"}
								</span>
							</span>

							{working > 0 && (
								<span className="inline-flex items-center gap-1.5">
									<span className="text-muted">Working</span>
									<span className="font-medium text-ink" data-status-working="">
										{working} working
									</span>
								</span>
							)}

							{needs > 0 && (
								<span className="inline-flex items-center gap-1.5">
									<span className="text-muted">Attention</span>
									<span className="font-medium text-yellow" data-status-needs="">
										{needs === 1 ? "1 needs you" : `${needs} need you`}
									</span>
								</span>
							)}

							{failed > 0 && (
								<span className="inline-flex items-center gap-1.5">
									<span className="text-muted">Errors</span>
									<span className="font-medium text-red" data-status-failed="">
										{failed} failed
									</span>
								</span>
							)}
						</div>

						{renderer && rendererNote && (
							<div className="mt-4" data-renderer={renderer}>
								<Callout tone="yellow" title="DOM renderer">
									{rendererNote}
								</Callout>
							</div>
						)}

						{nodeItems && nodeItems.length > 0 ? (
							<ul className="mt-3 divide-y divide-line border-b border-line" data-fleet-nodes="">
								{nodeItems.map((node) => (
									<li key={node.id} data-fleet-node={node.id}>
										{onSelectNode ? (
											<button
												type="button"
												onClick={() => onSelectNode(node.id)}
												className="flex w-full items-center justify-between gap-3 rounded-[4px] px-1 py-2 text-left text-[13px] transition-colors hover:bg-hover/60"
											>
												<span className="inline-flex min-w-0 items-center gap-2.5 text-ink">
													<span
														className={cx(
															"size-[6px] shrink-0 rounded-full",
															node.online === false ? "bg-subtle" : "bg-green-glyph",
														)}
														aria-hidden="true"
													/>
													<span className="truncate font-medium">{node.name}</span>
													{node.detail && <span className="truncate font-mono text-[12px] text-subtle">{node.detail}</span>}
												</span>
												<span className={cx("shrink-0 text-[12px] font-medium", node.online === false ? "text-subtle" : "text-green")}>
													{node.online === false ? "Offline" : "Online"}
												</span>
											</button>
										) : (
											<div className="flex items-center justify-between gap-3 py-2 text-[13px]">
												<span className="inline-flex min-w-0 items-center gap-2.5 text-ink">
													<span
														className={cx(
															"size-[6px] shrink-0 rounded-full",
															node.online === false ? "bg-subtle" : "bg-green-glyph",
														)}
														aria-hidden="true"
													/>
													<span className="truncate font-medium">{node.name}</span>
													{node.detail && <span className="truncate font-mono text-[12px] text-subtle">{node.detail}</span>}
												</span>
												<span className={cx("shrink-0 text-[12px] font-medium", node.online === false ? "text-subtle" : "text-green")}>
													{node.online === false ? "Offline" : "Online"}
												</span>
											</div>
										)}
									</li>
								))}
							</ul>
						) : (
							<p className="mt-3 text-[13px] text-muted">
								No machines paired yet. Add a machine in Settings to run live agents and terminals.
							</p>
						)}
					</section>

					{relayOn && (
						<div className="mt-8 border-t border-line pt-6" data-fleet-relay="">
							<ActiveSessionsPage chatroomsPath={chatroomsPath} embedded />
						</div>
					)}
				</div>
			</ScrollRootContext.Provider>
		</div>
	);
}
