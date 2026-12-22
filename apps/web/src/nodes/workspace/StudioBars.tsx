/** Fused 40px top-strip studio controls and collapsible bottom terminal drawer (`docs/specs/DESIGN.workspace.v2.md` §2.3, §3–§4). */

import { Clipboard, Crop, Crosshair, GitBranch, Lock, Monitor, Pencil, Plus, RotateCw, Terminal, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { FileTypeIcon } from "../../components/FileTypeIcon";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import { Tabs, TabsList, TabsTab } from "../../components/ui-shadcn/tabs";
import { InlineRename } from "../chrome/InlineRename";
import { tip } from "../chrome/Tooltips";
import { paneLabel } from "../client";
import { sanitize, type TerminalInfo } from "../contract";
import { isDirty, type EditorSnapshot } from "../editor";
import { diffKind } from "../FilePanel";
import { baseName } from "../files";
import type { TerminalSlots } from "../panes/slot-contract";
import type { RtcTransportKind } from "../rtc";
import type { WorkspaceTab } from "./model";

const ICON_PROPS = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };
const STUDIO_GHOST_BTN = "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[12px] font-medium ws-ghost disabled:opacity-45";

function StudioLeaseToggleButton(props: {
	prefix: "browser" | "desktop";
	interactive: boolean;
	disabled: boolean;
	onTakeControl: () => void;
	onHandBackAndContinue: () => void;
}) {
	return (
		<button
			type="button"
			disabled={props.disabled}
			onClick={props.interactive ? props.onHandBackAndContinue : props.onTakeControl}
			{...{ [`data-${props.prefix}-lease-toggle`]: "", [props.interactive ? `data-${props.prefix}-hand-back` : `data-${props.prefix}-take-control`]: "" }}
			className={cx(
				"inline-flex h-7 shrink-0 items-center rounded-[6px] px-2.5 text-[12px] font-medium transition-colors outline-none focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45",
				props.interactive ? "bg-ink text-page hover:opacity-85" : "bg-[var(--ws-subtle,var(--color-soft))] text-ink hover:bg-hover",
			)}
		>
			{props.interactive ? "Hand Back & Continue" : "Take Control"}
		</button>
	);
}

export interface CodeTopTabsProps {
	tabs: readonly WorkspaceTab[];
	activeTabId?: string;
	editorSnapshot: EditorSnapshot;
	onActivate: (tabId: string) => void;
	onClose: (tabId: string) => void;
	fallback?: ReactNode;
}

export function CodeTopTabs({ tabs, activeTabId, editorSnapshot, onActivate, onClose, fallback }: CodeTopTabsProps) {
	const codeTabs = tabs.filter((tab) => tab.kind === "file" || tab.kind === "diff" || tab.kind === "lsp-target");
	if (codeTabs.length === 0) return <div className="flex min-w-0 flex-1 items-center gap-1.5">{fallback}</div>;

	return (
		<Tabs
			value={activeTabId ?? null}
			onValueChange={(value) => {
				if (typeof value === "string") onActivate(value);
			}}
			className="flex min-w-0 flex-1"
		>
			<TabsList
				variant="bare"
				aria-label="Open files"
				data-code-top-tabs=""
				className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none]"
			>
				{codeTabs.map((tab) => {
					if (tab.kind !== "file" && tab.kind !== "diff" && tab.kind !== "lsp-target") return null;
					const active = tab.id === activeTabId;
					const name = sanitize(baseName(tab.path));
					const detail = tab.kind === "diff" ? diffKind(tab) : tab.kind === "lsp-target" ? "read-only" : undefined;
					const editorTab = tab.kind === "file" ? editorSnapshot.tabs.find((item) => item.key === tab.id) : undefined;
					const dirty = editorTab ? isDirty(editorTab) : false;

					return (
						<div
							key={tab.id}
							data-tab-id={tab.id}
							data-tab-kind={tab.kind}
							data-active={active ? "true" : undefined}
							data-dirty={dirty ? "" : undefined}
							onAuxClick={(e) => e.button === 1 && onClose(tab.id)}
							className={cx(
								"group relative flex h-7 max-w-[210px] shrink-0 items-center rounded-[6px] pr-1 pl-2 text-[12px] transition-colors",
								active ? "bg-[var(--ws-active,var(--color-hover))] font-medium text-ink" : "text-muted hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink",
							)}
						>
							<TabsTab
								value={tab.id}
								{...tip(sanitize(tab.path))}
								className="flex h-full min-w-0 shrink items-center gap-1.5 pr-1 text-left"
							>
								{tab.kind === "diff" ? (
									<GitBranch size={12.5} {...ICON_PROPS} className="shrink-0 text-subtle" />
								) : tab.kind === "lsp-target" ? (
									<Lock size={12} {...ICON_PROPS} className="shrink-0 text-subtle" />
								) : (
									<FileTypeIcon path={tab.path} size={13} />
								)}
								<span className={cx("min-w-0 truncate", tab.kind === "file" && tab.preview && "italic")}>{name}</span>
								{detail && <span className="shrink-0 text-[11px] font-normal text-subtle">{detail}</span>}
								{dirty && <span className="size-1.5 shrink-0 rounded-full bg-ink/70" aria-label="Unsaved changes" />}
							</TabsTab>
							<button
								type="button"
								aria-label={`Close ${name}`}
								data-tab-close={tab.id}
								onClick={(e) => {
									e.stopPropagation();
									onClose(tab.id);
								}}
								className={cx(
									"inline-flex size-5 shrink-0 items-center justify-center rounded-[4px] text-subtle hover:bg-hover hover:text-ink",
									!active && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100",
								)}
							>
								<X size={10.5} {...ICON_PROPS} className="shrink-0" />
							</button>
						</div>
					);
				})}
			</TabsList>
		</Tabs>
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
	onRename?: (terminalId: string, label: string | null) => void;
}

export function CodeTerminalDrawer({ open, terminal, slots, conflictsWithMainPane = false, onNewTerminal, onClose, onLayout, onRename }: CodeTerminalDrawerProps) {
	const terminalId = terminal?.terminalId;
	const attachable = open && Boolean(terminalId) && Boolean(slots) && !conflictsWithMainPane;
	const [renamingTerminalId, setRenamingTerminalId] = useState<string | null>(null);
	const isRenaming = Boolean(terminalId && renamingTerminalId === terminalId && onRename);

	useEffect(() => {
		if (!open || (renamingTerminalId && renamingTerminalId !== terminalId)) {
			setRenamingTerminalId(null);
		}
	}, [open, renamingTerminalId, terminalId]);

	const handleNewTerminal = () => {
		setRenamingTerminalId(null);
		onNewTerminal();
	};
	const handleClose = () => {
		setRenamingTerminalId(null);
		onClose();
	};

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

	useEffect(() => onLayout(), [open, terminalId, onLayout]);
	if (!open) return null;

	return (
		<section aria-label="Terminal drawer" data-code-terminal-drawer="" className="flex h-[180px] shrink-0 flex-col border-t border-line bg-[var(--ws-inset,var(--color-page))]">
			<div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-line px-2.5 text-[12px] text-muted">
				<div className="flex min-w-0 flex-1 items-center gap-1.5">
					<Terminal size={13} {...ICON_PROPS} className="shrink-0 text-subtle" />
					{isRenaming && terminal && onRename ? (
						<InlineRename
							key={terminal.terminalId}
							initial={terminal.label ?? sanitize(paneLabel(terminal))}
							label={`Rename ${sanitize(paneLabel(terminal))}`}
							className="h-5 max-w-[200px] text-[12px]"
							onCommit={(next) => {
								setRenamingTerminalId(null);
								onRename(terminal.terminalId, next);
							}}
							onCancel={() => setRenamingTerminalId(null)}
						/>
					) : (
						<span className="truncate font-medium text-ink">{terminal ? sanitize(paneLabel(terminal)) : "Terminal"}</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					{terminal && onRename && !isRenaming && (
						<button
							type="button"
							onClick={() => setRenamingTerminalId(terminal.terminalId)}
							aria-label={`Rename ${sanitize(paneLabel(terminal))}`}
							data-code-terminal-rename=""
							{...tip("Rename terminal")}
							className="inline-flex size-6 items-center justify-center rounded-[6px] text-[12px] ws-ghost"
						>
							<Pencil size={12} {...ICON_PROPS} className="shrink-0" />
						</button>
					)}
					<button type="button" onClick={handleNewTerminal} aria-label="New terminal" data-code-terminal-new="" {...tip("New terminal")} className="inline-flex size-6 items-center justify-center rounded-[6px] ws-ghost">
						<Plus size={12} {...ICON_PROPS} className="shrink-0" />
					</button>
					<button type="button" onClick={handleClose} aria-label="Close terminal drawer" data-code-terminal-close="" {...tip("Hide terminal drawer")} className="inline-flex size-6 items-center justify-center rounded-[6px] ws-ghost">
						<X size={12} {...ICON_PROPS} className="shrink-0" />
					</button>
				</div>
			</div>

			{attachable ? (
				<div ref={slotRef} className="relative min-h-0 flex-1" data-code-terminal-slot={terminalId} />
			) : conflictsWithMainPane ? (
				<div className="flex min-h-0 flex-1 items-center justify-center px-4 text-[12px] text-subtle">Active terminal is already visible in the main pane.</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-[12px] text-subtle" data-code-terminal-empty="">
					<span>No terminal running in this worktree.</span>
					<button
						type="button"
						onClick={onNewTerminal}
						data-code-terminal-start=""
						className="inline-flex h-7 items-center gap-1.5 rounded-[6px] border border-line bg-[var(--ws-subtle,var(--color-soft))] px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-hover"
					>
						<Plus size={12.5} {...ICON_PROPS} className="shrink-0" />
						<span>New terminal</span>
					</button>
				</div>
			)}
		</section>
	);
}

export function BrowserTopLeft({ url, interactive, onNavigate }: { url: string; interactive: boolean; onNavigate: (action: "goto" | "reload", nextUrl?: string) => void }) {
	const [draft, setDraft] = useState(url);
	useEffect(() => setDraft(url), [url]);

	return (
		<form
			onSubmit={(e: FormEvent) => {
				e.preventDefault();
				const target = draft.trim();
				if (interactive && target) onNavigate("goto", target);
			}}
			className="flex min-w-0 flex-1 items-center gap-1"
		>
			<button
				type="button"
				disabled={!interactive}
				onClick={() => onNavigate("reload")}
				aria-label="Reload page"
				data-browser-reload=""
				{...tip(interactive ? "Reload page" : "Take Control to reload")}
				className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost disabled:opacity-45"
			>
				<RotateCw size={13} {...ICON_PROPS} className="shrink-0" />
			</button>
			<input
				type="url"
				value={draft}
				readOnly={!interactive}
				onChange={(e) => setDraft(e.target.value)}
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
			<StudioLeaseToggleButton prefix="browser" interactive={interactive} disabled={disabled || busy} onTakeControl={onTakeControl} onHandBackAndContinue={onHandBackAndContinue} />
			<button
				type="button"
				disabled={disabled}
				aria-pressed={pinMode}
				data-active={pinMode ? "true" : undefined}
				data-browser-pin-toggle=""
				onClick={onTogglePinMode}
				{...tip(pinMode ? "Cancel element pin (Esc)" : "Pin element on page")}
				className={cx(STUDIO_GHOST_BTN, pinMode && "bg-[var(--ws-active,var(--color-hover))] text-ink")}
			>
				<Crosshair size={13} {...ICON_PROPS} className="shrink-0" />
				<span>Pin</span>
			</button>
		</div>
	);
}

export function DesktopTopLeft({ nodeName, displayLabel, transport }: { nodeName: string; displayLabel: string; transport: RtcTransportKind }) {
	const transportLabel = transport === "p2p" ? "P2P" : transport === "relay" ? "TURN" : "Connecting";
	const dotClass = transport === "p2p" ? "bg-green-glyph" : transport === "relay" ? "bg-yellow-glyph" : "bg-subtle/40";
	return (
		<div className="flex min-w-0 flex-1 items-center gap-2">
			<Monitor size={13.5} {...ICON_PROPS} className="shrink-0 text-muted" />
			<span className="min-w-0 truncate text-[13px] font-medium text-ink" data-desktop-header-label="">
				{sanitize(nodeName)} · {sanitize(displayLabel)}
			</span>
			<span data-desktop-transport={transport} data-rtc-transport={transport} className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] text-subtle">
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

	return (
		<div className="flex shrink-0 items-center gap-1" data-desktop-studio-actions="">
			<StudioLeaseToggleButton
				prefix="desktop"
				interactive={interactive}
				disabled={interactive ? busy : !canControl || !connected || busy}
				onTakeControl={onTakeControl}
				onHandBackAndContinue={onHandBackAndContinue}
			/>

			<button
				ref={clipboardTriggerRef}
				type="button"
				disabled={!interactive || busy}
				aria-haspopup="dialog"
				aria-expanded={clipboardOpen}
				onClick={() => setClipboardOpen((o) => !o)}
				data-desktop-clipboard-trigger=""
				{...tip(interactive ? "Send clipboard text" : "Take Control to send clipboard")}
				className={STUDIO_GHOST_BTN}
			>
				<Clipboard size={13} {...ICON_PROPS} className="shrink-0" />
				<span>Clipboard</span>
			</button>

			<Popover open={clipboardOpen} onOpenChange={setClipboardOpen}>
				<PopoverContent anchor={clipboardTriggerRef.current} side="bottom" align="end" sideOffset={6} className="w-[280px] p-2.5" data-desktop-clipboard-popover="">
					<form onSubmit={(e) => void handleClipboardSubmit(e)} className="space-y-2">
						<div className="text-[11.5px] font-medium text-ink">Send to remote clipboard</div>
						<input
							type="text"
							value={clipboardDraft}
							onChange={(e) => {
								setClipboardDraft(e.target.value);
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
				className={cx(STUDIO_GHOST_BTN, snapshotMode && "bg-[var(--ws-active,var(--color-hover))] text-ink")}
			>
				<Crop size={13} {...ICON_PROPS} className="shrink-0" />
				<span>Snapshot</span>
			</button>
		</div>
	);
}
