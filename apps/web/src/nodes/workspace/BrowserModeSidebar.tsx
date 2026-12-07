/** Mode-Native Left Sidebar for `browser-mode` (`docs/specs/DESIGN.workspace.v2.md` §2.2, §4.1). */

import { Crosshair, Globe } from "lucide-react";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import { tip } from "../chrome/Tooltips";
import { sanitize } from "../contract";
import { ModeSidebarSectionCard, SidebarHeader, SidebarRowRemoveButton } from "./sidebarShared";

export interface BrowserPageItem {
	url: string;
	title?: string;
	active?: boolean;
	visitedAt?: number;
}

export interface BrowserPinnedElement {
	id: string;
	selector: string;
	text?: string;
	tagName?: string;
	ariaLabel?: string;
	box?: { x: number; y: number; width: number; height: number };
}

export interface BrowserConsoleError {
	id?: string;
	message: string;
	source?: string;
	line?: number;
	timestamp?: number;
}

export interface BrowserModeSidebarProps {
	activeUrl?: string;
	activeTitle?: string;
	recentPages?: readonly (string | BrowserPageItem)[];
	pinnedElements?: readonly BrowserPinnedElement[];
	consoleErrors?: readonly BrowserConsoleError[];
	onNavigate?: (url: string) => void;
	onSelectPin?: (pin: BrowserPinnedElement) => void;
	onRemovePin?: (id: string) => void;
	onAskError?: (error: BrowserConsoleError) => void;
	onCollapse?: () => void;
	darwinDesktop?: boolean;
	heading?: string;
	className?: string;
}

interface NormalizedPageEntry {
	url: string;
	title?: string;
	active: boolean;
}

function formatBrowserUrlLabel(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	const withoutScheme = trimmed.replace(/^https?:\/\//i, "");
	return withoutScheme.endsWith("/") && withoutScheme.indexOf("/") === withoutScheme.length - 1
		? withoutScheme.slice(0, -1)
		: withoutScheme || trimmed;
}

function buildPageEntries(
	activeUrl: string | undefined,
	activeTitle: string | undefined,
	recentPages: readonly (string | BrowserPageItem)[] | undefined,
): NormalizedPageEntry[] {
	const cleanActiveUrl = activeUrl?.trim() ? sanitize(activeUrl.trim()) : "";
	const cleanActiveTitle = activeTitle?.trim() ? sanitize(activeTitle.trim()) : undefined;
	const entries = new Map<string, NormalizedPageEntry>();

	for (const raw of recentPages ?? []) {
		const url = sanitize((typeof raw === "string" ? raw : raw.url).trim());
		if (!url) continue;
		const rawTitle = typeof raw === "string" ? undefined : raw.title;
		const title = rawTitle?.trim() ? sanitize(rawTitle.trim()) : undefined;
		const active = cleanActiveUrl ? url === cleanActiveUrl : Boolean(typeof raw !== "string" && raw.active);
		const existing = entries.get(url);
		if (existing) {
			existing.active = existing.active || active;
			if (!existing.title && title) existing.title = title;
		} else {
			entries.set(url, { url, ...(title ? { title } : {}), active });
		}
	}

	if (cleanActiveUrl) {
		const existing = entries.get(cleanActiveUrl);
		if (existing) {
			existing.active = true;
			if (!existing.title && cleanActiveTitle) existing.title = cleanActiveTitle;
		} else {
			return [{ url: cleanActiveUrl, ...(cleanActiveTitle ? { title: cleanActiveTitle } : {}), active: true }, ...entries.values()];
		}
	}
	return [...entries.values()];
}

export function BrowserModeSidebar({
	activeUrl,
	activeTitle,
	recentPages,
	pinnedElements = [],
	consoleErrors = [],
	onNavigate,
	onSelectPin,
	onRemovePin,
	onAskError,
	onCollapse,
	darwinDesktop = false,
	heading = "Browser",
	className,
}: BrowserModeSidebarProps) {
	const pages = buildPageEntries(activeUrl, activeTitle, recentPages);

	return (
		<div className={cx("flex min-h-0 flex-1 flex-col select-none", className)} data-browser-sidebar="">
			<SidebarHeader
				darwinDesktop={darwinDesktop}
				onCollapse={onCollapse}
				left={<span className="min-w-0 truncate text-[13.5px] font-semibold tracking-[-0.015em] text-ink" data-sidebar-heading="">{heading}</span>}
			/>

			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pt-0.5 pb-3">
				<ModeSidebarSectionCard title="Pages" sectionAttr="data-browser-pages-section" count={pages.length > 1 ? pages.length : undefined}>
					{pages.length === 0 ? (
						<p className="px-2.5 py-2 text-[11.5px] text-subtle" data-browser-pages-empty="">No pages visited yet.</p>
					) : (
						<ul className="space-y-0.5 p-1.5">
							{pages.map((page) => {
								const shortUrl = formatBrowserUrlLabel(page.url);
								const hasTitle = Boolean(page.title && page.title !== shortUrl && page.title !== page.url);
								return (
									<li key={page.url}>
										<button
											type="button"
											aria-current={page.active ? "page" : undefined}
											data-active={page.active ? "true" : undefined}
											data-browser-page-row={page.url}
											onClick={() => onNavigate?.(page.url)}
											{...tip(page.title ? `${page.title} · ${page.url}` : page.url)}
											className={cx("group flex w-full items-center gap-2 rounded-[4px] px-2 text-left ws-nav-row", hasTitle ? "py-1.5" : "h-[30px]")}
										>
											<Globe size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className={cx("shrink-0 transition-colors duration-[140ms]", page.active ? "text-ink" : "text-subtle group-hover:text-ink")} />
											<span className="min-w-0 flex-1">
												<span className={cx("block truncate text-[12.5px]", page.active ? "font-medium text-ink" : "font-normal text-muted group-hover:text-ink")}>{hasTitle ? page.title : shortUrl}</span>
												{hasTitle && <span className="block truncate font-mono text-[11px] text-subtle">{shortUrl}</span>}
											</span>
										</button>
									</li>
								);
							})}
						</ul>
					)}
				</ModeSidebarSectionCard>

				<ModeSidebarSectionCard title="Pinned elements" sectionAttr="data-browser-pins-section" count={pinnedElements.length}>
					{pinnedElements.length === 0 ? (
						<p className="px-2.5 py-2 text-[11.5px] text-subtle" data-browser-pins-empty="">No pinned elements yet. Use Pin Element to inspect the page.</p>
					) : (
						<ul className="space-y-0.5 p-1.5">
							{pinnedElements.map((pin) => {
								const selector = sanitize(pin.selector.trim()) || pin.id;
								const excerpt = pin.text?.trim() ? sanitize(pin.text.trim()) : undefined;
								return (
									<li key={pin.id} className="group relative" data-browser-pin-item={pin.id}>
										<button
											type="button"
											data-browser-pin-row={pin.id}
											onClick={() => onSelectPin?.(pin)}
											{...tip(excerpt ? `${selector} · ${excerpt}` : selector)}
											className={cx("flex w-full items-center gap-2 rounded-[4px] px-2 text-left ws-nav-row", excerpt ? "py-1.5" : "h-[30px]", onRemovePin && "pr-7")}
										>
											<Crosshair size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0 text-subtle transition-colors duration-[140ms] group-hover:text-ink" />
											<span className="min-w-0 flex-1">
												<span className="block truncate font-mono text-[12px] text-ink">{selector}</span>
												{excerpt && <span className="block truncate text-[11px] text-subtle">{excerpt}</span>}
											</span>
										</button>
										{onRemovePin && (
											<SidebarRowRemoveButton
												ariaLabel={`Remove pinned element ${selector}`}
												tipLabel="Remove pin"
												dataAttrName="data-browser-pin-remove"
												dataAttrValue={pin.id}
												onRemove={() => onRemovePin(pin.id)}
											/>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</ModeSidebarSectionCard>

				{consoleErrors.length > 0 && (
					<ModeSidebarSectionCard title="Console" sectionAttr="data-browser-console-section" count={consoleErrors.length}>
						<ul className="space-y-0.5 p-1.5">
							{consoleErrors.map((err, index) => {
								const rowId = err.id ?? String(index);
								const cleanMessage = sanitize(err.message.trim());
								const cleanSource = err.source?.trim() ? sanitize(err.source.trim()) : undefined;
								const sourceLabel = cleanSource && typeof err.line === "number" && Number.isFinite(err.line) ? `${cleanSource}:${err.line}` : cleanSource;
								return (
									<li key={rowId}>
										<button
											type="button"
											data-browser-console-row={rowId}
											onClick={() => onAskError?.(err)}
											{...tip(sourceLabel ? `Ask Agent about ${cleanMessage} (${sourceLabel})` : `Ask Agent about ${cleanMessage}`)}
											className="group flex w-full items-start gap-2 rounded-[4px] px-2 py-1.5 text-left ws-nav-row"
										>
											<span className="mt-[6px] size-[6px] shrink-0 rounded-full bg-red-glyph" aria-hidden="true" />
											<span className="min-w-0 flex-1">
												<span className="block truncate text-[12px] text-ink">{cleanMessage}</span>
												{sourceLabel && <span className="block truncate font-mono text-[11px] text-subtle">{sourceLabel}</span>}
											</span>
										</button>
									</li>
								);
							})}
						</ul>
					</ModeSidebarSectionCard>
				)}
			</div>
		</div>
	);
}
