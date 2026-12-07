/**
 * Unified full-window Settings shell for Pika (Graphite Flat Compact — `docs/specs/DESIGN_SYSTEM.md`).
 *
 * Powers both:
 * 1. The full-window Workspace overlay (keeping active Agents, Code, Writing, Browser, Desktop,
 *    and Terminals mounted underneath so `⌘,` / `⚙` / `← Back` / `Esc` never disrupt live sessions).
 * 2. Standalone web `/settings/:section` routes (full-viewport, URL-synced, identical chrome).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMe } from "../../components/AuthGate";
import { Icon, type IconName } from "../../components/icons";
import { ScrollRootContext } from "../../components/Layout";
import { MagpieSettingsSection } from "../../components/MagpieSettingsSection";
import { AccountSessionsSection } from "../../components/settings/AccountSessionsSection";
import { NodesSettingsSection } from "../../components/settings/NodesSettingsSection";
import { SessionDefaultsSection } from "../../components/settings/SessionDefaultsSection";
import { Callout, cx, Pill, SkeletonLines, Switch } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import { Input } from "../../components/ui-shadcn/input";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui-shadcn/toggle-group";
import { authModeOf } from "../../lib/api";
import { useCopyFeedback } from "../../lib/clipboard";
import {
	type DesktopLocalNodePolicy,
	type DesktopLocalNodeStatus,
	type PikaDesktopBridge,
	useDesktop,
} from "../../lib/desktop";
import {
	AppearanceSection,
	DirectProvidersSection,
	PublishingDataSection,
	type SettingsWorkspaceContext,
} from "../../pages/Settings";
import { KeysHelpContent } from "../KeysHelp";
import type { Renderer } from "../renderer";
import { WORKSPACE_ROOT } from "./tokens";

export type ClientSettingsSection =
	| "general"
	| "shortcuts"
	| "desktop"
	| "models"
	| "nodes"
	| "publishing"
	| "sessions"
	| "about";

interface NavItemMeta {
	id: ClientSettingsSection;
	label: string;
	icon: IconName;
	group: "client" | "workspace" | "account";
	desktopOnly?: boolean;
	sessionsOnly?: boolean;
}

export const CLIENT_SETTINGS_SECTIONS: readonly NavItemMeta[] = [
	{ id: "general", label: "General", icon: "settings", group: "client" },
	{ id: "shortcuts", label: "Keyboard Shortcuts", icon: "keyboard", group: "client" },
	{ id: "desktop", label: "Desktop & Local Node", icon: "device", group: "client", desktopOnly: true },
	{ id: "models", label: "Models & Providers", icon: "model", group: "workspace" },
	{ id: "nodes", label: "Nodes", icon: "server", group: "workspace" },
	{ id: "publishing", label: "Publishing & Data", icon: "globe", group: "account" },
	{ id: "sessions", label: "Account & Sessions", icon: "shield", group: "account", sessionsOnly: true },
	{ id: "about", label: "About", icon: "info", group: "account" },
] as const;

const SECTION_SET: ReadonlySet<string> = new Set<ClientSettingsSection>(CLIENT_SETTINGS_SECTIONS.map((s) => s.id));

export function isClientSettingsSection(value: unknown): value is ClientSettingsSection {
	return typeof value === "string" && SECTION_SET.has(value);
}

interface SearchEntry {
	id: string;
	section: ClientSettingsSection;
	title: string;
	description: string;
	keywords: string;
	desktopOnly?: boolean;
	sessionsOnly?: boolean;
	expandDirectProviders?: boolean;
	expandMagpieOverrides?: boolean;
}

const SETTINGS_SEARCH_INDEX: readonly SearchEntry[] = [
	{
		id: "theme",
		section: "general",
		title: "Color theme",
		description: "Light, Dark, or System appearance",
		keywords: "appearance dark light system color theme",
	},
	{
		id: "notifications",
		section: "general",
		title: "Attention alerts",
		description: "Desktop notifications when agents wait for approval",
		keywords: "notifications alerts bell desktop",
	},
	{
		id: "default-model",
		section: "models",
		title: "Default model & favorites",
		description: "Preselected model and starred quick-picks for new threads",
		keywords: "model default favorites star claude gemini gpt",
	},
	{
		id: "thinking",
		section: "models",
		title: "Thinking effort",
		description: "Default reasoning effort (Off through Max)",
		keywords: "reasoning thinking effort xhigh max",
	},
	{
		id: "tier",
		section: "models",
		title: "Service tier",
		description: "Speed vs. cost tier for providers",
		keywords: "service tier fast standard flex priority",
	},
	{
		id: "magpie",
		section: "models",
		title: "Magpie Gateway",
		description: "Fleet-wide synced gateway URL, API key, and per-node overrides",
		keywords: "magpie gateway api key vault sync override url",
		expandMagpieOverrides: true,
	},
	{
		id: "direct-providers",
		section: "models",
		title: "Direct providers (per-node)",
		description: "Optional local OAuth or API-key logins stored per machine",
		keywords: "anthropic openai google oauth direct provider login",
		expandDirectProviders: true,
	},
	{
		id: "nodes-fleet",
		section: "nodes",
		title: "Paired nodes",
		description: "Add, rename, revoke, read access, clients, diagnostics, clone",
		keywords: "devices machines fleet pair add node rename revoke read access diagnostics clone adopt",
	},
	{
		id: "shortcuts",
		section: "shortcuts",
		title: "Keyboard shortcuts",
		description: "Click-to-record workspace keybindings or edit JSON",
		keywords: "keys hotkeys keybindings shortcuts rebind json",
	},
	{
		id: "local-node",
		section: "desktop",
		desktopOnly: true,
		title: "Local node service",
		description: "Start/stop local pika-node daemon and stop-on-quit",
		keywords: "daemon service quit local node desktop",
	},
	{
		id: "remote-desktop",
		section: "desktop",
		desktopOnly: true,
		title: "Remote desktop access",
		description: "Off, View only, or Full control policy and screen capture helper",
		keywords: "remote desktop control view screen capture rtc helper policy",
	},
	{
		id: "published-projects",
		section: "publishing",
		title: "Published projects",
		description: "Toggle public gallery visibility, resolve conflicts, or delete projects",
		keywords: "public gallery privacy publish delete conflict project",
	},
	{
		id: "adopt-local",
		section: "publishing",
		title: "Adopt local projects",
		description: "Rebind local folders into canonical git repository keys",
		keywords: "adopt local git repository merge",
	},
	{
		id: "browser-sessions",
		section: "sessions",
		sessionsOnly: true,
		title: "Account & browser sessions",
		description: "Paired server, active browser logins, and sign out everywhere",
		keywords: "account login security browser sessions unpair logout",
	},
	{
		id: "about",
		section: "about",
		title: "About & diagnostics",
		description: "Client runtime, server version, and terminal renderer",
		keywords: "version revision webgl diagnostics runtime about",
	},
];

function ClientGeneralSection({
	notificationPermission,
	onEnableNotifications,
	onFeedback,
}: {
	notificationPermission?: NotificationPermission | "unsupported";
	onEnableNotifications?: () => void;
	onFeedback?: (message: string) => void;
}) {
	const effectivePermission: NotificationPermission | "unsupported" =
		notificationPermission ?? (typeof Notification !== "undefined" ? Notification.permission : "unsupported");

	return (
		<div className="space-y-8" data-client-settings-panel="general">
			<AppearanceSection onFeedback={onFeedback} />

			<section aria-labelledby="client-notifications-title" data-client-notifications-section="">
				<h2 id="client-notifications-title" className="text-[14px] font-semibold text-ink">
					Notifications
				</h2>
				<div className="mt-3 border-t border-line">
					<div className="flex items-center justify-between gap-4 border-b border-line py-3">
						<div className="min-w-0 flex-1">
							<div className="text-[13px] font-medium text-ink">Attention alerts</div>
							<div className="text-[12px] text-muted">
								{effectivePermission === "granted"
									? "Desktop alerts are enabled when an agent needs approval or finishes."
									: effectivePermission === "denied"
										? "Notifications are blocked in your OS or browser settings."
										: effectivePermission === "unsupported"
											? "Desktop notifications are not available in this environment."
											: "Notify when an agent waits for approval or finishes a long run."}
							</div>
						</div>
						{effectivePermission === "granted" ? (
							<Pill tone="green">Enabled</Pill>
						) : effectivePermission === "denied" ? (
							<Pill tone="neutral">Blocked</Pill>
						) : effectivePermission === "default" && onEnableNotifications ? (
							<Button
								type="button"
								variant="outline"
								onClick={onEnableNotifications}
								data-settings-enable-notify=""
							>
								<Icon name="bell" size={13} />
								<span>Enable</span>
							</Button>
						) : (
							<Pill tone="neutral">Unavailable</Pill>
						)}
					</div>
				</div>
			</section>
		</div>
	);
}

const DESKTOP_POLICY_OPTIONS: readonly { id: DesktopLocalNodePolicy; label: string; description: string }[] = [
	{ id: "off", label: "Off", description: "Disable remote screen streaming and input." },
	{ id: "view", label: "View only", description: "Allow viewing this screen without remote mouse or keyboard input." },
	{ id: "control", label: "Full control", description: "Allow viewing and explicit human-leased remote mouse/keyboard control." },
];

function DesktopLocalNodeSection({
	bridge,
	onFeedback,
}: {
	bridge: PikaDesktopBridge;
	onFeedback?: (message: string) => void;
}) {
	const localNode = bridge.localNode;
	const [status, setStatus] = useState<DesktopLocalNodeStatus | null>(null);
	const [loading, setLoading] = useState(Boolean(localNode));
	const [busyAction, setBusyAction] = useState<string | null>(null);
	const [pendingControlConfirm, setPendingControlConfirm] = useState(false);
	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		if (!localNode) return;
		try {
			const next = await localNode.getStatus();
			setStatus(next);
			setError(null);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setLoading(false);
		}
	}, [localNode]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const runServiceAction = async (kind: "start" | "stop" | "install") => {
		if (!localNode) return;
		setBusyAction(kind);
		setError(null);
		setNotice(null);
		try {
			const res =
				kind === "start"
					? await localNode.start?.()
					: kind === "stop"
						? await localNode.stop?.()
						: await localNode.installService?.();
			if (res?.status) setStatus(res.status);
			if (res && !res.ok) {
				setError(res.error ?? `Failed to ${kind} local node.`);
			} else if (res?.deferredRestart) {
				setNotice(res.deferredReason ?? "Restart deferred until active sessions finish.");
			} else {
				const msg =
					kind === "start"
						? "Local node service started."
						: kind === "stop"
							? "Local node service stopped."
							: "Background service installed.";
				if (onFeedback) onFeedback(msg);
				else setNotice(msg);
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusyAction(null);
		}
	};

	const toggleStopOnQuit = async (next: boolean) => {
		if (!localNode?.setStopOnQuit) return;
		setBusyAction("stopOnQuit");
		setError(null);
		setNotice(null);
		try {
			const saved = await localNode.setStopOnQuit(next);
			setStatus((prev) => (prev ? { ...prev, stopLocalNodeOnQuit: saved } : prev));
			onFeedback?.(saved ? "Local node stops when quitting app" : "Local node stays running in background");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusyAction(null);
		}
	};

	const applyDesktopPolicy = async (policy: DesktopLocalNodePolicy, confirmed: boolean) => {
		if (!localNode?.setDesktopPolicy) return;
		setBusyAction("policy");
		setError(null);
		setNotice(null);
		try {
			const res = await localNode.setDesktopPolicy(policy, { confirmed });
			if (!res.ok) {
				setError(res.error ?? "Could not update remote desktop policy.");
			} else {
				setStatus((prev) =>
					prev
						? { ...prev, desktopPolicy: res.policy, ...(res.rtcHelper ? { rtcHelper: res.rtcHelper } : {}) }
						: prev,
				);
				setPendingControlConfirm(false);
				const msg = `Remote desktop policy set to “${res.policy}”.`;
				if (onFeedback) onFeedback(msg);
				else setNotice(msg);
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusyAction(null);
		}
	};

	const installRtcHelper = async () => {
		if (!localNode?.installRtcHelper) return;
		setBusyAction("rtcHelper");
		setError(null);
		setNotice(null);
		try {
			const res = await localNode.installRtcHelper();
			if (!res.ok) {
				setError(res.error ?? "Could not install RTC screen capture helper.");
			} else {
				const msg = `Installed ${res.bundleId}.`;
				if (onFeedback) onFeedback(msg);
				else setNotice(msg);
				await refresh();
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusyAction(null);
		}
	};

	const currentPolicy: DesktopLocalNodePolicy = status?.desktopPolicy ?? "off";
	const stopOnQuit = Boolean(status?.stopLocalNodeOnQuit);
	const rtcHelper = status?.rtcHelper;
	const hasAdvancedDetails = Boolean(status?.nodeHome || status?.nodeFingerprint || status?.lingerGuidance);

	if (!localNode) {
		return (
			<div data-client-settings-panel="desktop">
				<p className="text-[13px] text-muted">
					Local node management is not available in this desktop build. Pairing details live in Account &amp; Sessions.
				</p>
			</div>
		);
	}

	return (
		<div className="space-y-8" data-client-settings-panel="desktop">
			<section aria-labelledby="desktop-local-node-title" data-desktop-local-node-section="">
				<div className="flex items-center justify-between gap-2">
					<div>
						<h2 id="desktop-local-node-title" className="text-[14px] font-semibold text-ink">
							Local node service
						</h2>
						<p className="mt-0.5 text-[12px] text-muted">
							Managed <code className="code-chip">pika-node</code> daemon powering local workspaces, terminals, and coding agents.
						</p>
					</div>
					<button
						type="button"
						onClick={() => void refresh()}
						disabled={busyAction !== null}
						title="Refresh status"
						aria-label="Refresh status"
						className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-50"
					>
						<Icon name="refresh" size={13} />
					</button>
				</div>

				{notice && (
					<div className="mt-3" role="status">
						<Callout title={notice} />
					</div>
				)}
				{error && (
					<div className="mt-3" role="alert">
						<Callout tone="red" title={error} />
					</div>
				)}

				{loading ? (
					<div className="mt-3">
						<SkeletonLines lines={3} />
					</div>
				) : status ? (
					<div className="mt-3 border-t border-line">
						<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
							<div className="min-w-0 flex-1">
								<div className="flex items-center gap-2">
									<span className="text-[13px] font-medium text-ink">Daemon status</span>
									<span data-local-node-pill="">
										<Pill tone={status.running ? "green" : "neutral"}>
											{status.running ? "Running" : status.installed ? "Stopped" : "Not installed"}
										</Pill>
									</span>
									{status.running && status.pid && (
										<span className="font-mono text-[11px] text-subtle tnum">PID {status.pid}</span>
									)}
								</div>
								{status.startError && <div className="mt-1 text-[12px] text-red">{status.startError}</div>}
							</div>
							<div className="flex shrink-0 flex-wrap items-center gap-1.5">
								{status.running ? (
									localNode.stop && (
										<Button
											type="button"
											variant="outline"
											disabled={busyAction !== null}
											onClick={() => void runServiceAction("stop")}
											data-local-node-stop=""
										>
											<Icon name="square" size={11} />
											<span>{busyAction === "stop" ? "Stopping…" : "Stop"}</span>
										</Button>
									)
								) : (
									localNode.start && (
										<Button
											type="button"
											disabled={busyAction !== null}
											onClick={() => void runServiceAction("start")}
											data-local-node-start=""
										>
											<Icon name="play" size={11} />
											<span>{busyAction === "start" ? "Starting…" : "Start"}</span>
										</Button>
									)
								)}
								{!status.installed && localNode.installService && (
									<Button
										type="button"
										variant="outline"
										disabled={busyAction !== null}
										onClick={() => void runServiceAction("install")}
										data-local-node-install=""
									>
										{busyAction === "install" ? "Installing…" : "Install service"}
									</Button>
								)}
							</div>
						</div>

						{localNode.setStopOnQuit && (
							<div className="flex items-center justify-between gap-4 border-b border-line py-3">
								<div className="min-w-0 flex-1">
									<div className="text-[13px] font-medium text-ink">Stop local node when quitting app</div>
									<div className="text-[12px] text-muted">
										Leave off to keep background agents and terminals alive after quitting Pika Desktop.
									</div>
								</div>
								<Switch
									checked={stopOnQuit}
									disabled={busyAction !== null}
									aria-label="Stop local node when quitting app"
									data-local-node-stop-on-quit=""
									onCheckedChange={(checked) => void toggleStopOnQuit(checked)}
								/>
							</div>
						)}
					</div>
				) : null}
			</section>

			{status && (localNode.setDesktopPolicy || (rtcHelper && rtcHelper.supported)) && (
				<section aria-labelledby="desktop-remote-title">
					<h2 id="desktop-remote-title" className="text-[14px] font-semibold text-ink">
						Remote desktop access
					</h2>
					<div className="mt-3 border-t border-line">
						{localNode.setDesktopPolicy && (
							<div className="border-b border-line py-3">
								<div className="flex flex-col justify-between gap-2.5 sm:flex-row sm:items-center">
									<div className="min-w-0 flex-1">
										<div className="text-[13px] font-medium text-ink">Access policy</div>
										<div className="text-[12px] text-muted">
											{DESKTOP_POLICY_OPTIONS.find((item) => item.id === currentPolicy)?.description}
										</div>
									</div>
									<ToggleGroup
										size="sm"
										aria-label="Remote desktop access policy"
										value={[currentPolicy]}
										onValueChange={(values) => {
											const next = values[0] as DesktopLocalNodePolicy | undefined;
											if (!next || next === currentPolicy) {
												setPendingControlConfirm(false);
												return;
											}
											if (next === "control") {
												setPendingControlConfirm(true);
												return;
											}
											setPendingControlConfirm(false);
											void applyDesktopPolicy(next, false);
										}}
									>
										{DESKTOP_POLICY_OPTIONS.map((opt) => (
											<ToggleGroupItem
												key={opt.id}
												size="sm"
												value={opt.id}
												disabled={busyAction !== null}
												data-desktop-policy-option={opt.id}
											>
												{opt.label}
											</ToggleGroupItem>
										))}
									</ToggleGroup>
								</div>

								{pendingControlConfirm && (
									<div className="mt-3" data-desktop-policy-confirm="">
										<Callout tone="yellow" title="Confirm full remote control">
											<p className="text-[12px] text-muted">
												Enabling <strong className="text-ink">Full control</strong> allows authorized clients to move the pointer and type on this machine during a human control lease.
											</p>
											<div className="mt-2.5 flex items-center gap-1.5">
												<Button
													type="button"
													disabled={busyAction !== null}
													onClick={() => void applyDesktopPolicy("control", true)}
													data-desktop-policy-confirm-accept=""
												>
													Enable full control
												</Button>
												<Button
													type="button"
													variant="outline"
													disabled={busyAction !== null}
													onClick={() => setPendingControlConfirm(false)}
												>
													Cancel
												</Button>
											</div>
										</Callout>
									</div>
								)}
							</div>
						)}

						{rtcHelper && rtcHelper.supported && (
							<div className="flex items-center justify-between gap-4 border-b border-line py-3">
								<div className="min-w-0 flex-1">
									<div className="text-[13px] font-medium text-ink">Screen capture helper</div>
									<div className="truncate font-mono text-[11px] text-subtle">{rtcHelper.bundleId}</div>
								</div>
								{rtcHelper.installed && rtcHelper.plistValid ? (
									<Pill tone="green">Installed</Pill>
								) : localNode.installRtcHelper ? (
									<Button
										type="button"
										variant="outline"
										disabled={busyAction !== null}
										onClick={() => void installRtcHelper()}
										data-local-node-install-rtc=""
									>
										{busyAction === "rtcHelper" ? "Installing…" : "Install helper"}
									</Button>
								) : (
									<Pill tone="neutral">Not installed</Pill>
								)}
							</div>
						)}
					</div>
				</section>
			)}

			{status && hasAdvancedDetails && (
				<section>
					<button
						type="button"
						onClick={() => setAdvancedOpen((v) => !v)}
						aria-expanded={advancedOpen}
						data-desktop-advanced-toggle=""
						className="-mx-1 flex h-7 w-[calc(100%+8px)] items-center justify-between rounded-[4px] px-1 text-left transition-colors duration-[120ms] hover:bg-hover"
					>
						<span className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
							<Icon name={advancedOpen ? "chevronDown" : "chevronRight"} size={13} className="text-muted" />
							<span>Local node paths &amp; key fingerprint</span>
						</span>
						<span className="text-[11px] text-subtle">Advanced</span>
					</button>
					{advancedOpen && (
						<div className="mt-2 border-t border-line pl-5 text-[12px]">
							{status.nodeHome && (
								<div className="flex items-center justify-between gap-3 border-b border-line py-2">
									<span className="text-muted">PIKA_NODE_HOME</span>
									<span className="truncate font-mono text-ink">{status.nodeHome}</span>
								</div>
							)}
							{status.nodeFingerprint && (
								<div className="flex items-center justify-between gap-3 border-b border-line py-2">
									<span className="text-muted">Node key fingerprint</span>
									<span className="truncate font-mono text-ink">{status.nodeFingerprint}</span>
								</div>
							)}
							{status.lingerGuidance && (
								<div className="border-b border-line py-2 text-muted">
									<span className="font-medium text-ink">Systemd linger ({status.lingerStatus}): </span>
									{status.lingerGuidance}
								</div>
							)}
						</div>
					)}
				</section>
			)}
		</div>
	);
}

function ClientAboutSection({
	version,
	revision,
	socket,
	onlineNodes,
	totalNodes,
	renderer,
	onDocs,
	onFeedback,
}: {
	version?: string;
	revision?: string;
	socket?: string;
	onlineNodes?: number;
	totalNodes?: number;
	renderer?: Renderer;
	onDocs?: () => void;
	onFeedback?: (message: string) => void;
}) {
	const desktop = useDesktop();
	const { copied, copy } = useCopyFeedback();
	const clientRuntime = desktop.bridge ? `Pika Desktop (${desktop.bridge.platform})` : "Pika Web Client";
	const serverVersion = version ? `pika ${version}${revision ? ` (${revision.slice(0, 8)})` : ""}` : "—";
	const connectionText = socket
		? `${socket === "open" ? "Connected" : socket}${typeof totalNodes === "number" ? ` · ${onlineNodes ?? 0}/${totalNodes} nodes` : ""}`
		: undefined;
	const rendererText = renderer ? `DOM fallback (${renderer})` : "WebGL";

	const handleCopyDiagnostics = () => {
		const payload = JSON.stringify(
			{
				clientRuntime,
				serverVersion,
				...(connectionText ? { connection: connectionText } : {}),
				terminalRenderer: rendererText,
			},
			null,
			2,
		);
		void copy(payload);
		onFeedback?.("Copied runtime diagnostics");
	};

	return (
		<div className="space-y-6" data-client-settings-panel="about">
			<section aria-labelledby="client-about-title">
				<h2 id="client-about-title" className="text-[14px] font-semibold text-ink">
					Runtime &amp; diagnostics
				</h2>

				<div className="mt-3 border-t border-line">
					<div className="flex items-center justify-between gap-4 border-b border-line py-2.5">
						<span className="inline-flex items-center gap-2 text-[13px] font-medium text-ink">
							<Icon name="device" size={14} className="text-subtle" />
							<span>Client runtime</span>
						</span>
						<span className="font-mono text-[12px] text-muted">{clientRuntime}</span>
					</div>

					<div className="flex items-center justify-between gap-4 border-b border-line py-2.5">
						<span className="inline-flex items-center gap-2 text-[13px] font-medium text-ink">
							<Icon name="tag" size={14} className="text-subtle" />
							<span>Server version</span>
						</span>
						<span className="font-mono text-[12px] text-muted">{serverVersion}</span>
					</div>

					{connectionText && (
						<div className="flex items-center justify-between gap-4 border-b border-line py-2.5">
							<span className="inline-flex items-center gap-2 text-[13px] font-medium text-ink">
								<Icon name="wifi" size={14} className="text-subtle" />
								<span>Connection</span>
							</span>
							<span className="text-[12px] text-muted tnum">{connectionText}</span>
						</div>
					)}

					<div className="flex items-center justify-between gap-4 border-b border-line py-2.5">
						<span className="inline-flex items-center gap-2 text-[13px] font-medium text-ink">
							<Icon name="terminal" size={14} className="text-subtle" />
							<span>Terminal renderer</span>
						</span>
						<span className="font-mono text-[12px] text-muted">{rendererText}</span>
					</div>
				</div>

				<div className="mt-5 flex flex-wrap items-center gap-2">
					<Button type="button" variant="outline" onClick={handleCopyDiagnostics}>
						<Icon name={copied ? "check" : "copy"} size={13} />
						<span>{copied ? "Copied" : "Copy diagnostics"}</span>
					</Button>
					{onDocs && (
						<Button type="button" variant="outline" onClick={onDocs}>
							<span>Documentation</span>
							<Icon name="external" size={12} />
						</Button>
					)}
				</div>
			</section>
		</div>
	);
}

export interface ClientSettingsViewProps {
	section: ClientSettingsSection;
	onSelectSection: (section: ClientSettingsSection) => void;
	onClose: () => void;
	/** Label for the top-left Back button (defaults to `"Back to workspace"`). */
	backLabel?: string;
	darwinDesktop?: boolean;
	workspace?: SettingsWorkspaceContext;
	/** Optional controlled node drill-down ID (used for `/settings/nodes/:nodeId`). */
	selectedNodeId?: string | null;
	onSelectNodeId?: (nodeId: string | null) => void;
	/** Optional node ID to pre-expand inside Models › Direct Providers. */
	initialDirectProvidersNodeId?: string;
	notificationPermission?: NotificationPermission | "unsupported";
	onEnableNotifications?: () => void;
	version?: string;
	revision?: string;
	socket?: string;
	onlineNodes?: number;
	totalNodes?: number;
	renderer?: Renderer;
	onDocs?: () => void;
	onOpenStatisticsVisitors?: () => void;
	onSignOut?: () => void;
}

const SECTION_HEADINGS: Readonly<Record<ClientSettingsSection, { title: string; subtitle: string }>> = {
	general: {
		title: "General",
		subtitle: "Appearance and desktop notification preferences for this client.",
	},
	shortcuts: {
		title: "Keyboard Shortcuts",
		subtitle: "Click any keybinding to record a new shortcut, or toggle raw JSON.",
	},
	desktop: {
		title: "Desktop & Local Node",
		subtitle: "Managed local pika-node daemon and remote desktop permissions.",
	},
	models: {
		title: "Models & Providers",
		subtitle: "New thread defaults, fleet-wide Magpie gateway sync, and optional per-node provider logins.",
	},
	nodes: {
		title: "Nodes",
		subtitle: "Machines paired to your account, permissions, authorized clients, and node tools.",
	},
	publishing: {
		title: "Publishing & Data",
		subtitle: "Public gallery visibility, legacy conflict resolution, and adopting local repositories.",
	},
	sessions: {
		title: "Account & Sessions",
		subtitle: "Desktop server pairing and active browser sessions.",
	},
	about: {
		title: "About",
		subtitle: "Client runtime, server build metadata, and live transport diagnostics.",
	},
};

export function ClientSettingsView({
	section,
	onSelectSection,
	onClose,
	backLabel = "Back to workspace",
	darwinDesktop = false,
	workspace,
	selectedNodeId: controlledNodeId,
	onSelectNodeId,
	initialDirectProvidersNodeId,
	notificationPermission,
	onEnableNotifications,
	version,
	revision,
	socket,
	onlineNodes,
	totalNodes,
	renderer,
	onDocs,
	onOpenStatisticsVisitors,
	onSignOut,
}: ClientSettingsViewProps) {
	const desktop = useDesktop();
	const me = useMe();
	const hasDesktopBridge = Boolean(desktop.bridge);
	const passwordAuth = authModeOf(me.data) === "password";
	const showSessionsSection = hasDesktopBridge || passwordAuth;

	const rootRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
	const [searchQuery, setSearchQuery] = useState("");
	const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
	const [internalNodeId, setInternalNodeId] = useState<string | null>(null);
	const [magpieOverridesOpen, setMagpieOverridesOpen] = useState(false);
	const [directProvidersOpen, setDirectProvidersOpen] = useState(Boolean(initialDirectProvidersNodeId));
	const [toast, setToast] = useState<string | null>(null);
	const toastTimerRef = useRef<number | null>(null);

	const activeNodeId = controlledNodeId !== undefined ? controlledNodeId : internalNodeId;
	const setActiveNodeId = useCallback(
		(next: string | null) => {
			if (onSelectNodeId) onSelectNodeId(next);
			else setInternalNodeId(next);
		},
		[onSelectNodeId],
	);

	const showFeedback = useCallback((message: string) => {
		setToast(message);
		if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
		toastTimerRef.current = window.setTimeout(() => {
			setToast(null);
			toastTimerRef.current = null;
		}, 2200);
	}, []);

	useEffect(() => {
		return () => {
			if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
		};
	}, []);

	useEffect(() => {
		if (initialDirectProvidersNodeId) setDirectProvidersOpen(true);
	}, [initialDirectProvidersNodeId]);

	const visibleSections = useMemo(
		() =>
			CLIENT_SETTINGS_SECTIONS.filter((item) => {
				if (item.desktopOnly && !hasDesktopBridge) return false;
				if (item.sessionsOnly && !showSessionsSection) return false;
				return true;
			}),
		[hasDesktopBridge, showSessionsSection],
	);

	const activeSection: ClientSettingsSection =
		(section === "desktop" && !hasDesktopBridge) || (section === "sessions" && !showSessionsSection)
			? "general"
			: section;

	const searchResults = useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return [];
		return SETTINGS_SEARCH_INDEX.filter((entry) => {
			if (entry.desktopOnly && !hasDesktopBridge) return false;
			if (entry.sessionsOnly && !showSessionsSection) return false;
			return `${entry.title} ${entry.description} ${entry.keywords}`.toLowerCase().includes(q);
		});
	}, [hasDesktopBridge, searchQuery, showSessionsSection]);

	// Pull keyboard focus into the overlay so keys don't leak into an underlying terminal.
	useEffect(() => {
		rootRef.current?.focus({ preventScroll: true });
	}, []);

	// `/` focuses search; `Esc` steps back from Node detail or closes Settings cleanly.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			if (document.querySelector("[data-keys-recording]")) return;
			if (document.querySelector("[role='dialog'][aria-modal='true'], [data-base-ui-portal] [role='dialog']")) return;
			const target = event.target as HTMLElement | null;
			const inEditable = Boolean(
				target &&
					(target.tagName === "INPUT" ||
						target.tagName === "TEXTAREA" ||
						target.tagName === "SELECT" ||
						target.isContentEditable),
			);

			if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey && !inEditable) {
				event.preventDefault();
				searchInputRef.current?.focus();
				return;
			}

			if (event.key !== "Escape") return;
			if (inEditable) return;
			event.preventDefault();
			event.stopPropagation();
			if (activeSection === "nodes" && activeNodeId) {
				setActiveNodeId(null);
				return;
			}
			onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [activeNodeId, activeSection, onClose, setActiveNodeId]);

	const selectSection = (next: ClientSettingsSection) => {
		setActiveNodeId(null);
		onSelectSection(next);
	};

	const jumpToSearchResult = (entry: SearchEntry) => {
		if (entry.expandDirectProviders) setDirectProvidersOpen(true);
		if (entry.expandMagpieOverrides) setMagpieOverridesOpen(true);
		setActiveNodeId(null);
		onSelectSection(entry.section);
		setSearchQuery("");
		setMobileSearchOpen(false);
	};

	const clientItems = visibleSections.filter((item) => item.group === "client");
	const workspaceItems = visibleSections.filter((item) => item.group === "workspace");
	const accountItems = visibleSections.filter((item) => item.group === "account");
	const heading = SECTION_HEADINGS[activeSection];
	const hideSectionHeader = activeSection === "nodes" && Boolean(activeNodeId);

	const renderNavRow = (item: NavItemMeta) => {
		const active = activeSection === item.id;
		return (
			<button
				key={item.id}
				type="button"
				aria-current={active ? "page" : undefined}
				data-client-settings-nav={item.id}
				data-active={active ? "true" : undefined}
				onClick={() => selectSection(item.id)}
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
		<div
			ref={rootRef}
			{...WORKSPACE_ROOT}
			tabIndex={-1}
			role="region"
			aria-label="Client settings"
			data-client-settings={activeSection}
			className="absolute inset-0 z-40 flex min-h-0 min-w-0 overflow-hidden bg-[var(--ws-shell,var(--color-sidebar))] text-ink outline-none"
		>
			{/* Unified Left Settings Sidebar (244px, 40px top strip, 32px search, 28px nav rows, pinned footer) */}
			<aside
				aria-label="Client settings sections"
				data-client-settings-sidebar=""
				className="hidden w-[244px] shrink-0 flex-col border-r border-[var(--ws-line,var(--color-line))] bg-[var(--ws-shell,var(--color-sidebar))] select-none md:flex"
			>
				{darwinDesktop && <div className="h-10 shrink-0" data-electron-drag="" aria-hidden="true" />}

				<div className={cx("flex shrink-0 items-center justify-between gap-2 px-2.5", darwinDesktop ? "h-9" : "h-10")}>
					<button
						type="button"
						onClick={onClose}
						data-settings-close=""
						className="inline-flex h-7 items-center gap-1.5 rounded-[4px] px-1.5 text-[12px] font-medium text-muted transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
					>
						<Icon name="arrowLeft" size={13} />
						<span>{backLabel}</span>
					</button>
					<kbd className="inline-flex h-5 items-center rounded-[3px] border border-line bg-page/60 px-1.5 font-mono text-[11px] text-subtle">
						Esc
					</kbd>
				</div>

				{/* Prominent 32px live Settings Search */}
				<div className="px-2.5 pb-2.5">
					<div className="relative flex items-center">
						<Icon
							name="search"
							size={13}
							className="pointer-events-none absolute left-2.5 text-subtle"
						/>
						<Input
							ref={searchInputRef}
							type="search"
							value={searchQuery}
							onChange={(event) => setSearchQuery(event.target.value)}
							placeholder="Search settings…"
							aria-label="Search settings"
							data-settings-search=""
							className="h-8 pl-7 pr-7 font-sans text-[12px]"
						/>
						{!searchQuery && (
							<kbd
								aria-hidden="true"
								className="pointer-events-none absolute right-2 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[3px] border border-line bg-soft px-1 font-mono text-[11px] leading-none text-subtle"
							>
								/
							</kbd>
						)}
					</div>
				</div>

				<nav className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 pb-4" aria-label="Settings navigation">
					{searchQuery.trim() ? (
						<div className="space-y-0.5" data-settings-search-results="">
							{searchResults.length === 0 ? (
								<div className="px-2 py-3 text-[12px] text-muted">No settings match “{searchQuery}”.</div>
							) : (
								<>
									<div className="px-2 pb-1 text-[11px] font-medium text-subtle tnum">
										{searchResults.length} matching
									</div>
									{searchResults.map((entry) => (
										<button
											key={entry.id}
											type="button"
											onClick={() => jumpToSearchResult(entry)}
											data-settings-search-hit={entry.id}
											className="flex w-full flex-col items-start rounded-[4px] px-2 py-1.5 text-left transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))]"
										>
											<span className="text-[12px] font-medium text-ink">{entry.title}</span>
											<span className="w-full truncate text-[11px] text-muted">{entry.description}</span>
										</button>
									))}
								</>
							)}
						</div>
					) : (
						<>
							<div>
								<div className="px-2 pb-1 text-[11px] font-medium text-subtle">Client</div>
								<div className="space-y-0.5">{clientItems.map(renderNavRow)}</div>
							</div>

							<div className="border-t border-line pt-3">
								<div className="px-2 pb-1 text-[11px] font-medium text-subtle">Workspace</div>
								<div className="space-y-0.5">{workspaceItems.map(renderNavRow)}</div>
							</div>

							<div className="border-t border-line pt-3">
								<div className="px-2 pb-1 text-[11px] font-medium text-subtle">Account &amp; Data</div>
								<div className="space-y-0.5">{accountItems.map(renderNavRow)}</div>
							</div>
						</>
					)}
				</nav>

				{/* Pinned Footer (replaces the old ⚙ dropdown menu) */}
				{(onDocs || onSignOut) && (
					<div className="shrink-0 space-y-0.5 border-t border-line px-2.5 py-2" data-settings-footer="">
						{onDocs && (
							<button
								type="button"
								onClick={onDocs}
								data-settings-docs=""
								className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] outline-none ws-nav-row focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
							>
								<Icon name="file" size={14} className="shrink-0 opacity-65" />
								<span className="min-w-0 flex-1 truncate">Documentation</span>
								<Icon name="external" size={12} className="shrink-0 opacity-55" />
							</button>
						)}
						{onSignOut && (
							<button
								type="button"
								onClick={onSignOut}
								data-sign-out=""
								className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] outline-none ws-nav-row focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
							>
								<Icon name="signOut" size={14} className="shrink-0 opacity-65" />
								<span className="min-w-0 flex-1 truncate">Sign out</span>
							</button>
						)}
					</div>
				)}
			</aside>

			{/* Right Content Canvas (full-bleed bg-page, focused 680px column) */}
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-page text-ink">
				{/* Mobile / narrow viewport bar */}
				<div
					className={cx(
						"flex shrink-0 flex-col gap-2 border-b border-line bg-[var(--ws-shell,var(--color-sidebar))] px-3 py-2 md:hidden",
						darwinDesktop && "pt-10",
					)}
					{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
				>
					<div className="flex items-center justify-between gap-2">
						<button
							type="button"
							onClick={onClose}
							aria-label={backLabel}
							className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[4px] px-1.5 text-[12px] font-medium text-muted hover:bg-hover hover:text-ink"
						>
							<Icon name="arrowLeft" size={13} />
							<span>Back</span>
						</button>
						<button
							type="button"
							onClick={() => setMobileSearchOpen((v) => !v)}
							aria-label="Search settings"
							className="inline-flex size-7 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink"
						>
							<Icon name="search" size={14} />
						</button>
					</div>
					{mobileSearchOpen && (
						<Input
							type="search"
							value={searchQuery}
							onChange={(event) => setSearchQuery(event.target.value)}
							placeholder="Search settings…"
							aria-label="Search settings"
							className="h-8 font-sans text-[12px]"
						/>
					)}
					<div className="flex min-w-0 items-center gap-1 overflow-x-auto">
						{visibleSections.map((item) => {
							const active = activeSection === item.id;
							return (
								<button
									key={item.id}
									type="button"
									onClick={() => selectSection(item.id)}
									className={cx(
										"inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[4px] px-2 text-[12px] font-medium transition-colors",
										active ? "bg-page text-ink" : "text-muted hover:text-ink",
									)}
								>
									<Icon name={item.icon} size={13} />
									<span>{item.label}</span>
								</button>
							);
						})}
					</div>
				</div>

				{/* Quiet macOS titlebar drag clearance on desktop */}
				{darwinDesktop && <div className="hidden h-10 shrink-0 md:block" data-electron-drag="" aria-hidden="true" />}

				<div
					ref={setScrollRoot}
					data-scroll-root=""
					data-client-settings-canvas={activeSection}
					className="min-h-0 flex-1 overflow-y-auto"
				>
					<ScrollRootContext.Provider value={scrollRoot}>
						<div className="mx-auto w-full max-w-[680px] px-5 pt-6 pb-24 sm:px-8">
							{!hideSectionHeader && (
								<header className="border-b border-line pb-4">
									<h1 className="text-[16px] font-semibold tracking-[-0.015em] text-ink">{heading.title}</h1>
									<p className="mt-1 text-[13px] text-muted">{heading.subtitle}</p>
								</header>
							)}

							<div className={hideSectionHeader ? undefined : "mt-6"}>
								{activeSection === "general" ? (
									<ClientGeneralSection
										{...(notificationPermission ? { notificationPermission } : {})}
										{...(onEnableNotifications ? { onEnableNotifications } : {})}
										onFeedback={showFeedback}
									/>
								) : activeSection === "shortcuts" ? (
									<div data-client-settings-panel="shortcuts">
										<KeysHelpContent onFeedback={showFeedback} />
									</div>
								) : activeSection === "desktop" && desktop.bridge ? (
									<DesktopLocalNodeSection bridge={desktop.bridge} onFeedback={showFeedback} />
								) : activeSection === "models" ? (
									<div className="space-y-8" data-client-settings-panel="models">
										<SessionDefaultsSection providers={workspace?.providers} onFeedback={showFeedback} />
										<MagpieSettingsSection
											onSynced={workspace?.onRefreshAllModels}
											onFeedback={showFeedback}
											defaultOverridesOpen={magpieOverridesOpen}
										/>
										<DirectProvidersSection
											workspace={workspace}
											defaultOpen={directProvidersOpen}
											initialNodeId={initialDirectProvidersNodeId}
											onFeedback={showFeedback}
										/>
									</div>
								) : activeSection === "nodes" ? (
									<div data-client-settings-panel="nodes">
										<NodesSettingsSection
											workspace={workspace}
											selectedNodeId={activeNodeId}
											onSelectNodeId={setActiveNodeId}
											onEditMagpieOverrides={() => {
												setMagpieOverridesOpen(true);
												selectSection("models");
											}}
											onFeedback={showFeedback}
										/>
									</div>
								) : activeSection === "publishing" ? (
									<div data-client-settings-panel="publishing">
										<PublishingDataSection
											onFeedback={showFeedback}
											onOpenStatisticsVisitors={onOpenStatisticsVisitors}
										/>
									</div>
								) : activeSection === "sessions" ? (
									<div data-client-settings-panel="sessions">
										<AccountSessionsSection
											{...(onSignOut ? { onSignOut } : {})}
											onFeedback={showFeedback}
										/>
									</div>
								) : (
									<ClientAboutSection
										{...(version ? { version } : {})}
										{...(revision ? { revision } : {})}
										{...(socket ? { socket } : {})}
										{...(typeof onlineNodes === "number" ? { onlineNodes } : {})}
										{...(typeof totalNodes === "number" ? { totalNodes } : {})}
										{...(renderer ? { renderer } : {})}
										{...(onDocs ? { onDocs } : {})}
										onFeedback={showFeedback}
									/>
								)}
							</div>
						</div>
					</ScrollRootContext.Provider>
				</div>

				{/* Floating instant-save feedback toast */}
				{toast && (
					<div
						role="status"
						data-settings-toast=""
						className="pointer-events-none fixed right-4 bottom-4 z-50 rounded-[6px] border border-line-strong bg-float px-3 py-1.5 text-[12px] font-medium text-ink shadow-float"
					>
						{toast}
					</div>
				)}
			</div>
		</div>
	);
}
