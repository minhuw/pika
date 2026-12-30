/** Mode-Native Left Sidebar for `desktop-mode` (`docs/specs/DESIGN_SYSTEM.md`, "Sidebar"). */

import { Image, Monitor } from "lucide-react";
import { useEffect, useState } from "react";
import { uiIcon } from "../../components/icons";
import { cn, Pressable } from "../../components/ui";
import { tip } from "../chrome/Tooltips";
import { sanitize } from "../contract";
import { ModeSidebarSectionCard, SidebarHeader, SidebarRowRemoveButton } from "./sidebarShared";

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
	nodes?: readonly DesktopSidebarNode[];
	activeNodeId?: string;
	onSelectNode?: (nodeId: string) => void;
	displays?: readonly DesktopSidebarDisplay[];
	activeDisplayId?: string;
	onSelectDisplay?: (displayId: string) => void;
	leaseMode?: DesktopLeaseMode;
	leaseHolder?: string;
	snapshots?: readonly DesktopSidebarSnapshot[];
	onSelectSnapshot?: (snapshot: DesktopSidebarSnapshot) => void;
	onRemoveSnapshot?: (id: string) => void;
	heading?: string;
	now?: number;
	className?: string;
}

function formatSnapshotAge(timestamp: number, now: number): string {
	if (!Number.isFinite(timestamp)) return "";
	const sec = Math.max(0, Math.floor((now - timestamp) / 1000));
	if (sec < 60) return "now";
	if (sec < 3600) return `${Math.floor(sec / 60)}m`;
	return sec < 86400 ? `${Math.floor(sec / 3600)}h` : `${Math.floor(sec / 86400)}d`;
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

const ROW_CLS = "group flex h-7 w-full items-center gap-2 rounded-xs px-2 text-left ws-nav-row";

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
	heading = "Displays",
	now,
	className,
}: DesktopModeSidebarProps) {
	const interactive = leaseMode === "interactive";
	const cleanLeaseHolder = leaseHolder?.trim() ? sanitize(leaseHolder.trim()) : undefined;
	const leaseTip = interactive
		? cleanLeaseHolder
			? `Human input lease active (${cleanLeaseHolder})`
			: "Human input lease active"
		: "View-only stream (no input forwarded)";
	const clockNow = useClockNow(now, snapshots.length > 0);

	return (
		<div className={cn("flex min-h-0 flex-1 flex-col select-none", className)} data-desktop-sidebar="">
			<SidebarHeader heading={heading} />

			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pt-0.5 pb-3">
				<ModeSidebarSectionCard title="Nodes" sectionAttr="data-desktop-nodes-section" count={nodes.length}>
					{nodes.length === 0 ? (
						<p className="px-2.5 py-2 text-meta text-subtle" data-desktop-nodes-empty="">
							No nodes connected.
						</p>
					) : (
						<ul className="space-y-0.5 py-1">
							{nodes.map((node) => {
								const active = node.id === activeNodeId;
								const cleanName = sanitize(node.name.trim()) || node.id;
								const statusHint = !node.online ? "Offline" : !node.rtcCapable ? "No RTC" : undefined;
								const tooltip = !node.online
									? `${cleanName} · Offline`
									: `${cleanName} · Online (${node.rtcCapable ? "WebRTC ready" : "WebRTC disabled"})`;
								return (
									<li key={node.id}>
										<Pressable
											type="button"
											aria-current={active ? "page" : undefined}
											data-active={active ? "true" : undefined}
											data-desktop-node-row={node.id}
											data-node-online={node.online ? "true" : "false"}
											data-node-rtc={node.rtcCapable ? "true" : "false"}
											onClick={() => onSelectNode?.(node.id)}
											{...tip(tooltip)}
											className={cn(ROW_CLS, !node.online && "opacity-65")}
											variant="row"
										>
											<span
												className={cn("size-[6px] shrink-0 rounded-full", node.online ? "bg-green-glyph" : "bg-subtle/40")}
												data-node-status-dot={node.online ? "online" : "offline"}
												aria-hidden="true"
											/>
											<span
												className={cn(
													"min-w-0 flex-1 truncate text-ui",
													active ? "font-medium text-ink" : "font-normal text-muted group-hover:text-ink",
												)}
											>
												{cleanName}
											</span>
											{statusHint && <span className="shrink-0 text-meta text-subtle">{statusHint}</span>}
										</Pressable>
									</li>
								);
							})}
						</ul>
					)}
				</ModeSidebarSectionCard>

				<ModeSidebarSectionCard
					title="Displays"
					sectionAttr="data-desktop-displays-section"
					right={
						<span
							className={cn("inline-flex shrink-0 items-center gap-1.5 text-meta", interactive ? "font-medium text-ink" : "text-subtle")}
							data-desktop-lease-indicator={leaseMode}
							{...tip(leaseTip)}
						>
							<span
								className={cn("size-[6px] shrink-0 rounded-full", interactive ? "bg-yellow-glyph" : "bg-subtle/40")}
								aria-hidden="true"
							/>
							<span>{interactive ? "Interactive" : "View-only"}</span>
						</span>
					}
				>
					{displays.length === 0 ? (
						<p className="px-2.5 py-2 text-meta text-subtle" data-desktop-displays-empty="">
							No displays detected.
						</p>
					) : (
						<ul className="space-y-0.5 py-1">
							{displays.map((display) => {
								const active = activeDisplayId !== undefined ? display.id === activeDisplayId : Boolean(display.active);
								const cleanLabel = sanitize(display.label.trim()) || display.id;
								const cleanResolution = display.resolution?.trim() ? sanitize(display.resolution.trim()) : undefined;
								return (
									<li key={display.id}>
										<Pressable
											type="button"
											aria-current={active ? "page" : undefined}
											data-active={active ? "true" : undefined}
											data-desktop-display-row={display.id}
											onClick={() => onSelectDisplay?.(display.id)}
											{...tip(cleanResolution ? `${cleanLabel} (${cleanResolution})` : cleanLabel)}
											className={ROW_CLS}
											variant="row"
										>
											<Monitor
												{...uiIcon(14)}
												className={cn(
													"shrink-0 transition-colors duration-[140ms]",
													active ? "text-ink" : "text-subtle group-hover:text-ink",
												)}
											/>
											<span
												className={cn(
													"min-w-0 flex-1 truncate text-ui",
													active ? "font-medium text-ink" : "font-normal text-muted group-hover:text-ink",
												)}
											>
												{cleanLabel}
											</span>
											{cleanResolution && <span className="shrink-0 text-meta text-subtle tnum">{cleanResolution}</span>}
										</Pressable>
									</li>
								);
							})}
						</ul>
					)}
				</ModeSidebarSectionCard>

				<ModeSidebarSectionCard title="Snapshots" sectionAttr="data-desktop-snapshots-section" count={snapshots.length}>
					{snapshots.length === 0 ? (
						<p className="px-2.5 py-2 text-meta text-subtle" data-desktop-snapshots-empty="">
							No snapshots yet. Use Attach Frame or Crop Region.
						</p>
					) : (
						<ul className="space-y-0.5 py-1">
							{snapshots.map((snapshot) => {
								const cleanLabel = sanitize(snapshot.label.trim()) || snapshot.id;
								const age = formatSnapshotAge(snapshot.timestamp, clockNow);
								return (
									<li key={snapshot.id} className="group relative" data-desktop-snapshot-item={snapshot.id}>
										<Pressable
											type="button"
											data-desktop-snapshot-row={snapshot.id}
											onClick={() => onSelectSnapshot?.(snapshot)}
											{...tip(`Attach ${cleanLabel} to Agent`)}
											className={cn(
												"flex h-7 w-full items-center gap-2 rounded-xs px-2 text-left ws-nav-row",
												onRemoveSnapshot && "group-focus-within:pr-7 group-hover:pr-7",
											)}
											variant="row"
										>
											<Image {...uiIcon(14)} className="shrink-0 text-subtle transition-colors duration-[140ms] group-hover:text-ink" />
											<span className="min-w-0 flex-1 truncate text-ui text-muted group-hover:text-ink">{cleanLabel}</span>
											{age && (
												<span
													className={cn(
														"shrink-0 text-meta text-subtle tnum",
														onRemoveSnapshot && "group-focus-within:hidden group-hover:hidden",
													)}
													data-snapshot-age=""
												>
													{age}
												</span>
											)}
										</Pressable>
										{onRemoveSnapshot && (
											<SidebarRowRemoveButton
												ariaLabel={`Remove snapshot ${cleanLabel}`}
												tipLabel="Remove snapshot"
												dataAttrName="data-desktop-snapshot-remove"
												dataAttrValue={snapshot.id}
												onRemove={() => onRemoveSnapshot(snapshot.id)}
											/>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</ModeSidebarSectionCard>
			</div>
		</div>
	);
}
