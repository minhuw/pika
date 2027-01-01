/**
 * Embedded Pika Archive domain inside the unified Workspace v2 shell
 * (`docs/specs/DESIGN_SYSTEM.md`, "Sidebar").
 *
 * Keeps the user inside the inset desktop canvas while browsing historical & analytics views:
 * Sessions, Herder runs, Memory, Statistics (including owner-only Visitors), Extensions, Arena,
 * and Search. Live fleet telemetry lives in the dedicated `Fleet` domain (`FleetView.tsx`),
 * and configuration surfaces (Appearance, Nodes, Publishing, Models) live in Settings.
 */

import { Suspense, useState } from "react";
import { Icon, type IconName, uiIcon } from "../../components/icons";
import { ScrollRootContext } from "../../components/Layout";
import { cn, Pressable, Skeleton, SkeletonLines } from "../../components/ui";
import { latePart } from "../../lib/onDemand";
import { ExtensionsPage } from "../../pages/Extensions";
import { HerderRunsPage } from "../../pages/HerderRuns";
import { MemoryPage } from "../../pages/Memory";
import { SearchPage } from "../../pages/Search";
import { SessionListPage } from "../../pages/SessionList";

const ArenaPage = latePart(() => import("../../pages/Arena").then((module) => module.ArenaPage), { name: "Arena" });
const StatisticsPage = latePart(() => import("../../pages/Statistics").then((module) => module.StatisticsPage), { name: "Statistics" });

export type PikaArchiveSection = "sessions" | "herder" | "memory" | "statistics" | "extensions" | "arena" | "search";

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

export interface PikaArchiveSidebarProps {
	section: PikaArchiveSection;
	onSelectSection: (section: PikaArchiveSection) => void;
	className?: string;
}

export function PikaArchiveSidebar({ section, onSelectSection, className }: PikaArchiveSidebarProps) {
	const renderRow = (item: PikaArchiveSectionMeta) => {
		const active = section === item.id;
		return (
			<Pressable
				key={item.id}
				variant="row"
				type="button"
				aria-current={active ? "page" : undefined}
				data-pika-section={item.id}
				data-active={active ? "true" : undefined}
				onClick={() => onSelectSection(item.id)}
				className={cn(
					"flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-ui text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink",
					active && "bg-nav-active font-medium text-ink",
				)}
			>
				<Icon name={item.icon} {...uiIcon(16)} className={cn("shrink-0", active ? "text-ink" : "text-subtle")} />
				<span className="min-w-0 flex-1 truncate">{item.label}</span>
			</Pressable>
		);
	};

	return (
		<div className={cn("flex min-h-0 flex-1 flex-col select-none", className)} data-pika-archive-sidebar="">
			<nav className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-3" aria-label="Pika Archive sections">
				<div className="space-y-0.5 ws-card">{PIKA_ARCHIVE_SECTIONS.map(renderRow)}</div>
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
			className={cn("relative min-h-0 min-w-0 flex-1 overflow-y-auto scroll-stable bg-page text-ink", className)}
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
