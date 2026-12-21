import { useForm, useSelector } from "@tanstack/react-form";
import { Check, ChevronDown, ChevronRight, Copy, Pencil, Play, Plus, RefreshCw, RotateCcw, Trash2, Undo2, Webhook, X } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import * as v from "valibot";
import { UI_ICON_STROKE } from "../../../components/icons";
import { cx } from "../../../components/ui";
import { Button } from "../../../components/ui-shadcn/button";
import { FormField, firstFieldError } from "../../../components/ui-shadcn/form-field";
import { Input } from "../../../components/ui-shadcn/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui-shadcn/select";
import { Switch } from "../../../components/ui-shadcn/switch";
import type {
	BotWebhookSecretResponse,
	CreateBotAutomationRequest,
	CreateBotWebhookRequest,
	UpdateBotAutomationRequest,
	UpdateBotRequest,
	UpdateBotWebhookRequest,
} from "../../../lib/api";
import { copyText, useCopyFeedback } from "../../../lib/clipboard";
import {
	type BotAutomation,
	type BotPermissionMode,
	type BotRecord,
	type BotRunTriggerKind,
	type BotTriggerKind,
	type BotWebhookDeliveryRecord,
	type BotWebhookProvider,
	type BotWebhookRecord,
	DEFAULT_BOT_LOOK_AROUND_CONFIG,
	DEFAULT_BOT_MEMORY_UPKEEP_CONFIG,
	sanitize,
} from "../../contract";
import {
	BOT_DELIVERY_STATUS_LABELS,
	BOT_PERMISSION_LABEL,
	BOT_PERMISSION_OPTIONS,
	BOT_TRIGGER_LABELS,
	deliveryStatusBadgeClass,
	errorText,
	formatTimeAgo,
	runStatusDotClass,
	type WebhookDeliveriesMap,
} from "./types";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

type ScheduleTriggerKind = Extract<BotTriggerKind, "cron" | "interval" | "once">;

const SCHEDULE_TRIGGER_KINDS: readonly { value: ScheduleTriggerKind; label: string; placeholder: string }[] = [
	{ value: "cron", label: "Cron", placeholder: "0 9 * * 1-5" },
	{ value: "interval", label: "Interval", placeholder: "30m" },
	{ value: "once", label: "Once", placeholder: "2026-12-31T17:00:00Z" },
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
	permissionMode: "" | BotPermissionMode;
	maxTurns: string;
}

const EMPTY_SCHEDULE_VALUES: ScheduleFormValues = {
	name: "",
	prompt: "",
	triggerKind: "cron",
	scheduleSpec: "0 9 * * 1-5",
	timezone: "UTC",
	permissionMode: "",
	maxTurns: "24",
};

function scheduleValuesFromAutomation(auto: BotAutomation): ScheduleFormValues {
	return {
		name: auto.name,
		prompt: auto.prompt,
		triggerKind: auto.triggerKind === "interval" || auto.triggerKind === "once" ? auto.triggerKind : "cron",
		scheduleSpec: auto.scheduleSpec ?? "",
		timezone: auto.timezone ?? "UTC",
		permissionMode: auto.permissionMode ?? "",
		maxTurns: String(auto.maxTurns ?? 24),
	};
}

const scheduleFormSchema = v.object({
	name: v.pipe(v.string(), v.trim(), v.nonEmpty("Enter a schedule name.")),
	prompt: v.pipe(v.string(), v.trim(), v.nonEmpty("Enter a prompt for this schedule.")),
	triggerKind: v.picklist(["cron", "interval", "once"]),
	scheduleSpec: v.string(),
	timezone: v.string(),
	permissionMode: v.picklist(["", "read-only", "propose-only", "full-access"]),
	maxTurns: v.pipe(
		v.string(),
		v.trim(),
		v.check((val) => {
			if (!val) return true;
			const parsed = Number.parseInt(val, 10);
			return Number.isFinite(parsed) && parsed >= 1 && parsed <= 500;
		}, "Max turns must be between 1 and 500."),
	),
});

interface WebhookFormValues {
	name: string;
	provider: BotWebhookProvider;
	automationId: string;
	events: string;
	actions: string;
	repos: string;
}

const EMPTY_WEBHOOK_VALUES: WebhookFormValues = {
	name: "",
	provider: "generic",
	automationId: "",
	events: "",
	actions: "",
	repos: "",
};

const webhookFormSchema = v.object({
	name: v.pipe(v.string(), v.trim(), v.nonEmpty("Enter a webhook name.")),
	provider: v.picklist(["generic", "github"]),
	automationId: v.string(),
	events: v.string(),
	actions: v.string(),
	repos: v.string(),
});

interface LookAroundFormValues {
	enabled: boolean;
	schedule: string;
	targets: string;
	cap: string;
}

const lookAroundSchema = v.object({
	enabled: v.boolean(),
	schedule: v.pipe(
		v.string(),
		v.rawCheck(({ dataset, addIssue }) => {
			if (!dataset.typed) return;
			const parsed = parseLookAroundScheduleInput(dataset.value);
			if ("error" in parsed) addIssue({ message: parsed.error });
		}),
	),
	targets: v.string(),
	cap: v.pipe(
		v.string(),
		v.trim(),
		v.check((val) => {
			if (!val) return true;
			const parsed = Number.parseInt(val, 10);
			return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100;
		}, "Daily cap must be between 0 and 100."),
	),
});

interface MemoryUpkeepFormValues {
	enabled: boolean;
	schedule: string;
	timezone: string;
}

const memoryUpkeepSchema = v.object({
	enabled: v.boolean(),
	schedule: v.string(),
	timezone: v.string(),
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

export interface BotAutomationsTabProps {
	bot: BotRecord;
	automations: readonly BotAutomation[];
	webhooks: readonly BotWebhookRecord[];
	deliveriesByWebhook: WebhookDeliveriesMap;
	hostCanRpc: boolean;
	onCreateAutomation: (input: CreateBotAutomationRequest) => Promise<void>;
	onUpdateAutomation: (autoId: string, input: UpdateBotAutomationRequest) => Promise<void>;
	onDeleteAutomation: (autoId: string) => Promise<void>;
	onTriggerRun: (input: { automationId?: string; triggerKind?: BotRunTriggerKind; prompt?: string }) => Promise<void>;
	onCreateWebhook: (input: CreateBotWebhookRequest) => Promise<BotWebhookSecretResponse>;
	onUpdateWebhook: (hookId: string, input: UpdateBotWebhookRequest) => Promise<void>;
	onDeleteWebhook: (hookId: string) => Promise<void>;
	onRotateWebhook: (hookId: string) => Promise<BotWebhookSecretResponse>;
	onLoadDeliveries: (hookId: string) => Promise<readonly BotWebhookDeliveryRecord[]>;
	onUpdateBot: (input: UpdateBotRequest) => Promise<void>;
	onUndoMemory: () => Promise<void>;
}

export function BotAutomationsTab({
	bot,
	automations,
	webhooks,
	deliveriesByWebhook,
	hostCanRpc,
	onCreateAutomation,
	onUpdateAutomation,
	onDeleteAutomation,
	onTriggerRun,
	onCreateWebhook,
	onUpdateWebhook,
	onDeleteWebhook,
	onRotateWebhook,
	onLoadDeliveries,
	onUpdateBot,
	onUndoMemory,
}: BotAutomationsTabProps) {
	const now = Date.now();
	const [actionError, setActionError] = useState<string | null>(null);

	// Schedule panel open/edit state & active row run indicator
	const [scheduleSeed, setScheduleSeed] = useState<{ editingId: string | null; values: ScheduleFormValues } | null>(null);
	const [runningAutoId, setRunningAutoId] = useState<string | null>(null);

	// Webhook panel open & list UI state
	const [hookFormOpen, setHookFormOpen] = useState(false);
	const [revealedSecret, setRevealedSecret] = useState<{ webhookName: string; secret: string; rotated: boolean } | null>(null);
	const [expandedDeliveries, setExpandedDeliveries] = useState<ReadonlySet<string>>(() => new Set());
	const [loadingDeliveries, setLoadingDeliveries] = useState<ReadonlySet<string>>(() => new Set());
	const [copiedUrlId, setCopiedUrlId] = useState<string | null>(null);
	const [undoingMemory, setUndoingMemory] = useState(false);
	const secretCopy = useCopyFeedback();

	const autoNameId = useId();
	const autoTriggerId = useId();
	const autoPromptId = useId();
	const autoPermissionId = useId();
	const hookNameId = useId();
	const hookProviderId = useId();
	const hookAutomationIdField = useId();

	const permissionItems = useMemo(
		() => [
			{ value: "", label: `Bot default (${BOT_PERMISSION_LABEL[bot.permissionMode]})` },
			...BOT_PERMISSION_OPTIONS.map((opt) => ({ value: opt.mode, label: opt.label })),
		],
		[bot.permissionMode],
	);

	const linkedAutomationItems = useMemo(
		() => [{ value: "", label: "None (direct webhook run)" }, ...automations.map((auto) => ({ value: auto.id, label: auto.name }))],
		[automations],
	);

	const lookAroundDefaults = useMemo<LookAroundFormValues>(
		() => ({
			enabled: Boolean(bot.lookAround?.enabled ?? DEFAULT_BOT_LOOK_AROUND_CONFIG.enabled),
			schedule:
				bot.lookAround?.scheduleSpec?.trim() ||
				`every ${bot.lookAround?.intervalMinutes ?? DEFAULT_BOT_LOOK_AROUND_CONFIG.intervalMinutes}m`,
			targets: (bot.lookAround?.targets ?? []).join(", "),
			cap: String(bot.lookAround?.maxProposalsPerDay ?? 3),
		}),
		[bot.lookAround],
	);

	const upkeepDefaults = useMemo<MemoryUpkeepFormValues>(
		() => ({
			enabled: Boolean(bot.memoryUpkeep?.enabled ?? DEFAULT_BOT_MEMORY_UPKEEP_CONFIG.enabled),
			schedule: bot.memoryUpkeep?.scheduleSpec ?? DEFAULT_BOT_MEMORY_UPKEEP_CONFIG.scheduleSpec,
			timezone: bot.memoryUpkeep?.timezone ?? DEFAULT_BOT_MEMORY_UPKEEP_CONFIG.timezone,
		}),
		[bot.memoryUpkeep],
	);

	const scheduleForm = useForm({
		defaultValues: scheduleSeed?.values ?? EMPTY_SCHEDULE_VALUES,
		validators: { onSubmit: scheduleFormSchema },
		onSubmit: async ({ value }) => {
			setActionError(null);
			const parsedTurns = Number.parseInt(value.maxTurns.trim(), 10);
			const maxTurns = Number.isNaN(parsedTurns) ? 24 : Math.max(1, Math.min(500, parsedTurns));
			const payload: CreateBotAutomationRequest = {
				name: value.name.trim(),
				prompt: value.prompt.trim(),
				triggerKind: value.triggerKind,
				scheduleSpec: value.scheduleSpec.trim(),
				timezone: value.timezone.trim() || "UTC",
				permissionMode: value.permissionMode || null,
				maxTurns,
				enabled: true,
			};
			try {
				if (scheduleSeed?.editingId) {
					await onUpdateAutomation(scheduleSeed.editingId, payload);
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
		defaultValues: EMPTY_WEBHOOK_VALUES,
		validators: { onSubmit: webhookFormSchema },
		onSubmit: async ({ value }) => {
			setActionError(null);
			try {
				const events = parseCommaList(value.events);
				const actions = parseCommaList(value.actions);
				const repos = parseCommaList(value.repos);
				const res = await onCreateWebhook({
					name: value.name.trim(),
					provider: value.provider,
					automationId: value.automationId || null,
					eventFilter: {
						...(events.length > 0 ? { events } : {}),
						...(actions.length > 0 ? { actions } : {}),
						...(repos.length > 0 ? { repos } : {}),
					},
					enabled: true,
				});
				setRevealedSecret({ webhookName: res.webhook.name, secret: res.secret, rotated: false });
				webhookForm.reset(EMPTY_WEBHOOK_VALUES);
				setHookFormOpen(false);
			} catch (failure) {
				setActionError(errorText(failure));
			}
		},
	});

	const lookAroundForm = useForm({
		defaultValues: lookAroundDefaults,
		validators: { onSubmit: lookAroundSchema },
		onSubmit: async ({ value }) => {
			const parsedSchedule = parseLookAroundScheduleInput(value.schedule);
			if ("error" in parsedSchedule) {
				setActionError(parsedSchedule.error);
				return;
			}
			setActionError(null);
			try {
				const parsedCap = Number.parseInt(value.cap, 10);
				const maxProposalsPerDay = Number.isNaN(parsedCap) ? 3 : Math.max(0, Math.min(100, parsedCap));
				const targets = parseCommaList(value.targets);
				await onUpdateBot({
					lookAround: {
						enabled: value.enabled,
						...(parsedSchedule.intervalMinutes !== undefined ? { intervalMinutes: parsedSchedule.intervalMinutes } : {}),
						...(parsedSchedule.scheduleSpec !== undefined ? { scheduleSpec: parsedSchedule.scheduleSpec } : {}),
						targets,
						maxProposalsPerDay,
						permissionMode: "read-only",
					},
				});
			} catch (failure) {
				setActionError(errorText(failure));
			}
		},
	});

	const upkeepForm = useForm({
		defaultValues: upkeepDefaults,
		validators: { onSubmit: memoryUpkeepSchema },
		onSubmit: async ({ value }) => {
			setActionError(null);
			try {
				await onUpdateBot({
					memoryUpkeep: {
						enabled: value.enabled,
						scheduleSpec: value.schedule.trim() || DEFAULT_BOT_MEMORY_UPKEEP_CONFIG.scheduleSpec,
						timezone: value.timezone.trim() || "UTC",
					},
				});
			} catch (failure) {
				setActionError(errorText(failure));
			}
		},
	});

	const botSyncKey = `${bot.id}:${bot.revision}`;
	useEffect(() => {
		if (!botSyncKey) return;
		lookAroundForm.reset(lookAroundDefaults);
		upkeepForm.reset(upkeepDefaults);
	}, [botSyncKey, lookAroundDefaults, lookAroundForm, upkeepDefaults, upkeepForm]);

	useEffect(() => {
		if (!bot.id) return;
		setScheduleSeed(null);
		scheduleForm.reset(EMPTY_SCHEDULE_VALUES);
		setHookFormOpen(false);
		webhookForm.reset(EMPTY_WEBHOOK_VALUES);
	}, [bot.id, scheduleForm, webhookForm]);

	const autoTrigger = useSelector(scheduleForm.store, (s) => s.values.triggerKind);
	const savingAuto = useSelector(scheduleForm.store, (s) => s.isSubmitting);
	const canSubmitAuto = useSelector(scheduleForm.store, (s) => s.values.name.trim().length > 0 && s.values.prompt.trim().length > 0);
	const savingHook = useSelector(webhookForm.store, (s) => s.isSubmitting);
	const canSubmitHook = useSelector(webhookForm.store, (s) => s.values.name.trim().length > 0);
	const savingLook = useSelector(lookAroundForm.store, (s) => s.isSubmitting);
	const savingUpkeep = useSelector(upkeepForm.store, (s) => s.isSubmitting);

	const openCreateAuto = () => {
		const next = { ...EMPTY_SCHEDULE_VALUES };
		setScheduleSeed({ editingId: null, values: next });
		scheduleForm.reset(next);
	};

	const openEditAuto = (auto: BotAutomation) => {
		const next = scheduleValuesFromAutomation(auto);
		setScheduleSeed({ editingId: auto.id, values: next });
		scheduleForm.reset(next);
	};

	const closeAutoForm = () => {
		setScheduleSeed(null);
		scheduleForm.reset(EMPTY_SCHEDULE_VALUES);
	};

	const closeHookForm = () => {
		setHookFormOpen(false);
		webhookForm.reset(EMPTY_WEBHOOK_VALUES);
	};

	const handleRunNow = async (auto: BotAutomation) => {
		setActionError(null);
		setRunningAutoId(auto.id);
		try {
			const kind: BotRunTriggerKind =
				auto.triggerKind === "interval" ||
				auto.triggerKind === "once" ||
				auto.triggerKind === "look_around" ||
				auto.triggerKind === "memory_upkeep"
					? auto.triggerKind
					: "cron";
			await onTriggerRun({ automationId: auto.id, triggerKind: kind });
		} catch (failure) {
			setActionError(errorText(failure));
		} finally {
			setRunningAutoId(null);
		}
	};

	const handleRotateSecret = async (hook: BotWebhookRecord) => {
		setActionError(null);
		try {
			const res = await onRotateWebhook(hook.id);
			setRevealedSecret({ webhookName: hook.name, secret: res.secret, rotated: true });
		} catch (failure) {
			setActionError(errorText(failure));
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

	const handleCopyIngestUrl = async (hook: BotWebhookRecord) => {
		if (!hook.ingestUrl) return;
		const fullUrl =
			hook.ingestUrl.startsWith("/") && typeof window !== "undefined" ? `${window.location.origin}${hook.ingestUrl}` : hook.ingestUrl;
		await copyText(fullUrl);
		setCopiedUrlId(hook.id);
		setTimeout(() => setCopiedUrlId((cur) => (cur === hook.id ? null : cur)), 1600);
	};

	const handleUndoMemory = async () => {
		setUndoingMemory(true);
		setActionError(null);
		try {
			await onUndoMemory();
		} catch (failure) {
			setActionError(errorText(failure));
		} finally {
			setUndoingMemory(false);
		}
	};

	const activeTriggerMeta = SCHEDULE_TRIGGER_KINDS.find((item) => item.value === autoTrigger) ?? SCHEDULE_TRIGGER_KINDS[0]!;
	const editingAutoId = scheduleSeed?.editingId ?? null;

	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5" data-bot-automations-tab="">
			<div className="mx-auto max-w-[820px] space-y-7">
				{actionError && (
					<div role="alert" className="flex items-center justify-between gap-2 rounded-[6px] bg-red-soft px-3 py-2 text-[12px] text-red">
						<span>{actionError}</span>
						<button type="button" onClick={() => setActionError(null)} className="text-[12px] underline">
							Dismiss
						</button>
					</div>
				)}

				{/* Section 1: Schedules */}
				<section aria-label="Schedules" data-bot-schedules-section="">
					<div className="flex items-center justify-between gap-2 pb-2.5">
						<div className="flex items-center gap-2">
							<h2 className="text-[14px] font-semibold tracking-[-0.01em] text-ink">Schedules</h2>
							<span className="text-[12px] text-subtle tnum">{automations.length}</span>
						</div>
						<Button type="button" variant="outline" size="sm" onClick={openCreateAuto} data-add-automation="">
							<Plus size={12} {...ICON} />
							<span>Add schedule</span>
						</Button>
					</div>

					{scheduleSeed && (
						<form
							noValidate
							onSubmit={(event) => {
								event.preventDefault();
								void scheduleForm.handleSubmit();
							}}
							className="mb-3 space-y-3 rounded-[6px] border border-line-strong bg-soft p-3.5"
							data-automation-form=""
						>
							<div className="flex items-center justify-between">
								<h3 className="text-[13px] font-semibold text-ink">{editingAutoId ? "Edit schedule" : "New schedule"}</h3>
								<button
									type="button"
									aria-label="Close schedule form"
									onClick={closeAutoForm}
									className="flex size-6 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink"
								>
									<X size={13} {...ICON} />
								</button>
							</div>

							<div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
								<scheduleForm.Field name="name">
									{(field) => {
										const err = firstFieldError(field.state.meta.errors);
										return (
											<FormField label="Name" htmlFor={autoNameId} error={err}>
												<Input
													id={autoNameId}
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													placeholder="Morning CI triage"
													aria-invalid={Boolean(err) || undefined}
													className="rounded-[6px] font-sans text-[13px]"
													data-automation-name=""
												/>
											</FormField>
										);
									}}
								</scheduleForm.Field>
								<div className="grid grid-cols-2 gap-2">
									<scheduleForm.Field name="triggerKind">
										{(field) => (
											<FormField label="Trigger" htmlFor={autoTriggerId}>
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
											</FormField>
										)}
									</scheduleForm.Field>
									<scheduleForm.Field name="scheduleSpec">
										{(field) => (
											<FormField label="Schedule">
												<Input
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													placeholder={activeTriggerMeta.placeholder}
													className="rounded-[6px]"
													data-automation-spec=""
												/>
											</FormField>
										)}
									</scheduleForm.Field>
								</div>
							</div>

							<scheduleForm.Field name="prompt">
								{(field) => {
									const err = firstFieldError(field.state.meta.errors);
									return (
										<FormField label="Prompt" htmlFor={autoPromptId} error={err}>
											<textarea
												id={autoPromptId}
												rows={3}
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="Check overnight test failures and open a Needs you proposal if any regression is reproducible."
												aria-invalid={Boolean(err) || undefined}
												className="w-full resize-y rounded-[6px] border border-line-strong bg-raised px-2.5 py-2 text-[13px] leading-[1.5] text-ink outline-none placeholder:text-subtle focus:border-accent aria-invalid:border-red-glyph"
												data-automation-prompt=""
											/>
										</FormField>
									);
								}}
							</scheduleForm.Field>

							<div className="grid grid-cols-3 gap-2.5 max-sm:grid-cols-1">
								<scheduleForm.Field name="timezone">
									{(field) => (
										<FormField label="Timezone">
											<Input
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="UTC"
												className="rounded-[6px]"
												data-automation-timezone=""
											/>
										</FormField>
									)}
								</scheduleForm.Field>
								<scheduleForm.Field name="permissionMode">
									{(field) => (
										<FormField label="Permission override" htmlFor={autoPermissionId}>
											<Select
												items={permissionItems}
												value={field.state.value}
												onValueChange={(next) => field.handleChange((next ?? "") as "" | BotPermissionMode)}
											>
												<SelectTrigger id={autoPermissionId} size="sm" data-automation-permission="">
													<SelectValue className="data-placeholder:text-ink" />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="">Bot default ({BOT_PERMISSION_LABEL[bot.permissionMode]})</SelectItem>
													{BOT_PERMISSION_OPTIONS.map((opt) => (
														<SelectItem key={opt.mode} value={opt.mode}>
															{opt.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</FormField>
									)}
								</scheduleForm.Field>
								<scheduleForm.Field name="maxTurns">
									{(field) => {
										const err = firstFieldError(field.state.meta.errors);
										return (
											<FormField label="Max turns" error={err}>
												<Input
													type="number"
													min={1}
													max={500}
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													aria-invalid={Boolean(err) || undefined}
													className="rounded-[6px] tnum"
													data-automation-max-turns=""
												/>
											</FormField>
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
						<p className="border-t border-line py-4 text-[13px] text-subtle" data-bot-automations-empty="">
							No scheduled automations yet.
						</p>
					) : (
						<ul className="divide-y divide-line border-t border-line">
							{automations.map((auto) => (
								<li key={auto.id} className="py-3" data-automation-row={auto.id}>
									<div className="flex items-start justify-between gap-3">
										<div className="min-w-0 flex-1 space-y-1">
											<div className="flex flex-wrap items-center gap-2">
												<span className={cx("text-[13px] font-medium", auto.enabled ? "text-ink" : "text-muted")}>
													{sanitize(auto.name)}
												</span>
												<span className="rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] text-muted">
													{BOT_TRIGGER_LABELS[auto.triggerKind]}
												</span>
												{auto.scheduleSpec && (
													<code className="rounded-[4px] bg-code px-1.5 py-0.5 font-mono text-[11px] text-ink">
														{sanitize(auto.scheduleSpec)}
													</code>
												)}
												{auto.timezone && <span className="text-[11px] text-subtle">{sanitize(auto.timezone)}</span>}
												{auto.permissionMode && (
													<span className="rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] text-muted">
														{BOT_PERMISSION_LABEL[auto.permissionMode]}
													</span>
												)}
												{!auto.enabled && <span className="text-[11px] text-subtle">Paused</span>}
											</div>
											<p className="line-clamp-2 text-[12px] leading-[1.45] text-muted">{sanitize(auto.prompt)}</p>
											<div className="flex flex-wrap items-center gap-2 text-[11px] text-subtle tnum">
												{auto.lastStatus && (
													<span className="inline-flex items-center gap-1">
														<span className={cx("size-1.5 rounded-full", runStatusDotClass(auto.lastStatus))} aria-hidden="true" />
														<span>Last {auto.lastStatus}</span>
													</span>
												)}
												{auto.lastRunAt && <span>{formatTimeAgo(auto.lastRunAt, now)}</span>}
												{auto.maxTurns !== undefined && <span>Max {auto.maxTurns} turns</span>}
											</div>
										</div>

										<div className="flex shrink-0 items-center gap-1.5">
											<Button
												type="button"
												variant="ghost"
												size="sm"
												disabled={!hostCanRpc || runningAutoId === auto.id}
												onClick={() => void handleRunNow(auto)}
												data-automation-run={auto.id}
												title={hostCanRpc ? "Run now on host machine" : "Host machine offline or lacks bot capability"}
											>
												<Play size={11} {...ICON} />
												<span>{runningAutoId === auto.id ? "Running…" : "Run now"}</span>
											</Button>
											<Switch
												checked={auto.enabled}
												aria-label={auto.enabled ? `Pause ${auto.name}` : `Resume ${auto.name}`}
												onCheckedChange={(checked) => void onUpdateAutomation(auto.id, { enabled: checked })}
												data-automation-toggle={auto.id}
											/>
											<button
												type="button"
												aria-label={`Edit ${auto.name}`}
												onClick={() => openEditAuto(auto)}
												className="flex size-7 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-hover hover:text-ink"
												data-automation-edit={auto.id}
											>
												<Pencil size={13} {...ICON} />
											</button>
											<button
												type="button"
												aria-label={`Delete ${auto.name}`}
												onClick={() => void onDeleteAutomation(auto.id).catch((failure) => setActionError(errorText(failure)))}
												className="flex size-7 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-red-soft hover:text-red"
												data-automation-delete={auto.id}
											>
												<Trash2 size={13} {...ICON} />
											</button>
										</div>
									</div>
								</li>
							))}
						</ul>
					)}
				</section>

				{/* Section 2: Signed Webhooks (Phase 2) */}
				<section aria-label="Signed webhooks" data-bot-webhooks-section="">
					<div className="flex items-center justify-between gap-2 pb-2.5">
						<div className="flex items-center gap-2">
							<h2 className="text-[14px] font-semibold tracking-[-0.01em] text-ink">Signed webhooks</h2>
							<span className="text-[12px] text-subtle tnum">{webhooks.length}</span>
						</div>
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => {
								if (hookFormOpen) {
									closeHookForm();
								} else {
									webhookForm.reset(EMPTY_WEBHOOK_VALUES);
									setHookFormOpen(true);
								}
							}}
							data-add-webhook=""
						>
							<Plus size={12} {...ICON} />
							<span>Add webhook</span>
						</Button>
					</div>

					{revealedSecret && (
						<div
							role="status"
							className="mb-3 space-y-2 rounded-[6px] border border-line-strong bg-soft p-3.5"
							data-webhook-secret-reveal=""
						>
							<div className="flex items-start justify-between gap-2">
								<div className="space-y-0.5">
									<div className="text-[13px] font-semibold text-ink">
										{revealedSecret.rotated
											? `New secret for ${revealedSecret.webhookName}`
											: `Signing secret for ${revealedSecret.webhookName}`}
									</div>
									<p className="text-[12px] text-yellow">
										Shown once — copy and save this HMAC-SHA256 signing secret now. It cannot be viewed again.
									</p>
								</div>
								<button
									type="button"
									aria-label="Dismiss signing secret"
									onClick={() => setRevealedSecret(null)}
									className="flex size-6 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink"
								>
									<X size={13} {...ICON} />
								</button>
							</div>
							<div className="flex items-center gap-2">
								<code
									className="min-w-0 flex-1 overflow-x-auto rounded-[6px] border border-line-strong bg-raised px-2.5 py-1.5 font-mono text-[12px] text-ink select-all"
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
									{secretCopy.copied ? <Check size={12} {...ICON} /> : <Copy size={12} {...ICON} />}
									<span>{secretCopy.copied ? "Copied" : "Copy secret"}</span>
								</Button>
							</div>
						</div>
					)}

					{hookFormOpen && (
						<form
							noValidate
							onSubmit={(event) => {
								event.preventDefault();
								void webhookForm.handleSubmit();
							}}
							className="mb-3 space-y-3 rounded-[6px] border border-line-strong bg-soft p-3.5"
							data-webhook-form=""
						>
							<div className="flex items-center justify-between">
								<h3 className="text-[13px] font-semibold text-ink">New signed webhook</h3>
								<button
									type="button"
									aria-label="Close webhook form"
									onClick={closeHookForm}
									className="flex size-6 items-center justify-center rounded-[4px] text-muted hover:bg-hover hover:text-ink"
								>
									<X size={13} {...ICON} />
								</button>
							</div>

							<div className="grid grid-cols-3 gap-2.5 max-sm:grid-cols-1">
								<webhookForm.Field name="name">
									{(field) => {
										const err = firstFieldError(field.state.meta.errors);
										return (
											<FormField label="Name" htmlFor={hookNameId} error={err}>
												<Input
													id={hookNameId}
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													placeholder="GitHub CI"
													aria-invalid={Boolean(err) || undefined}
													className="rounded-[6px] font-sans text-[13px]"
													data-webhook-name=""
												/>
											</FormField>
										);
									}}
								</webhookForm.Field>
								<webhookForm.Field name="provider">
									{(field) => (
										<FormField label="Provider" htmlFor={hookProviderId}>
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
										</FormField>
									)}
								</webhookForm.Field>
								<webhookForm.Field name="automationId">
									{(field) => (
										<FormField label="Linked automation" htmlFor={hookAutomationIdField}>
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
										</FormField>
									)}
								</webhookForm.Field>
							</div>

							<div className="grid grid-cols-3 gap-2.5 max-sm:grid-cols-1">
								<webhookForm.Field name="events">
									{(field) => (
										<FormField label="Events filter">
											<Input
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="workflow_run, pull_request"
												className="rounded-[6px]"
												data-webhook-filter-events=""
											/>
										</FormField>
									)}
								</webhookForm.Field>
								<webhookForm.Field name="actions">
									{(field) => (
										<FormField label="Actions filter">
											<Input
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="completed, opened"
												className="rounded-[6px]"
												data-webhook-filter-actions=""
											/>
										</FormField>
									)}
								</webhookForm.Field>
								<webhookForm.Field name="repos">
									{(field) => (
										<FormField label="Repos filter">
											<Input
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="org/repo"
												className="rounded-[6px]"
												data-webhook-filter-repos=""
											/>
										</FormField>
									)}
								</webhookForm.Field>
							</div>

							<div className="flex justify-end gap-2">
								<Button type="button" variant="outline" size="sm" onClick={closeHookForm} disabled={savingHook}>
									Cancel
								</Button>
								<Button type="submit" size="sm" disabled={savingHook || !canSubmitHook} data-webhook-save="">
									{savingHook ? "Creating…" : "Create webhook"}
								</Button>
							</div>
						</form>
					)}

					{webhooks.length === 0 ? (
						<p className="border-t border-line py-4 text-[13px] text-subtle" data-bot-webhooks-empty="">
							No signed webhooks configured. Accepted deliveries buffer up to 7 days when the host machine is offline.
						</p>
					) : (
						<ul className="divide-y divide-line border-t border-line">
							{webhooks.map((hook) => {
								const expanded = expandedDeliveries.has(hook.id);
								const deliveries = deliveriesByWebhook.get(hook.id) ?? [];
								const loadingLog = loadingDeliveries.has(hook.id);
								return (
									<li key={hook.id} className="py-3" data-webhook-row={hook.id}>
										<div className="flex items-start justify-between gap-3">
											<div className="min-w-0 flex-1 space-y-1.5">
												<div className="flex flex-wrap items-center gap-2">
													<Webhook size={13} {...ICON} className="shrink-0 text-muted" />
													<span className="text-[13px] font-medium text-ink">{sanitize(hook.name)}</span>
													<span className="rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] text-muted">
														{hook.provider === "github" ? "GitHub" : "Generic"}
													</span>
													{hook.secretPreview && (
														<span className="font-mono text-[11px] text-subtle" data-webhook-secret-preview={hook.id}>
															{sanitize(hook.secretPreview)}
														</span>
													)}
													{hook.lastDeliveryAt && (
														<span className="text-[11px] text-subtle tnum">Last delivery {formatTimeAgo(hook.lastDeliveryAt, now)}</span>
													)}
												</div>

												{hook.ingestUrl && (
													<div className="flex items-center gap-1.5">
														<code className="max-w-[440px] truncate rounded-[4px] bg-code px-1.5 py-0.5 font-mono text-[11px] text-ink">
															{sanitize(hook.ingestUrl)}
														</code>
														<button
															type="button"
															onClick={() => void handleCopyIngestUrl(hook)}
															className="inline-flex h-6 items-center gap-1 rounded-[4px] px-1.5 text-[11px] text-muted hover:bg-hover hover:text-ink"
															data-webhook-copy-url={hook.id}
														>
															{copiedUrlId === hook.id ? <Check size={11} {...ICON} /> : <Copy size={11} {...ICON} />}
															<span>{copiedUrlId === hook.id ? "Copied" : "Copy URL"}</span>
														</button>
													</div>
												)}
											</div>

											<div className="flex shrink-0 items-center gap-1.5">
												<button
													type="button"
													onClick={() => void handleToggleDeliveries(hook.id)}
													className="inline-flex h-6 items-center gap-1 rounded-[6px] px-2 text-[12px] text-muted hover:bg-hover hover:text-ink"
													data-webhook-deliveries-toggle={hook.id}
												>
													{expanded ? <ChevronDown size={12} {...ICON} /> : <ChevronRight size={12} {...ICON} />}
													<span>Deliveries</span>
												</button>
												<Button
													type="button"
													variant="ghost"
													size="sm"
													onClick={() => void handleRotateSecret(hook)}
													data-webhook-rotate={hook.id}
												>
													<RotateCcw size={11} {...ICON} />
													<span>Rotate secret</span>
												</Button>
												<Switch
													checked={hook.enabled}
													aria-label={hook.enabled ? `Disable ${hook.name}` : `Enable ${hook.name}`}
													onCheckedChange={(checked) => void onUpdateWebhook(hook.id, { enabled: checked })}
													data-webhook-toggle={hook.id}
												/>
												<button
													type="button"
													aria-label={`Delete ${hook.name}`}
													onClick={() => void onDeleteWebhook(hook.id).catch((failure) => setActionError(errorText(failure)))}
													className="flex size-7 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-red-soft hover:text-red"
													data-webhook-delete={hook.id}
												>
													<Trash2 size={13} {...ICON} />
												</button>
											</div>
										</div>

										{expanded && (
											<div className="mt-2.5 ml-5 border-l border-line pl-3" data-webhook-deliveries={hook.id}>
												<div className="flex items-center justify-between pb-1.5">
													<span className="text-[11px] font-medium text-subtle">Recent deliveries</span>
													<button
														type="button"
														disabled={loadingLog}
														onClick={() => void refreshDeliveries(hook.id)}
														className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[11px] text-muted hover:bg-hover hover:text-ink disabled:opacity-50"
													>
														<RefreshCw size={11} {...ICON} />
														<span>{loadingLog ? "Refreshing…" : "Refresh"}</span>
													</button>
												</div>
												{deliveries.length === 0 ? (
													<p className="py-2 text-[12px] text-subtle">
														{loadingLog ? "Loading deliveries…" : "No deliveries recorded yet."}
													</p>
												) : (
													<ul className="divide-y divide-line">
														{deliveries.map((del) => (
															<li key={del.id} className="flex flex-wrap items-center gap-2 py-1.5 text-[12px]" data-delivery-row={del.id}>
																<span
																	className={cx(
																		"inline-flex h-5 items-center rounded-[4px] px-1.5 text-[11px] font-medium",
																		deliveryStatusBadgeClass(del.status),
																	)}
																>
																	{BOT_DELIVERY_STATUS_LABELS[del.status]}
																</span>
																<span className="font-mono text-[11px] text-ink">{sanitize(del.eventName || "event")}</span>
																{del.deliveryId && (
																	<span className="max-w-[140px] truncate font-mono text-[11px] text-subtle">
																		{sanitize(del.deliveryId)}
																	</span>
																)}
																<span className="ml-auto text-[11px] text-subtle tnum">{formatTimeAgo(del.receivedAt, now)}</span>
																{del.error && <span className="w-full text-[11px] text-red">{sanitize(del.error)}</span>}
															</li>
														))}
													</ul>
												)}
											</div>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</section>

				{/* Section 3: Built-in proactive jobs */}
				<section aria-label="Built-in proactive jobs" data-bot-proactive-section="">
					<h2 className="pb-2.5 text-[14px] font-semibold tracking-[-0.01em] text-ink">Built-in proactive jobs</h2>
					<div className="divide-y divide-line border-t border-line">
						{/* Look around */}
						<form
							noValidate
							onSubmit={(event) => {
								event.preventDefault();
								void lookAroundForm.handleSubmit();
							}}
							className="space-y-3 py-3.5"
							data-proactive-look-around=""
						>
							<div className="flex items-start justify-between gap-3">
								<div className="space-y-0.5">
									<div className="flex items-center gap-2">
										<span className="text-[13px] font-medium text-ink">Look around</span>
										<span className="rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] text-muted">Strictly read-only</span>
									</div>
									<p className="text-[12px] text-muted">
										Periodically inspects configured targets and surfaces bounded suggestions in Needs you.
									</p>
								</div>
								<div className="flex shrink-0 items-center gap-2">
									<Button
										type="button"
										variant="ghost"
										size="sm"
										disabled={!hostCanRpc}
										onClick={() => void onTriggerRun({ triggerKind: "look_around" }).catch((f) => setActionError(errorText(f)))}
										data-run-look-around=""
									>
										<Play size={11} {...ICON} />
										<span>Run now</span>
									</Button>
									<lookAroundForm.Field name="enabled">
										{(field) => (
											<Switch
												checked={field.state.value}
												aria-label="Enable Look around"
												onCheckedChange={(checked) => {
													field.handleChange(checked);
													void lookAroundForm.handleSubmit();
												}}
												data-toggle-look-around=""
											/>
										)}
									</lookAroundForm.Field>
								</div>
							</div>

							<div className="grid grid-cols-3 gap-2.5 max-sm:grid-cols-1">
								<lookAroundForm.Field name="schedule">
									{(field) => {
										const err = firstFieldError(field.state.meta.errors);
										return (
											<FormField label="Schedule" error={err}>
												<Input
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													placeholder="every 4h, 240m, 1d, or 0 */4 * * *"
													aria-invalid={Boolean(err) || undefined}
													className="rounded-[6px]"
													data-look-around-schedule=""
												/>
											</FormField>
										);
									}}
								</lookAroundForm.Field>
								<lookAroundForm.Field name="targets">
									{(field) => (
										<FormField label="Targets">
											<Input
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="repo:pika, ~/work/api"
												className="rounded-[6px]"
												data-look-around-targets=""
											/>
										</FormField>
									)}
								</lookAroundForm.Field>
								<div className="flex items-start gap-2">
									<lookAroundForm.Field name="cap">
										{(field) => {
											const err = firstFieldError(field.state.meta.errors);
											return (
												<FormField label="Daily cap" className="min-w-0 flex-1" error={err}>
													<Input
														type="number"
														min={0}
														max={100}
														value={field.state.value}
														onBlur={field.handleBlur}
														onChange={(event) => field.handleChange(event.target.value)}
														aria-invalid={Boolean(err) || undefined}
														className="rounded-[6px] tnum"
														data-look-around-cap=""
													/>
												</FormField>
											);
										}}
									</lookAroundForm.Field>
									<Button type="submit" variant="outline" size="default" disabled={savingLook} className="mt-[21px]">
										{savingLook ? "Saving…" : "Save"}
									</Button>
								</div>
							</div>
						</form>

						{/* Memory upkeep */}
						<form
							noValidate
							onSubmit={(event) => {
								event.preventDefault();
								void upkeepForm.handleSubmit();
							}}
							className="space-y-3 py-3.5"
							data-proactive-memory-upkeep=""
						>
							<div className="flex items-start justify-between gap-3">
								<div className="space-y-0.5">
									<div className="flex items-center gap-2">
										<span className="text-[13px] font-medium text-ink">Memory upkeep</span>
										<span className="rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] text-muted">Memory tool only</span>
									</div>
									<p className="text-[12px] text-muted">
										Nightly <code className="code-chip">MEMORY.md</code> consolidation with all other tools hard-blocked.
									</p>
								</div>
								<div className="flex shrink-0 items-center gap-2">
									{bot.hasUndo && (
										<Button
											type="button"
											variant="outline"
											size="sm"
											disabled={undoingMemory}
											onClick={() => void handleUndoMemory()}
											data-bot-memory-undo=""
										>
											<Undo2 size={11} {...ICON} />
											<span>{undoingMemory ? "Undoing…" : "Undo last memory change"}</span>
										</Button>
									)}
									<Button
										type="button"
										variant="ghost"
										size="sm"
										disabled={!hostCanRpc}
										onClick={() => void onTriggerRun({ triggerKind: "memory_upkeep" }).catch((f) => setActionError(errorText(f)))}
										data-run-memory-upkeep=""
									>
										<Play size={11} {...ICON} />
										<span>Run now</span>
									</Button>
									<upkeepForm.Field name="enabled">
										{(field) => (
											<Switch
												checked={field.state.value}
												aria-label="Enable Memory upkeep"
												onCheckedChange={(checked) => {
													field.handleChange(checked);
													void upkeepForm.handleSubmit();
												}}
												data-toggle-memory-upkeep=""
											/>
										)}
									</upkeepForm.Field>
								</div>
							</div>

							<div className="grid grid-cols-3 gap-2.5 max-sm:grid-cols-1">
								<upkeepForm.Field name="schedule">
									{(field) => (
										<FormField label="Schedule (cron)">
											<Input
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="0 3 * * *"
												className="rounded-[6px]"
												data-memory-upkeep-schedule=""
											/>
										</FormField>
									)}
								</upkeepForm.Field>
								<upkeepForm.Field name="timezone">
									{(field) => (
										<FormField label="Timezone">
											<Input
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="UTC"
												className="rounded-[6px]"
												data-memory-upkeep-timezone=""
											/>
										</FormField>
									)}
								</upkeepForm.Field>
								<div className="flex items-end">
									<Button type="submit" variant="outline" size="default" disabled={savingUpkeep}>
										{savingUpkeep ? "Saving…" : "Save"}
									</Button>
								</div>
							</div>
						</form>
					</div>
				</section>
			</div>
		</div>
	);
}
