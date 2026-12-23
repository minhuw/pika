/**
 * Embedded Pika Archive domain inside the unified Workspace v2 shell
 * (`docs/specs/DESIGN.workspace.v2.md` §1.1, §2.1–§2.2).
 *
 * Keeps the user inside the inset desktop canvas while browsing historical & analytics views:
 * Sessions, Herder runs, Memory, Statistics (including owner-only Visitors), Extensions, Arena,
 * and Search. Live fleet telemetry lives in the dedicated `Fleet` domain (`FleetView.tsx`),
 * and configuration surfaces (Appearance, Nodes, Publishing, Models) live in Settings.
 */

import { lazy, Suspense, useState } from "react";
import { Icon, type IconName } from "../../components/icons";
import { ScrollRootContext } from "../../components/Layout";
import { cx, Skeleton, SkeletonLines } from "../../components/ui";
import { ExtensionsPage } from "../../pages/Extensions";
import { HerderRunsPage } from "../../pages/HerderRuns";
import { MemoryPage } from "../../pages/Memory";
import { SearchPage } from "../../pages/Search";
import { SessionListPage } from "../../pages/SessionList";
import { tip } from "./Tooltips";

const ArenaPage = lazy(() => import("../../pages/Arena").then((module) => ({ default: module.ArenaPage })));
const StatisticsPage = lazy(() => import("../../pages/Statistics").then((module) => ({ default: module.StatisticsPage })));

export type PikaArchiveSection =
	| "sessions"
	| "herder"
	| "memory"
	| "statistics"
	| "extensions"
	| "arena"
	| "search";

export interface PikaArchiveSectionMeta {
	id: PikaArchiveSection;
	label: string;
	icon: IconName;
	group: "archive";
}

export const PIKA_ARCHIVE_SECTIONS: readonly PikaArchiveSectionMeta[] = [
	{ id: "sessions", label: "Sessions", icon: "sessions", group: "archive" },
	{ id: "herder", label: "Herder runs", icon: "herder", group: "archive" },
	{ id: "memory", label: "Memory", icon: "memory", group: "archive" },
	{ id: "statistics", label: "Statistics", icon: "statistics", group: "archive" },
	{ id: "extensions", label: "Extensions", icon: "tool", group: "archive" },
	{ id: "arena", label: "Arena", icon: "arena", group: "archive" },
	{ id: "search", label: "Search", icon: "search", group: "archive" },
] as const;

const SECTION_SET: ReadonlySet<string> = new Set<PikaArchiveSection>(PIKA_ARCHIVE_SECTIONS.map((s) => s.id));
const SECTION_LABEL_MAP: Readonly<Record<PikaArchiveSection, string>> = Object.fromEntries(
	PIKA_ARCHIVE_SECTIONS.map((s) => [s.id, s.label]),
) as Record<PikaArchiveSection, string>;

export function isPikaArchiveSection(value: unknown): value is PikaArchiveSection {
	return typeof value === "string" && SECTION_SET.has(value);
}

export function getPikaArchiveSectionLabel(section: PikaArchiveSection): string {
	return SECTION_LABEL_MAP[section];
}

function SidebarCollapseGlyph() {
	return (
		<svg
			width={14}
			height={14}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0"
			aria-hidden="true"
		>
			<rect x="3" y="4" width="18" height="16" rx="2.5" />
			<path d="M9 4v16" />
		</svg>
	);
}

export interface PikaArchiveSidebarProps {
	section: PikaArchiveSection;
	onSelectSection: (section: PikaArchiveSection) => void;
	/** Enables macOS `hiddenInset` drag region and left traffic-light clearance in the 40 px top header. */
	darwinDesktop?: boolean;
	/** Optional sidebar collapse button callback in the top row. */
	onCollapse?: () => void;
	className?: string;
}

export function PikaArchiveSidebar({
	section,
	onSelectSection,
	darwinDesktop = false,
	onCollapse,
	className,
}: PikaArchiveSidebarProps) {
	const renderRow = (item: PikaArchiveSectionMeta) => {
		const active = section === item.id;
		return (
			<button
				key={item.id}
				type="button"
				aria-current={active ? "page" : undefined}
				data-pika-section={item.id}
				data-active={active ? "true" : undefined}
				onClick={() => onSelectSection(item.id)}
				className={cx(
					"flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] outline-none ws-nav-row focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
					active && "font-medium text-ink",
				)}
			>
				<Icon name={item.icon} size={14} className={cx("shrink-0", active ? "text-ink" : "opacity-65")} />
				<span className="min-w-0 flex-1 truncate">{item.label}</span>
			</button>
		);
	};

	return (
		<div className={cx("flex min-h-0 flex-1 flex-col select-none", className)} data-pika-archive-sidebar="">
			<div
				className={cx("flex h-10 shrink-0 items-center justify-between gap-1 pr-2", darwinDesktop ? "pl-7" : "pl-2.5")}
				data-rail-header=""
				{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
			>
				<span className="truncate text-[14px] font-semibold tracking-[-0.015em] text-ink">Pika Archive</span>
				{onCollapse && (
					<button
						type="button"
						aria-label="Hide sidebar"
						onClick={onCollapse}
						{...tip("Hide sidebar", "sidebar.left")}
						className="flex size-7 shrink-0 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
					>
						<SidebarCollapseGlyph />
					</button>
				)}
			</div>

			<nav className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pt-0.5 pb-3" aria-label="Pika Archive sections">
				<div className="space-y-0.5 py-1 ws-card">{PIKA_ARCHIVE_SECTIONS.map(renderRow)}</div>
			</nav>
		</div>
	);
}

function ArchiveSectionLoading() {
	return (
		<div className="mx-auto w-full max-w-[1120px] px-6 pt-8" role="status" aria-busy="true" aria-label="Loading section">
			<Skeleton className="h-6 w-40" />
			<div className="mt-6">
				<SkeletonLines lines={4} />
			</div>
		</div>
	);
}

export interface PikaArchiveCanvasProps {
	section: PikaArchiveSection;
	className?: string;
}

export function PikaArchiveCanvas({ section, className }: PikaArchiveCanvasProps) {
	const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);

	return (
		<div
			ref={setScrollRoot}
			className={cx("relative min-h-0 min-w-0 flex-1 overflow-y-auto bg-page text-ink", className)}
			data-scroll-root=""
			data-pika-archive-canvas={section}
		>
			<ScrollRootContext.Provider value={scrollRoot}>
				{section === "sessions" ? (
					<SessionListPage />
				) : section === "herder" ? (
					<HerderRunsPage />
				) : section === "memory" ? (
					<MemoryPage />
				) : section === "statistics" ? (
					<Suspense fallback={<ArchiveSectionLoading />}>
						<StatisticsPage />
					</Suspense>
				) : section === "extensions" ? (
					<ExtensionsPage />
				) : section === "arena" ? (
					<Suspense fallback={<ArchiveSectionLoading />}>
						<ArenaPage />
					</Suspense>
				) : (
					<SearchPage />
				)}
			</ScrollRootContext.Provider>
		</div>
	);
}
