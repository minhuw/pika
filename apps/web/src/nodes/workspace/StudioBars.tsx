/**
 * Fused 40 px top-strip studio controls and collapsible bottom terminal drawer for Workspace v2 Phase 2
 * (`docs/specs/DESIGN.workspace.v2.md` §2.3, §3–§4).
 *
 * Strict Anti-Slop discipline:
 * - Zero emojis or raw Unicode chrome glyphs — single 1.5 px stroke vector icon grammar throughout.
 * - 95% neutral tonal palette; accent/ink fill reserved for primary handback or active state.
 */

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { cx } from "../../components/ui";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import { paneLabel } from "../client";
import { sanitize, type TerminalInfo } from "../contract";
import { isDirty, type EditorSnapshot } from "../editor";
import { diffKind } from "../FilePanel";
import { baseName } from "../files";
import { tip } from "../chrome/Tooltips";
import type { TerminalSlots } from "../panes/slot-contract";
import type { RtcTransportKind } from "../rtc";
import type { WorkspaceTab } from "./model";

function StudioSvg({ size = 13.5, className, children }: { size?: number; className?: string; children: ReactNode }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={cx("shrink-0", className)}
		>
			{children}
		</svg>
	);
}

function FileGlyph() {
	return (
		<StudioSvg size={12.5} className="text-subtle">
			<path d="M14 2.5H6.5A1.5 1.5 0 0 0 5 4v16a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 20V7.5L14 2.5Z" />
			<path d="M14 2.5V7.5h5" />
		</StudioSvg>
	);
}

function DiffGlyph() {
	return (
		<StudioSvg size={12.5} className="text-subtle">
			<circle cx="6" cy="6" r="2" />
			<circle cx="18" cy="8" r="2" />
			<circle cx="6" cy="18" r="2" />
			<path d="M6 8v8M18 10a6 6 0 0 1-6 6H8" />
		</StudioSvg>
	);
}

function CloseGlyph({ size = 11 }: { size?: number }) {
	return (
		<StudioSvg size={size}>
			<path d="M18 6 6 18M6 6l12 12" />
		</StudioSvg>
	);
}

function ReloadGlyph() {
	return (
		<StudioSvg size={13}>
			<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
			<path d="M21 3v5h-5" />
		</StudioSvg>
	);
}

function PinCrosshairGlyph() {
	return (
		<StudioSvg size={13}>
			<circle cx="12" cy="12" r="5" />
			<path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
		</StudioSvg>
	);
}

function DisplayGlyph() {
	return (
		<StudioSvg size={13.5} className="text-muted">
			<rect x="3" y="4" width="18" height="12" rx="2" />
			<path d="M8 20h8M12 16v4" />
		</StudioSvg>
	);
}

function ClipboardGlyph() {
	return (
		<StudioSvg size={13}>
			<rect x="8" y="2.5" width="8" height="3.5" rx="1" />
			<path d="M16 4.25h2A1.75 1.75 0 0 1 19.75 6v13.5A1.75 1.75 0 0 1 18 21.25H6A1.75 1.75 0 0 1 4.25 19.5V6A1.75 1.75 0 0 1 6 4.25h2" />
		</StudioSvg>
	);
}

function SnapshotCropGlyph() {
	return (
		<StudioSvg size={13}>
			<path d="M6 2.5v13a2 2 0 0 0 2 2h13.5" />
			<path d="M2.5 6h13a2 2 0 0 1 2 2v13.5" />
		</StudioSvg>
	);
}

function TerminalPromptGlyph() {
	return (
		<StudioSvg size={13} className="text-subtle">
			<path d="m5 8 4 4-4 4" />
			<path d="M11.5 16h7.5" />
		</StudioSvg>
	);
}

function PlusGlyph() {
	return (
		<StudioSvg size={12.5}>
			<path d="M12 5v14M5 12h14" />
		</StudioSvg>
	);
}

// =========================================================================
// Code Mode: Fused Top Strip File / Diff Tabs + Bottom Xterm Drawer
// =========================================================================

export interface CodeTopTabsProps {
	tabs: readonly WorkspaceTab[];
	activeTabId?: string;
	editorSnapshot: EditorSnapshot;
	onActivate: (tabId: string) => void;
	onClose: (tabId: string) => void;
	fallback?: ReactNode;
}

export function CodeTopTabs({ tabs, activeTabId, editorSnapshot, onActivate, onClose, fallback }: CodeTopTabsProps) {
	const codeTabs = tabs.filter((tab) => tab.kind === "file" || tab.kind === "diff");
	if (codeTabs.length === 0) {
		return <div className="flex min-w-0 flex-1 items-center gap-1.5">{fallback}</div>;
	}

	return (
		<div
			role="tablist"
			aria-label="Open files"
			data-code-top-tabs=""
			className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
		>
			{codeTabs.map((tab) => {
				if (tab.kind !== "file" && tab.kind !== "diff") return null;
				const active = tab.id === activeTabId;
				const name = sanitize(baseName(tab.path));
				const detail = tab.kind === "diff" ? diffKind(tab) : undefined;
				const editorTab = tab.kind === "file" ? editorSnapshot.tabs.find((item) => item.key === tab.id) : undefined;
				const dirty = editorTab ? isDirty(editorTab) : false;

				return (
					<div
						key={tab.id}
						data-tab-id={tab.id}
						data-tab-kind={tab.kind}
						data-active={active ? "true" : undefined}
						data-dirty={dirty ? "" : undefined}
						onAuxClick={(event) => {
							if (event.button === 1) onClose(tab.id);
						}}
						className={cx(
							"group relative flex h-7 max-w-[210px] shrink-0 items-center rounded-[6px] pr-1 pl-2 text-[12px] transition-colors",
							active
								? "bg-[var(--ws-active,var(--color-hover))] font-medium text-ink"
								: "text-muted hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink",
						)}
					>
						<button
							type="button"
							role="tab"
							aria-selected={active}
							onClick={() => onActivate(tab.id)}
							{...tip(sanitize(tab.path))}
							className="flex h-full min-w-0 items-center gap-1.5 pr-1 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent"
						>
							{tab.kind === "diff" ? <DiffGlyph /> : <FileGlyph />}
							<span className={cx("min-w-0 truncate", tab.kind === "file" && tab.preview && "italic")}>{name}</span>
							{detail && <span className="shrink-0 text-[11px] font-normal text-subtle">{detail}</span>}
							{dirty && <span className="size-1.5 shrink-0 rounded-full bg-ink/70" aria-label="Unsaved changes" />}
						</button>
						<button
							type="button"
							aria-label={`Close ${name}`}
							data-tab-close={tab.id}
							onClick={(event) => {
								event.stopPropagation();
								onClose(tab.id);
							}}
							className={cx(
								"inline-flex size-5 shrink-0 items-center justify-center rounded-[4px] text-subtle hover:bg-hover hover:text-ink",
								!active && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100",
							)}
						>
							<CloseGlyph size={10.5} />
						</button>
					</div>
				);
			})}
		</div>
	);
}

export interface CodeTerminalDrawerProps {
	open: boolean;
	terminal?: TerminalInfo;
	slots?: TerminalSlots;
	conflictsWithMainPane?: boolean;
	onNewTerminal: () => void;
	onClose: () => void;
	onLayout: () => void;
}

export function CodeTerminalDrawer({
	open,
	terminal,
	slots,
	conflictsWithMainPane = false,
	onNewTerminal,
	onClose,
	onLayout,
}: CodeTerminalDrawerProps) {
	const terminalId = terminal?.terminalId;
	const attachable = open && Boolean(terminalId) && Boolean(slots) && !conflictsWithMainPane;

	const slotRef = useCallback(
		(element: HTMLDivElement | null) => {
			if (!attachable || !terminalId || !slots || !element) return;
			slots.attach(terminalId, element);
			onLayout();
			return () => {
				slots.attach(terminalId, null);
				onLayout();
			};
		},
		[attachable, onLayout, slots, terminalId],
	);

	useEffect(() => {
		onLayout();
	}, [open, terminalId, onLayout]);

	if (!open) return null;

	return (
		<section
			aria-label="Terminal drawer"
			data-code-terminal-drawer=""
			className="flex h-[180px] shrink-0 flex-col border-t border-line bg-[var(--ws-inset,var(--color-page))]"
		>
			<div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-line px-2.5 text-[11.5px] text-muted">
				<div className="flex min-w-0 items-center gap-1.5">
					<TerminalPromptGlyph />
					<span className="truncate font-medium text-ink">{terminal ? sanitize(paneLabel(terminal)) : "Terminal"}</span>
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					<button
						type="button"
						onClick={onNewTerminal}
						aria-label="New terminal"
						data-code-terminal-new=""
						{...tip("New terminal")}
						className="inline-flex size-6 items-center justify-center rounded-[5px] ws-ghost"
					>
						<PlusGlyph />
					</button>
					<button
						type="button"
						onClick={onClose}
						aria-label="Close terminal drawer"
						data-code-terminal-close=""
						{...tip("Hide terminal drawer")}
						className="inline-flex size-6 items-center justify-center rounded-[5px] ws-ghost"
					>
						<CloseGlyph size={11.5} />
					</button>
				</div>
			</div>

			{attachable ? (
				<div ref={slotRef} className="relative min-h-0 flex-1" data-code-terminal-slot={terminalId} />
			) : conflictsWithMainPane ? (
				<div className="flex min-h-0 flex-1 items-center justify-center px-4 text-[12px] text-subtle">
					Active terminal is already visible in the main pane.
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-[12px] text-subtle" data-code-terminal-empty="">
					<span>No terminal running in this worktree.</span>
					<button
						type="button"
						onClick={onNewTerminal}
						data-code-terminal-start=""
						className="inline-flex h-7 items-center gap-1.5 rounded-[6px] border border-line bg-[var(--ws-subtle,var(--color-soft))] px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-hover"
					>
						<PlusGlyph />
						<span>New terminal</span>
					</button>
				</div>
			)}
		</section>
	);
}

// =========================================================================
// Browser Mode: Fused 40 px Top Strip Controls
// =========================================================================

export function BrowserTopLeft({
	url,
	interactive,
	onNavigate,
}: {
	url: string;
	interactive: boolean;
	onNavigate: (action: "goto" | "reload", nextUrl?: string) => void;
}) {
	const [draft, setDraft] = useState(url);

	useEffect(() => {
		setDraft(url);
	}, [url]);

	const handleSubmit = (event: FormEvent) => {
		event.preventDefault();
		const target = draft.trim();
		if (interactive && target) onNavigate("goto", target);
	};

	return (
		<form onSubmit={handleSubmit} className="flex min-w-0 flex-1 items-center gap-1">
			<button
				type="button"
				disabled={!interactive}
				onClick={() => onNavigate("reload")}
				aria-label="Reload page"
				data-browser-reload=""
				{...tip(interactive ? "Reload page" : "Take Control to reload")}
				className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost disabled:opacity-45"
			>
				<ReloadGlyph />
			</button>
			<input
				type="url"
				value={draft}
				readOnly={!interactive}
				onChange={(event) => setDraft(event.target.value)}
				placeholder="about:blank"
				aria-label="Browser URL"
				data-browser-url=""
				className="h-7 min-w-0 flex-1 rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-2.5 font-mono text-[12px] text-ink outline-none placeholder:text-subtle focus:ring-1 focus:ring-accent"
			/>
		</form>
	);
}

export function BrowserTopActions({
	interactive,
	busy,
	disabled,
	pinMode,
	onTakeControl,
	onHandBackAndContinue,
	onTogglePinMode,
}: {
	interactive: boolean;
	busy: boolean;
	disabled: boolean;
	pinMode: boolean;
	onTakeControl: () => void;
	onHandBackAndContinue: () => void;
	onTogglePinMode: () => void;
}) {
	return (
		<div className="flex shrink-0 items-center gap-1" data-browser-studio-actions="">
			<button
				type="button"
				disabled={disabled || busy}
				onClick={interactive ? onHandBackAndContinue : onTakeControl}
				data-browser-lease-toggle=""
				{...(interactive ? { "data-browser-hand-back": "" } : { "data-browser-take-control": "" })}
				className={cx(
					"inline-flex h-7 shrink-0 items-center rounded-[6px] px-2.5 text-[12px] font-medium transition-colors outline-none focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45",
					interactive
						? "bg-ink text-page hover:opacity-85"
						: "bg-[var(--ws-subtle,var(--color-soft))] text-ink hover:bg-hover",
				)}
			>
				{interactive ? "Hand Back & Continue" : "Take Control"}
			</button>
			<button
				type="button"
				disabled={disabled}
				aria-pressed={pinMode}
				data-active={pinMode ? "true" : undefined}
				data-browser-pin-toggle=""
				onClick={onTogglePinMode}
				{...tip(pinMode ? "Cancel element pin (Esc)" : "Pin element on page")}
				className={cx(
					"inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[12px] font-medium ws-ghost disabled:opacity-45",
					pinMode && "bg-[var(--ws-active,var(--color-hover))] text-ink",
				)}
			>
				<PinCrosshairGlyph />
				<span>Pin</span>
			</button>
		</div>
	);
}

// =========================================================================
// Desktop Mode: Fused 40 px Top Strip Controls
// =========================================================================

export function DesktopTopLeft({
	nodeName,
	displayLabel,
	transport,
}: {
	nodeName: string;
	displayLabel: string;
	transport: RtcTransportKind;
}) {
	const transportLabel = transport === "p2p" ? "P2P" : transport === "relay" ? "TURN" : "Connecting";
	const dotClass = transport === "p2p" ? "bg-green-glyph" : transport === "relay" ? "bg-yellow-glyph" : "bg-subtle/40";

	return (
		<div className="flex min-w-0 flex-1 items-center gap-2">
			<DisplayGlyph />
			<span className="min-w-0 truncate text-[13px] font-medium text-ink" data-desktop-header-label="">
				{sanitize(nodeName)} · {sanitize(displayLabel)}
			</span>
			<span
				data-desktop-transport={transport}
				data-rtc-transport={transport}
				className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] text-subtle"
			>
				<span className={cx("size-[6px] rounded-full", dotClass)} aria-hidden="true" />
				<span>{transportLabel}</span>
			</span>
		</div>
	);
}

export function DesktopTopActions({
	interactive,
	canControl,
	connected,
	busy,
	snapshotMode,
	onTakeControl,
	onHandBackAndContinue,
	onSendClipboard,
	onToggleSnapshotMode,
}: {
	interactive: boolean;
	canControl: boolean;
	connected: boolean;
	busy: boolean;
	snapshotMode: boolean;
	onTakeControl: () => void;
	onHandBackAndContinue: () => void;
	onSendClipboard: (text: string) => Promise<void>;
	onToggleSnapshotMode: () => void;
}) {
	const [clipboardOpen, setClipboardOpen] = useState(false);
	const [clipboardDraft, setClipboardDraft] = useState("");
	const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
	const clipboardTriggerRef = useRef<HTMLButtonElement>(null);

	const handleClipboardSubmit = async (event: FormEvent) => {
		event.preventDefault();
		if (!clipboardDraft || !interactive || busy) return;
		setClipboardNotice(null);
		try {
			await onSendClipboard(clipboardDraft);
			setClipboardDraft("");
			setClipboardNotice("Sent");
			setTimeout(() => setClipboardOpen(false), 350);
		} catch {
			setClipboardNotice("Failed");
		}
	};

	const leaseDisabled = interactive ? busy : !canControl || !connected || busy;

	return (
		<div className="flex shrink-0 items-center gap-1" data-desktop-studio-actions="">
			<button
				type="button"
				disabled={leaseDisabled}
				onClick={interactive ? onHandBackAndContinue : onTakeControl}
				data-desktop-lease-toggle=""
				{...(interactive ? { "data-desktop-hand-back": "" } : { "data-desktop-take-control": "" })}
				className={cx(
					"inline-flex h-7 shrink-0 items-center rounded-[6px] px-2.5 text-[12px] font-medium transition-colors outline-none focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45",
					interactive
						? "bg-ink text-page hover:opacity-85"
						: "bg-[var(--ws-subtle,var(--color-soft))] text-ink hover:bg-hover",
				)}
			>
				{interactive ? "Hand Back & Continue" : "Take Control"}
			</button>

			<button
				ref={clipboardTriggerRef}
				type="button"
				disabled={!interactive || busy}
				aria-haspopup="dialog"
				aria-expanded={clipboardOpen}
				onClick={() => setClipboardOpen((open) => !open)}
				data-desktop-clipboard-trigger=""
				{...tip(interactive ? "Send clipboard text" : "Take Control to send clipboard")}
				className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[12px] font-medium ws-ghost disabled:opacity-45"
			>
				<ClipboardGlyph />
				<span>Clipboard</span>
			</button>

			<Popover open={clipboardOpen} onOpenChange={setClipboardOpen}>
				<PopoverContent
					anchor={clipboardTriggerRef.current}
					side="bottom"
					align="end"
					sideOffset={6}
					className="w-[280px] p-2.5"
					data-desktop-clipboard-popover=""
				>
					<form onSubmit={(event) => void handleClipboardSubmit(event)} className="space-y-2">
						<div className="text-[11.5px] font-medium text-ink">Send to remote clipboard</div>
						<input
							type="text"
							value={clipboardDraft}
							onChange={(event) => {
								setClipboardDraft(event.target.value);
								if (clipboardNotice) setClipboardNotice(null);
							}}
							placeholder="Paste text to send explicitly…"
							aria-label="Send clipboard text"
							data-desktop-clipboard-input=""
							className="h-7 w-full rounded-[6px] border border-line bg-page px-2 text-[12px] text-ink outline-none focus:border-accent"
						/>
						<div className="flex items-center justify-between gap-2">
							<span className="text-[11px] text-subtle">{clipboardNotice ?? "Explicit paste only"}</span>
							<button
								type="submit"
								disabled={busy || !clipboardDraft}
								data-desktop-send-clipboard=""
								className="inline-flex h-6 items-center rounded-[5px] bg-ink px-2.5 text-[11.5px] font-medium text-page transition-opacity hover:opacity-85 disabled:opacity-40"
							>
								Send
							</button>
						</div>
					</form>
				</PopoverContent>
			</Popover>

			<button
				type="button"
				aria-pressed={snapshotMode}
				data-active={snapshotMode ? "true" : undefined}
				data-desktop-snapshot-toggle=""
				onClick={onToggleSnapshotMode}
				{...tip(snapshotMode ? "Cancel snapshot (Esc)" : "Attach frame or drag crop region")}
				className={cx(
					"inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[12px] font-medium ws-ghost",
					snapshotMode && "bg-[var(--ws-active,var(--color-hover))] text-ink",
				)}
			>
				<SnapshotCropGlyph />
				<span>Snapshot</span>
			</button>
		</div>
	);
}
