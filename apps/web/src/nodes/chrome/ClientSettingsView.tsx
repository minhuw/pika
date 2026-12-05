/**
 * Full-window Client Settings overlay for Pika Workbench & Desktop Client.
 *
 * Keeps the active Workspace (Agents, Code, Writing, Browser, Desktop, Terminals) mounted underneath
 * so opening Settings (`⌘,` / `Ctrl+Shift+,` / Activity Rail `⚙`) and returning (`← Back` / `Esc`)
 * never disrupts live sessions or switches the user into Pika Archive.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ScrollRootContext } from "../../components/Layout";
import { MagpieSettingsSection } from "../../components/MagpieSettingsSection";
import { BUTTON, Callout, cx, Pill, SkeletonLines, Switch } from "../../components/ui";
import {
	useDesktop,
	type DesktopLocalNodePolicy,
	type DesktopLocalNodeStatus,
	type PikaDesktopBridge,
} from "../../lib/desktop";
import {
	AppearanceSection,
	DirectProvidersSection,
	NodesFleetSection,
	type SettingsWorkspaceContext,
} from "../../pages/Settings";
import type { AgentThinkingLevel } from "../contract";
import { KeysHelpContent } from "../KeysHelp";
import type { Renderer } from "../renderer";
import { SERVICE_TIERS, TIER_META, type ServiceTier } from "../workspace/hud/types";
import { loadModelPreferences, saveLastSelection, type ModelPreferences } from "../workspace/modelPreferences";

export type ClientSettingsSection = "general" | "models" | "nodes" | "desktop" | "shortcuts" | "about";

interface NavItemMeta {
	id: ClientSettingsSection;
	label: string;
	group: "client" | "workspace" | "system";
	desktopOnly?: boolean;
}

export const CLIENT_SETTINGS_SECTIONS: readonly NavItemMeta[] = [
	{ id: "general", label: "General & Appearance", group: "client" },
	{ id: "desktop", label: "Desktop & Local Node", group: "client", desktopOnly: true },
	{ id: "models", label: "Models & Providers", group: "workspace" },
	{ id: "nodes", label: "Nodes & Fleet", group: "workspace" },
	{ id: "shortcuts", label: "Keyboard Shortcuts", group: "workspace" },
	{ id: "about", label: "About", group: "system" },
] as const;

const SECTION_SET: ReadonlySet<string> = new Set<ClientSettingsSection>(CLIENT_SETTINGS_SECTIONS.map((s) => s.id));

export function isClientSettingsSection(value: unknown): value is ClientSettingsSection {
	return typeof value === "string" && SECTION_SET.has(value);
}

function SettingsSvg({ size = 15, children }: { size?: number; children: ReactNode }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.55}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0"
			aria-hidden="true"
		>
			{children}
		</svg>
	);
}

function SectionGlyph({ section }: { section: ClientSettingsSection }) {
	switch (section) {
		case "general":
			return (
				<SettingsSvg>
					<line x1="4" y1="6" x2="20" y2="6" />
					<circle cx="9" cy="6" r="2" fill="var(--ws-shell, var(--color-sidebar))" />
					<line x1="4" y1="12" x2="20" y2="12" />
					<circle cx="15" cy="12" r="2" fill="var(--ws-shell, var(--color-sidebar))" />
					<line x1="4" y1="18" x2="20" y2="18" />
					<circle cx="11" cy="18" r="2" fill="var(--ws-shell, var(--color-sidebar))" />
				</SettingsSvg>
			);
		case "desktop":
			return (
				<SettingsSvg>
					<rect x="3" y="4" width="18" height="12" rx="2" />
					<path d="M8 20h8M12 16v4" />
				</SettingsSvg>
			);
		case "models":
			return (
				<SettingsSvg>
					<rect x="6" y="6" width="12" height="12" rx="2" />
					<path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
				</SettingsSvg>
			);
		case "nodes":
			return (
				<SettingsSvg>
					<rect x="3" y="4" width="18" height="6" rx="1.5" />
					<rect x="3" y="14" width="18" height="6" rx="1.5" />
					<path d="M7 7h.01M7 17h.01" />
				</SettingsSvg>
			);
		case "shortcuts":
			return (
				<SettingsSvg>
					<rect x="2.5" y="5.5" width="19" height="13" rx="2" />
					<path d="M6.5 9.5h.01M10.2 9.5h.01M13.8 9.5h.01M17.5 9.5h.01M8 14h8" />
				</SettingsSvg>
			);
		case "about":
			return (
				<SettingsSvg>
					<circle cx="12" cy="12" r="9" />
					<path d="M12 16v-4M12 8h.01" />
				</SettingsSvg>
			);
	}
}

function ArrowLeftGlyph() {
	return (
		<SettingsSvg size={14}>
			<path d="M15 18l-6-6 6-6" />
		</SettingsSvg>
	);
}

const THINKING_CHOICES: readonly { id: AgentThinkingLevel; label: string }[] = [
	{ id: "off", label: "Off" },
	{ id: "low", label: "Low" },
	{ id: "medium", label: "Medium" },
	{ id: "high", label: "High" },
	{ id: "xhigh", label: "XHigh" },
	{ id: "max", label: "Max" },
];

function ClientGeneralSection({
	notificationPermission,
	onEnableNotifications,
}: {
	notificationPermission?: NotificationPermission | "unsupported";
	onEnableNotifications?: () => void;
}) {
	const [prefs, setPrefs] = useState<ModelPreferences>(() => loadModelPreferences());

	const updateThinking = (thinking: AgentThinkingLevel) => {
		setPrefs((current) => saveLastSelection({ thinking }, current));
	};

	const updateTier = (serviceTier: ServiceTier) => {
		setPrefs((current) => saveLastSelection({ serviceTier }, current));
	};

	const activeThinking: AgentThinkingLevel = prefs.lastThinking ?? "medium";
	const activeTier: ServiceTier = prefs.lastServiceTier ?? "standard";
	const effectivePermission: NotificationPermission | "unsupported" =
		notificationPermission ?? (typeof Notification !== "undefined" ? Notification.permission : "unsupported");

	return (
		<div className="space-y-8" data-client-settings-panel="general">
			<AppearanceSection />

			<section className="border-t border-line pt-6" aria-labelledby="client-defaults-title" data-client-defaults-section="">
				<h2 id="client-defaults-title" className="text-[14px] font-semibold text-ink">
					New Session Defaults
				</h2>
				<p className="mt-1 max-w-[72ch] text-[13px] text-muted">
					Preferred reasoning effort and service tier preselected when starting a new Agent or Conversation thread.
				</p>

				<div className="mt-4 max-w-[820px] border-t border-line">
					<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
						<div>
							<div className="text-[13px] font-medium text-ink">Default Thinking Effort</div>
							<div className="text-[12px] text-muted">Can still be adjusted per thread in the bottom composer.</div>
						</div>
						<div className="inline-flex flex-wrap rounded-[4px] border border-line-strong bg-sidebar p-0.5" role="radiogroup" aria-label="Default thinking effort">
							{THINKING_CHOICES.map((opt) => {
								const active = activeThinking === opt.id;
								return (
									<button
										key={opt.id}
										type="button"
										role="radio"
										aria-checked={active}
										data-default-thinking={opt.id}
										onClick={() => updateThinking(opt.id)}
										className={cx(
											"h-7 rounded-[3px] px-2.5 text-[12px] font-medium transition-colors",
											active ? "bg-page text-ink shadow-xs" : "text-muted hover:text-ink",
										)}
									>
										{opt.label}
									</button>
								);
							})}
						</div>
					</div>

					<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
						<div>
							<div className="text-[13px] font-medium text-ink">Default Service Tier</div>
							<div className="text-[12px] text-muted">Controls speed vs. cost tier when supported by the provider.</div>
						</div>
						<div className="inline-flex rounded-[4px] border border-line-strong bg-sidebar p-0.5" role="radiogroup" aria-label="Default service tier">
							{SERVICE_TIERS.map((tier) => {
								const active = activeTier === tier;
								const meta = TIER_META[tier];
								return (
									<button
										key={tier}
										type="button"
										role="radio"
										aria-checked={active}
										data-default-tier={tier}
										onClick={() => updateTier(tier)}
										className={cx(
											"h-7 rounded-[3px] px-3 text-[12px] font-medium transition-colors",
											active ? "bg-page text-ink shadow-xs" : "text-muted hover:text-ink",
										)}
									>
										{meta.name}
									</button>
								);
							})}
						</div>
					</div>

					{prefs.lastModel && (
						<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
							<div>
								<div className="text-[13px] font-medium text-ink">Last Selected Model</div>
								<div className="text-[12px] text-muted">Automatically remembered across new threads in this client.</div>
							</div>
							<span className="font-mono text-[12px] text-ink" data-last-model="">
								{prefs.lastModel.provider}/{prefs.lastModel.modelId}
							</span>
						</div>
					)}
				</div>
			</section>

			<section className="border-t border-line pt-6" aria-labelledby="client-notifications-title" data-client-notifications-section="">
				<h2 id="client-notifications-title" className="text-[14px] font-semibold text-ink">
					Notifications
				</h2>
				<p className="mt-1 max-w-[72ch] text-[13px] text-muted">
					Receive desktop alerts when an agent needs approval or finishes a long-running task while the window is in the background.
				</p>
				<div className="mt-4 max-w-[820px] border-t border-line">
					<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
						<div>
							<div className="text-[13px] font-medium text-ink">Attention Alerts</div>
							<div className="text-[12px] text-muted">
								{effectivePermission === "granted"
									? "Notifications are enabled for this client."
									: effectivePermission === "denied"
										? "Notifications are blocked in your OS or browser settings."
										: effectivePermission === "unsupported"
											? "Desktop notifications are not available in this environment."
											: "Enable alerts to be notified when an agent waits for input."}
							</div>
						</div>
						{effectivePermission === "granted" ? (
							<Pill tone="green">Enabled</Pill>
						) : effectivePermission === "denied" ? (
							<Pill tone="neutral">Blocked</Pill>
						) : effectivePermission === "default" && onEnableNotifications ? (
							<button
								type="button"
								onClick={onEnableNotifications}
								data-settings-enable-notify=""
								className={cx(BUTTON.secondary, "h-7 px-3 text-[12px]")}
							>
								Turn on notifications
							</button>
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
	onSignOut,
}: {
	bridge: PikaDesktopBridge;
	onSignOut?: () => void;
}) {
	const desktop = useDesktop();
	const localNode = bridge.localNode;
	const [status, setStatus] = useState<DesktopLocalNodeStatus | null>(null);
	const [loading, setLoading] = useState(Boolean(localNode));
	const [busyAction, setBusyAction] = useState<string | null>(null);
	const [pendingControlConfirm, setPendingControlConfirm] = useState(false);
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
				setNotice(
					kind === "start"
						? "Local node service started."
						: kind === "stop"
							? "Local node service stopped."
							: "Background service installed.",
				);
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
				setNotice(`Remote desktop policy set to “${res.policy}”.`);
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
				setNotice(`Installed ${res.bundleId}.`);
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

	return (
		<div className="space-y-8" data-client-settings-panel="desktop">
			<section aria-labelledby="desktop-pairing-title" data-desktop-pairing-section="">
				<h2 id="desktop-pairing-title" className="text-[14px] font-semibold text-ink">
					Desktop Client &amp; Server
				</h2>
				<p className="mt-1 max-w-[72ch] text-[13px] text-muted">
					Connection and pairing details for this native desktop client.
				</p>

				{desktop.config?.storageWarning && (
					<div className="mt-3 max-w-[820px]">
						<Callout tone="red" title="Credential storage warning">
							<p className="text-[12.5px]">{desktop.config.storageWarning}</p>
						</Callout>
					</div>
				)}

				<div className="mt-4 max-w-[820px] border-t border-line">
					<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
						<div>
							<div className="text-[13px] font-medium text-ink">Paired Server</div>
							<div className="text-[12px] text-muted">Origin and base path this client syncs with.</div>
						</div>
						<span className="font-mono text-[12px] text-ink" data-desktop-server-origin="">
							{desktop.config?.origin
								? `${desktop.config.origin}${desktop.config.basePath && desktop.config.basePath !== "/" ? desktop.config.basePath : ""}`
								: "Not configured"}
						</span>
					</div>

					<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
						<div>
							<div className="text-[13px] font-medium text-ink">Client Name</div>
							<div className="text-[12px] text-muted">Label shown in your paired devices list.</div>
						</div>
						<span className="text-[12.5px] text-ink" data-desktop-client-name="">
							{desktop.config?.clientName || "pika Desktop"}
						</span>
					</div>

					{onSignOut && (
						<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
							<div>
								<div className="text-[13px] font-medium text-ink">Unpair Client</div>
								<div className="text-[12px] text-muted">Sign out and return to the server pairing screen.</div>
							</div>
							<button
								type="button"
								onClick={onSignOut}
								data-desktop-sign-out=""
								className={cx(BUTTON.secondary, "h-7 px-3 text-[12px]")}
							>
								Sign out &amp; unpair
							</button>
						</div>
					)}
				</div>
			</section>

			{localNode && (
				<section className="border-t border-line pt-6" aria-labelledby="desktop-local-node-title" data-desktop-local-node-section="">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div>
							<h2 id="desktop-local-node-title" className="text-[14px] font-semibold text-ink">
								Local Node Service
							</h2>
							<p className="mt-0.5 text-[12.5px] text-muted">
								Managed <code className="code-chip">pika-node</code> daemon running on this machine for local workspaces, terminals, and coding agents.
							</p>
						</div>
						<button
							type="button"
							onClick={() => void refresh()}
							disabled={busyAction !== null}
							className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}
						>
							Refresh
						</button>
					</div>

					{notice && (
						<div className="mt-3 max-w-[820px]" role="status">
							<Callout title={notice} />
						</div>
					)}
					{error && (
						<div className="mt-3 max-w-[820px]" role="alert">
							<Callout tone="red" title={error} />
						</div>
					)}

					{loading ? (
						<div className="mt-4 max-w-[820px]">
							<SkeletonLines lines={3} />
						</div>
					) : status ? (
						<div className="mt-4 max-w-[820px] border-t border-line">
							<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
								<div className="min-w-0">
									<div className="flex items-center gap-2">
										<span className="text-[13px] font-medium text-ink">Daemon Status</span>
										<span data-local-node-pill="">
											<Pill tone={status.running ? "green" : "neutral"}>
												{status.running ? "Running" : status.installed ? "Stopped" : "Not installed"}
											</Pill>
										</span>
										{status.running && status.pid && (
											<span className="font-mono text-[11.5px] text-subtle tnum">PID {status.pid}</span>
										)}
									</div>
									{status.nodeHome && (
										<div className="mt-0.5 truncate font-mono text-[11.5px] text-subtle">{status.nodeHome}</div>
									)}
									{status.startError && (
										<div className="mt-1 text-[12px] text-red">{status.startError}</div>
									)}
								</div>
								<div className="flex flex-wrap items-center gap-2">
									{status.running ? (
										localNode.stop && (
											<button
												type="button"
												disabled={busyAction !== null}
												onClick={() => void runServiceAction("stop")}
												data-local-node-stop=""
												className={cx(BUTTON.secondary, "h-7 px-3 text-[12px]")}
											>
												{busyAction === "stop" ? "Stopping…" : "Stop"}
											</button>
										)
									) : (
										localNode.start && (
											<button
												type="button"
												disabled={busyAction !== null}
												onClick={() => void runServiceAction("start")}
												data-local-node-start=""
												className={cx(BUTTON.primary, "h-7 px-3 text-[12px]")}
											>
												{busyAction === "start" ? "Starting…" : "Start"}
											</button>
										)
									)}
									{!status.installed && localNode.installService && (
										<button
											type="button"
											disabled={busyAction !== null}
											onClick={() => void runServiceAction("install")}
											data-local-node-install=""
											className={cx(BUTTON.secondary, "h-7 px-3 text-[12px]")}
										>
											{busyAction === "install" ? "Installing…" : "Install background service"}
										</button>
									)}
								</div>
							</div>

							{localNode.setStopOnQuit && (
								<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
									<div>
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

							{localNode.setDesktopPolicy && (
								<div className="border-b border-line py-3">
									<div className="flex flex-wrap items-center justify-between gap-3">
										<div>
											<div className="text-[13px] font-medium text-ink">Remote Desktop Access</div>
											<div className="text-[12px] text-muted">
												{DESKTOP_POLICY_OPTIONS.find((item) => item.id === currentPolicy)?.description}
											</div>
										</div>
										<div
											className="inline-flex rounded-[4px] border border-line-strong bg-sidebar p-0.5"
											role="radiogroup"
											aria-label="Remote desktop access policy"
										>
											{DESKTOP_POLICY_OPTIONS.map((opt) => {
												const active = currentPolicy === opt.id;
												return (
													<button
														key={opt.id}
														type="button"
														role="radio"
														aria-checked={active}
														disabled={busyAction !== null}
														data-desktop-policy-option={opt.id}
														onClick={() => {
															if (opt.id === currentPolicy) {
																setPendingControlConfirm(false);
																return;
															}
															if (opt.id === "control") {
																setPendingControlConfirm(true);
																return;
															}
															setPendingControlConfirm(false);
															void applyDesktopPolicy(opt.id, false);
														}}
														className={cx(
															"h-7 rounded-[3px] px-2.5 text-[12px] font-medium transition-colors",
															active ? "bg-page text-ink shadow-xs" : "text-muted hover:text-ink",
														)}
													>
														{opt.label}
													</button>
												);
											})}
										</div>
									</div>

									{pendingControlConfirm && (
										<div
											className="mt-3 flex flex-wrap items-center justify-between gap-3 border-l-2 border-yellow-glyph bg-sidebar/60 px-3 py-2.5 text-[12.5px]"
											data-desktop-policy-confirm=""
										>
											<span className="text-ink">
												Enabling <strong>Full control</strong> allows authorized clients to move the pointer and type on this machine during a human control lease.
											</span>
											<div className="flex shrink-0 items-center gap-2">
												<button
													type="button"
													disabled={busyAction !== null}
													onClick={() => void applyDesktopPolicy("control", true)}
													data-desktop-policy-confirm-accept=""
													className={cx(BUTTON.primary, "h-7 px-3 text-[12px]")}
												>
													Enable full control
												</button>
												<button
													type="button"
													disabled={busyAction !== null}
													onClick={() => setPendingControlConfirm(false)}
													className={cx(BUTTON.secondary, "h-7 px-2.5 text-[12px]")}
												>
													Cancel
												</button>
											</div>
										</div>
									)}
								</div>
							)}

							{rtcHelper && rtcHelper.supported && (
								<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
									<div className="min-w-0">
										<div className="flex items-center gap-2">
											<span className="text-[13px] font-medium text-ink">Screen Capture Helper</span>
											<Pill tone={rtcHelper.installed && rtcHelper.plistValid ? "green" : "neutral"}>
												{rtcHelper.installed && rtcHelper.plistValid ? "Installed" : "Not installed"}
											</Pill>
										</div>
										<div className="mt-0.5 truncate font-mono text-[11.5px] text-subtle">{rtcHelper.bundleId}</div>
									</div>
									{(!rtcHelper.installed || !rtcHelper.plistValid) && localNode.installRtcHelper && (
										<button
											type="button"
											disabled={busyAction !== null}
											onClick={() => void installRtcHelper()}
											data-local-node-install-rtc=""
											className={cx(BUTTON.secondary, "h-7 px-3 text-[12px]")}
										>
											{busyAction === "rtcHelper" ? "Installing…" : "Install helper"}
										</button>
									)}
								</div>
							)}

							{status.lingerGuidance && (
								<div className="border-b border-line py-3 text-[12.5px] text-muted">
									<span className="font-medium text-ink">Systemd linger ({status.lingerStatus}): </span>
									{status.lingerGuidance}
								</div>
							)}

							{status.nodeFingerprint && (
								<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
									<div className="text-[13px] font-medium text-ink">Node Key Fingerprint</div>
									<span className="font-mono text-[11.5px] text-subtle">{status.nodeFingerprint}</span>
								</div>
							)}
						</div>
					) : null}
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
	onSignOut,
}: {
	version?: string;
	revision?: string;
	socket?: string;
	onlineNodes?: number;
	totalNodes?: number;
	renderer?: Renderer;
	onDocs?: () => void;
	onSignOut?: () => void;
}) {
	const desktop = useDesktop();
	const clientRuntime = desktop.bridge ? `Pika Desktop (${desktop.bridge.platform})` : "Pika Web Client";

	return (
		<div className="space-y-6" data-client-settings-panel="about">
			<section aria-labelledby="client-about-title">
				<h2 id="client-about-title" className="text-[14px] font-semibold text-ink">
					About Pika
				</h2>
				<p className="mt-1 max-w-[72ch] text-[13px] text-muted">
					Client runtime, server version, and live transport diagnostics.
				</p>

				<div className="mt-4 max-w-[820px] border-t border-line">
					<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
						<span className="text-[13px] font-medium text-ink">Client Runtime</span>
						<span className="font-mono text-[12px] text-muted">{clientRuntime}</span>
					</div>

					<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
						<span className="text-[13px] font-medium text-ink">Server Version</span>
						<span className="font-mono text-[12px] text-muted">
							{version ? `pika ${version}` : "—"}
							{revision ? ` (${revision.slice(0, 8)})` : ""}
						</span>
					</div>

					{socket && (
						<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
							<span className="text-[13px] font-medium text-ink">Connection</span>
							<span className="text-[12.5px] text-muted tnum">
								{socket === "open" ? "Connected" : socket}
								{typeof totalNodes === "number" ? ` (${onlineNodes ?? 0} of ${totalNodes} nodes online)` : ""}
							</span>
						</div>
					)}

					<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
						<span className="text-[13px] font-medium text-ink">Terminal Renderer</span>
						<span className="font-mono text-[12px] text-muted">{renderer ? `DOM fallback (${renderer})` : "WebGL"}</span>
					</div>
				</div>

				<div className="mt-5 flex flex-wrap items-center gap-2">
					{onDocs && (
						<button type="button" onClick={onDocs} className={cx(BUTTON.secondary, "h-8 px-3 text-[12.5px]")}>
							Documentation
						</button>
					)}
					{onSignOut && (
						<button type="button" onClick={onSignOut} className={cx(BUTTON.quiet, "h-8 px-3 text-[12.5px]")}>
							Sign out
						</button>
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
	darwinDesktop?: boolean;
	workspace?: SettingsWorkspaceContext;
	notificationPermission?: NotificationPermission | "unsupported";
	onEnableNotifications?: () => void;
	version?: string;
	revision?: string;
	socket?: string;
	onlineNodes?: number;
	totalNodes?: number;
	renderer?: Renderer;
	onDocs?: () => void;
	onSignOut?: () => void;
}

const SECTION_HEADINGS: Readonly<Record<ClientSettingsSection, { title: string; subtitle: string }>> = {
	general: {
		title: "General & Appearance",
		subtitle: "Theme, new session defaults, and desktop notifications for this client.",
	},
	desktop: {
		title: "Desktop & Local Node",
		subtitle: "Server pairing, managed local pika-node daemon, and remote desktop permissions.",
	},
	models: {
		title: "Models & Providers",
		subtitle: "Synced Magpie model configuration and optional per-node direct provider logins.",
	},
	nodes: {
		title: "Nodes & Fleet",
		subtitle: "Machines paired to your account and live end-to-end encrypted node channels.",
	},
	shortcuts: {
		title: "Keyboard Shortcuts",
		subtitle: "Inspect workspace keybindings or customize them for this client.",
	},
	about: {
		title: "About",
		subtitle: "Runtime details, server build metadata, and connection diagnostics.",
	},
};

export function ClientSettingsView({
	section,
	onSelectSection,
	onClose,
	darwinDesktop = false,
	workspace,
	notificationPermission,
	onEnableNotifications,
	version,
	revision,
	socket,
	onlineNodes,
	totalNodes,
	renderer,
	onDocs,
	onSignOut,
}: ClientSettingsViewProps) {
	const desktop = useDesktop();
	const hasDesktopBridge = Boolean(desktop.bridge);
	const rootRef = useRef<HTMLDivElement>(null);
	const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);

	const visibleSections = useMemo(
		() => CLIENT_SETTINGS_SECTIONS.filter((item) => !item.desktopOnly || hasDesktopBridge),
		[hasDesktopBridge],
	);

	const activeSection: ClientSettingsSection =
		section === "desktop" && !hasDesktopBridge ? "general" : section;

	// Pull keyboard focus into the overlay so keys don't leak into an underlying terminal.
	useEffect(() => {
		rootRef.current?.focus({ preventScroll: true });
	}, []);

	// Close cleanly on Esc unless a nested modal dialog or editable input is handling it.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
			if (document.querySelector("[role='dialog'][aria-modal='true'], [data-base-ui-portal] [role='dialog']")) return;
			const target = event.target as HTMLElement | null;
			if (
				target &&
				(target.tagName === "INPUT" ||
					target.tagName === "TEXTAREA" ||
					target.tagName === "SELECT" ||
					target.isContentEditable)
			) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose]);

	const clientItems = visibleSections.filter((item) => item.group === "client");
	const workspaceItems = visibleSections.filter((item) => item.group === "workspace");
	const systemItems = visibleSections.filter((item) => item.group === "system");
	const heading = SECTION_HEADINGS[activeSection];

	const renderNavRow = (item: NavItemMeta) => {
		const active = activeSection === item.id;
		return (
			<button
				key={item.id}
				type="button"
				aria-current={active ? "page" : undefined}
				data-client-settings-nav={item.id}
				data-active={active ? "true" : undefined}
				onClick={() => onSelectSection(item.id)}
				className={cx(
					"flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[12px] outline-none ws-nav-row focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
					active && "font-medium text-ink",
				)}
			>
				<span className={cx("shrink-0", active ? "text-ink" : "opacity-65")}>
					<SectionGlyph section={item.id} />
				</span>
				<span className="min-w-0 flex-1 truncate">{item.label}</span>
			</button>
		);
	};

	return (
		<div
			ref={rootRef}
			tabIndex={-1}
			role="region"
			aria-label="Client settings"
			data-client-settings={activeSection}
			className="absolute inset-0 z-40 flex min-h-0 min-w-0 overflow-hidden bg-[var(--ws-shell,var(--color-sidebar))] text-ink outline-none"
		>
			{/* Dedicated Client Settings sidebar (Linear / Codex layout) */}
			<aside
				aria-label="Client settings sections"
				data-client-settings-sidebar=""
				className="hidden w-[236px] shrink-0 flex-col border-r border-[var(--ws-line,var(--color-line))] bg-[var(--ws-shell,var(--color-sidebar))] select-none md:flex"
			>
				{darwinDesktop && <div className="h-10 shrink-0" data-electron-drag="" aria-hidden="true" />}

				<div className={cx("flex shrink-0 items-center justify-between gap-2 px-2.5", darwinDesktop ? "h-9" : "h-10")}>
					<button
						type="button"
						onClick={onClose}
						data-settings-close=""
						className="inline-flex h-7 items-center gap-1.5 rounded-[4px] px-1.5 text-[12.5px] font-medium text-muted transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
					>
						<ArrowLeftGlyph />
						<span>Back to workspace</span>
					</button>
					<kbd className="rounded-[3px] border border-line bg-page/60 px-1.5 py-0.5 font-mono text-[10.5px] text-subtle">Esc</kbd>
				</div>

				<nav className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 pt-2 pb-4" aria-label="Settings navigation">
					<div>
						<div className="px-2 pb-1 text-[11px] font-medium text-subtle">Client</div>
						<div className="space-y-0.5">{clientItems.map(renderNavRow)}</div>
					</div>

					<div className="border-t border-line pt-3">
						<div className="px-2 pb-1 text-[11px] font-medium text-subtle">Workspace</div>
						<div className="space-y-0.5">{workspaceItems.map(renderNavRow)}</div>
					</div>

					<div className="border-t border-line pt-3">
						<div className="px-2 pb-1 text-[11px] font-medium text-subtle">System</div>
						<div className="space-y-0.5">{systemItems.map(renderNavRow)}</div>
					</div>
				</nav>
			</aside>

			{/* Right content canvas */}
			<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-page text-ink">
				{/* Mobile / narrow viewport bar */}
				<div
					className={cx(
						"flex shrink-0 items-center gap-2 border-b border-line bg-[var(--ws-shell,var(--color-sidebar))] px-3 py-2 md:hidden",
						darwinDesktop && "pt-10",
					)}
					{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
				>
					<button
						type="button"
						onClick={onClose}
						aria-label="Back to workspace"
						className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[4px] px-2 text-[12px] font-medium text-muted hover:bg-hover hover:text-ink"
					>
						<ArrowLeftGlyph />
						<span>Back</span>
					</button>
					<div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
						{visibleSections.map((item) => {
							const active = activeSection === item.id;
							return (
								<button
									key={item.id}
									type="button"
									onClick={() => onSelectSection(item.id)}
									className={cx(
										"h-7 shrink-0 rounded-[4px] px-2 text-[12px] font-medium transition-colors",
										active ? "bg-page text-ink" : "text-muted hover:text-ink",
									)}
								>
									{item.label}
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
						<div className="mx-auto w-full max-w-[880px] px-6 pt-5 pb-20 sm:px-8">
							<header className="border-b border-line pb-4">
								<h1 className="text-[18px] font-semibold tracking-[-0.015em] text-ink">{heading.title}</h1>
								<p className="mt-1 text-[13px] text-muted">{heading.subtitle}</p>
							</header>

							<div className="mt-6">
								{activeSection === "general" ? (
									<ClientGeneralSection
										{...(notificationPermission ? { notificationPermission } : {})}
										{...(onEnableNotifications ? { onEnableNotifications } : {})}
									/>
								) : activeSection === "desktop" && desktop.bridge ? (
									<DesktopLocalNodeSection
										bridge={desktop.bridge}
										{...(onSignOut ? { onSignOut } : {})}
									/>
								) : activeSection === "models" ? (
									<div data-client-settings-panel="models">
										<MagpieSettingsSection onSynced={workspace?.onRefreshAllModels} />
										<DirectProvidersSection workspace={workspace} />
									</div>
								) : activeSection === "nodes" ? (
									<div data-client-settings-panel="nodes">
										<NodesFleetSection workspace={workspace} />
									</div>
								) : activeSection === "shortcuts" ? (
									<div className="max-w-[720px]" data-client-settings-panel="shortcuts">
										<KeysHelpContent />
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
										{...(onSignOut ? { onSignOut } : {})}
									/>
								)}
							</div>
						</div>
					</ScrollRootContext.Provider>
				</div>
			</div>
		</div>
	);
}
