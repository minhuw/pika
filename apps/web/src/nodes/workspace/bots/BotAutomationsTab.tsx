import { useForm, useSelector } from "@tanstack/react-form";
import { Check, ChevronDown, ChevronRight, Copy, Pause, Pencil, Play, Plus, RefreshCw, RotateCcw, Trash2, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import * as v from "valibot";
import { uiIcon } from "../../../components/icons";
import { ActionRow } from "../../../components/ui/action-row";
import { Button, IconButton } from "../../../components/ui/button";
import { DismissibleNotice } from "../../../components/ui/callout";
import { ConfirmDialog } from "../../../components/ui/confirm-dialog";
import { Field, firstFieldError } from "../../../components/ui/form-field";
import { Input } from "../../../components/ui/input";
import { RowList, Section } from "../../../components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui/select";
import { StatusDot, type StatusTone } from "../../../components/ui/status";
import { Switch } from "../../../components/ui/switch";
import { Textarea } from "../../../components/ui/textarea";
import type {
	BotAutomationConversationMode,
	BotAutomationOverlapPolicy,
	BotWebhookSecretResponse,
	CloudBotAutomation,
	CloudBotRecord,
	CloudBotWebhook,
	CloudBotWebhookDelivery,
	CreateBotAutomationRequest,
	CreateBotWebhookRequest,
	LogicalProject,
	UpdateBotAutomationRequest,
	UpdateBotRequest,
	UpdateBotWebhookRequest,
} from "../../../lib/api";
import { copyText, useCopyFeedback } from "../../../lib/clipboard";
import { type BotTriggerKind, type BotWebhookProvider, DEFAULT_BOT_LOOK_AROUND_CONFIG, sanitize } from "../../contract";
import { canRunByHand } from "./botActivity";
import {
	BOT_CONVERSATION_MODE_LABELS,
	BOT_CONVERSATION_MODE_OPTIONS,
	BOT_DELIVERY_STATUS_LABELS,
	BOT_OVERLAP_POLICY_LABELS,
	BOT_OVERLAP_POLICY_OPTIONS,
	BOT_TRIGGER_LABELS,
	deliveryStatusTone,
	errorText,
	formatTimeAgo,
	isBotPaused,
	resolveProjectName,
	type WebhookDeliveriesMap,
} from "./types";

type ScheduleTriggerKind = Extract<BotTriggerKind, "cron" | "interval" | "once" | "look_around">;

const SCHEDULE_TRIGGER_KINDS: readonly { value: ScheduleTriggerKind; label: string; placeholder: string }[] = [
	{ value: "cron", label: "Cron", placeholder: "0 9 * * 1-5" },
	{ value: "interval", label: "Interval", placeholder: "30m" },
	{ value: "once", label: "Once", placeholder: "2026-12-31T17:00:00Z" },
	{ value: "look_around", label: "Look around", placeholder: "4h" },
];

const WEBHOOK_PROVIDER_OPTIONS: readonly { value: BotWebhookProvider; label: string }[] = [
	{ value: "generic", label: "Generic (HMAC-SHA256)" },
	{ value: "github", label: "GitHub (X-Hub-Signature-256)" },
];

interface ScheduleFormValues {
	name: string;
	prompt: string;
	triggerKind: ScheduleTriggerKind;
	scheduleSpec: string;
	timezone: string;
	conversationMode: BotAutomationConversationMode;
	overlapPolicy: BotAutomationOverlapPolicy;
	projectId: string;
	maxTurns: string;
	missedRunGraceMin: string;
}

const EMPTY_SCHEDULE_VALUES: ScheduleFormValues = {
	name: "",
	prompt: "",
	triggerKind: "cron",
	scheduleSpec: "0 9 * * 1-5",
	timezone: "UTC",
	conversationMode: "persistent",
	overlapPolicy: "skip",
	projectId: "",
	maxTurns: "24",
	missedRunGraceMin: "60",
};

function scheduleValuesFromAutomation(auto: CloudBotAutomation): ScheduleFormValues {
	const triggerKind: ScheduleTriggerKind =
		auto.triggerKind === "interval" || auto.triggerKind === "once" || auto.triggerKind === "look_around" ? auto.triggerKind : "cron";
	return {
		name: auto.name,
		prompt: auto.prompt,
		triggerKind,
		scheduleSpec: auto.scheduleSpec ?? "",
		timezone: auto.timezone ?? "UTC",
		conversationMode: auto.conversationMode === "fresh" ? "fresh" : "persistent",
		overlapPolicy: auto.overlapPolicy === "queue_one" ? "queue_one" : "skip",
		projectId: auto.projectId ?? "",
		maxTurns: String(auto.maxTurns ?? 24),
		missedRunGraceMin: String(auto.missedRunGraceMin ?? 60),
	};
}

const scheduleFormSchema = v.object({
	name: v.pipe(v.string(), v.trim(), v.nonEmpty("Enter a schedule name.")),
	prompt: v.pipe(v.string(), v.trim(), v.nonEmpty("Enter a prompt for this schedule.")),
	triggerKind: v.picklist(["cron", "interval", "once", "look_around"]),
	scheduleSpec: v.string(),
	timezone: v.string(),
	conversationMode: v.picklist(["persistent", "fresh"]),
	overlapPolicy: v.picklist(["skip", "queue_one"]),
	projectId: v.string(),
	maxTurns: v.pipe(
		v.string(),
		v.trim(),
		v.check((val) => {
			if (!val) return true;
			const parsed = Number.parseInt(val, 10);
			return Number.isFinite(parsed) && parsed >= 1 && parsed <= 500;
		}, "Max turns must be between 1 and 500."),
	),
	missedRunGraceMin: v.pipe(
		v.string(),
		v.trim(),
		v.check((val) => {
			if (!val) return true;
			const parsed = Number.parseInt(val, 10);
			return Number.isFinite(parsed) && parsed >= 0 && parsed <= 10_080;
		}, "Missed run grace must be between 0 and 10,080 minutes."),
	),
});

interface WebhookFormValues {
	name: string;
	provider: BotWebhookProvider;
	automationId: string;
	projectId: string;
	events: string;
	actions: string;
	repos: string;
}

const EMPTY_WEBHOOK_VALUES: WebhookFormValues = {
	name: "",
	provider: "generic",
	automationId: "",
	projectId: "",
	events: "",
	actions: "",
	repos: "",
};

function webhookValuesFromRecord(hook: CloudBotWebhook): WebhookFormValues {
	return {
		name: hook.name,
		provider: hook.provider === "github" ? "github" : "generic",
		automationId: hook.automationId ?? "",
		projectId: hook.projectId ?? "",
		events: (hook.eventFilter?.events ?? []).join(", "),
		actions: (hook.eventFilter?.actions ?? []).join(", "),
		repos: (hook.eventFilter?.repos ?? []).join(", "),
	};
}

const webhookFormSchema = v.object({
	name: v.pipe(v.string(), v.trim(), v.nonEmpty("Enter a webhook name.")),
	provider: v.picklist(["generic", "github"]),
	automationId: v.string(),
	projectId: v.string(),
	events: v.string(),
	actions: v.string(),
	repos: v.string(),
});

function parseCommaList(raw: string): string[] {
	return raw
		.split(/[,\n]/)
		.map((s) => s.trim())
		.filter(Boolean);
}

const LOOK_AROUND_INTERVAL_TOKEN_RE = /(\d+)\s*([smhd])/gi;
const MIN_LOOK_AROUND_INTERVAL_MS = 1_000;
const MAX_LOOK_AROUND_INTERVAL_MS = 366 * 24 * 60 * 60_000;

/**
 * Parses and normalizes a `Look around` schedule input (`"every 4h"`, `"every 1d"`, `"every 240m"`,
 * `"30m"`, `"1h30m"`, or a 5-field cron expression like `"0 *\/4 * * *"`).
 */
export function parseLookAroundScheduleInput(raw: string): { intervalMinutes?: number; scheduleSpec?: string } | { error: string } {
	const clean = raw.trim();
	if (!clean) {
		return { intervalMinutes: DEFAULT_BOT_LOOK_AROUND_CONFIG.intervalMinutes };
	}
	if (!/^every\s+/i.test(clean) && clean.split(/\s+/).length === 5) {
		return { scheduleSpec: clean };
	}
	const stripped = clean.replace(/^every\s+/i, "").trim();
	if (!stripped) {
		return { error: 'Enter an interval like "every 4h", "30m", "1d", or a 5-field cron expression.' };
	}
	let totalMs = 0;
	let consumed = 0;
	const tokens: Array<{ qty: number; unit: string }> = [];
	LOOK_AROUND_INTERVAL_TOKEN_RE.lastIndex = 0;
	for (const match of stripped.matchAll(LOOK_AROUND_INTERVAL_TOKEN_RE)) {
		const gap = stripped.slice(consumed, match.index);
		if (gap.trim().length > 0) {
			return { error: 'Enter an interval like "every 4h", "30m", "1d", or a 5-field cron expression.' };
		}
		consumed = (match.index ?? 0) + match[0].length;
		const qty = Number.parseInt(match[1]!, 10);
		const unit = match[2]!.toLowerCase();
		if (!Number.isSafeInteger(qty) || qty <= 0) {
			return { error: "Interval duration must be a positive integer." };
		}
		const mult = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
		totalMs += qty * mult;
		tokens.push({ qty, unit });
	}
	if (
		tokens.length === 0 ||
		consumed !== stripped.length ||
		totalMs < MIN_LOOK_AROUND_INTERVAL_MS ||
		totalMs > MAX_LOOK_AROUND_INTERVAL_MS
	) {
		return { error: 'Enter an interval like "every 4h", "30m", "1d" (1s–366d), or a 5-field cron expression.' };
	}
	const normalizedSpec = tokens.map((t) => `${t.qty}${t.unit}`).join("");
	if (totalMs % 60_000 === 0) {
		const mins = totalMs / 60_000;
		if (mins >= 1 && mins <= 43_200) {
			if (tokens.length === 1 && tokens[0]!.unit === "m") {
				return { intervalMinutes: mins };
			}
			return { intervalMinutes: mins, scheduleSpec: normalizedSpec };
		}
	}
	return { scheduleSpec: normalizedSpec };
}

function formatFutureOrAgo(ms: number | null | undefined, now: number): string {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
	if (ms <= now) return formatTimeAgo(ms, now);
	const diffMin = Math.max(1, Math.round((ms - now) / 60_000));
	if (diffMin < 60) return `in ${diffMin}m`;
	const diffHours = Math.round(diffMin / 60);
	if (diffHours < 48) return `in ${diffHours}h`;
	const diffDays = Math.round(diffHours / 24);
	return `in ${diffDays}d`;
}

function formatIntervalWords(spec: string): string {
	const clean = spec.trim().replace(/^every\s+/i, "");
	const matches = [...clean.matchAll(/(\d+)\s*([smhd])/gi)];
	if (matches.length === 0) return clean;
	let consumed = 0;
	const parts: string[] = [];
	for (const match of matches) {
		if (clean.slice(consumed, match.index).trim()) return clean;
		consumed = (match.index ?? 0) + match[0].length;
		const qty = Number.parseInt(match[1]!, 10);
		const unit = match[2]!.toLowerCase();
		const name = unit === "s" ? "second" : unit === "m" ? "minute" : unit === "h" ? "hour" : "day";
		parts.push(`${qty} ${name}${qty === 1 ? "" : "s"}`);
	}
	return consumed === clean.length && parts.length > 0 ? parts.join(" ") : clean;
}

function scheduleCadence(auto: CloudBotAutomation): string {
	const spec = auto.scheduleSpec?.trim() ?? "";
	const timezone = auto.timezone?.trim() && auto.timezone.trim() !== "UTC" ? ` (${auto.timezone.trim()})` : "";
	switch (auto.triggerKind) {
		case "look_around":
			return `Look around every ${formatIntervalWords(spec || "4h")}${timezone}`;
		case "interval":
			return spec ? `Every ${formatIntervalWords(spec)}${timezone}` : `Interval${timezone}`;
		case "once":
			return spec ? `Once at ${spec}${timezone}` : "Runs once";
		case "cron":
			return spec ? `Cron ${spec}${timezone}` : "Cron schedule";
		default:
			return `${BOT_TRIGGER_LABELS[auto.triggerKind] ?? auto.triggerKind}${timezone}`;
	}
}

function automationStatus(auto: CloudBotAutomation): { tone: StatusTone; label: string; pulse?: boolean } {
	if (!auto.enabled) return { tone: "yellow", label: "Paused" };
	if (auto.lastStatus === "failed") return { tone: "red", label: "Failed" };
	if (auto.lastStatus === "running" || auto.lastStatus === "queued") {
		return { tone: "blue", label: auto.lastStatus === "queued" ? "Queued" : "Running", pulse: true };
	}
	return { tone: "green", label: "Active" };
}

/** What would be lost if the surface around a tab closed now. */
export interface BotSettingsGuard {
	dirty: boolean;
	/** A signing secret that the server shows only once is on screen or on its way. */
	secret: boolean;
}

/** The entry with which the tab opens: one schedule, one webhook, or the empty form of a new schedule. */
export interface BotAutomationsEntry {
	automationId?: string;
	webhookId?: string;
	create?: boolean;
}

function valuesDiffer<T extends object>(values: T, seed: T | undefined): boolean {
	return seed !== undefined && (Object.keys(seed) as (keyof T)[]).some((key) => values[key] !== seed[key]);
}

export interface BotAutomationsTabProps {
	bot: CloudBotRecord;
	automations: readonly CloudBotAutomation[];
	webhooks: readonly CloudBotWebhook[];
	deliveriesByWebhook: WebhookDeliveriesMap;
	projects?: readonly LogicalProject[];
	/** Retained optional for legacy callers; Cloud schedules & webhooks run without any host node. */
	hostCanRpc?: boolean;
	onOpenConversation?: (convId: string) => void;
	onCreateAutomation: (input: CreateBotAutomationRequest) => Promise<void>;
	onUpdateAutomation: (autoId: string, input: UpdateBotAutomationRequest) => Promise<void>;
	onDeleteAutomation: (autoId: string) => Promise<void>;
	/** Runs a schedule now. A `look_around` is never offered, because a run by hand would not stay read-only. */
	onTriggerRun?: (input: { automationId: string }) => Promise<void>;
	onCreateWebhook: (input: CreateBotWebhookRequest) => Promise<BotWebhookSecretResponse>;
	onUpdateWebhook: (hookId: string, input: UpdateBotWebhookRequest) => Promise<void>;
	onDeleteWebhook: (hookId: string) => Promise<void>;
	onRotateWebhook: (hookId: string) => Promise<BotWebhookSecretResponse>;
	onLoadDeliveries: (hookId: string) => Promise<readonly CloudBotWebhookDelivery[]>;
	/** Retained optional for legacy caller compatibility. */
	onUpdateBot?: (input: UpdateBotRequest) => Promise<void>;
	/** Retained optional for legacy caller compatibility. */
	onUndoMemory?: () => Promise<void>;
	/** Opens the form of this entry once, as soon as the entry is there. */
	openEntry?: BotAutomationsEntry;
	/** Reports unsaved edits and a visible one-time secret, so that the caller can ask before it closes. */
	onGuardChange?: (guard: BotSettingsGuard) => void;
}

export function BotAutomationsTab({
	bot,
	automations,
	webhooks,
	deliveriesByWebhook,
	projects,
	onOpenConversation,
	onCreateAutomation,
	onUpdateAutomation,
	onDeleteAutomation,
	onTriggerRun,
	onCreateWebhook,
	onUpdateWebhook,
	onDeleteWebhook,
	onRotateWebhook,
	onLoadDeliveries,
	openEntry,
	onGuardChange,
}: BotAutomationsTabProps) {
	const now = Date.now();
	const paused = isBotPaused(bot);
	const [actionError, setActionError] = useState<string | null>(null);

	// Schedule panel open/edit state & active row run indicator
	const [scheduleSeed, setScheduleSeed] = useState<{ editingId: string | null; values: ScheduleFormValues } | null>(null);
	const [runningAutoId, setRunningAutoId] = useState<string | null>(null);

	// Webhook panel open/edit & list UI state
	const [hookSeed, setHookSeed] = useState<{ editingId: string | null; values: WebhookFormValues } | null>(null);
	const [revealedSecret, setRevealedSecret] = useState<{ webhookName: string; secret: string; rotated: boolean } | null>(null);
	const [expandedDeliveries, setExpandedDeliveries] = useState<ReadonlySet<string>>(() => new Set());
	const [loadingDeliveries, setLoadingDeliveries] = useState<ReadonlySet<string>>(() => new Set());
	const [copiedUrlId, setCopiedUrlId] = useState<string | null>(null);
	const [pendingDeleteAuto, setPendingDeleteAuto] = useState<CloudBotAutomation | null>(null);
	const [pendingDeleteHook, setPendingDeleteHook] = useState<CloudBotWebhook | null>(null);
	const [pendingRotateHook, setPendingRotateHook] = useState<CloudBotWebhook | null>(null);
	const [rotatingSecret, setRotatingSecret] = useState(false);
	const secretCopy = useCopyFeedback();

	const autoNameId = useId();
	const autoTriggerId = useId();
	const autoPromptId = useId();
	const autoConvModeId = useId();
	const autoOverlapId = useId();
	const autoProjectIdField = useId();
	const hookNameId = useId();
	const hookProviderId = useId();
	const hookAutomationIdField = useId();
	const hookProjectIdField = useId();

	const projectItems = useMemo(() => {
		const seen = new Set<string>();
		const items: Array<{ value: string; label: string }> = [{ value: "", label: "No project scope" }];
		for (const p of projects ?? []) {
			seen.add(p.id);
			items.push({ value: p.id, label: p.name?.trim() || p.key });
		}
		for (const pid of bot.projectIds ?? []) {
			if (!seen.has(pid)) {
				seen.add(pid);
				items.push({ value: pid, label: pid });
			}
		}
		return items;
	}, [bot.projectIds, projects]);

	const linkedAutomationItems = useMemo(
		() => [{ value: "", label: "None (direct webhook run)" }, ...automations.map((auto) => ({ value: auto.id, label: auto.name }))],
		[automations],
	);

	const scheduleForm = useForm({
		defaultValues: scheduleSeed?.values ?? EMPTY_SCHEDULE_VALUES,
		validators: { onSubmit: scheduleFormSchema },
		onSubmit: async ({ value }) => {
			setActionError(null);
			const parsedTurns = Number.parseInt(value.maxTurns.trim(), 10);
			const maxTurns = Number.isNaN(parsedTurns) ? 24 : Math.max(1, Math.min(500, parsedTurns));
			const parsedGrace = Number.parseInt(value.missedRunGraceMin.trim(), 10);
			const missedRunGraceMin = Number.isNaN(parsedGrace) ? 60 : Math.max(0, Math.min(10_080, parsedGrace));
			const payload: CreateBotAutomationRequest = {
				name: value.name.trim(),
				prompt: value.prompt.trim(),
				triggerKind: value.triggerKind,
				scheduleSpec: value.scheduleSpec.trim(),
				timezone: value.timezone.trim() || "UTC",
				projectId: value.projectId || null,
				conversationMode: value.conversationMode,
				overlapPolicy: value.overlapPolicy,
				maxTurns,
				missedRunGraceMin,
				enabled: true,
			};
			try {
				if (scheduleSeed?.editingId) {
					const existing = automations.find((a) => a.id === scheduleSeed.editingId);
					await onUpdateAutomation(scheduleSeed.editingId, {
						...payload,
						enabled: existing ? existing.enabled : true,
					});
				} else {
					await onCreateAutomation(payload);
				}
				setScheduleSeed(null);
				scheduleForm.reset(EMPTY_SCHEDULE_VALUES);
			} catch (failure) {
				setActionError(errorText(failure));
			}
		},
	});

	const webhookForm = useForm({
		defaultValues: hookSeed?.values ?? EMPTY_WEBHOOK_VALUES,
		validators: { onSubmit: webhookFormSchema },
		onSubmit: async ({ value }) => {
			setActionError(null);
			try {
				const events = parseCommaList(value.events);
				const actions = parseCommaList(value.actions);
				const repos = parseCommaList(value.repos);
				const eventFilter = {
					...(events.length > 0 ? { events } : {}),
					...(actions.length > 0 ? { actions } : {}),
					...(repos.length > 0 ? { repos } : {}),
				};
				if (hookSeed?.editingId) {
					await onUpdateWebhook(hookSeed.editingId, {
						name: value.name.trim(),
						provider: value.provider,
						automationId: value.automationId || null,
						projectId: value.projectId || null,
						eventFilter,
					});
				} else {
					const res = await onCreateWebhook({
						name: value.name.trim(),
						provider: value.provider,
						automationId: value.automationId || null,
						projectId: value.projectId || null,
						eventFilter,
						enabled: true,
					});
					setRevealedSecret({ webhookName: res.webhook.name, secret: res.secret, rotated: false });
				}
				webhookForm.reset(EMPTY_WEBHOOK_VALUES);
				setHookSeed(null);
			} catch (failure) {
				setActionError(errorText(failure));
			}
		},
	});

	useEffect(() => {
		if (!bot.id) return;
		setScheduleSeed(null);
		scheduleForm.reset(EMPTY_SCHEDULE_VALUES);
		setHookSeed(null);
		webhookForm.reset(EMPTY_WEBHOOK_VALUES);
	}, [bot.id, scheduleForm, webhookForm]);

	const autoTrigger = useSelector(scheduleForm.store, (s) => s.values.triggerKind);
	const savingAuto = useSelector(scheduleForm.store, (s) => s.isSubmitting);
	const canSubmitAuto = useSelector(scheduleForm.store, (s) => s.values.name.trim().length > 0 && s.values.prompt.trim().length > 0);
	const savingHook = useSelector(webhookForm.store, (s) => s.isSubmitting);
	const canSubmitHook = useSelector(webhookForm.store, (s) => s.values.name.trim().length > 0);
	const autoDirty = useSelector(scheduleForm.store, (s) => valuesDiffer(s.values, scheduleSeed?.values));
	const hookDirty = useSelector(webhookForm.store, (s) => valuesDiffer(s.values, hookSeed?.values));

	const dirty = autoDirty || hookDirty;
	const secretAtRisk = revealedSecret !== null || rotatingSecret;
	useEffect(() => {
		onGuardChange?.({ dirty, secret: secretAtRisk });
	}, [dirty, secretAtRisk, onGuardChange]);

	const openCreateAuto = () => {
		const next = { ...EMPTY_SCHEDULE_VALUES };
		setScheduleSeed({ editingId: null, values: next });
		scheduleForm.reset(next);
	};

	const openEditAuto = (auto: CloudBotAutomation) => {
		const next = scheduleValuesFromAutomation(auto);
		setScheduleSeed({ editingId: auto.id, values: next });
		scheduleForm.reset(next);
	};

	const closeAutoForm = () => {
		setScheduleSeed(null);
		scheduleForm.reset(EMPTY_SCHEDULE_VALUES);
	};

	const openCreateHook = () => {
		const next = { ...EMPTY_WEBHOOK_VALUES };
		setHookSeed({ editingId: null, values: next });
		webhookForm.reset(next);
	};

	const openEditHook = (hook: CloudBotWebhook) => {
		const next = webhookValuesFromRecord(hook);
		setHookSeed({ editingId: hook.id, values: next });
		webhookForm.reset(next);
	};

	const closeHookForm = () => {
		setHookSeed(null);
		webhookForm.reset(EMPTY_WEBHOOK_VALUES);
	};

	// The entry may arrive after the tab has opened, so it is awaited, and then opened only once.
	const openedEntry = useRef<string | null>(null);
	const hookFormRef = useRef<HTMLFormElement>(null);
	const scrollToHook = useRef(false);
	const entryAutomationId = openEntry?.automationId;
	const entryWebhookId = openEntry?.webhookId;
	const entryCreate = Boolean(openEntry?.create);
	useEffect(() => {
		const key = JSON.stringify([bot.id, entryAutomationId, entryWebhookId, entryCreate]);
		if (openedEntry.current === key) return;
		if (entryAutomationId) {
			const auto = automations.find((item) => item.id === entryAutomationId);
			if (!auto) return;
			const next = scheduleValuesFromAutomation(auto);
			setScheduleSeed({ editingId: auto.id, values: next });
			scheduleForm.reset(next);
		} else if (entryWebhookId) {
			const hook = webhooks.find((item) => item.id === entryWebhookId);
			if (!hook) return;
			const next = webhookValuesFromRecord(hook);
			scrollToHook.current = true;
			setHookSeed({ editingId: hook.id, values: next });
			webhookForm.reset(next);
		} else if (entryCreate) {
			const next = { ...EMPTY_SCHEDULE_VALUES };
			setScheduleSeed({ editingId: null, values: next });
			scheduleForm.reset(next);
		}
		openedEntry.current = key;
	}, [automations, bot.id, entryAutomationId, entryCreate, entryWebhookId, scheduleForm, webhookForm, webhooks]);

	useEffect(() => {
		if (!hookSeed || !scrollToHook.current) return;
		scrollToHook.current = false;
		hookFormRef.current?.scrollIntoView?.({ block: "start" });
	}, [hookSeed]);

	const handleRunNow = async (auto: CloudBotAutomation) => {
		if (!onTriggerRun || !canRunByHand(auto)) return;
		setActionError(null);
		setRunningAutoId(auto.id);
		try {
			await onTriggerRun({ automationId: auto.id });
		} catch (failure) {
			setActionError(errorText(failure));
		} finally {
			setRunningAutoId(null);
		}
	};

	const handleRotateSecret = async (hook: CloudBotWebhook) => {
		setActionError(null);
		setRotatingSecret(true);
		try {
			const res = await onRotateWebhook(hook.id);
			setRevealedSecret({ webhookName: hook.name, secret: res.secret, rotated: true });
		} catch (failure) {
			setActionError(errorText(failure));
		} finally {
			setRotatingSecret(false);
		}
	};

	const handleToggleDeliveries = async (hookId: string) => {
		const isOpen = expandedDeliveries.has(hookId);
		if (isOpen) {
			setExpandedDeliveries((prev) => {
				const next = new Set(prev);
				next.delete(hookId);
				return next;
			});
			return;
		}
		setExpandedDeliveries((prev) => new Set(prev).add(hookId));
		await refreshDeliveries(hookId);
	};

	const refreshDeliveries = async (hookId: string) => {
		setLoadingDeliveries((prev) => new Set(prev).add(hookId));
		try {
			await onLoadDeliveries(hookId);
		} catch (failure) {
			setActionError(errorText(failure));
		} finally {
			setLoadingDeliveries((prev) => {
				const next = new Set(prev);
				next.delete(hookId);
				return next;
			});
		}
	};

	const handleCopyIngestUrl = async (hook: CloudBotWebhook) => {
		if (!hook.ingestUrl) return;
		const fullUrl =
			hook.ingestUrl.startsWith("/") && typeof window !== "undefined" ? `${window.location.origin}${hook.ingestUrl}` : hook.ingestUrl;
		await copyText(fullUrl);
		setCopiedUrlId(hook.id);
		setTimeout(() => setCopiedUrlId((cur) => (cur === hook.id ? null : cur)), 1600);
	};

	const activeTriggerMeta = SCHEDULE_TRIGGER_KINDS.find((item) => item.value === autoTrigger) ?? SCHEDULE_TRIGGER_KINDS[0]!;
	const editingAutoId = scheduleSeed?.editingId ?? null;
	const editingHookId = hookSeed?.editingId ?? null;

	return (
		<div className="min-h-0 flex-1 overflow-y-auto scroll-stable px-6 py-5" data-bot-automations-tab="">
			<div className="@container/bot-form mx-auto max-w-[820px] space-y-7">
				{actionError && <DismissibleNotice tone="red" text={actionError} onDismiss={() => setActionError(null)} />}

				{/* Section 1: Cloud Schedules */}
				<Section
					title="Schedules"
					actions={
						<Button type="button" variant="secondary" size="sm" onClick={openCreateAuto} data-add-automation="">
							<Plus {...uiIcon(14)} />
							<span>Add schedule</span>
						</Button>
					}
					data-bot-schedules-section=""
				>
					{scheduleSeed && (
						<form
							noValidate
							onSubmit={(event) => {
								event.preventDefault();
								void scheduleForm.handleSubmit();
							}}
							className="mb-3 space-y-3 rounded-md bg-soft p-4"
							data-automation-form=""
						>
							<div className="flex items-center justify-between">
								<h3 className="text-ui font-semibold text-ink">{editingAutoId ? "Edit schedule" : "New schedule"}</h3>
								<IconButton type="button" label="Close schedule form" size="icon-xs" onClick={closeAutoForm}>
									<X {...uiIcon(14)} />
								</IconButton>
							</div>

							<div className="grid grid-cols-1 gap-2.5 @[560px]/bot-form:grid-cols-2">
								<scheduleForm.Field name="name">
									{(field) => {
										const err = firstFieldError(field.state.meta.errors);
										return (
											<Field label="Name" htmlFor={autoNameId} error={err}>
												<Input
													id={autoNameId}
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													placeholder="Morning CI triage"
													aria-invalid={Boolean(err) || undefined}
													className="rounded-sm text-ui"
													data-automation-name=""
												/>
											</Field>
										);
									}}
								</scheduleForm.Field>
								<div className="grid grid-cols-2 gap-2">
									<scheduleForm.Field name="triggerKind">
										{(field) => (
											<Field label="Trigger" htmlFor={autoTriggerId}>
												<Select
													items={SCHEDULE_TRIGGER_KINDS}
													value={field.state.value}
													onValueChange={(next) => {
														if (next) field.handleChange(next);
													}}
												>
													<SelectTrigger id={autoTriggerId} size="sm" data-automation-trigger="">
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														{SCHEDULE_TRIGGER_KINDS.map((opt) => (
															<SelectItem key={opt.value} value={opt.value}>
																{opt.label}
															</SelectItem>
														))}
													</SelectContent>
												</Select>
											</Field>
										)}
									</scheduleForm.Field>
									<scheduleForm.Field name="scheduleSpec">
										{(field) => (
											<Field label="Schedule">
												<Input
													mono
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													placeholder={activeTriggerMeta.placeholder}
													className="rounded-sm"
													data-automation-spec=""
												/>
											</Field>
										)}
									</scheduleForm.Field>
								</div>
							</div>

							<scheduleForm.Field name="prompt">
								{(field) => {
									const err = firstFieldError(field.state.meta.errors);
									return (
										<Field label="Prompt" htmlFor={autoPromptId} error={err}>
											<Textarea
												id={autoPromptId}
												rows={3}
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="Check overnight test failures and open a Needs you proposal if any regression is reproducible."
												aria-invalid={Boolean(err) || undefined}
												className="resize-y"
												data-automation-prompt=""
											/>
										</Field>
									);
								}}
							</scheduleForm.Field>

							<div className="grid grid-cols-1 gap-2.5 @[560px]/bot-form:grid-cols-3">
								<scheduleForm.Field name="conversationMode">
									{(field) => (
										<Field label="Conversation mode" htmlFor={autoConvModeId}>
											<Select
												items={BOT_CONVERSATION_MODE_OPTIONS}
												value={field.state.value}
												onValueChange={(next) => {
													if (next) field.handleChange(next);
												}}
											>
												<SelectTrigger id={autoConvModeId} size="sm" data-automation-conversation-mode="">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													{BOT_CONVERSATION_MODE_OPTIONS.map((opt) => (
														<SelectItem key={opt.value} value={opt.value}>
															{opt.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</Field>
									)}
								</scheduleForm.Field>
								<scheduleForm.Field name="overlapPolicy">
									{(field) => (
										<Field label="Overlap policy" htmlFor={autoOverlapId}>
											<Select
												items={BOT_OVERLAP_POLICY_OPTIONS}
												value={field.state.value}
												onValueChange={(next) => {
													if (next) field.handleChange(next);
												}}
											>
												<SelectTrigger id={autoOverlapId} size="sm" data-automation-overlap-policy="">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													{BOT_OVERLAP_POLICY_OPTIONS.map((opt) => (
														<SelectItem key={opt.value} value={opt.value}>
															{opt.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</Field>
									)}
								</scheduleForm.Field>
								<scheduleForm.Field name="projectId">
									{(field) => (
										<Field label="Project" htmlFor={autoProjectIdField}>
											<Select items={projectItems} value={field.state.value} onValueChange={(next) => field.handleChange(next ?? "")}>
												<SelectTrigger id={autoProjectIdField} size="sm" data-automation-project="">
													<SelectValue className="data-placeholder:text-ink" />
												</SelectTrigger>
												<SelectContent>
													{projectItems.map((opt) => (
														<SelectItem key={opt.value || "__none__"} value={opt.value}>
															{opt.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</Field>
									)}
								</scheduleForm.Field>
							</div>

							<div className="grid grid-cols-1 gap-2.5 @[560px]/bot-form:grid-cols-3">
								<scheduleForm.Field name="timezone">
									{(field) => (
										<Field label="Timezone">
											<Input
												mono
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="UTC"
												className="rounded-sm"
												data-automation-timezone=""
											/>
										</Field>
									)}
								</scheduleForm.Field>
								<scheduleForm.Field name="maxTurns">
									{(field) => {
										const err = firstFieldError(field.state.meta.errors);
										return (
											<Field label="Max turns" error={err}>
												<Input
													type="number"
													min={1}
													max={500}
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													aria-invalid={Boolean(err) || undefined}
													className="rounded-sm tnum"
													data-automation-max-turns=""
												/>
											</Field>
										);
									}}
								</scheduleForm.Field>
								<scheduleForm.Field name="missedRunGraceMin">
									{(field) => {
										const err = firstFieldError(field.state.meta.errors);
										return (
											<Field label="Missed grace (min)" error={err}>
												<Input
													type="number"
													min={0}
													max={10080}
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													aria-invalid={Boolean(err) || undefined}
													className="rounded-sm tnum"
													data-automation-grace-min=""
												/>
											</Field>
										);
									}}
								</scheduleForm.Field>
							</div>

							<div className="flex justify-end gap-2">
								<Button type="button" variant="outline" size="sm" onClick={closeAutoForm} disabled={savingAuto}>
									Cancel
								</Button>
								<Button type="submit" size="sm" disabled={savingAuto || !canSubmitAuto} data-automation-save="">
									{savingAuto ? "Saving…" : editingAutoId ? "Save schedule" : "Create schedule"}
								</Button>
							</div>
						</form>
					)}

					{automations.length === 0 ? (
						<p className="py-4 text-talk text-subtle" data-bot-automations-empty="">
							No scheduled automations yet.
						</p>
					) : (
						<RowList as="ul">
							{automations.map((auto) => {
								const convMode = auto.conversationMode === "fresh" ? "fresh" : "persistent";
								const overlap = auto.overlapPolicy === "queue_one" ? "queue_one" : "skip";
								const projectLabel = resolveProjectName(projects, auto.projectId);
								const status = automationStatus(auto);
								const lastRun = auto.lastRunAt ? formatTimeAgo(auto.lastRunAt, now) : "";
								const nextRun = auto.nextRunAt ? formatFutureOrAgo(auto.nextRunAt, now) : "";
								const meta: ReactNode[] = [
									scheduleCadence(auto),
									auto.lastRunAt
										? auto.lastStatus === "failed"
											? `Last failed ${lastRun}`
											: `Last ran ${lastRun}`
										: auto.lastStatus && auto.lastStatus !== "succeeded"
											? `Last ${auto.lastStatus}`
											: null,
									nextRun ? (
										<span key="next" data-automation-next-run={auto.id}>
											Next run {nextRun}
										</span>
									) : null,
									projectLabel ? `Runs in ${sanitize(projectLabel)}` : null,
									BOT_CONVERSATION_MODE_LABELS[convMode],
									BOT_OVERLAP_POLICY_LABELS[overlap],
									auto.lastConvId ? (
										onOpenConversation ? (
											<Button
												key="conv"
												type="button"
												variant="ghost"
												size="xs"
												onClick={() => onOpenConversation(auto.lastConvId!)}
												className="h-auto px-0 text-blue hover:bg-transparent hover:underline"
												data-automation-last-conv={auto.id}
											>
												Last conversation
											</Button>
										) : (
											<span key="conv" className="font-mono" data-automation-last-conv={auto.id}>
												{sanitize(auto.lastConvId)}
											</span>
										)
									) : null,
								];
								return (
									<li key={auto.id} data-automation-row={auto.id}>
										<ActionRow
											leading={<StatusDot tone={status.tone} pulse={status.pulse} label={status.label} data-automation-status={auto.id} />}
											title={sanitize(auto.name)}
											meta={meta}
											description={<span className="line-clamp-2">{sanitize(auto.prompt)}</span>}
											action={
												onTriggerRun ? (
													canRunByHand(auto) && (
														<Button
															type="button"
															variant="ghost"
															size="sm"
															disabled={paused || runningAutoId === auto.id}
															onClick={() => void handleRunNow(auto)}
															data-automation-run={auto.id}
															title={paused ? "Resume bot before running" : "Run now in Cloud"}
														>
															<Play {...uiIcon(14)} />
															<span>{runningAutoId === auto.id ? "Running…" : "Run"}</span>
														</Button>
													)
												) : !auto.enabled ? undefined : (
													<Switch
														checked={auto.enabled}
														aria-label={`Pause ${auto.name}`}
														onCheckedChange={(checked) => void onUpdateAutomation(auto.id, { enabled: checked })}
														data-automation-toggle={auto.id}
													/>
												)
											}
											menuLabel={`Actions for ${auto.name}`}
											menuItems={[
												{ id: "edit", label: "Edit", icon: <Pencil {...uiIcon(14)} />, onSelect: () => openEditAuto(auto) },
												{
													id: "toggle",
													label: auto.enabled ? "Pause" : "Resume",
													icon: auto.enabled ? <Pause {...uiIcon(14)} /> : <Play {...uiIcon(14)} />,
													onSelect: () =>
														void onUpdateAutomation(auto.id, { enabled: !auto.enabled }).catch((failure) =>
															setActionError(errorText(failure)),
														),
												},
												"separator",
												{
													id: "delete",
													label: "Delete",
													icon: <Trash2 {...uiIcon(14)} />,
													destructive: true,
													onSelect: () => setPendingDeleteAuto(auto),
												},
											]}
										/>
									</li>
								);
							})}
						</RowList>
					)}
				</Section>

				{/* Section 2: Ingest-Filtered Signed Webhooks */}
				<Section
					title="Signed webhooks"
					actions={
						<Button
							type="button"
							variant="secondary"
							size="sm"
							onClick={() => {
								if (hookSeed && !hookSeed.editingId) {
									closeHookForm();
								} else {
									openCreateHook();
								}
							}}
							data-add-webhook=""
						>
							<Plus {...uiIcon(14)} />
							<span>Add webhook</span>
						</Button>
					}
					data-bot-webhooks-section=""
				>
					{revealedSecret && (
						<div role="status" className="mb-3 space-y-2 rounded-md bg-yellow-soft/60 p-4" data-webhook-secret-reveal="">
							<div className="flex items-start justify-between gap-2">
								<div className="space-y-0.5">
									<div className="text-ui font-semibold text-ink">
										{revealedSecret.rotated
											? `New secret for ${revealedSecret.webhookName}`
											: `Signing secret for ${revealedSecret.webhookName}`}
									</div>
									<p className="text-talk text-yellow">
										Shown once — copy and save this HMAC-SHA256 signing secret now. It cannot be viewed again.
									</p>
								</div>
								<IconButton type="button" label="Dismiss signing secret" size="icon-xs" onClick={() => setRevealedSecret(null)}>
									<X {...uiIcon(14)} />
								</IconButton>
							</div>
							<div className="flex items-center gap-2">
								<code
									className="min-w-0 flex-1 overflow-x-auto rounded-sm border border-line-strong bg-raised px-2.5 py-1.5 font-mono text-meta text-ink select-all"
									data-webhook-secret-value=""
								>
									{revealedSecret.secret}
								</code>
								<Button
									type="button"
									variant="default"
									size="default"
									onClick={() => void secretCopy.copy(revealedSecret.secret)}
									data-webhook-secret-copy=""
								>
									{secretCopy.copied ? <Check {...uiIcon(14)} /> : <Copy {...uiIcon(14)} />}
									<span>{secretCopy.copied ? "Copied" : "Copy secret"}</span>
								</Button>
							</div>
						</div>
					)}

					{hookSeed && (
						<form
							ref={hookFormRef}
							noValidate
							onSubmit={(event) => {
								event.preventDefault();
								void webhookForm.handleSubmit();
							}}
							className="mb-3 space-y-3 rounded-md bg-soft p-4"
							data-webhook-form=""
						>
							<div className="flex items-center justify-between">
								<h3 className="text-ui font-semibold text-ink">{editingHookId ? "Edit signed webhook" : "New signed webhook"}</h3>
								<IconButton type="button" label="Close webhook form" size="icon-xs" onClick={closeHookForm}>
									<X {...uiIcon(14)} />
								</IconButton>
							</div>

							<div className="grid grid-cols-1 gap-2.5 @[560px]/bot-form:grid-cols-2">
								<webhookForm.Field name="name">
									{(field) => {
										const err = firstFieldError(field.state.meta.errors);
										return (
											<Field label="Name" htmlFor={hookNameId} error={err}>
												<Input
													id={hookNameId}
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													placeholder="GitHub CI"
													aria-invalid={Boolean(err) || undefined}
													className="rounded-sm text-ui"
													data-webhook-name=""
												/>
											</Field>
										);
									}}
								</webhookForm.Field>
								<webhookForm.Field name="provider">
									{(field) => (
										<Field label="Provider" htmlFor={hookProviderId}>
											<Select
												items={WEBHOOK_PROVIDER_OPTIONS}
												value={field.state.value}
												onValueChange={(next) => {
													if (next) field.handleChange(next);
												}}
											>
												<SelectTrigger id={hookProviderId} size="sm" data-webhook-provider="">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													{WEBHOOK_PROVIDER_OPTIONS.map((opt) => (
														<SelectItem key={opt.value} value={opt.value}>
															{opt.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</Field>
									)}
								</webhookForm.Field>
							</div>

							<div className="grid grid-cols-1 gap-2.5 @[560px]/bot-form:grid-cols-2">
								<webhookForm.Field name="projectId">
									{(field) => (
										<Field label="Project" htmlFor={hookProjectIdField}>
											<Select items={projectItems} value={field.state.value} onValueChange={(next) => field.handleChange(next ?? "")}>
												<SelectTrigger id={hookProjectIdField} size="sm" data-webhook-project="">
													<SelectValue className="data-placeholder:text-ink" />
												</SelectTrigger>
												<SelectContent>
													{projectItems.map((opt) => (
														<SelectItem key={opt.value || "__none__"} value={opt.value}>
															{opt.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</Field>
									)}
								</webhookForm.Field>
								<webhookForm.Field name="automationId">
									{(field) => (
										<Field label="Linked schedule" htmlFor={hookAutomationIdField}>
											<Select
												items={linkedAutomationItems}
												value={field.state.value}
												onValueChange={(next) => field.handleChange(next ?? "")}
											>
												<SelectTrigger id={hookAutomationIdField} size="sm" data-webhook-automation="">
													<SelectValue className="data-placeholder:text-ink" />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="">None (direct webhook run)</SelectItem>
													{automations.map((auto) => (
														<SelectItem key={auto.id} value={auto.id}>
															{auto.name}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</Field>
									)}
								</webhookForm.Field>
							</div>

							<div className="grid grid-cols-1 gap-2.5 @[560px]/bot-form:grid-cols-3">
								<webhookForm.Field name="events">
									{(field) => (
										<Field label="Events filter">
											<Input
												mono
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="workflow_run, push"
												className="rounded-sm"
												data-webhook-filter-events=""
											/>
										</Field>
									)}
								</webhookForm.Field>
								<webhookForm.Field name="actions">
									{(field) => (
										<Field label="Actions filter">
											<Input
												mono
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="completed, opened"
												className="rounded-sm"
												data-webhook-filter-actions=""
											/>
										</Field>
									)}
								</webhookForm.Field>
								<webhookForm.Field name="repos">
									{(field) => (
										<Field label="Repos filter">
											<Input
												mono
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="org/repo"
												className="rounded-sm"
												data-webhook-filter-repos=""
											/>
										</Field>
									)}
								</webhookForm.Field>
							</div>

							<div className="flex justify-end gap-2">
								<Button type="button" variant="outline" size="sm" onClick={closeHookForm} disabled={savingHook}>
									Cancel
								</Button>
								<Button type="submit" size="sm" disabled={savingHook || !canSubmitHook} data-webhook-save="">
									{savingHook ? "Saving…" : editingHookId ? "Save webhook" : "Create webhook"}
								</Button>
							</div>
						</form>
					)}

					{webhooks.length === 0 ? (
						<p className="py-4 text-talk text-subtle" data-bot-webhooks-empty="">
							No signed webhooks configured
						</p>
					) : (
						<RowList as="ul">
							{webhooks.map((hook) => {
								const expanded = expandedDeliveries.has(hook.id);
								const deliveries = deliveriesByWebhook.get(hook.id) ?? [];
								const loadingLog = loadingDeliveries.has(hook.id);
								const projectLabel = resolveProjectName(projects, hook.projectId);
								const linkedAuto = hook.automationId ? automations.find((a) => a.id === hook.automationId) : undefined;
								const filter = hook.eventFilter;
								const filterText = [
									filter?.events && filter.events.length > 0 ? `events: ${filter.events.join(", ")}` : null,
									filter?.actions && filter.actions.length > 0 ? `actions: ${filter.actions.join(", ")}` : null,
									filter?.repos && filter.repos.length > 0 ? `repos: ${filter.repos.join(", ")}` : null,
								]
									.filter(Boolean)
									.join(" · ");
								const meta: ReactNode[] = [
									hook.provider === "github" ? "GitHub" : "Generic",
									projectLabel ? (
										<span key="project" data-webhook-project-badge={hook.id}>
											{sanitize(projectLabel)}
										</span>
									) : null,
									linkedAuto ? `Linked to ${sanitize(linkedAuto.name)}` : null,
									filterText ? (
										<span key="filters" data-webhook-filters={hook.id}>
											{filterText}
										</span>
									) : null,
									hook.secretPreview ? (
										<span key="secret" className="font-mono" data-webhook-secret-preview={hook.id}>
											{sanitize(hook.secretPreview)}
										</span>
									) : null,
									hook.lastDeliveryAt ? `Last delivery ${formatTimeAgo(hook.lastDeliveryAt, now)}` : null,
								];
								return (
									<li key={hook.id} data-webhook-row={hook.id}>
										<ActionRow
											leading={
												<StatusDot
													tone={hook.enabled ? "green" : "yellow"}
													label={hook.enabled ? "Enabled" : "Paused"}
													data-webhook-status={hook.id}
												/>
											}
											title={sanitize(hook.name)}
											meta={meta}
											description={
												hook.ingestUrl ? (
													<span className="flex min-w-0 items-center gap-1">
														<code className="min-w-0 truncate rounded-xs bg-code px-1.5 py-0.5 font-mono text-meta text-ink">
															{sanitize(hook.ingestUrl)}
														</code>
														<Button
															type="button"
															variant="ghost"
															size="xs"
															onClick={() => void handleCopyIngestUrl(hook)}
															className="shrink-0"
															data-webhook-copy-url={hook.id}
														>
															{copiedUrlId === hook.id ? <Check {...uiIcon(14)} /> : <Copy {...uiIcon(14)} />}
															<span>{copiedUrlId === hook.id ? "Copied" : "Copy URL"}</span>
														</Button>
													</span>
												) : undefined
											}
											action={
												<Button
													type="button"
													variant="ghost"
													size="sm"
													aria-expanded={expanded}
													onClick={() => void handleToggleDeliveries(hook.id)}
													data-webhook-deliveries-toggle={hook.id}
												>
													{expanded ? <ChevronDown {...uiIcon(14)} /> : <ChevronRight {...uiIcon(14)} />}
													<span>Deliveries</span>
												</Button>
											}
											menuLabel={`Actions for ${hook.name}`}
											menuItems={[
												{ id: "edit", label: "Edit", icon: <Pencil {...uiIcon(14)} />, onSelect: () => openEditHook(hook) },
												{
													id: "rotate",
													label: "Rotate secret",
													icon: <RotateCcw {...uiIcon(14)} />,
													onSelect: () => setPendingRotateHook(hook),
												},
												"separator",
												{
													id: "toggle",
													label: hook.enabled ? "Disable" : "Enable",
													icon: hook.enabled ? <Pause {...uiIcon(14)} /> : <Play {...uiIcon(14)} />,
													onSelect: () =>
														void onUpdateWebhook(hook.id, { enabled: !hook.enabled }).catch((failure) =>
															setActionError(errorText(failure)),
														),
												},
												"separator",
												{
													id: "delete",
													label: "Delete",
													icon: <Trash2 {...uiIcon(14)} />,
													destructive: true,
													onSelect: () => setPendingDeleteHook(hook),
												},
											]}
										/>

										{expanded && (
											<div className="mt-2.5 ml-5 border-l border-line pl-3" data-webhook-deliveries={hook.id}>
												<div className="flex items-center justify-between pb-1.5">
													<span className="text-meta font-medium text-subtle">Outbox deliveries</span>
													<Button
														type="button"
														variant="ghost"
														size="xs"
														aria-busy={loadingLog || undefined}
														disabled={loadingLog}
														onClick={() => void refreshDeliveries(hook.id)}
													>
														<RefreshCw {...uiIcon(14)} />
														<span>{loadingLog ? "Refreshing…" : "Refresh"}</span>
													</Button>
												</div>
												{deliveries.length === 0 ? (
													<p className="py-2 text-talk text-subtle">{loadingLog ? "Loading deliveries…" : "No deliveries recorded yet."}</p>
												) : (
													<ul className="divide-y divide-line">
														{deliveries.map((del) => {
															const statusLabel = BOT_DELIVERY_STATUS_LABELS[del.status] ?? del.status;
															const when = del.createdAt ?? del.receivedAt;
															return (
																<li
																	key={del.id}
																	className="flex flex-wrap items-center gap-2 py-1.5 text-talk"
																	data-delivery-row={del.id}
																	data-delivery-status={del.status}
																>
																	<StatusDot tone={deliveryStatusTone(del.status)} label={statusLabel} />
																	<span className="text-meta font-medium text-ink">{statusLabel}</span>
																	{del.eventName && <span className="font-mono text-meta text-ink">{sanitize(del.eventName)}</span>}
																	{del.dedupKey && (
																		<span
																			className="max-w-[180px] truncate font-mono text-meta text-subtle"
																			title={del.dedupKey}
																			data-delivery-dedup-key={del.id}
																		>
																			{sanitize(del.dedupKey)}
																		</span>
																	)}
																	{!del.dedupKey && del.deliveryId && (
																		<span className="max-w-[140px] truncate font-mono text-meta text-subtle">
																			{sanitize(del.deliveryId)}
																		</span>
																	)}
																	{del.convId &&
																		(onOpenConversation ? (
																			<Button
																				type="button"
																				variant="ghost"
																				size="xs"
																				onClick={() => onOpenConversation(del.convId!)}
																				className="h-auto px-0 font-mono text-blue hover:bg-transparent hover:underline"
																				data-delivery-conv-id={del.id}
																			>
																				{sanitize(del.convId)}
																			</Button>
																		) : (
																			<span className="font-mono text-meta text-subtle" data-delivery-conv-id={del.id}>
																				{sanitize(del.convId)}
																			</span>
																		))}
																	{del.expiresAt !== undefined && (
																		<span className="text-meta text-subtle tnum" data-delivery-expires-at={del.id}>
																			{del.expiresAt > now
																				? `expires ${formatFutureOrAgo(del.expiresAt, now)}`
																				: `expired ${formatTimeAgo(del.expiresAt, now)}`}
																		</span>
																	)}
																	{when !== undefined && (
																		<span className="ml-auto text-meta text-subtle tnum">{formatTimeAgo(when, now)}</span>
																	)}
																	{del.error && <span className="w-full text-meta text-red">{sanitize(del.error)}</span>}
																</li>
															);
														})}
													</ul>
												)}
											</div>
										)}
									</li>
								);
							})}
						</RowList>
					)}
				</Section>
			</div>

			{pendingDeleteAuto && (
				<ConfirmDialog
					title={`Delete ${pendingDeleteAuto.name}?`}
					confirmLabel="Delete schedule"
					label="confirm-delete-automation"
					onCancel={() => setPendingDeleteAuto(null)}
					onConfirm={() => {
						const target = pendingDeleteAuto;
						setPendingDeleteAuto(null);
						void onDeleteAutomation(target.id).catch((failure) => setActionError(errorText(failure)));
					}}
				>
					This permanently deletes the schedule <strong className="font-medium text-ink">{pendingDeleteAuto.name}</strong> and its run
					history. This cannot be undone.
				</ConfirmDialog>
			)}

			{pendingDeleteHook && (
				<ConfirmDialog
					title={`Delete ${pendingDeleteHook.name}?`}
					confirmLabel="Delete webhook"
					label="confirm-delete-webhook"
					onCancel={() => setPendingDeleteHook(null)}
					onConfirm={() => {
						const target = pendingDeleteHook;
						setPendingDeleteHook(null);
						void onDeleteWebhook(target.id).catch((failure) => setActionError(errorText(failure)));
					}}
				>
					This permanently deletes the signed webhook <strong className="font-medium text-ink">{pendingDeleteHook.name}</strong>, its
					signing secret, and delivery logs. Incoming signed events will stop routing. This cannot be undone.
				</ConfirmDialog>
			)}

			{pendingRotateHook && (
				<ConfirmDialog
					title={`Rotate secret for ${pendingRotateHook.name}?`}
					confirmLabel="Rotate secret"
					label="confirm-rotate-webhook"
					onCancel={() => setPendingRotateHook(null)}
					onConfirm={() => {
						const target = pendingRotateHook;
						setPendingRotateHook(null);
						void handleRotateSecret(target);
					}}
				>
					Rotating immediately invalidates the current HMAC-SHA256 signing secret for{" "}
					<strong className="font-medium text-ink">{pendingRotateHook.name}</strong>. The new secret is shown once and cannot be viewed
					again.
				</ConfirmDialog>
			)}
		</div>
	);
}
