/**
 * Mode-Native Left Sidebar for `browser-mode` (`docs/specs/DESIGN.workspace.v2.md` §2.2, §4.1).
 *
 * Matches `AgentRail` and `CodeSidebar` craft pixel-for-pixel: aligned 40 px macOS `hiddenInset`
 * top drag header (`pl-7` when `darwinDesktop`), borderless `.ws-nav-row` items on the recessed
 * shell ground, 95% neutral grayscale palette, and crisp 1.5 px stroke vector glyphs.
 */

import { cx } from "../../components/ui";
import { SidebarGlyph } from "../chrome/Chrome";
import { tip } from "../chrome/Tooltips";
import { sanitize } from "../contract";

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
	/** Active page URL in the browser viewport. */
	activeUrl?: string;
	/** Optional page title for `activeUrl`. */
	activeTitle?: string;
	/** Recent visited URLs in this session (URL strings or rich `BrowserPageItem` entries). */
	recentPages?: readonly (string | BrowserPageItem)[];
	/** DOM elements pinned via `VisualPinOverlay` + `browser.inspect`. */
	pinnedElements?: readonly BrowserPinnedElement[];
	/** Live console / runtime errors; Console section renders only when non-empty. */
	consoleErrors?: readonly BrowserConsoleError[];
	/** Navigates the browser viewport to the clicked URL. */
	onNavigate?: (url: string) => void;
	/** Re-attaches a pinned DOM element as a Composer Context Chip. */
	onSelectPin?: (pin: BrowserPinnedElement) => void;
	/** Removes a pinned DOM element from the sidebar list. */
	onRemovePin?: (id: string) => void;
	/** Attaches / sends a console error to the bound Companion Agent. */
	onAskError?: (error: BrowserConsoleError) => void;
	/** Collapses the left sidebar (`[◧]` button in the 40 px sidebar header). */
	onCollapse?: () => void;
	/** Enables macOS `hiddenInset` drag region and left traffic-light clearance in the 40 px top header. */
	darwinDesktop?: boolean;
	/** Optional quiet heading override (defaults to `"Browser"`). */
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
	if (withoutScheme.endsWith("/") && withoutScheme.indexOf("/") === withoutScheme.length - 1) {
		return withoutScheme.slice(0, -1);
	}
	return withoutScheme || trimmed;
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
		const rawUrl = typeof raw === "string" ? raw : raw.url;
		const url = sanitize(rawUrl.trim());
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

function GlobeGlyph({ className }: { className?: string }) {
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
			<circle cx="12" cy="12" r="9" />
			<path d="M3.2 12h17.6" />
			<path d="M12 3a13.5 13.5 0 0 1 3.6 9 13.5 13.5 0 0 1-3.6 9 13.5 13.5 0 0 1-3.6-9A13.5 13.5 0 0 1 12 3Z" />
		</svg>
	);
}

function PinCrosshairGlyph({ className }: { className?: string }) {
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
			<circle cx="12" cy="12" r="5" />
			<path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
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

function SectionHeading({ title, count }: { title: string; count?: number }) {
	return (
		<div className="flex h-8 items-center justify-between gap-2 border-b border-[var(--ws-line,var(--color-line))] px-2.5">
			<h3 className="text-[11.5px] font-medium text-subtle">{title}</h3>
			{typeof count === "number" && count > 0 && <span className="text-[11px] font-normal text-subtle tnum">{count}</span>}
		</div>
	);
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
				<section aria-label="Pages" data-browser-pages-section="" className="overflow-hidden ws-card">
					<SectionHeading title="Pages" count={pages.length > 1 ? pages.length : undefined} />
					{pages.length === 0 ? (
						<p className="px-2.5 py-2 text-[11.5px] text-subtle" data-browser-pages-empty="">
							No pages visited yet.
						</p>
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
											className={cx(
												"group flex w-full items-center gap-2 rounded-[7px] px-2 text-left ws-nav-row",
												hasTitle ? "py-1.5" : "h-[30px]",
											)}
										>
											<GlobeGlyph
												className={cx(
													"transition-colors duration-[140ms]",
													page.active ? "text-ink" : "text-subtle group-hover:text-ink",
												)}
											/>
											<span className="min-w-0 flex-1">
												<span
													className={cx(
														"block truncate text-[12.5px]",
														page.active ? "font-medium text-ink" : "font-normal text-muted group-hover:text-ink",
													)}
												>
													{hasTitle ? page.title : shortUrl}
												</span>
												{hasTitle && <span className="block truncate font-mono text-[11px] text-subtle">{shortUrl}</span>}
											</span>
										</button>
									</li>
								);
							})}
						</ul>
					)}
				</section>

				<section aria-label="Pinned elements" data-browser-pins-section="" className="overflow-hidden ws-card">
					<SectionHeading title="Pinned elements" count={pinnedElements.length} />
					{pinnedElements.length === 0 ? (
						<p className="px-2.5 py-2 text-[11.5px] text-subtle" data-browser-pins-empty="">
							No pinned elements yet. Use Pin Element to inspect the page.
						</p>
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
											className={cx(
												"flex w-full items-center gap-2 rounded-[7px] px-2 text-left ws-nav-row",
												excerpt ? "py-1.5" : "h-[30px]",
												onRemovePin && "pr-7",
											)}
										>
											<PinCrosshairGlyph className="text-subtle transition-colors duration-[140ms] group-hover:text-ink" />
											<span className="min-w-0 flex-1">
												<span className="block truncate font-mono text-[12px] text-ink">{selector}</span>
												{excerpt && <span className="block truncate text-[11px] text-subtle">{excerpt}</span>}
											</span>
										</button>
										{onRemovePin && (
											<button
												type="button"
												aria-label={`Remove pinned element ${selector}`}
												data-browser-pin-remove={pin.id}
												onClick={(event) => {
													event.stopPropagation();
													onRemovePin(pin.id);
												}}
												{...tip("Remove pin")}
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

				{consoleErrors.length > 0 && (
					<section aria-label="Console" data-browser-console-section="" className="overflow-hidden ws-card">
						<SectionHeading title="Console" count={consoleErrors.length} />
						<ul className="space-y-0.5 p-1.5">
							{consoleErrors.map((err, index) => {
								const rowId = err.id ?? String(index);
								const cleanMessage = sanitize(err.message.trim());
								const cleanSource = err.source?.trim() ? sanitize(err.source.trim()) : undefined;
								const sourceLabel =
									cleanSource && typeof err.line === "number" && Number.isFinite(err.line)
										? `${cleanSource}:${err.line}`
										: cleanSource;
								return (
									<li key={rowId}>
										<button
											type="button"
											data-browser-console-row={rowId}
											onClick={() => onAskError?.(err)}
											{...tip(sourceLabel ? `Ask Agent about ${cleanMessage} (${sourceLabel})` : `Ask Agent about ${cleanMessage}`)}
											className="group flex w-full items-start gap-2 rounded-[7px] px-2 py-1.5 text-left ws-nav-row"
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
					</section>
				)}
			</div>
		</div>
	);
}
