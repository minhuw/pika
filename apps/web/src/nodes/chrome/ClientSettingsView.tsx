/**
 * Unified full-window Settings shell for Pika (Graphite Flat Compact — `docs/specs/DESIGN_SYSTEM.md`).
 * Powers both the Workspace overlay and standalone `/settings/:section` routes.
 */

import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useMe } from "../../components/AuthGate";
import { Icon, type IconName, uiIcon } from "../../components/icons";
import { Keycap } from "../../components/Keycap";
import { ScrollRootContext, SettingsFooterContext } from "../../components/Layout";
import { AccountSessionsSection } from "../../components/settings/AccountSessionsSection";
import { CloudMcpSettingsSection } from "../../components/settings/CloudSettingsSections";
import { LicensesSection } from "../../components/settings/LicensesSection";
import { NodesSettingsSection } from "../../components/settings/NodesSettingsSection";
import { ResponseLanguageSection } from "../../components/settings/ResponseLanguageSection";
import { SessionDefaultsSection } from "../../components/settings/SessionDefaultsSection";
import { AppearanceSection, PublishingDataSection, type SettingsWorkspaceContext } from "../../components/settings/SettingsSections";
import { PROVIDERS_SETTINGS_KEY, UnifiedProvidersSection } from "../../components/settings/UnifiedProvidersSection";
import { Badge, Callout, cn, Disclosure, Pressable, Row, RowList, SkeletonLines, Switch } from "../../components/ui";
import { Button, IconButton } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import { useToast } from "../../components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group";
import { useApi } from "../../lib/api";
import { useCopyFeedback } from "../../lib/clipboard";
import {
	type DesktopLocalNodePolicy,
	type DesktopLocalNodeStatus,
	type DesktopUpdateState,
	describeLocalNodeLinkIssue,
	type PikaDesktopBridge,
	useDesktop,
	useDesktopUpdater,
} from "../../lib/desktop";
import { hasCloudConversationsFeature, useHealth } from "../../lib/relay";
import { NodeRequestError } from "../channel";
import type { NodesSnapshot } from "../client";
import { formatQuotaPercent, formatQuotaReset, quotaSeverityTone } from "../client/magpie-quota";
import type { MagpieQuotaReport } from "../contract";
import { setDesktopNotificationsEnabled, useDesktopNotificationsEnabled } from "../desktopNotificationPreferences";
import { KeysHelpContent } from "../KeysHelp";
import { useCoversThreads } from "../onScreen";
import type { Renderer } from "../renderer";
import { useOptionalWorkspaceRuntime } from "../runtime";
import { errorMessage } from "../workspace/threadCanvasHooks";
import { WORKSPACE_ROOT } from "./tokens";

export type ClientSettingsSection =
	| "general"
	| "appearance"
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
	{ id: "appearance", label: "Appearance", icon: "appearance", group: "client" },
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
	cloudOnly?: boolean;
}

const SETTINGS_SEARCH_INDEX: readonly SearchEntry[] = [
	{
		id: "theme",
		section: "appearance",
		title: "Color theme",
		description: "Light, Dark, or System appearance",
		keywords: "appearance dark light system color theme",
	},
	{
		id: "response-language",
		section: "general",
		title: "Response language",
		description: "Default reply language for new Agents, Conversations, and Bots",
		keywords: "language locale response reply chinese english japanese korean 简体中文 繁體中文 中文 语言",
	},
	{
		id: "notifications",
		section: "general",
		title: "Attention alerts",
		description: "Desktop notifications when agents wait for approval",
		keywords: "notifications alerts bell desktop",
	},
	{
		id: "licenses",
		section: "general",
		title: "Third-party licenses",
		description: "Licenses of the fonts and components included in pika",
		keywords: "licenses open source fonts typst notice copyright legal",
	},
	{
		id: "default-model",
		section: "models",
		title: "Default model & favorites",
		description: "Preselected model and starred quick-picks for new agents and conversations",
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
		title: "Model Providers",
		description: "Unified tenant-level Magpie Gateway and direct providers for Cloud and paired nodes",
		keywords: "model providers magpie cloud gateway direct anthropic openai google api key vault sync url conversations nodes",
	},
	{
		id: "magpie-quota",
		section: "models",
		title: "Magpie Subscription Quota",
		description: "Live remaining provider and subscription quota windows and reset times",
		keywords: "magpie quota subscription limit remaining reset usage allowance",
	},
	{
		id: "cloud-mcp",
		section: "models",
		cloudOnly: true,
		title: "Remote Cloud MCP Servers",
		description: "Allowlisted remote HTTPS Streamable HTTP MCP servers for Cloud Conversations",
		keywords: "cloud mcp remote servers streamable http tools",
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
		description: "Client runtime, desktop updates, server version, and terminal renderer",
		keywords: "version revision webgl diagnostics runtime about update auto-update desktop",
	},
];

const NOTIFICATION_COPY: Readonly<
	Record<NotificationPermission | "unsupported", { desc: string; pill?: { tone: "green" | "neutral"; label: string } }>
> = {
	granted: { desc: "Desktop alerts are enabled when an agent needs approval or finishes.", pill: { tone: "green", label: "Enabled" } },
	denied: { desc: "Notifications are blocked in your OS or browser settings.", pill: { tone: "neutral", label: "Blocked" } },
	unsupported: { desc: "Desktop notifications are not available in this environment.", pill: { tone: "neutral", label: "Unavailable" } },
	default: { desc: "Notify when an agent waits for approval or finishes a long run." },
};

const DESKTOP_POLICY_OPTIONS: readonly { id: DesktopLocalNodePolicy; label: string; description: string }[] = [
	{ id: "off", label: "Off", description: "Disable remote screen streaming and input." },
	{ id: "view", label: "View only", description: "Allow viewing this screen without remote mouse or keyboard input." },
	{ id: "control", label: "Full control", description: "Allow viewing and explicit human-leased remote mouse/keyboard control." },
];

const SERVICE_SUCCESS_MSG: Readonly<Record<"start" | "stop" | "install" | "reload", string>> = {
	start: "Local node service started.",
	stop: "Local node service stopped.",
	install: "Background service installed.",
	reload: "Local node reloaded.",
};

const SECTION_HEADINGS: Readonly<Record<ClientSettingsSection, { title: string; subtitle: string }>> = {
	general: { title: "General", subtitle: "Response language and desktop notification preferences for this client." },
	appearance: { title: "Appearance", subtitle: "Color theme and display preferences for this client." },
	shortcuts: { title: "Keyboard Shortcuts", subtitle: "Click any keybinding to record a new shortcut, or toggle raw JSON." },
	desktop: { title: "Desktop & Local Node", subtitle: "Managed local pika-node daemon and remote desktop permissions." },
	models: {
		title: "Models & Providers",
		subtitle: "New agent and conversation defaults and unified tenant-level model providers synced across Cloud and paired nodes.",
	},
	nodes: { title: "Nodes", subtitle: "Machines paired to your account, permissions, authorized clients, and node tools." },
	publishing: { title: "Publishing & Data", subtitle: "Public gallery visibility, project deletion, and adopting local repositories." },
	sessions: { title: "Account & Sessions", subtitle: "Desktop server pairing and active browser sessions." },
	about: { title: "About", subtitle: "Client runtime, server build metadata, and live transport diagnostics." },
};

const NAV_ROW_CLS =
	"flex h-7 w-full items-center gap-2 rounded-xs px-2 text-left text-meta text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink data-active:bg-nav-active data-active:font-medium data-active:text-ink aria-current:bg-nav-active aria-current:text-ink";

const EMPTY_RUNTIME_SNAPSHOT: NodesSnapshot = { status: "loading", nodes: [] };
const noopSubscribe = () => () => {};
const getEmptyRuntimeSnapshot = () => EMPTY_RUNTIME_SNAPSHOT;

function formatQuotaTimestamp(ts: number): string {
	try {
		return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	} catch {
		return "";
	}
}

function MagpieQuotaSection({ workspace, refreshSignal }: { workspace?: SettingsWorkspaceContext; refreshSignal: number }) {
	const api = useApi();
	const runtime = useOptionalWorkspaceRuntime();
	const client = workspace?.client ?? runtime?.client ?? null;
	const hasExternalNodes = workspace?.nodes !== undefined;
	const canSubscribe = !hasExternalNodes && typeof client?.subscribe === "function" && typeof client?.getSnapshot === "function";
	const runtimeSnapshot = useSyncExternalStore(
		canSubscribe ? client.subscribe : noopSubscribe,
		canSubscribe ? client.getSnapshot : getEmptyRuntimeSnapshot,
	);
	const allNodes = workspace?.nodes ?? runtimeSnapshot.nodes;
	const canFetchQuota = typeof client?.fetchMagpieQuota === "function";
	const quotaNodes = useMemo(
		() =>
			canFetchQuota
				? allNodes.filter((n) => {
						if (n.link.kind !== "ready") return false;
						return typeof client.hasCapability === "function"
							? client.hasCapability(n.info.id, "magpie-quota")
							: n.link.welcome.capabilities.includes("magpie-quota");
					})
				: [],
		[allNodes, canFetchQuota, client],
	);
	const providersQuery = useQuery({
		queryKey: PROVIDERS_SETTINGS_KEY,
		queryFn: () => api.providersSettings(),
		enabled: Boolean(client && quotaNodes.length > 0),
		retry: false,
	});
	const hasConfiguredMagpie = useMemo(() => {
		const tenantProviders = providersQuery.data?.providers ?? [];
		if (tenantProviders.some((p) => p.kind === "magpie" && p.enabled)) return true;
		if ((workspace?.providers ?? []).some((p) => p.providerId === "magpie" && p.models.length > 0)) return true;
		return false;
	}, [providersQuery.data?.providers, workspace?.providers]);
	const knownUnconfigured = providersQuery.isSuccess && !hasConfiguredMagpie;
	const waitingForProviders = providersQuery.isPending;

	const nodeSelectId = useId();
	const nodeItems = useMemo(() => quotaNodes.map((n) => ({ value: n.info.id, label: n.info.name })), [quotaNodes]);
	const [selectedNodeId, setSelectedNodeId] = useState<string>(() => quotaNodes[0]?.info.id ?? "");
	const [report, setReport] = useState<MagpieQuotaReport | null>(null);
	const [loading, setLoading] = useState(false);
	const [errorCode, setErrorCode] = useState<string | null>(null);
	const [errorText, setErrorText] = useState<string | null>(null);
	const [unsupported, setUnsupported] = useState(false);

	useEffect(() => {
		if (quotaNodes.length > 0 && !quotaNodes.some((n) => n.info.id === selectedNodeId)) {
			setSelectedNodeId(quotaNodes[0]!.info.id);
		}
	}, [quotaNodes, selectedNodeId]);

	const activeNode = quotaNodes.find((n) => n.info.id === selectedNodeId) ?? quotaNodes[0];
	const activeNodeId = activeNode?.info.id;

	const loadQuota = useCallback(
		async (force: boolean, signal?: AbortSignal) => {
			if (!client || !activeNodeId || typeof client.fetchMagpieQuota !== "function") return;
			if (!force) {
				setReport(typeof client.peekMagpieQuota === "function" ? (client.peekMagpieQuota(activeNodeId) ?? null) : null);
			}
			setLoading(true);
			setErrorCode(null);
			setErrorText(null);
			setUnsupported(false);
			try {
				const next = await client.fetchMagpieQuota(activeNodeId, { force, ...(signal ? { signal } : {}) });
				if (signal?.aborted) return;
				if (!next) {
					setReport(null);
					setUnsupported(true);
				} else {
					setReport(next);
				}
			} catch (cause) {
				if (signal?.aborted) return;
				setReport(null);
				if (cause instanceof NodeRequestError) {
					setErrorCode(cause.code);
					setErrorText(cause.message);
				} else {
					setErrorCode("quota_unavailable");
					setErrorText(errorMessage(cause));
				}
			} finally {
				if (!signal?.aborted) setLoading(false);
			}
		},
		[activeNodeId, client],
	);

	useEffect(() => {
		if (!client || !activeNodeId || waitingForProviders) return;
		if (knownUnconfigured) {
			setReport(null);
			setErrorCode(null);
			setErrorText(null);
			setLoading(false);
			setUnsupported(false);
			return;
		}
		const controller = new AbortController();
		void loadQuota(refreshSignal > 0, controller.signal);
		return () => controller.abort();
	}, [activeNodeId, client, knownUnconfigured, loadQuota, refreshSignal, waitingForProviders]);

	if (!client || !activeNode || unsupported) return null;

	const updatedAtLabel = report ? formatQuotaTimestamp(report.fetchedAt) : "";

	return (
		<section className="border-t border-line pt-3" aria-labelledby="magpie-quota-title" data-magpie-quota-section="">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<h2 id="magpie-quota-title" className="text-meta font-semibold text-subtle">
						Magpie Subscription Quota
					</h2>
					{updatedAtLabel && (
						<span className="text-meta text-subtle tnum" data-magpie-quota-updated="">
							Updated {updatedAtLabel}
						</span>
					)}
				</div>
				<div className="flex items-center gap-2">
					{quotaNodes.length > 1 && (
						<Select
							items={nodeItems}
							value={activeNode.info.id}
							onValueChange={(next) => {
								if (next) setSelectedNodeId(next);
							}}
						>
							<SelectTrigger
								id={nodeSelectId}
								size="sm"
								aria-label="Select node for Magpie quota"
								data-magpie-quota-node-select=""
								className="w-auto min-w-[132px]"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{quotaNodes.map((node) => (
									<SelectItem key={node.info.id} value={node.info.id}>
										{node.info.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					)}
					<IconButton
						type="button"
						size="icon-xs"
						label="Refresh Magpie quota"
						tooltip={
							knownUnconfigured
								? "Configure a Magpie Gateway provider to refresh quota"
								: loading
									? "Refreshing quota…"
									: "Refresh Magpie quota"
						}
						disabled={loading || waitingForProviders || knownUnconfigured}
						onClick={() => void loadQuota(true)}
						data-magpie-quota-refresh=""
					>
						<Icon name="refresh" {...uiIcon(14)} />
					</IconButton>
				</div>
			</div>

			<p className="mt-0.5 text-meta text-subtle">Subscription usage reported by {activeNode.info.name}.</p>

			{(loading && !report) || waitingForProviders ? (
				<div className="mt-3" data-magpie-quota-loading="">
					<SkeletonLines lines={2} />
				</div>
			) : knownUnconfigured || errorCode === "magpie_unconfigured" ? (
				<div className="mt-3 border-y border-line py-3 text-meta text-muted" data-magpie-quota-unconfigured="">
					Magpie is not configured on {activeNode.info.name}. Configure a Magpie Gateway provider in Model Providers above to view
					subscription quota.
				</div>
			) : errorText ? (
				<div className="mt-3" data-magpie-quota-error="">
					<Callout tone="neutral" title="Quota unavailable">
						<div className="flex flex-wrap items-center justify-between gap-2 text-meta">
							<span className="text-muted">{errorText}</span>
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={loading}
								onClick={() => void loadQuota(true)}
								data-magpie-quota-retry=""
							>
								Retry
							</Button>
						</div>
					</Callout>
				</div>
			) : report && report.groups.length === 0 ? (
				<div className="mt-3 border-y border-line py-3 text-meta text-muted" data-magpie-quota-empty="">
					No subscription quota data reported by Magpie.
				</div>
			) : report ? (
				<div className="mt-3 border-t border-line" data-magpie-quota-groups="">
					{report.groups.map((group, groupIndex) => (
						<div key={`${group.provider}-${groupIndex}`} data-magpie-quota-group={group.provider} className="border-b border-line py-3">
							<div className="flex flex-wrap items-center gap-2">
								<span className="text-ui font-medium text-ink">{group.provider}</span>
								{group.shared && (
									<Badge variant="neutral">
										<span data-magpie-quota-shared="">Shared limit</span>
									</Badge>
								)}
								{group.uncertain && (
									<Badge variant="yellow">
										<span data-magpie-quota-uncertain="">{group.cards.length > 0 ? "Provider-level" : "Unknown"}</span>
									</Badge>
								)}
							</div>

							{group.note && <p className="mt-0.5 text-talk text-muted">{group.note}</p>}

							{group.cards.length > 0 && (
								<div className="mt-2 space-y-2.5">
									{group.cards.map((card, cardIndex) => (
										<div key={`${card.label}-${cardIndex}`} className="space-y-1">
											<div className="text-meta font-medium text-subtle">{card.label}</div>
											{card.windows.length === 0 ? (
												<div className="text-meta text-subtle">No current window reading.</div>
											) : (
												<div className="space-y-1">
													{card.windows.map((win, winIndex) => {
														const pctText = formatQuotaPercent(win.remaining, win.unlimited, false);
														const resetText = formatQuotaReset(win.resetsAt);
														const tone = quotaSeverityTone(win.remaining, win.unlimited, group.uncertain);
														const barPct = win.unlimited
															? 100
															: win.remaining !== undefined
																? Math.max(0, Math.min(100, win.remaining))
																: undefined;
														return (
															<div
																key={`${win.label}-${winIndex}`}
																data-magpie-quota-window={win.label}
																className="flex flex-wrap items-center justify-between gap-2 py-0.5 text-meta"
															>
																<div className="flex min-w-0 items-center gap-2">
																	<span className="truncate text-ink">{win.label}</span>
																	{win.credits && <span className="text-meta text-subtle">Credits may apply</span>}
																</div>
																<div className="flex shrink-0 items-center gap-2.5">
																	{barPct !== undefined && (
																		<span className="inline-flex h-1.5 w-16 overflow-hidden rounded-full bg-soft" aria-hidden="true">
																			<span
																				className={cn(
																					"h-full rounded-full transition-[width] duration-[180ms]",
																					tone === "red"
																						? "bg-red"
																						: tone === "yellow"
																							? "bg-yellow"
																							: tone === "green"
																								? "bg-green"
																								: "bg-subtle/60",
																				)}
																				style={{ width: `${barPct}%` }}
																			/>
																		</span>
																	)}
																	<span
																		data-magpie-quota-remaining=""
																		className={cn(
																			"min-w-[44px] text-right font-mono text-meta font-medium tnum",
																			tone === "red"
																				? "text-red"
																				: tone === "yellow"
																					? "text-yellow"
																					: tone === "green"
																						? "text-ink"
																						: "text-muted",
																		)}
																	>
																		{pctText}
																	</span>
																	<span data-magpie-quota-reset="" className="min-w-[84px] text-right text-meta text-subtle tnum">
																		{resetText ? `Resets ${resetText}` : "Reset unknown"}
																	</span>
																</div>
															</div>
														);
													})}
												</div>
											)}
										</div>
									))}
								</div>
							)}

							{group.models.length > 0 && (
								<div className="mt-2 truncate font-mono text-meta text-subtle" title={group.models.join(", ")}>
									Models: {group.models.slice(0, 8).join(", ")}
									{group.models.length > 8 ? ` +${group.models.length - 8} more` : ""}
								</div>
							)}
						</div>
					))}
				</div>
			) : null}
		</section>
	);
}

function ClientGeneralSection({
	notificationPermission,
	onEnableNotifications,
	onFeedback,
}: {
	notificationPermission?: NotificationPermission | "unsupported";
	onEnableNotifications?: () => void;
	onFeedback?: (message: string) => void;
}) {
	const perm: NotificationPermission | "unsupported" =
		notificationPermission ?? (typeof Notification !== "undefined" ? Notification.permission : "unsupported");
	const meta = NOTIFICATION_COPY[perm];

	return (
		<div className="space-y-8" data-client-settings-panel="general">
			<ResponseLanguageSection onFeedback={onFeedback} />

			<section aria-labelledby="client-notifications-title" data-client-notifications-section="">
				<h2 id="client-notifications-title" className="text-ui font-semibold text-ink">
					Notifications
				</h2>
				<RowList topBorder className="mt-3">
					<Row
						title="Attention alerts"
						description={meta.desc}
						right={
							meta.pill ? (
								<Badge variant={meta.pill.tone}>{meta.pill.label}</Badge>
							) : onEnableNotifications ? (
								<Button type="button" variant="secondary" onClick={onEnableNotifications} data-settings-enable-notify="">
									<Icon name="bell" {...uiIcon(14)} />
									<span>Enable</span>
								</Button>
							) : (
								<Badge variant="neutral">Unavailable</Badge>
							)
						}
					/>
				</RowList>
			</section>

			<LicensesSection />
		</div>
	);
}

/** Desktop-only toggle: OS notifications for work waiting on the owner, plus the Dock badge count. */
function DesktopNotificationsRow() {
	const enabled = useDesktopNotificationsEnabled();
	return (
		<section aria-labelledby="desktop-notifications-title" data-desktop-notifications-section="">
			<h2 id="desktop-notifications-title" className="text-ui font-semibold text-ink">
				Notifications &amp; Dock badge
			</h2>
			<RowList topBorder className="mt-3">
				<Row
					title="Desktop notifications & Dock badge"
					description="Notify when an agent waits for you or finishes, and show the waiting count on the Dock icon."
					right={
						<Switch
							checked={enabled}
							aria-label="Desktop notifications & Dock badge"
							data-desktop-notifications-toggle=""
							onCheckedChange={(next) => setDesktopNotificationsEnabled(next)}
						/>
					}
				/>
			</RowList>
		</section>
	);
}

function DesktopLocalNodeSection({ bridge, onFeedback }: { bridge: PikaDesktopBridge; onFeedback?: (message: string) => void }) {
	const desktop = useDesktop();
	const health = useHealth();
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
			setStatus(await localNode.getStatus());
			setError(null);
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setLoading(false);
		}
	}, [localNode]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const emitSuccess = (msg: string) => (onFeedback ? onFeedback(msg) : setNotice(msg));

	const runLocalAction = async (actionKey: string, task: () => Promise<void>) => {
		setBusyAction(actionKey);
		setError(null);
		setNotice(null);
		try {
			await task();
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setBusyAction(null);
		}
	};

	const runServiceAction = (kind: "start" | "stop" | "install" | "reload") => {
		if (!localNode) return;
		void runLocalAction(kind, async () => {
			const res =
				kind === "start" ? await localNode.start?.() : kind === "stop" ? await localNode.stop?.() : await localNode.installService?.();
			if (res?.status) setStatus(res.status);
			if (res && !res.ok) setError(res.error ?? `Failed to ${kind} local node.`);
			else if (res?.deferredRestart) {
				const deferredMsg =
					res.deferredReason === "active-runs"
						? typeof res.activeRuns === "number" && res.activeRuns > 0
							? `Reload deferred while ${res.activeRuns} active ${res.activeRuns === 1 ? "session is" : "sessions are"} running.`
							: "Reload deferred while active sessions are running."
						: res.deferredReason === "unconfirmed-idle"
							? "Reload deferred until the local node can be confirmed idle."
							: (res.deferredReason ?? "Restart deferred until active sessions finish.");
				setNotice(deferredMsg);
			} else emitSuccess(SERVICE_SUCCESS_MSG[kind]);
		});
	};

	const toggleStopOnQuit = (next: boolean) => {
		if (!localNode?.setStopOnQuit) return;
		void runLocalAction("stopOnQuit", async () => {
			const saved = await localNode.setStopOnQuit!(next);
			setStatus((prev) => (prev ? { ...prev, stopLocalNodeOnQuit: saved } : prev));
			onFeedback?.(saved ? "Local node stops when quitting app" : "Local node stays running in background");
		});
	};

	const applyDesktopPolicy = (policy: DesktopLocalNodePolicy, confirmed: boolean) => {
		if (!localNode?.setDesktopPolicy) return;
		void runLocalAction("policy", async () => {
			const res = await localNode.setDesktopPolicy!(policy, { confirmed });
			if (!res.ok) {
				setError(res.error ?? "Could not update remote desktop policy.");
				return;
			}
			setStatus((prev) => (prev ? { ...prev, desktopPolicy: res.policy, ...(res.rtcHelper ? { rtcHelper: res.rtcHelper } : {}) } : prev));
			setPendingControlConfirm(false);
			emitSuccess(`Remote desktop policy set to “${res.policy}”.`);
		});
	};

	const installRtcHelper = () => {
		if (!localNode?.installRtcHelper) return;
		void runLocalAction("rtcHelper", async () => {
			const res = await localNode.installRtcHelper!();
			if (!res.ok) {
				setError(res.error ?? "Could not install RTC screen capture helper.");
				return;
			}
			emitSuccess(`Installed ${res.bundleId}.`);
			await refresh();
		});
	};

	if (!localNode) {
		return (
			<div data-client-settings-panel="desktop">
				<p className="text-talk text-muted">
					Local node management is not available in this desktop build. Pairing details live in Account &amp; Sessions.
				</p>
			</div>
		);
	}

	const currentPolicy: DesktopLocalNodePolicy = status?.desktopPolicy ?? "off";
	const rtcHelper = status?.rtcHelper;
	const linkIssue = describeLocalNodeLinkIssue(status, {
		...(health.data?.version ? { serverVersion: health.data.version } : {}),
		...(desktop.config?.origin ? { currentOrigin: desktop.config.origin, currentBasePath: desktop.config.basePath } : {}),
	});
	const advancedRows = [
		...(status?.nodeHome ? [{ label: "PIKA_NODE_HOME", value: status.nodeHome }] : []),
		...(status?.linkUrl ? [{ label: "Server link URL", value: status.linkUrl }] : []),
		...(status?.nodeFingerprint ? [{ label: "Node key fingerprint", value: status.nodeFingerprint }] : []),
	];

	return (
		<div className="space-y-8" data-client-settings-panel="desktop">
			<DesktopNotificationsRow />
			<section aria-labelledby="desktop-local-node-title" data-desktop-local-node-section="">
				<div className="flex items-center justify-between gap-2">
					<div>
						<h2 id="desktop-local-node-title" className="text-ui font-semibold text-ink">
							Local node service
						</h2>
						<p className="mt-0.5 text-talk text-muted">
							Managed <code className="code-chip">pika-node</code> daemon powering local workspaces, terminals, and coding agents.
						</p>
					</div>
					<IconButton
						type="button"
						variant="ghost"
						size="icon-xs"
						label="Refresh status"
						title="Refresh status"
						onClick={() => void refresh()}
						disabled={busyAction !== null}
						className="rounded-xs text-muted"
					>
						<Icon name="refresh" {...uiIcon(14)} />
					</IconButton>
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
				{status?.bundledUpdatePending && (
					<div className="mt-3" data-local-node-bundled-update="">
						<Callout tone="yellow" title="A newer bundled pika-node is ready">
							<div className="flex flex-wrap items-center justify-between gap-2 text-talk text-muted">
								<span>
									Running{" "}
									<span className="font-mono text-meta text-ink tnum">
										{status.daemonVersion ? `v${status.daemonVersion}` : "older build"}
										{status.daemonBuildNumber !== undefined ? ` (build ${status.daemonBuildNumber})` : ""}
									</span>
									; bundled{" "}
									<span className="font-mono text-meta text-ink tnum">
										{status.bundledVersion ? `v${status.bundledVersion}` : "newer build"}
										{status.bundledBuildNumber !== undefined ? ` (build ${status.bundledBuildNumber})` : ""}
									</span>{" "}
									is available. Click Reload local node once active sessions finish, or relaunch Pika.
								</span>
								{localNode.installService && (
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={busyAction !== null}
										onClick={() => void runServiceAction("reload")}
										data-local-node-reload=""
									>
										<Icon name="refresh" {...uiIcon(14)} />
										<span>{busyAction === "reload" ? "Reloading…" : "Reload local node"}</span>
									</Button>
								)}
							</div>
						</Callout>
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
									<span className="text-ui font-medium text-ink">Daemon status</span>
									<span data-local-node-pill="">
										<Badge variant={status.running ? "green" : "neutral"}>
											{status.running ? "Running" : status.installed ? "Stopped" : "Not installed"}
										</Badge>
									</span>
									{status.running && status.daemonVersion && (
										<span className="font-mono text-meta text-subtle tnum">v{status.daemonVersion}</span>
									)}
									{status.running && status.pid && <span className="font-mono text-meta text-subtle tnum">PID {status.pid}</span>}
								</div>
								{status.startError && <div className="mt-1 text-meta text-red">{status.startError}</div>}
								{!status.startError && linkIssue && (
									<div className="mt-2" data-local-node-link-issue="">
										<Callout tone={linkIssue.tone} title={linkIssue.title}>
											{linkIssue.detail}
										</Callout>
									</div>
								)}
							</div>
							<div className="flex shrink-0 flex-wrap items-center gap-1.5">
								{status.running
									? localNode.stop && (
											<Button
												type="button"
												variant="outline"
												disabled={busyAction !== null}
												onClick={() => void runServiceAction("stop")}
												data-local-node-stop=""
											>
												<Icon name="square" {...uiIcon(14)} />
												<span>{busyAction === "stop" ? "Stopping…" : "Stop"}</span>
											</Button>
										)
									: localNode.start && (
											<Button
												type="button"
												disabled={busyAction !== null}
												onClick={() => void runServiceAction("start")}
												data-local-node-start=""
											>
												<Icon name="play" {...uiIcon(14)} />
												<span>{busyAction === "start" ? "Starting…" : "Start"}</span>
											</Button>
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
							<Row
								title="Stop local node when quitting app"
								description="Leave off to keep background agents and terminals alive after quitting Pika Desktop."
								right={
									<Switch
										checked={Boolean(status.stopLocalNodeOnQuit)}
										disabled={busyAction !== null}
										aria-label="Stop local node when quitting app"
										data-local-node-stop-on-quit=""
										onCheckedChange={toggleStopOnQuit}
									/>
								}
							/>
						)}
					</div>
				) : null}
			</section>

			{status && (localNode.setDesktopPolicy || rtcHelper?.supported) && (
				<section aria-labelledby="desktop-remote-title">
					<h2 id="desktop-remote-title" className="text-ui font-semibold text-ink">
						Remote desktop access
					</h2>
					<RowList topBorder className="mt-3">
						{localNode.setDesktopPolicy && (
							<Row
								stackOnMobile
								title="Access policy"
								description={DESKTOP_POLICY_OPTIONS.find((item) => item.id === currentPolicy)?.description}
								right={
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
											applyDesktopPolicy(next, false);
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
								}
							>
								{pendingControlConfirm && (
									<div className="mt-3" data-desktop-policy-confirm="">
										<Callout tone="yellow" title="Confirm full remote control">
											<p className="text-talk text-muted">
												Enabling <strong className="text-ink">Full control</strong> allows authorized clients to move the pointer and type
												on this machine during a human control lease.
											</p>
											<div className="mt-2.5 flex items-center gap-1.5">
												<Button
													type="button"
													disabled={busyAction !== null}
													onClick={() => applyDesktopPolicy("control", true)}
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
							</Row>
						)}

						{rtcHelper?.supported && (
							<Row
								title="Screen capture helper"
								description={<span className="block truncate font-mono text-meta text-subtle">{rtcHelper.bundleId}</span>}
								right={
									rtcHelper.installed && rtcHelper.plistValid ? (
										<Badge variant="green">Installed</Badge>
									) : localNode.installRtcHelper ? (
										<Button
											type="button"
											variant="secondary"
											disabled={busyAction !== null}
											onClick={installRtcHelper}
											data-local-node-install-rtc=""
										>
											{busyAction === "rtcHelper" ? "Installing…" : "Install helper"}
										</Button>
									) : (
										<Badge variant="neutral">Not installed</Badge>
									)
								}
							/>
						)}
					</RowList>
				</section>
			)}

			{status && (advancedRows.length > 0 || status.lingerGuidance) && (
				<section>
					<Disclosure
						variant="row"
						open={advancedOpen}
						onOpenChange={setAdvancedOpen}
						title="Local node paths & key fingerprint"
						titleClassName="text-meta font-medium text-ink"
						badge={<span className="text-meta text-subtle">Advanced</span>}
						triggerAttrs={{ "data-desktop-advanced-toggle": "" }}
						panelClassName="mt-2 border-t border-line pl-5 text-meta"
					>
						{advancedRows.map((row) => (
							<div key={row.label} className="flex items-center justify-between gap-3 border-b border-line py-2">
								<span className="text-muted">{row.label}</span>
								<span className="truncate font-mono text-ink">{row.value}</span>
							</div>
						))}
						{status.lingerGuidance && (
							<div className="border-b border-line py-2 text-muted">
								<span className="font-medium text-ink">Systemd linger ({status.lingerStatus}): </span>
								{status.lingerGuidance}
							</div>
						)}
					</Disclosure>
				</section>
			)}
		</div>
	);
}

function formatDesktopUpdateStatus(state: DesktopUpdateState | undefined): {
	label: string;
	pill?: { tone: "neutral" | "green" | "blue" | "yellow" | "red"; text: string };
} {
	if (!state) return { label: "Loading update status…" };
	switch (state.status) {
		case "unsupported":
			return { label: "Automatic updates are unavailable in this build.", pill: { tone: "neutral", text: "Unavailable" } };
		case "idle":
			return { label: "Checks automatically on launch and every 4 hours." };
		case "checking":
			return { label: "Checking desktop-stable release channel…", pill: { tone: "blue", text: "Checking" } };
		case "up-to-date":
			return { label: "You are running the latest version.", pill: { tone: "green", text: "Up to date" } };
		case "downloading":
			return {
				label: state.availableVersion ? `Downloading Pika Desktop v${state.availableVersion}…` : "Downloading update…",
				pill: { tone: "blue", text: "Downloading" },
			};
		case "downloaded":
			return {
				label: state.availableVersion ? `Pika Desktop v${state.availableVersion} is ready to install.` : "An update is ready to install.",
				pill: { tone: "green", text: "Ready" },
			};
		case "error":
			return { label: state.error ?? "Update check failed.", pill: { tone: "red", text: "Error" } };
	}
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
	const updater = useDesktopUpdater();
	const { copied, copy } = useCopyFeedback();
	const clientRuntime = desktop.bridge ? `Pika Desktop (${desktop.bridge.platform})` : "Pika Web Client";
	const desktopVersionText = updater.state?.currentVersion
		? `v${updater.state.currentVersion}${updater.state.currentBuildNumber !== undefined ? ` (build ${updater.state.currentBuildNumber})` : ""}`
		: undefined;
	const serverVersion = version ? `pika ${version}${revision ? ` (${revision.slice(0, 8)})` : ""}` : "—";
	const connectionText = socket
		? `${socket === "open" ? "Connected" : socket}${typeof totalNodes === "number" ? ` · ${onlineNodes ?? 0}/${totalNodes} nodes` : ""}`
		: undefined;
	const rendererText = renderer ? `DOM fallback (${renderer})` : "WebGL";

	const aboutRows: { icon: IconName; label: string; value: string; mono?: boolean }[] = [
		{ icon: "device", label: "Client runtime", value: clientRuntime, mono: true },
		...(desktopVersionText ? [{ icon: "download" as const, label: "Desktop version", value: desktopVersionText, mono: true }] : []),
		{ icon: "tag", label: "Server version", value: serverVersion, mono: true },
		...(connectionText ? [{ icon: "wifi" as const, label: "Connection", value: connectionText }] : []),
		{ icon: "terminal", label: "Terminal renderer", value: rendererText, mono: true },
	];

	const updateSummary = formatDesktopUpdateStatus(updater.state);
	const updateBusy = updater.checking || updater.state?.status === "checking" || updater.state?.status === "downloading";

	return (
		<div className="space-y-8" data-client-settings-panel="about">
			{desktop.bridge?.updater && (
				<section aria-labelledby="desktop-updates-title" data-desktop-updates-section="">
					<h2 id="desktop-updates-title" className="text-ui font-semibold text-ink">
						Desktop updates
					</h2>
					<div className="mt-3 border-t border-line">
						<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
							<div className="min-w-0 flex-1">
								<div className="flex flex-wrap items-center gap-2">
									<span className="text-ui font-medium text-ink">Pika Desktop</span>
									{updateSummary.pill && (
										<span data-desktop-update-pill="">
											<Badge variant={updateSummary.pill.tone}>{updateSummary.pill.text}</Badge>
										</span>
									)}
								</div>
								<p className="mt-0.5 text-talk text-muted" data-desktop-update-status="">
									{updateSummary.label}
								</p>
							</div>
							<div className="flex shrink-0 flex-wrap items-center gap-1.5">
								{updater.state?.status === "downloaded" ? (
									<Button type="button" disabled={updater.restarting} onClick={() => void updater.restart()} data-desktop-update-restart="">
										<Icon name="refresh" {...uiIcon(14)} />
										<span>{updater.restarting ? "Restarting…" : "Restart to update"}</span>
									</Button>
								) : updater.state?.status !== "unsupported" ? (
									<Button
										type="button"
										variant="outline"
										disabled={updateBusy}
										onClick={() => void updater.check()}
										data-desktop-update-check=""
									>
										<Icon name="refresh" {...uiIcon(14)} />
										<span>{updateBusy ? "Checking…" : "Check for updates"}</span>
									</Button>
								) : null}
							</div>
						</div>
					</div>
					{updater.restartError && (
						<div className="mt-3" role="alert" data-desktop-update-error={updater.restartErrorKind ?? "error"}>
							<Callout
								tone={updater.restartErrorKind === "deferred" ? "yellow" : "red"}
								title={updater.restartErrorKind === "deferred" ? "Restart deferred" : "Restart failed"}
							>
								<p className="text-talk text-muted">{updater.restartError}</p>
							</Callout>
						</div>
					)}
				</section>
			)}

			<section aria-labelledby="client-about-title">
				<h2 id="client-about-title" className="text-ui font-semibold text-ink">
					Runtime &amp; diagnostics
				</h2>
				<div className="mt-3 border-t border-line">
					{aboutRows.map((row) => (
						<div key={row.label} className="flex items-center justify-between gap-4 border-b border-line py-2.5">
							<span className="inline-flex items-center gap-2 text-ui font-medium text-ink">
								<Icon name={row.icon} {...uiIcon(14)} className="text-subtle" />
								<span>{row.label}</span>
							</span>
							<span className={cn("text-meta text-muted", row.mono ? "font-mono" : "tnum")}>{row.value}</span>
						</div>
					))}
				</div>
				<div className="mt-5 flex flex-wrap items-center gap-2">
					<Button
						type="button"
						variant="outline"
						onClick={() => {
							void copy(
								JSON.stringify(
									{
										clientRuntime,
										...(desktopVersionText ? { desktopVersion: desktopVersionText } : {}),
										serverVersion,
										...(connectionText ? { connection: connectionText } : {}),
										terminalRenderer: rendererText,
									},
									null,
									2,
								),
							);
							onFeedback?.("Copied runtime diagnostics");
						}}
					>
						<Icon name={copied ? "check" : "copy"} {...uiIcon(14)} />
						<span>{copied ? "Copied" : "Copy diagnostics"}</span>
					</Button>
					{onDocs && (
						<Button type="button" variant="outline" onClick={onDocs}>
							<span>Documentation</span>
							<Icon name="external" {...uiIcon(14)} />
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
	backLabel?: string;
	darwinDesktop?: boolean;
	workspace?: SettingsWorkspaceContext;
	selectedNodeId?: string | null;
	onSelectNodeId?: (nodeId: string | null) => void;
	/** @deprecated Ignored in 0.11.0 — model providers are unified at tenant level. */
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

export function ClientSettingsView({
	section,
	onSelectSection,
	onClose,
	backLabel = "Back to workspace",
	darwinDesktop = false,
	workspace,
	selectedNodeId: controlledNodeId,
	onSelectNodeId,
	initialDirectProvidersNodeId: _ignoredInitialDirectProvidersNodeId,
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
	useCoversThreads();
	const desktop = useDesktop();
	const runtime = useOptionalWorkspaceRuntime();
	const me = useMe();
	const hasDesktopBridge = Boolean(desktop.bridge);
	const showSessionsSection = hasDesktopBridge || me.data?.authMode === "password";

	const rootRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
	const [footerSlot, setFooterSlot] = useState<HTMLDivElement | null>(null);
	const [searchQuery, setSearchQuery] = useState("");
	const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
	const [internalNodeId, setInternalNodeId] = useState<string | null>(null);
	const [magpieQuotaRefreshTick, setMagpieQuotaRefreshTick] = useState(0);
	const toast = useToast();
	const activeToastIdRef = useRef<string | null>(null);

	const activeNodeId = controlledNodeId !== undefined ? controlledNodeId : internalNodeId;
	const setActiveNodeId = useCallback(
		(next: string | null) => (onSelectNodeId ? onSelectNodeId(next) : setInternalNodeId(next)),
		[onSelectNodeId],
	);

	const showFeedback = useCallback(
		(message: string) => {
			if (activeToastIdRef.current) toast.dismiss(activeToastIdRef.current);
			activeToastIdRef.current = toast.show(message, {
				timeout: 2200,
				data: { settingsToast: true },
			});
		},
		[toast],
	);

	useEffect(
		() => () => {
			if (activeToastIdRef.current) toast.dismiss(activeToastIdRef.current);
		},
		[toast],
	);

	const visibleSections = useMemo(
		() => CLIENT_SETTINGS_SECTIONS.filter((item) => (!item.desktopOnly || hasDesktopBridge) && (!item.sessionsOnly || showSessionsSection)),
		[hasDesktopBridge, showSessionsSection],
	);

	const activeSection: ClientSettingsSection =
		(section === "desktop" && !hasDesktopBridge) || (section === "sessions" && !showSessionsSection) ? "general" : section;

	const health = useHealth();
	const cloudEnabled = hasCloudConversationsFeature(health.data);
	const searchResults = useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return [];
		return SETTINGS_SEARCH_INDEX.filter(
			(e) =>
				(!e.desktopOnly || hasDesktopBridge) &&
				(!e.sessionsOnly || showSessionsSection) &&
				(!e.cloudOnly || cloudEnabled) &&
				`${e.title} ${e.description} ${e.keywords}`.toLowerCase().includes(q),
		);
	}, [cloudEnabled, hasDesktopBridge, searchQuery, showSessionsSection]);

	useEffect(() => {
		rootRef.current?.focus({ preventScroll: true });
	}, []);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			if (
				document.querySelector(
					"[data-keys-recording], [role='dialog'][aria-modal='true'], [data-base-ui-portal] [role='dialog']:not([data-slot='toast'])",
				)
			)
				return;
			const target = event.target as HTMLElement | null;
			if (event.target instanceof Element && event.target.closest("[data-slot='toast-viewport']")) return;
			const inEditable = Boolean(
				target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable),
			);
			if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey && !inEditable) {
				event.preventDefault();
				searchInputRef.current?.focus();
				return;
			}
			if (event.key !== "Escape" || inEditable) return;
			event.preventDefault();
			event.stopPropagation();
			if (activeSection === "nodes" && activeNodeId) setActiveNodeId(null);
			else onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [activeNodeId, activeSection, onClose, setActiveNodeId]);

	const selectSection = (next: ClientSettingsSection) => {
		setActiveNodeId(null);
		onSelectSection(next);
	};

	const jumpToSearchResult = (entry: SearchEntry) => {
		setActiveNodeId(null);
		onSelectSection(entry.section);
		setSearchQuery("");
		setMobileSearchOpen(false);
	};

	const navGroups = [
		{ id: "client", label: "Client", items: visibleSections.filter((i) => i.group === "client") },
		{ id: "workspace", label: "Workspace", items: visibleSections.filter((i) => i.group === "workspace") },
		{ id: "account", label: "Account & Data", items: visibleSections.filter((i) => i.group === "account") },
	] as const;
	const heading = SECTION_HEADINGS[activeSection];
	const hideSectionHeader = activeSection === "nodes" && Boolean(activeNodeId);

	return (
		<div
			ref={rootRef}
			{...WORKSPACE_ROOT}
			tabIndex={-1}
			role="region"
			aria-label="Client settings"
			data-client-settings={activeSection}
			className="absolute inset-0 z-40 flex min-h-0 min-w-0 overflow-hidden bg-sidebar text-ink outline-none"
		>
			<aside
				aria-label="Client settings sections"
				data-client-settings-sidebar=""
				className="hidden w-[244px] shrink-0 flex-col border-r border-line bg-sidebar select-none md:flex"
			>
				{darwinDesktop && <div className="h-11 shrink-0" data-electron-drag="" aria-hidden="true" />}

				<div className="flex h-11 shrink-0 items-center justify-between gap-2 px-2.5">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={onClose}
						data-settings-close=""
						className="gap-1.5 rounded-xs px-1.5 font-medium text-muted"
					>
						<Icon name="arrowLeft" {...uiIcon(14)} />
						<span>{backLabel}</span>
					</Button>
					<Keycap token="Esc" tone="ghost" />
				</div>

				<div className="px-2.5 pb-2.5">
					<div className="relative flex items-center">
						<Icon name="search" {...uiIcon(14)} className="pointer-events-none absolute left-2.5 text-subtle" />
						<Input
							ref={searchInputRef}
							type="search"
							value={searchQuery}
							onChange={(e) => setSearchQuery(e.target.value)}
							placeholder="Search settings…"
							aria-label="Search settings"
							data-settings-search=""
							className="h-7 pl-7 pr-7 font-sans text-ui"
						/>
						{!searchQuery && <Keycap token="/" tone="ghost" className="pointer-events-none absolute right-2" />}
					</div>
				</div>

				<nav className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 pb-4" aria-label="Settings navigation">
					{searchQuery.trim() ? (
						<div className="space-y-0.5" data-settings-search-results="">
							{searchResults.length === 0 ? (
								<div className="px-2 py-3 text-meta text-muted">No settings match “{searchQuery}”.</div>
							) : (
								<>
									<div className="px-2 pb-1 text-meta font-medium text-subtle tnum">{searchResults.length} matching</div>
									{searchResults.map((entry) => (
										<Pressable
											key={entry.id}
											type="button"
											variant="row"
											onClick={() => jumpToSearchResult(entry)}
											data-settings-search-hit={entry.id}
											className="flex w-full flex-col items-start justify-start rounded-xs px-2 py-1.5 text-left transition-colors duration-[120ms] hover:bg-hover"
										>
											<span className="text-meta font-medium text-ink">{entry.title}</span>
											<span className="w-full truncate text-meta text-muted">{entry.description}</span>
										</Pressable>
									))}
								</>
							)}
						</div>
					) : (
						navGroups.map((group, idx) => (
							<div key={group.id} className={idx > 0 ? "border-t border-line pt-3" : undefined}>
								<div className="px-2 pb-1 text-meta font-medium text-subtle">{group.label}</div>
								<div className="space-y-0.5">
									{group.items.map((item) => {
										const active = activeSection === item.id;
										return (
											<Pressable
												key={item.id}
												type="button"
												variant="row"
												aria-current={active ? "page" : undefined}
												data-client-settings-nav={item.id}
												data-active={active ? "true" : undefined}
												onClick={() => selectSection(item.id)}
												className={cn(NAV_ROW_CLS, active && "font-medium text-ink")}
											>
												<Icon name={item.icon} {...uiIcon(14)} className={cn("shrink-0", active ? "text-ink" : "opacity-65")} />
												<span className="min-w-0 flex-1 truncate">{item.label}</span>
											</Pressable>
										);
									})}
								</div>
							</div>
						))
					)}
				</nav>

				{(onDocs || onSignOut) && (
					<div className="shrink-0 space-y-0.5 border-t border-line px-2.5 py-2" data-settings-footer="">
						{onDocs && (
							<Pressable type="button" variant="row" onClick={onDocs} data-settings-docs="" className={NAV_ROW_CLS}>
								<Icon name="file" {...uiIcon(14)} className="shrink-0 opacity-65" />
								<span className="min-w-0 flex-1 truncate">Documentation</span>
								<Icon name="external" {...uiIcon(14)} className="shrink-0 opacity-55" />
							</Pressable>
						)}
						{onSignOut && (
							<Pressable type="button" variant="row" onClick={onSignOut} data-sign-out="" className={NAV_ROW_CLS}>
								<Icon name="signOut" {...uiIcon(14)} className="shrink-0 opacity-65" />
								<span className="min-w-0 flex-1 truncate">Sign out</span>
							</Pressable>
						)}
					</div>
				)}
			</aside>

			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-page text-ink">
				<div
					className={cn("flex shrink-0 flex-col gap-2 border-b border-line bg-sidebar px-3 py-2 md:hidden", darwinDesktop && "pt-10")}
					data-settings-mobile-bar=""
					{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
				>
					<div className="flex items-center justify-between gap-2">
						<Button type="button" variant="ghost" size="sm" onClick={onClose} aria-label={backLabel} className="max-sm:h-11 max-sm:px-2">
							<Icon name="arrowLeft" {...uiIcon(14)} />
							<span>Back</span>
						</Button>
						<IconButton
							type="button"
							variant="ghost"
							label="Search settings"
							onClick={() => setMobileSearchOpen((v) => !v)}
							className="rounded-xs text-muted max-sm:size-11"
						>
							<Icon name="search" {...uiIcon(14)} />
						</IconButton>
					</div>
					{mobileSearchOpen && (
						<Input
							type="search"
							value={searchQuery}
							onChange={(e) => setSearchQuery(e.target.value)}
							placeholder="Search settings…"
							aria-label="Search settings"
							className="h-7 font-sans text-ui max-sm:h-11"
						/>
					)}
					<div className="flex min-w-0 items-center gap-1 overflow-x-auto">
						{visibleSections.map((item) => (
							<Button
								key={item.id}
								type="button"
								variant="ghost"
								size="sm"
								onClick={() => selectSection(item.id)}
								className={cn(
									"shrink-0 gap-1.5 rounded-xs px-2 font-medium max-sm:h-11 max-sm:px-3",
									activeSection === item.id ? "bg-page text-ink" : "text-muted",
								)}
							>
								<Icon name={item.icon} {...uiIcon(14)} />
								<span>{item.label}</span>
							</Button>
						))}
					</div>
				</div>

				{darwinDesktop && <div className="hidden h-11 shrink-0 md:block" data-electron-drag="" aria-hidden="true" />}

				<div
					ref={setScrollRoot}
					data-scroll-root=""
					data-client-settings-canvas={activeSection}
					className="flex min-h-0 flex-1 flex-col overflow-hidden"
				>
					<ScrollRootContext.Provider value={scrollRoot}>
						<SettingsFooterContext.Provider value={footerSlot}>
							<div className="min-h-0 flex-1 overflow-y-auto scroll-stable">
								<div className="mx-auto w-full max-w-[680px] px-5 pt-6 pb-24 sm:px-8">
									{!hideSectionHeader && (
										<header className="border-b border-line pb-4">
											<h1 className="text-heading font-semibold text-ink">{heading.title}</h1>
											<p className="mt-1 text-talk text-muted">{heading.subtitle}</p>
										</header>
									)}

									<div className={hideSectionHeader ? undefined : "mt-6"}>
										{activeSection === "general" ? (
											<ClientGeneralSection
												{...(notificationPermission ? { notificationPermission } : {})}
												{...(onEnableNotifications ? { onEnableNotifications } : {})}
												onFeedback={showFeedback}
											/>
										) : activeSection === "appearance" ? (
											<div className="space-y-8" data-client-settings-panel="appearance">
												<AppearanceSection
													onFeedback={showFeedback}
													hideHeading
													workspace={workspace ?? (runtime ? { client: runtime.client } : undefined)}
												/>
											</div>
										) : activeSection === "shortcuts" ? (
											<div data-client-settings-panel="shortcuts">
												<KeysHelpContent onFeedback={showFeedback} />
											</div>
										) : activeSection === "desktop" && desktop.bridge ? (
											<DesktopLocalNodeSection bridge={desktop.bridge} onFeedback={showFeedback} />
										) : activeSection === "models" ? (
											<div className="space-y-8" data-client-settings-panel="models">
												<SessionDefaultsSection providers={workspace?.providers} onFeedback={showFeedback} />
												<UnifiedProvidersSection
													onSynced={() => {
														workspace?.onRefreshAllModels?.();
														setMagpieQuotaRefreshTick((n) => n + 1);
													}}
													onFeedback={showFeedback}
													cloudEnabled={cloudEnabled}
												/>
												<MagpieQuotaSection workspace={workspace} refreshSignal={magpieQuotaRefreshTick} />
												{cloudEnabled && <CloudMcpSettingsSection onFeedback={showFeedback} />}
											</div>
										) : activeSection === "nodes" ? (
											<div data-client-settings-panel="nodes">
												<NodesSettingsSection
													workspace={workspace}
													selectedNodeId={activeNodeId}
													onSelectNodeId={setActiveNodeId}
													onFeedback={showFeedback}
												/>
											</div>
										) : activeSection === "publishing" ? (
											<div data-client-settings-panel="publishing">
												<PublishingDataSection onFeedback={showFeedback} onOpenStatisticsVisitors={onOpenStatisticsVisitors} />
											</div>
										) : activeSection === "sessions" ? (
											<div data-client-settings-panel="sessions">
												<AccountSessionsSection {...(onSignOut ? { onSignOut } : {})} onFeedback={showFeedback} />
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
							</div>
						</SettingsFooterContext.Provider>
					</ScrollRootContext.Provider>
					<div ref={setFooterSlot} data-settings-footer-slot="" className="shrink-0 empty:hidden" />
				</div>
			</div>
		</div>
	);
}
