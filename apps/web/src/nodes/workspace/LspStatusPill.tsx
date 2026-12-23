/**
 * Compact `11px` LSP Instrument Status Pill + `.surface-popover` menu (`RFC-011` §4.3.2 #3, `docs/specs/DESIGN_SYSTEM.md`).
 * Mounted in `CodeStatusBar` for Code Mode and `WorkspaceView` `TabStrip` for non-code splits.
 * Zero `monaco-editor` imports; reads live status via `lsp-bridge-handle` + `NodeLspClient`.
 */
import { AlertCircle, CheckCircle2, Download, Loader2, RefreshCw, ShieldAlert, Sparkles } from "lucide-react";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { cx } from "../../components/ui";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import { type NodesClient, type NodeView, nodeHasCapability } from "../client";
import type { ClientRole } from "../contract";
import { getLspBridge, type LspTabStatusSummary, subscribeLspBridge } from "../lsp-bridge-handle";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };
const NOOP_UNSUB = () => () => {};
const GET_ZERO = () => 0;
const GET_NULL = () => null;

function shortServerCode(serverId: string | null | undefined): string {
	if (serverId === "vtsls") return "TS";
	if (serverId === "basedpyright") return "PY";
	if (serverId === "rust-analyzer") return "RS";
	return "LSP";
}

type PillTone = "neutral" | "ok" | "accent" | "warn" | "danger";

interface PillPresentation {
	label: string;
	tone: PillTone;
	spinning?: boolean;
}

function isMissingState(state: string): boolean {
	return state === "missing" || state === "not_installed";
}

function canInstallStatus(status: LspTabStatusSummary): boolean {
	if (!isMissingState(status.state) || !status.serverId) return false;
	if (status.installAvailable === true) return true;
	if (status.installAvailable === false) return false;
	return status.provisioningSupported === true && status.catalogEntry?.installSupported !== false;
}

function describeStatus(status: LspTabStatusSummary): PillPresentation {
	const short = shortServerCode(status.serverId);
	if (status.tooLarge || status.state === "too_large") {
		return { label: "LSP · Too large", tone: "neutral" };
	}
	if (status.state === "installing") {
		const pct = status.progressPercent !== undefined ? ` ${Math.round(status.progressPercent)}%` : "…";
		return { label: `${short} · Installing${pct}`, tone: "accent", spinning: true };
	}
	if (isMissingState(status.state)) {
		return {
			label: canInstallStatus(status) ? `${short} · Install` : `${short} · Missing`,
			tone: "warn",
		};
	}
	if (status.state === "untrusted") {
		return { label: `${short} · Untrusted`, tone: "warn" };
	}
	if (status.state === "memory_pressured") {
		return { label: "LSP · Memory", tone: "warn" };
	}
	if (status.state === "starting") {
		return { label: `${short} · Starting…`, tone: "neutral", spinning: true };
	}
	if (status.state === "ready" && !status.inSync) {
		return { label: "LSP · Divergent", tone: "warn" };
	}
	if (status.diagnosticsStale) {
		return { label: `${short} · Diagnostics stale`, tone: "warn" };
	}
	if (
		status.state === "crashed" ||
		status.state === "degraded" ||
		status.state === "npm_unavailable" ||
		status.state === "corrupt" ||
		status.state === "recovery_pending" ||
		status.state === "unsupported_future"
	) {
		return { label: `${short} · Degraded`, tone: "danger" };
	}
	if (status.state === "stopped") {
		return { label: `${short} · Stopped`, tone: "neutral" };
	}
	if (status.state === "ready") {
		return { label: `${short} · Ready`, tone: "ok" };
	}
	return { label: `${short} · ${status.state}`, tone: "neutral" };
}

const TONE_CLASS: Record<PillTone, string> = {
	neutral: "bg-[var(--ws-subtle,var(--color-soft))] text-muted hover:bg-hover hover:text-ink",
	ok: "bg-[var(--ws-subtle,var(--color-soft))] text-muted hover:bg-hover hover:text-ink",
	accent: "bg-blue/10 text-blue hover:bg-blue/15",
	warn: "bg-yellow-soft text-yellow hover:opacity-90",
	danger: "bg-red-soft text-red hover:opacity-90",
};

const STATUS_BAR_TONE_CLASS: Record<PillTone, string> = {
	neutral: "text-muted hover:bg-hover hover:text-ink",
	ok: "text-muted hover:bg-hover hover:text-ink",
	accent: "text-blue hover:bg-hover",
	warn: "text-yellow hover:bg-hover",
	danger: "text-red hover:bg-hover",
};

export interface LspStatusPillProps {
	nodeId: string;
	nodeView: NodeView | undefined;
	filePath?: string;
	client?: NodesClient | null;
	clientRole?: ClientRole;
	variant?: "pill" | "status-bar";
	popoverSide?: "top" | "bottom";
	popoverAlign?: "start" | "end";
	hideDiagnosticsCount?: boolean;
	className?: string;
}

export function LspStatusPill({
	nodeId,
	nodeView,
	filePath,
	client,
	clientRole,
	variant = "pill",
	popoverSide = "bottom",
	popoverAlign = "end",
	hideDiagnosticsCount = false,
	className,
}: LspStatusPillProps) {
	const [open, setOpen] = useState(false);
	const [busyAction, setBusyAction] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const triggerRef = useRef<HTMLButtonElement | null>(null);

	const bridge = useSyncExternalStore(subscribeLspBridge, getLspBridge);
	useSyncExternalStore(bridge?.subscribeStatus ?? NOOP_UNSUB, bridge?.getStatusRevision ?? GET_ZERO);

	const lsp = client?.lsp(nodeId);
	useSyncExternalStore(lsp?.subscribe ?? NOOP_UNSUB, lsp?.getSnapshot ?? GET_NULL);

	const runAction = useCallback(async (name: string, fn: () => Promise<void>) => {
		setBusyAction(name);
		setActionError(null);
		try {
			await fn();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setBusyAction(null);
		}
	}, []);

	if (!nodeHasCapability(nodeView, "lsp") || !filePath || !bridge) return null;
	const status = bridge.getTabStatus(nodeId, filePath);
	if (!status) return null;

	const pill = describeStatus(status);
	const isAdmin = clientRole === "admin";
	const missing = isMissingState(status.state);
	const canInstall = canInstallStatus(status);
	const canTrust = status.state === "untrusted" && Boolean(status.projectRoot) && Boolean(status.serverId);
	const canClaim = status.state === "ready" && !status.inSync;
	const canRecheck = status.diagnosticsStale && status.inSync;
	const canReopen = status.state === "stopped" || status.state === "crashed" || status.state === "memory_pressured";
	const canFixWithAgent = status.errorCount > 0 || status.warningCount > 0;
	const canRestart = Boolean(status.serverId) && Boolean(status.projectRoot) && !missing && status.state !== "installing";

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<button
				ref={triggerRef}
				type="button"
				onClick={() => setOpen((prev) => !prev)}
				aria-expanded={open}
				aria-haspopup="dialog"
				aria-label={`Language server status: ${pill.label}`}
				data-lsp-status-pill=""
				data-lsp-state={status.state}
				className={cx(
					variant === "status-bar"
						? "inline-flex h-[20px] shrink-0 items-center gap-1 rounded-[4px] px-1.5 text-[11px] font-medium transition-colors outline-none focus-visible:outline-2 focus-visible:outline-accent"
						: "inline-flex h-[24px] shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[11px] font-medium transition-colors outline-none focus-visible:outline-2 focus-visible:outline-accent",
					variant === "status-bar" ? STATUS_BAR_TONE_CLASS[pill.tone] : TONE_CLASS[pill.tone],
					className,
				)}
			>
				{pill.spinning ? (
					<Loader2 size={11} {...ICON} className="shrink-0 animate-spin" />
				) : pill.tone === "ok" ? (
					<CheckCircle2 size={11} {...ICON} className="shrink-0 text-green" />
				) : pill.tone === "danger" ? (
					<AlertCircle size={11} {...ICON} className="shrink-0" />
				) : pill.tone === "warn" ? (
					<ShieldAlert size={11} {...ICON} className="shrink-0" />
				) : null}
				<span className="tnum whitespace-nowrap">{pill.label}</span>
				{!hideDiagnosticsCount && status.errorCount > 0 && (
					<span className="tnum font-semibold text-red" data-lsp-errors={status.errorCount}>
						{status.errorCount}E
					</span>
				)}
				{!hideDiagnosticsCount && status.warningCount > 0 && (
					<span className="tnum text-yellow" data-lsp-warnings={status.warningCount}>
						{status.warningCount}W
					</span>
				)}
			</button>

			<PopoverContent
				anchor={triggerRef}
				side={popoverSide}
				align={popoverAlign}
				sideOffset={6}
				className="surface-popover w-[264px] p-2.5 text-[12px]"
				data-lsp-status-popover=""
			>
				<div className="flex items-start justify-between gap-2 pb-2">
					<div className="min-w-0">
						<div className="truncate text-[13px] font-semibold text-ink">
							{status.catalogEntry?.displayName ?? status.serverId ?? "Language Server"}
						</div>
						<div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted">
							<span>{pill.label}</span>
							{status.version && <span className="font-mono text-subtle">v{status.version}</span>}
							{status.source && <span className="text-subtle">· {status.source}</span>}
						</div>
					</div>
					{(status.errorCount > 0 || status.warningCount > 0) && (
						<span className="tnum shrink-0 text-[11px] text-muted">
							{status.errorCount} err · {status.warningCount} warn
						</span>
					)}
				</div>

				{status.projectRoot && (
					<div className="truncate border-t border-line py-1.5 font-mono text-[11px] text-subtle" title={status.projectRoot}>
						{status.projectRoot}
					</div>
				)}

				{(status.error || actionError) && (
					<p className="mt-1 rounded-[4px] bg-red-soft px-2 py-1 text-[11px] text-red" role="alert">
						{actionError ?? status.error}
					</p>
				)}

				<div className="mt-1.5 flex flex-col gap-0.5 border-t border-line pt-1.5">
					{canInstall && status.serverId && (
						<button
							type="button"
							disabled={!isAdmin || busyAction !== null}
							onClick={() =>
								void runAction("install", async () => {
									await bridge.installServer(nodeId, status.serverId!);
									setOpen(false);
								})
							}
							data-lsp-action="install"
							className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
						>
							<Download size={12} {...ICON} className="shrink-0 text-muted" />
							<span>{busyAction === "install" ? "Installing…" : `Install ${status.catalogEntry?.displayName ?? status.serverId}`}</span>
						</button>
					)}

					{canTrust && status.projectRoot && status.serverId && (
						<button
							type="button"
							disabled={!isAdmin || busyAction !== null}
							onClick={() =>
								void runAction("trust", async () => {
									await bridge.trustWorkspace(nodeId, status.projectRoot!, status.serverId!);
									setOpen(false);
								})
							}
							data-lsp-action="trust"
							className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
						>
							<ShieldAlert size={12} {...ICON} className="shrink-0 text-yellow" />
							<span>{busyAction === "trust" ? "Trusting…" : "Trust workspace for LSP"}</span>
						</button>
					)}

					{canClaim && (
						<button
							type="button"
							disabled={busyAction !== null}
							onClick={() =>
								void runAction("claim", async () => {
									await bridge.claimOwnership(nodeId, filePath);
									setOpen(false);
								})
							}
							data-lsp-action="claim"
							className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
						>
							<CheckCircle2 size={12} {...ICON} className="shrink-0 text-muted" />
							<span>{busyAction === "claim" ? "Syncing…" : "Use this tab for LSP"}</span>
						</button>
					)}

					{canRecheck && (
						<button
							type="button"
							disabled={busyAction !== null}
							onClick={() =>
								void runAction("recheck", async () => {
									await bridge.recheckDiagnostics(nodeId, filePath);
									setOpen(false);
								})
							}
							data-lsp-action="recheck"
							className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
						>
							<RefreshCw size={12} {...ICON} className="shrink-0 text-muted" />
							<span>{busyAction === "recheck" ? "Re-checking…" : "Re-check diagnostics"}</span>
						</button>
					)}

					{canFixWithAgent && (
						<button
							type="button"
							disabled={busyAction !== null}
							onClick={() => {
								bridge.triggerFixWithAgent(nodeId, filePath);
								setOpen(false);
							}}
							data-lsp-action="fix-with-agent"
							className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
						>
							<Sparkles size={12} {...ICON} className="shrink-0 text-muted" />
							<span>Fix with Agent</span>
						</button>
					)}

					{canReopen && (
						<button
							type="button"
							disabled={busyAction !== null}
							onClick={() =>
								void runAction("reopen", async () => {
									await bridge.reopenFileBinding(nodeId, filePath);
									setOpen(false);
								})
							}
							data-lsp-action="reopen"
							className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
						>
							<RefreshCw size={12} {...ICON} className="shrink-0 text-muted" />
							<span>{busyAction === "reopen" ? "Reconnecting…" : "Reconnect LSP"}</span>
						</button>
					)}

					{canRestart && status.serverId && status.projectRoot && (
						<button
							type="button"
							disabled={!isAdmin || busyAction !== null}
							onClick={() =>
								void runAction("restart", async () => {
									await bridge.restartServer(nodeId, status.serverId!, status.projectRoot!);
									setOpen(false);
								})
							}
							data-lsp-action="restart"
							className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
						>
							<RefreshCw size={12} {...ICON} className="shrink-0" />
							<span>{busyAction === "restart" ? "Restarting…" : "Restart language server"}</span>
						</button>
					)}

					{!isAdmin && (canInstall || canTrust || canRestart) && (
						<p className="px-2 pt-1 text-[11px] text-subtle">Admin access required to install, trust, or restart servers.</p>
					)}
				</div>
			</PopoverContent>
		</Popover>
	);
}
