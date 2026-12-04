/**
 * Mode-Native Left Sidebar for `desktop-mode` (`docs/specs/DESIGN.workspace.v2.md` §2.2, §4.1 & §4.3).
 *
 * Matches `AgentRail` and `CodeSidebar` craft pixel-for-pixel: aligned 40 px macOS `hiddenInset`
 * top drag header (`pl-7` when `darwinDesktop`), borderless `.ws-nav-row` items on the recessed
 * shell ground, 95% neutral grayscale palette, subtle 6 px status dots, and crisp 1.5 px stroke glyphs.
 */

import { useEffect, useState } from "react";
import { cx } from "../../components/ui";
import { SidebarGlyph } from "../chrome/Chrome";
import { tip } from "../chrome/Tooltips";
import { sanitize } from "../contract";

export interface DesktopSidebarNode {
	id: string;
	name: string;
	online: boolean;
	rtcCapable: boolean;
}

export interface DesktopSidebarDisplay {
	id: string;
	label: string;
	resolution?: string;
	active?: boolean;
}

export interface DesktopSidebarSnapshot {
	id: string;
	label: string;
	timestamp: number;
	rect?: { x: number; y: number; width: number; height: number };
}

export type DesktopLeaseMode = "view_only" | "interactive";

export interface DesktopModeSidebarProps {
	/** Available nodes for remote desktop streaming. */
	nodes?: readonly DesktopSidebarNode[];
	/** Currently active node id. */
	activeNodeId?: string;
	/** Switches the active remote desktop node. */
	onSelectNode?: (nodeId: string) => void;
	/** Displays available on the active node. */
	displays?: readonly DesktopSidebarDisplay[];
	/** Currently active display id (overrides or complements `display.active`). */
	activeDisplayId?: string;
	/** Selects a display on the active node. */
	onSelectDisplay?: (displayId: string) => void;
	/** Current Human Input Lease state (`"view_only"` -> `"View-only"`, `"interactive"` -> `"Interactive"`). */
	leaseMode?: DesktopLeaseMode;
	/** Optional holder label when interactive lease is active. */
	leaseHolder?: string;
	/** Captured desktop frame snapshots / region crops. */
	snapshots?: readonly DesktopSidebarSnapshot[];
	/** Re-attaches a captured snapshot to the bound Companion Agent. */
	onSelectSnapshot?: (snapshot: DesktopSidebarSnapshot) => void;
	/** Removes a captured snapshot from the sidebar list. */
	onRemoveSnapshot?: (id: string) => void;
	/** Collapses the left sidebar (`[◧]` button in the 40 px sidebar header). */
	onCollapse?: () => void;
	/** Enables macOS `hiddenInset` drag region and left traffic-light clearance in the 40 px top header. */
	darwinDesktop?: boolean;
	/** Optional quiet heading override (defaults to `"Displays"`). */
	heading?: string;
	/** Optional clock timestamp in ms (`Date.now()`) for deterministic relative age formatting. */
	now?: number;
	className?: string;
}

function formatSnapshotAge(timestamp: number, now: number): string {
	if (!Number.isFinite(timestamp)) return "";
	const diffSeconds = Math.max(0, Math.floor((now - timestamp) / 1000));
	if (diffSeconds < 60) return "now";
	if (diffSeconds < 3600) return `${Math.floor(diffSeconds / 60)}m`;
	if (diffSeconds < 86400) return `${Math.floor(diffSeconds / 3600)}h`;
	return `${Math.floor(diffSeconds / 86400)}d`;
}

function useClockNow(explicitNow: number | undefined, enabled: boolean): number {
	const [tickNow, setTickNow] = useState(() => Date.now());
	useEffect(() => {
		if (explicitNow !== undefined || !enabled) return;
		const timer = setInterval(() => setTickNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, [explicitNow, enabled]);
	return explicitNow ?? tickNow;
}

function DisplayGlyph({ className }: { className?: string }) {
	return (
		<svg
			width={13}
			height={13}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0", className)}
			aria-hidden="true"
		>
			<rect x="3" y="4" width="18" height="12" rx="2" />
			<path d="M8 20h8M12 16v4" />
		</svg>
	);
}

function FrameGlyph({ className }: { className?: string }) {
	return (
		<svg
			width={13}
			height={13}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className={cx("shrink-0", className)}
			aria-hidden="true"
		>
			<rect x="3.5" y="4.5" width="17" height="15" rx="2" />
			<circle cx="9" cy="9.5" r="1.25" />
			<path d="m20.5 15.5-4.5-4.5-6.5 6.5" />
		</svg>
	);
}

function CloseGlyph() {
	return (
		<svg
			width={12}
			height={12}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0"
			aria-hidden="true"
		>
			<path d="M18 6 6 18M6 6l12 12" />
		</svg>
	);
}

export function DesktopModeSidebar({
	nodes = [],
	activeNodeId,
	onSelectNode,
	displays = [],
	activeDisplayId,
	onSelectDisplay,
	leaseMode = "view_only",
	leaseHolder,
	snapshots = [],
	onSelectSnapshot,
	onRemoveSnapshot,
	onCollapse,
	darwinDesktop = false,
	heading = "Displays",
	now,
	className,
}: DesktopModeSidebarProps) {
	const interactive = leaseMode === "interactive";
	const cleanLeaseHolder = leaseHolder?.trim() ? sanitize(leaseHolder.trim()) : undefined;
	const leaseLabel = interactive ? "Interactive" : "View-only";
	const leaseTip = interactive
		? cleanLeaseHolder
			? `Human input lease active (${cleanLeaseHolder})`
			: "Human input lease active"
		: "View-only stream (no input forwarded)";
	const clockNow = useClockNow(now, snapshots.length > 0);

	return (
		<div className={cx("flex min-h-0 flex-1 flex-col select-none", className)} data-desktop-sidebar="">
			<div
				className={cx("flex h-10 shrink-0 items-center gap-1 pr-2", darwinDesktop ? "pl-7" : "pl-2.5")}
				data-rail-header=""
				{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
			>
				<span className="min-w-0 truncate text-[13.5px] font-semibold tracking-[-0.015em] text-ink" data-sidebar-heading="">
					{heading}
				</span>
				{onCollapse && (
					<button
						type="button"
						className="ml-auto flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost"
						aria-label="Hide sidebar"
						aria-pressed={true}
						onClick={onCollapse}
						{...tip("Hide sidebar", "sidebar.left")}
						data-toggle-rail=""
					>
						<SidebarGlyph open />
					</button>
				)}
			</div>

			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pt-0.5 pb-3">
				<section aria-label="Nodes" data-desktop-nodes-section="" className="overflow-hidden ws-card">
					<div className="flex h-8 items-center justify-between gap-2 border-b border-[var(--ws-line,var(--color-line))] px-2.5">
						<h3 className="text-[11.5px] font-medium text-subtle">Nodes</h3>
						{nodes.length > 0 && <span className="text-[11px] font-normal text-subtle tnum">{nodes.length}</span>}
					</div>
					{nodes.length === 0 ? (
						<p className="px-2.5 py-2 text-[11.5px] text-subtle" data-desktop-nodes-empty="">
							No nodes connected.
						</p>
					) : (
						<ul className="space-y-0.5 p-1.5">
							{nodes.map((node) => {
								const active = node.id === activeNodeId;
								const cleanName = sanitize(node.name.trim()) || node.id;
								const statusHint = !node.online ? "Offline" : !node.rtcCapable ? "No RTC" : undefined;
								const tooltip = !node.online
									? `${cleanName} · Offline`
									: node.rtcCapable
										? `${cleanName} · Online (WebRTC ready)`
										: `${cleanName} · Online (WebRTC disabled)`;
								return (
									<li key={node.id}>
										<button
											type="button"
											aria-current={active ? "page" : undefined}
											data-active={active ? "true" : undefined}
											data-desktop-node-row={node.id}
											data-node-online={node.online ? "true" : "false"}
											data-node-rtc={node.rtcCapable ? "true" : "false"}
											onClick={() => onSelectNode?.(node.id)}
											{...tip(tooltip)}
											className={cx(
												"group flex h-[30px] w-full items-center gap-2 rounded-[7px] px-2 text-left ws-nav-row",
												!node.online && "opacity-65",
											)}
										>
											<span
												className={cx("size-[6px] shrink-0 rounded-full", node.online ? "bg-green-glyph" : "bg-subtle/40")}
												data-node-status-dot={node.online ? "online" : "offline"}
												aria-hidden="true"
											/>
											<span
												className={cx(
													"min-w-0 flex-1 truncate text-[12.5px]",
													active ? "font-medium text-ink" : "font-normal text-muted group-hover:text-ink",
												)}
											>
												{cleanName}
											</span>
											{statusHint && <span className="shrink-0 text-[11px] text-subtle">{statusHint}</span>}
										</button>
									</li>
								);
							})}
						</ul>
					)}
				</section>

				<section aria-label="Displays" data-desktop-displays-section="" className="overflow-hidden ws-card">
					<div className="flex h-8 items-center justify-between gap-2 border-b border-[var(--ws-line,var(--color-line))] px-2.5">
						<h3 className="text-[11.5px] font-medium text-subtle">Displays</h3>
						<span
							className={cx("inline-flex shrink-0 items-center gap-1.5 text-[11px]", interactive ? "font-medium text-ink" : "text-subtle")}
							data-desktop-lease-indicator={leaseMode}
							{...tip(leaseTip)}
						>
							<span
								className={cx("size-[6px] shrink-0 rounded-full", interactive ? "bg-yellow-glyph" : "bg-subtle/40")}
								aria-hidden="true"
							/>
							<span>{leaseLabel}</span>
						</span>
					</div>
					{displays.length === 0 ? (
						<p className="px-2.5 py-2 text-[11.5px] text-subtle" data-desktop-displays-empty="">
							No displays detected.
						</p>
					) : (
						<ul className="space-y-0.5 p-1.5">
							{displays.map((display) => {
								const active = activeDisplayId !== undefined ? display.id === activeDisplayId : Boolean(display.active);
								const cleanLabel = sanitize(display.label.trim()) || display.id;
								const cleanResolution = display.resolution?.trim() ? sanitize(display.resolution.trim()) : undefined;
								return (
									<li key={display.id}>
										<button
											type="button"
											aria-current={active ? "page" : undefined}
											data-active={active ? "true" : undefined}
											data-desktop-display-row={display.id}
											onClick={() => onSelectDisplay?.(display.id)}
											{...tip(cleanResolution ? `${cleanLabel} (${cleanResolution})` : cleanLabel)}
											className="group flex h-[30px] w-full items-center gap-2 rounded-[7px] px-2 text-left ws-nav-row"
										>
											<DisplayGlyph
												className={cx(
													"transition-colors duration-[140ms]",
													active ? "text-ink" : "text-subtle group-hover:text-ink",
												)}
											/>
											<span
												className={cx(
													"min-w-0 flex-1 truncate text-[12.5px]",
													active ? "font-medium text-ink" : "font-normal text-muted group-hover:text-ink",
												)}
											>
												{cleanLabel}
											</span>
											{cleanResolution && <span className="shrink-0 text-[11px] text-subtle tnum">{cleanResolution}</span>}
										</button>
									</li>
								);
							})}
						</ul>
					)}
				</section>

				<section aria-label="Snapshots" data-desktop-snapshots-section="" className="overflow-hidden ws-card">
					<div className="flex h-8 items-center justify-between gap-2 border-b border-[var(--ws-line,var(--color-line))] px-2.5">
						<h3 className="text-[11.5px] font-medium text-subtle">Snapshots</h3>
						{snapshots.length > 0 && <span className="text-[11px] font-normal text-subtle tnum">{snapshots.length}</span>}
					</div>
					{snapshots.length === 0 ? (
						<p className="px-2.5 py-2 text-[11.5px] text-subtle" data-desktop-snapshots-empty="">
							No snapshots yet. Use Attach Frame or Crop Region.
						</p>
					) : (
						<ul className="space-y-0.5 p-1.5">
							{snapshots.map((snapshot) => {
								const cleanLabel = sanitize(snapshot.label.trim()) || snapshot.id;
								const age = formatSnapshotAge(snapshot.timestamp, clockNow);
								return (
									<li key={snapshot.id} className="group relative" data-desktop-snapshot-item={snapshot.id}>
										<button
											type="button"
											data-desktop-snapshot-row={snapshot.id}
											onClick={() => onSelectSnapshot?.(snapshot)}
											{...tip(`Attach ${cleanLabel} to Agent`)}
											className={cx(
												"flex h-[30px] w-full items-center gap-2 rounded-[7px] px-2 text-left ws-nav-row",
												onRemoveSnapshot && "group-focus-within:pr-7 group-hover:pr-7",
											)}
										>
											<FrameGlyph className="text-subtle transition-colors duration-[140ms] group-hover:text-ink" />
											<span className="min-w-0 flex-1 truncate text-[12.5px] text-muted group-hover:text-ink">{cleanLabel}</span>
											{age && (
												<span
													className={cx(
														"shrink-0 text-[11px] text-subtle tnum",
														onRemoveSnapshot && "group-focus-within:hidden group-hover:hidden",
													)}
													data-snapshot-age=""
												>
													{age}
												</span>
											)}
										</button>
										{onRemoveSnapshot && (
											<button
												type="button"
												aria-label={`Remove snapshot ${cleanLabel}`}
												data-desktop-snapshot-remove={snapshot.id}
												onClick={(event) => {
													event.stopPropagation();
													onRemoveSnapshot(snapshot.id);
												}}
												{...tip("Remove snapshot")}
												className="absolute top-1/2 right-1.5 flex size-[22px] -translate-y-1/2 items-center justify-center rounded-[5px] opacity-0 transition-opacity duration-[120ms] ws-ghost group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
											>
												<CloseGlyph />
											</button>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</section>
			</div>
		</div>
	);
}
