/**
 * Compact command-sandbox instrument pill for the composer dock (`RFC-013` §9).
 * Rendered only when the node advertises the `sandbox` capability and the agent
 * carries `AgentInfo.sandbox` state; the popover mirrors `LspStatusPill`'s
 * `.surface-popover` pattern. All mutations are pure callbacks threaded from
 * `AgentThreadView` (session commands) and the node client (probe re-check).
 */
import { Lock, RefreshCw, Shield, ShieldAlert, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { cx } from "../../components/ui";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import { Switch } from "../../components/ui-shadcn/switch";
import type { AgentSandboxState } from "../contract";
import { errorMessage } from "./threadCanvasHooks";

export type SandboxGrantScope = "project" | "session";

export interface SandboxGrant {
	path: string;
	kind?: string;
	scope?: SandboxGrantScope;
}

/** Response data of the `sandbox_status` agent command (`RFC-013` §9). */
export interface SandboxStatusData {
	status: AgentSandboxState;
	projectGrants?: readonly SandboxGrant[];
	sessionGrants?: readonly SandboxGrant[];
	legacyPaths?: readonly string[];
}

export interface SandboxStatusPillProps {
	sandbox?: AgentSandboxState;
	supported?: boolean;
	disabled?: boolean;
	onSetEnabled?: (enabled: boolean) => void | Promise<void>;
	onAllow?: (path: string, scope: SandboxGrantScope) => void | Promise<void>;
	onDeny?: (path: string) => void | Promise<void>;
	onRefreshProbe?: () => void | Promise<void>;
	/** Fetches the `sandbox_status` agent command payload when the popover opens. */
	onLoadStatus?: () => Promise<SandboxStatusData | null | undefined>;
	className?: string;
}

type SandboxPillTone = "neutral" | "off" | "blocked" | "locked";

function sandboxSourceLabel(source: AgentSandboxState["source"]): string {
	switch (source) {
		case "exec_floor":
			return "Exec floor (locked)";
		case "user":
			return "This session";
		case "fork":
			return "Forked session";
		case "sandbox_json":
			return "sandbox.json override";
		case "config":
			return "Node config";
		case "legacy":
			return "Legacy setting";
		default:
			return "Platform default";
	}
}

function grantKindLabel(grant: SandboxGrant): string {
	if (grant.kind === "file") return "file";
	if (grant.kind === "directory") return "directory";
	return "path";
}

export function SandboxStatusPill({
	sandbox,
	supported = false,
	disabled = false,
	onSetEnabled,
	onAllow,
	onDeny,
	onRefreshProbe,
	onLoadStatus,
	className,
}: SandboxStatusPillProps) {
	const [open, setOpen] = useState(false);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [statusData, setStatusData] = useState<SandboxStatusData | null>(null);
	const [pathDraft, setPathDraft] = useState("");
	const [allowScope, setAllowScope] = useState<SandboxGrantScope>("project");
	const triggerRef = useRef<HTMLButtonElement | null>(null);
	// The sandbox_status load MUST NOT key on `onLoadStatus` identity: in both
	// mount sites (ThreadTabShell / AgentThreadView) the callback is rebuilt
	// whenever the projected `agent` object changes identity, and every
	// `agent.command` reply replaces that object (client/agent-commands.ts
	// upsertRawAgent). Depending on the callback therefore re-fires the RPC in
	// an unbounded loop while the popover is open. Key the fetch on session
	// identity + open state instead, and read the latest callback through a
	// ref (updated during render). Same-agent reply churn then settles after
	// exactly one fetch per open.
	const loadStatusRef = useRef<(() => Promise<SandboxStatusData | null | undefined>) | undefined>(undefined);
	loadStatusRef.current = onLoadStatus;
	const sandboxKey = sandbox ? `${sandbox.source}:${sandbox.enabled}:${sandbox.backend}` : "";
	const lastFetchedKey = useRef<string | null>(null);

	const fetchStatus = useCallback(async () => {
		const load = loadStatusRef.current;
		if (!load) return;
		try {
			const data = await load();
			setStatusData((data ?? null) as SandboxStatusData | null);
		} catch {
			// Fall back to `AgentInfo.sandbox` when the command is unsupported.
			setStatusData(null);
		}
	}, []);

	const runAction = useCallback(
		async (key: string, fn: () => void | Promise<void>) => {
			setBusyKey(key);
			setActionError(null);
			try {
				await fn();
				if (key !== "status") {
					try {
						await fetchStatus();
					} catch {
						// Keep the last known status; the mutation itself already succeeded.
					}
				}
			} catch (cause) {
				setActionError(errorMessage(cause));
			} finally {
				setBusyKey(null);
			}
		},
		[fetchStatus],
	);

	useEffect(() => {
		if (!open) return;
		if (!loadStatusRef.current) return;
		const fetchKey = `${sandboxKey}|${open ? "open" : "closed"}`;
		if (lastFetchedKey.current === fetchKey) return;
		lastFetchedKey.current = fetchKey;
		let cancelled = false;
		void (async () => {
			try {
				const data = await loadStatusRef.current?.();
				if (!cancelled) setStatusData((data ?? null) as SandboxStatusData | null);
			} catch {
				if (!cancelled) setStatusData(null);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [open, sandboxKey]);

	if (!supported || !sandbox) return null;

	// P1-3: the pill must render the EFFECTIVE sandbox state. `agent.sandbox`
	// prop is the last projected AgentInfo (possibly stale), while
	// `statusData` is the freshest `sandbox_status` reply — after a toggle,
	// grant change, or probe re-check the daemon's authoritative word lives
	// there. Every pill/popover decision below reads `effective`, never the
	// raw prop, so refreshed replies and diagnostics actually update the UI.
	const effective: AgentSandboxState = statusData?.status ?? sandbox;
	const locked = effective.source === "exec_floor" || effective.locked === true;
	const blocked = effective.blocked === true || (effective.enabled && effective.backend === "unsupported");
	const tone: SandboxPillTone = locked ? "locked" : blocked ? "blocked" : effective.enabled ? "neutral" : "off";
	const pillLabel = locked ? "Sandbox locked" : blocked ? "Sandbox blocked" : effective.enabled ? "Sandbox" : "Sandbox off";
	const pillTitle = locked
		? "Command sandbox is locked on by the exec floor (read-only or propose-only session)."
		: blocked
			? `Command sandbox is blocked: ${effective.reason ?? "the sandbox backend is unavailable on this node."}`
			: effective.enabled
				? `Command sandbox is on (${effective.backend}).`
				: "Command sandbox is off for this session.";

	const toneClass =
		tone === "blocked"
			? "bg-red-soft text-red hover:opacity-90"
			: tone === "off"
				? "bg-yellow-soft text-yellow hover:opacity-90"
				: "bg-soft text-muted hover:bg-hover hover:text-ink";

	const projectGrants: readonly SandboxGrant[] = statusData?.projectGrants ?? [];
	const sessionGrants: readonly SandboxGrant[] = statusData?.sessionGrants ?? [];
	const legacyPaths: readonly string[] = statusData?.legacyPaths ?? [];
	const hasGrants = projectGrants.length > 0 || sessionGrants.length > 0 || legacyPaths.length > 0;
	const toggleDisabled = disabled || busyKey !== null || locked || !onSetEnabled;

	const submitAllow = () => {
		const path = pathDraft.trim();
		if (!path || !onAllow) return;
		setPathDraft("");
		void runAction("allow", () => onAllow(path, allowScope));
	};

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<button
				ref={triggerRef}
				type="button"
				onClick={() => setOpen((prev) => !prev)}
				aria-expanded={open}
				aria-haspopup="dialog"
				aria-label={`Command sandbox: ${pillLabel}`}
				title={pillTitle}
				data-sandbox-status-pill=""
				data-sandbox-state={tone}
				data-sandbox-source={effective.source}
				className={cx(
					"inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-2 text-meta font-medium transition-colors outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
					toneClass,
					className,
				)}
			>
				{locked ? (
					<Lock {...uiIcon(14)} className="shrink-0 opacity-80" />
				) : blocked ? (
					<ShieldAlert {...uiIcon(14)} className="shrink-0" />
				) : (
					<Shield {...uiIcon(14)} className="shrink-0 opacity-80" />
				)}
				<span className="whitespace-nowrap">{pillLabel}</span>
			</button>

			<PopoverContent
				anchor={triggerRef}
				side="bottom"
				align="start"
				sideOffset={6}
				className="surface-popover w-[300px] p-2.5 text-meta"
				data-sandbox-status-popover=""
			>
				<div className="flex items-start justify-between gap-2 pb-2">
					<div className="min-w-0">
						<div className="truncate text-ui font-semibold text-ink">Command sandbox</div>
						<div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-meta text-muted">
							<span>{effective.backend}</span>
							<span className="text-subtle">·</span>
							<span>{blocked ? "Blocked" : effective.enabled ? "On" : "Off"}</span>
							<span className="text-subtle">·</span>
							<span data-sandbox-source-label="">{sandboxSourceLabel(effective.source)}</span>
						</div>
					</div>
					<Switch
						aria-label="Command sandbox for this session"
						data-sandbox-toggle=""
						checked={effective.enabled}
						disabled={toggleDisabled}
						onCheckedChange={(checked) => {
							if (locked) return;
							void runAction("toggle", () => onSetEnabled?.(checked));
						}}
					/>
				</div>

				{locked && (
					<p
						className="mb-2 flex items-start gap-1.5 rounded-xs bg-yellow-soft px-2 py-1 text-meta text-yellow"
						data-sandbox-locked-note=""
					>
						<Lock {...uiIcon(14)} className="mt-0.5 shrink-0" />
						<span>Locked on by the exec floor — read-only and propose-only sessions always run sandboxed.</span>
					</p>
				)}

				{(blocked || effective.reason) && (
					<div className="mb-2 space-y-1" data-sandbox-blocked-note="">
						{effective.reason && (
							<p
								className={cx("rounded-xs px-2 py-1 text-meta", blocked ? "bg-red-soft text-red" : "bg-yellow-soft text-yellow")}
								role={blocked ? "alert" : undefined}
							>
								{effective.reason}
							</p>
						)}
						{blocked && (
							<p className="text-meta text-subtle">
								{effective.backend === "unsupported"
									? "This node has no supported sandbox backend. Install bubblewrap (Linux) or run on macOS/Linux to enable it."
									: "The sandbox backend probe failed. Re-check the probe or install the backend on this node."}
							</p>
						)}
						{onRefreshProbe && (
							<button
								type="button"
								disabled={busyKey !== null}
								onClick={() => void runAction("probe", () => onRefreshProbe())}
								data-sandbox-action="refresh-probe"
								className="inline-flex h-7 items-center gap-1.5 rounded-xs px-2 text-ui font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
							>
								<RefreshCw {...uiIcon(14)} className="shrink-0 text-muted" />
								<span>{busyKey === "probe" ? "Re-checking…" : "Re-check probe"}</span>
							</button>
						)}
					</div>
				)}

				{actionError && (
					<p className="mb-2 rounded-xs bg-red-soft px-2 py-1 text-meta text-red" role="alert" data-sandbox-action-error="">
						{actionError}
					</p>
				)}

				{!blocked && effective.enabled && (
					<p className="border-t border-line pt-1.5 pb-1 text-meta text-subtle" data-sandbox-running-note="">
						Commands already running keep the sandbox state they started with.
					</p>
				)}

				<div className="border-t border-line pt-1.5">
					<div className="px-2 pb-1 text-meta font-medium text-muted">Approved external paths</div>
					{hasGrants ? (
						<div className="space-y-0.5" data-sandbox-grants="">
							{projectGrants.map((grant) => (
								<GrantRow
									key={`project:${grant.path}`}
									grant={grant}
									scopeLabel="Project"
									disabled={busyKey !== null || !onDeny}
									onRevoke={() => void runAction("deny", () => onDeny?.(grant.path))}
								/>
							))}
							{sessionGrants.map((grant) => (
								<GrantRow
									key={`session:${grant.path}`}
									grant={grant}
									scopeLabel="Session"
									disabled={busyKey !== null || !onDeny}
									onRevoke={() => void runAction("deny", () => onDeny?.(grant.path))}
								/>
							))}
							{legacyPaths.map((path) => (
								<GrantRow
									key={`legacy:${path}`}
									grant={{ path }}
									scopeLabel="Legacy"
									disabled={busyKey !== null || !onDeny}
									onRevoke={() => void runAction("deny", () => onDeny?.(path))}
								/>
							))}
						</div>
					) : (
						<p className="px-2 pb-1 text-meta text-subtle" data-sandbox-grants-empty="">
							No external paths approved.
						</p>
					)}

					{onAllow && (
						<div className="flex items-center gap-1 px-1 pt-1" data-sandbox-allow-form="">
							<input
								type="text"
								value={pathDraft}
								onChange={(event) => setPathDraft(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") {
										event.preventDefault();
										submitAllow();
									}
								}}
								placeholder="/absolute/path"
								aria-label="Path to approve"
								data-sandbox-allow-path=""
								className="h-7 min-w-0 flex-1 rounded-xs border border-line bg-raised px-2 font-mono text-ui text-ink outline-none placeholder:text-subtle focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph"
							/>
							<select
								value={allowScope}
								onChange={(event) => setAllowScope(event.target.value === "session" ? "session" : "project")}
								aria-label="Approval scope"
								data-sandbox-allow-scope=""
								className="h-7 rounded-xs border border-line bg-raised px-1 text-ui text-ink outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph"
							>
								<option value="project">Project</option>
								<option value="session">Session</option>
							</select>
							<button
								type="button"
								disabled={busyKey !== null || pathDraft.trim().length === 0}
								onClick={submitAllow}
								data-sandbox-action="allow-path"
								className="inline-flex h-7 shrink-0 items-center rounded-xs bg-soft px-2 text-ui font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
							>
								Approve
							</button>
						</div>
					)}
				</div>
			</PopoverContent>
		</Popover>
	);
}

function GrantRow({
	grant,
	scopeLabel,
	disabled,
	onRevoke,
}: {
	grant: SandboxGrant;
	scopeLabel: string;
	disabled: boolean;
	onRevoke: () => void;
}) {
	return (
		<div className="flex items-center gap-1.5 px-2 py-0.5" data-sandbox-grant={grant.path}>
			<span className="min-w-0 flex-1 truncate font-mono text-meta text-ink" title={grant.path}>
				{grant.path}
			</span>
			<span className="shrink-0 text-meta text-subtle">
				{scopeLabel} · {grantKindLabel(grant)}
			</span>
			<button
				type="button"
				disabled={disabled}
				onClick={onRevoke}
				aria-label={`Revoke ${grant.path}`}
				data-sandbox-action="revoke-path"
				className="inline-flex size-6 shrink-0 items-center justify-center rounded-xs text-muted transition-colors hover:bg-hover hover:text-red disabled:opacity-45"
			>
				<X {...uiIcon(14)} />
			</button>
		</div>
	);
}
