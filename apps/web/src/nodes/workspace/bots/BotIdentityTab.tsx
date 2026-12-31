import { type Holder, OpenField } from "@pika/outbox";
import { useForm, useSelector } from "@tanstack/react-form";
import { Pause, Play, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import * as v from "valibot";
import { uiIcon } from "../../../components/icons";
import { cn } from "../../../components/ui";
import {
	AlertDialog,
	AlertDialogClose,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogTitle,
} from "../../../components/ui/alert-dialog";
import { Button } from "../../../components/ui/button";
import { DismissibleNotice } from "../../../components/ui/callout";
import { Field, firstFieldError } from "../../../components/ui/form-field";
import { Input } from "../../../components/ui/input";
import { SaveBar } from "../../../components/ui/save-bar";
import { Row, RowList, Section } from "../../../components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui/select";
import { MetaLine, StatusDot, StatusLabel } from "../../../components/ui/status";
import { Switch } from "../../../components/ui/switch";
import { Textarea } from "../../../components/ui/textarea";
import {
	ApiContext,
	type BotBudgetPeriod,
	type BotPauseActionResult,
	type BotPauseDrainStatus,
	type BotPreset,
	type BotResumeActionResult,
	type BotSlugEntry,
	type CloudBotRecord,
	type LogicalProject,
	type UpdateBotRequest,
} from "../../../lib/api";
import { outboxForScope } from "../../../lib/outbox";
import { BOT_SOUL_MD_MAX_BYTES } from "../../../lib/types";
import { type FieldEntryData, isFieldEntryData, wholeWords } from "../../../lib/useField";
import { type AgentThinkingLevel, utf8Length } from "../../contract";
import { PauseStatusLine } from "../AgentCollaboration";
import type { BotSettingsGuard } from "./BotAutomationsTab";
import {
	BOT_BUDGET_PERIOD_OPTIONS,
	BOT_PRESET_OPTIONS,
	errorText,
	formatSoulByteMeter,
	formatUsdMicrosInput,
	parseUsdToMicros,
	resolveBotPreset,
	resolveProjectName,
	validateBotSlug,
	validateSoulMd,
} from "./types";

const PAUSE_POLL_MS = 2_000;

const BOT_PRESET_SELECT_ITEMS: readonly { value: BotPreset; label: string }[] = BOT_PRESET_OPTIONS.map((opt) => ({
	value: opt.preset,
	label: opt.label,
}));

const THINKING_OPTIONS: readonly { value: "" | AgentThinkingLevel; label: string }[] = [
	{ value: "", label: "Model default" },
	{ value: "off", label: "Off" },
	{ value: "minimal", label: "Minimal" },
	{ value: "low", label: "Low" },
	{ value: "medium", label: "Medium" },
	{ value: "high", label: "High" },
	{ value: "xhigh", label: "Extra high" },
	{ value: "max", label: "Max" },
];

interface BotSettingsFormValues {
	enabled: boolean;
	name: string;
	slug: string;
	description: string;
	preset: BotPreset;
	defaultModel: string;
	defaultThinking: "" | AgentThinkingLevel;
	budgetUsd: string;
	budgetTokens: string;
	budgetPeriod: BotBudgetPeriod;
	blockUnpricedModels: boolean;
}

const botSettingsSchema = v.object({
	enabled: v.boolean(),
	name: v.pipe(v.string(), v.trim(), v.nonEmpty("Bot name cannot be empty.")),
	slug: v.pipe(
		v.string(),
		v.rawCheck(({ dataset, addIssue }) => {
			if (!dataset.typed) return;
			const err = validateBotSlug(dataset.value);
			if (err) addIssue({ message: err });
		}),
	),
	description: v.string(),
	preset: v.picklist(["reader", "proposer", "operator"]),
	defaultModel: v.string(),
	defaultThinking: v.picklist(["", "off", "minimal", "low", "medium", "high", "xhigh", "max"]),
	budgetUsd: v.pipe(
		v.string(),
		v.check((val) => parseUsdToMicros(val) !== "invalid", "Enter a non-negative USD amount (up to 6 decimals)."),
	),
	budgetTokens: v.pipe(
		v.string(),
		v.trim(),
		v.check((val) => {
			if (!val) return true;
			return /^\d+$/.test(val);
		}, "Token cap must be a non-negative whole number."),
	),
	budgetPeriod: v.picklist(["daily", "monthly"]),
	blockUnpricedModels: v.boolean(),
});

type BotSettingsField = keyof BotSettingsFormValues;

const BOT_SETTINGS_FIELDS: readonly BotSettingsField[] = [
	"enabled",
	"name",
	"slug",
	"description",
	"preset",
	"defaultModel",
	"defaultThinking",
	"budgetUsd",
	"budgetTokens",
	"budgetPeriod",
	"blockUnpricedModels",
];

function settingsFieldDiffers(field: BotSettingsField, values: BotSettingsFormValues, defaults: BotSettingsFormValues): boolean {
	switch (field) {
		case "name":
			return values.name.trim() !== defaults.name;
		case "slug":
			return values.slug.trim() !== defaults.slug;
		case "description":
			return values.description.trim() !== defaults.description;
		case "defaultModel":
			return values.defaultModel.trim() !== defaults.defaultModel;
		case "budgetUsd":
			return values.budgetUsd.trim() !== defaults.budgetUsd;
		case "budgetTokens":
			return values.budgetTokens.trim() !== defaults.budgetTokens;
		default:
			return values[field] !== defaults[field];
	}
}

function isBotSettingsDirty(values: BotSettingsFormValues, defaults: BotSettingsFormValues): boolean {
	return BOT_SETTINGS_FIELDS.some((field) => settingsFieldDiffers(field, values, defaults));
}

/** Keep locally modified fields while rebasing every untouched field onto fresh server defaults. */
function rebaseBotSettingsValues(
	current: BotSettingsFormValues,
	previousDefaults: BotSettingsFormValues,
	nextDefaults: BotSettingsFormValues,
): BotSettingsFormValues {
	const keep = (field: BotSettingsField) => settingsFieldDiffers(field, current, previousDefaults);
	return {
		enabled: keep("enabled") ? current.enabled : nextDefaults.enabled,
		name: keep("name") ? current.name : nextDefaults.name,
		slug: keep("slug") ? current.slug : nextDefaults.slug,
		description: keep("description") ? current.description : nextDefaults.description,
		preset: keep("preset") ? current.preset : nextDefaults.preset,
		defaultModel: keep("defaultModel") ? current.defaultModel : nextDefaults.defaultModel,
		defaultThinking: keep("defaultThinking") ? current.defaultThinking : nextDefaults.defaultThinking,
		budgetUsd: keep("budgetUsd") ? current.budgetUsd : nextDefaults.budgetUsd,
		budgetTokens: keep("budgetTokens") ? current.budgetTokens : nextDefaults.budgetTokens,
		budgetPeriod: keep("budgetPeriod") ? current.budgetPeriod : nextDefaults.budgetPeriod,
		blockUnpricedModels: keep("blockUnpricedModels") ? current.blockUnpricedModels : nextDefaults.blockUnpricedModels,
	};
}

function buildBotSettingsPatch(
	values: BotSettingsFormValues,
	defaults: BotSettingsFormValues,
	parsedMicros: number | null,
	parsedTokens: number | null,
): UpdateBotRequest {
	const patch: UpdateBotRequest = {};
	if (values.enabled !== defaults.enabled) patch.enabled = values.enabled;

	const name = values.name.trim();
	if (name !== defaults.name) patch.name = name;

	const slug = values.slug.trim();
	if (slug !== defaults.slug) patch.slug = slug;

	const description = values.description.trim();
	if (description !== defaults.description) patch.description = description;

	if (values.preset !== defaults.preset) patch.preset = values.preset;

	const defaultModel = values.defaultModel.trim() || null;
	const defaultModelBase = defaults.defaultModel.trim() || null;
	if (defaultModel !== defaultModelBase) patch.defaultModel = defaultModel;

	const defaultThinking = values.defaultThinking || null;
	const defaultThinkingBase = defaults.defaultThinking || null;
	if (defaultThinking !== defaultThinkingBase) patch.defaultThinking = defaultThinking;

	const defaultMicros = parseUsdToMicros(defaults.budgetUsd);
	const normalizedDefaultMicros = defaultMicros === "invalid" ? null : defaultMicros;
	if (parsedMicros !== normalizedDefaultMicros) patch.budgetCapUsdMicros = parsedMicros;

	const cleanDefaultTokens = defaults.budgetTokens.trim();
	const normalizedDefaultTokens = cleanDefaultTokens ? Number.parseInt(cleanDefaultTokens, 10) : null;
	if (parsedTokens !== normalizedDefaultTokens) patch.budgetCapTokens = parsedTokens;

	if (values.budgetPeriod !== defaults.budgetPeriod) patch.budgetPeriod = values.budgetPeriod;
	if (values.blockUnpricedModels !== defaults.blockUnpricedModels) patch.blockUnpricedModels = values.blockUnpricedModels;
	return patch;
}

function useTrackedText(botId: string, serverText: string, holder: Holder | undefined, fieldKey: "soul", label: string) {
	const [state, setState] = useState<{
		botId: string;
		text: string;
		base: string;
		seenServer: string;
		pendingSaved: string | undefined;
		conflicted: boolean;
	}>({
		botId,
		text: serverText,
		base: serverText,
		seenServer: serverText,
		pendingSaved: undefined,
		conflicted: false,
	});
	const [showingSaved, setShowingSaved] = useState(false);

	const openFieldRef = useRef<OpenField<FieldEntryData> | null>(null);
	const touchedRef = useRef(false);
	const latestServerRef = useRef(serverText);
	latestServerRef.current = serverText;
	const latestTextRef = useRef({ text: state.text, base: state.base });
	latestTextRef.current = { text: state.text, base: state.base };

	useEffect(() => {
		touchedRef.current = false;
		if (!holder) {
			openFieldRef.current = null;
			return;
		}
		const field = new OpenField<FieldEntryData>(holder, { kind: "field", key: fieldKey, idPrefix: "fld" });
		openFieldRef.current = field;
		let active = true;
		// Restore any unsaved SOUL.md draft from `@pika/outbox` after a reload or bot switch.
		void field.resume(fieldKey).then((resumed) => {
			if (!active || !resumed || touchedRef.current) return;
			const nowServer = latestServerRef.current;
			if (resumed.words === nowServer) {
				field.discard();
				return;
			}
			const began = isFieldEntryData(resumed.data) ? resumed.data.began : nowServer;
			setState({
				botId,
				text: resumed.words,
				base: began,
				seenServer: nowServer,
				pendingSaved: undefined,
				conflicted: nowServer !== began && nowServer !== resumed.words,
			});
		});
		return () => {
			active = false;
			field.dispose();
			if (openFieldRef.current === field) openFieldRef.current = null;
		};
	}, [botId, holder, fieldKey]);

	let current = state;
	if (current.botId !== botId) {
		current = { botId, text: serverText, base: serverText, seenServer: serverText, pendingSaved: undefined, conflicted: false };
		setState(current);
		if (showingSaved) setShowingSaved(false);
	} else if (serverText !== current.seenServer) {
		if (current.pendingSaved !== undefined && serverText === current.pendingSaved) {
			current = { ...current, base: serverText, seenServer: serverText, pendingSaved: undefined, conflicted: false };
		} else if (current.text === current.base) {
			current = { ...current, text: serverText, base: serverText, seenServer: serverText, pendingSaved: undefined, conflicted: false };
		} else if (current.text === serverText) {
			current = { ...current, base: serverText, seenServer: serverText, pendingSaved: undefined, conflicted: false };
			if (showingSaved) setShowingSaved(false);
		} else {
			current = { ...current, seenServer: serverText, pendingSaved: undefined, conflicted: true };
		}
		setState(current);
	} else if (current.conflicted && current.text === serverText) {
		current = { ...current, base: serverText, pendingSaved: undefined, conflicted: false };
		setState(current);
		if (showingSaved) setShowingSaved(false);
	}

	const dirty = current.text !== current.base;
	useEffect(() => {
		if (!dirty) openFieldRef.current?.discard();
	}, [dirty, botId, holder]);
	const conflict = current.conflicted && dirty && serverText !== current.text;
	const setText = (text: string) => {
		touchedRef.current = true;
		const full = wholeWords(text);
		if (full === current.base) {
			openFieldRef.current?.discard();
		} else {
			openFieldRef.current?.type(full, { label, began: current.base }, { key: fieldKey });
		}
		setState((prev) => ({ ...prev, botId, text }));
	};
	const beginSave = (submitted: string) => setState((prev) => ({ ...prev, botId, pendingSaved: submitted }));
	const failSave = (submitted: string) =>
		setState((prev) => (prev.pendingSaved === submitted ? { ...prev, pendingSaved: undefined } : prev));
	const markSaved = (savedText: string) => {
		setState((prev) => {
			if (prev.text === savedText) {
				openFieldRef.current?.discard();
			} else {
				openFieldRef.current?.type(wholeWords(prev.text), { label, began: savedText }, { key: fieldKey });
			}
			return {
				...prev,
				botId,
				base: savedText,
				pendingSaved: prev.seenServer === savedText ? undefined : savedText,
				conflicted: false,
			};
		});
		setShowingSaved(false);
	};
	const useSaved = () => {
		touchedRef.current = true;
		openFieldRef.current?.discard();
		setState({ botId, text: serverText, base: serverText, seenServer: serverText, pendingSaved: undefined, conflicted: false });
		setShowingSaved(false);
	};

	return { text: current.text, dirty, conflict, showingSaved, setShowingSaved, setText, beginSave, failSave, markSaved, useSaved };
}

function ConflictBar({
	label,
	serverText,
	saving,
	showingSaved,
	onToggleSaved,
	onUseSaved,
	onSaveMine,
}: {
	label: string;
	serverText: string;
	saving: boolean;
	showingSaved: boolean;
	onToggleSaved: () => void;
	onUseSaved: () => void;
	onSaveMine: () => void;
}) {
	return (
		<div role="alert" className="space-y-2 rounded-sm bg-yellow-soft px-3 py-2 text-meta text-ink" data-bot-soul-conflict="">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span>
					<span className="font-mono font-medium">{label}</span> changed elsewhere while you were editing. Your text is kept here.
				</span>
				<div className="flex shrink-0 items-center gap-1.5">
					<Button type="button" variant="ghost" size="sm" onClick={onToggleSaved} data-conflict-show-saved="">
						{showingSaved ? "Hide saved" : "Show saved"}
					</Button>
					<Button type="button" variant="outline" size="sm" disabled={saving} onClick={onUseSaved} data-conflict-use-saved="">
						Use saved
					</Button>
					<Button type="button" variant="outline" size="sm" disabled={saving} onClick={onSaveMine} data-conflict-save-mine="">
						{saving ? "Saving…" : "Save mine"}
					</Button>
				</div>
			</div>
			{showingSaved && (
				<pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-sm bg-page px-3 py-2 font-mono text-meta text-ink">
					{serverText || "(empty)"}
				</pre>
			)}
		</div>
	);
}

export interface BotIdentityTabProps {
	bot: CloudBotRecord;
	/** Authoritative pause drain status from `GET /api/v1/bots/:id` or `GET /api/v1/bots/:id/pause-status`. */
	pauseStatus?: BotPauseDrainStatus | null;
	/** Active & tombstoned slug history from `GET /api/v1/bots/:id`. */
	slugs?: readonly BotSlugEntry[];
	/** Logical Projects available in the workspace for M:N Bot <-> Project grants. */
	projects?: readonly LogicalProject[];
	/** Authoritative granted project IDs for this Bot (defaults to `bot.projectIds`). */
	grantedProjectIds?: readonly string[];
	/** Optional node summaries used to format pending connected node names in `PauseStatusLine`. */
	nodes?: readonly { id: string; name: string }[];
	/** Optional storage scope separating servers/accounts; defaults to the active API scope. */
	scope?: string;
	onUpdateBot: (input: UpdateBotRequest) => Promise<void>;
	onPauseBot?: () => Promise<BotPauseActionResult | void>;
	onResumeBot?: () => Promise<BotResumeActionResult | void>;
	onRefreshPauseStatus?: () => Promise<BotPauseDrainStatus | null | void>;
	onGrantProject?: (projectId: string) => Promise<void>;
	onRevokeProject?: (projectId: string) => Promise<void>;
	/** Retained optional for legacy caller compatibility; Cloud Bot memory lives in `memory_notes`. */
	onUndoMemory?: () => Promise<void>;
	onDeleteBot: () => Promise<void>;
	onSelectChatroom?: (roomName: string) => void;
	/** Scrolls to this section when the tab opens. */
	openSection?: "projects";
	/** Reports unsaved settings, so that the caller can ask before it closes. SOUL.md is not one of them: its outbox keeps the text. */
	onGuardChange?: (guard: BotSettingsGuard) => void;
}

export function BotIdentityTab({
	bot,
	pauseStatus,
	slugs,
	projects,
	grantedProjectIds,
	nodes,
	scope,
	onUpdateBot,
	onPauseBot,
	onResumeBot,
	onRefreshPauseStatus,
	onGrantProject,
	onRevokeProject,
	onDeleteBot,
	openSection,
	onGuardChange,
}: BotIdentityTabProps) {
	const api = useContext(ApiContext);
	const resolvedScope =
		scope ?? (api ? new URL(api.url(""), window.location.href).href : typeof window !== "undefined" ? window.location.origin : "memory");
	const [botHolder, setBotHolder] = useState<Holder | undefined>(undefined);
	useEffect(() => {
		const outbox = outboxForScope(resolvedScope);
		const ownsOutbox = typeof indexedDB === "undefined";
		const holder = outbox.open(`bot:${bot.id}`);
		setBotHolder(holder);
		return () => {
			setBotHolder((cur) => (cur === holder ? undefined : cur));
			void holder
				.close()
				.catch(() => {})
				.finally(() => {
					if (ownsOutbox) outbox.dispose();
				});
		};
	}, [resolvedScope, bot.id]);

	const soulId = useId();
	const nameId = useId();
	const slugId = useId();
	const descriptionId = useId();
	const presetId = useId();
	const modelId = useId();
	const thinkingId = useId();
	const budgetUsdId = useId();
	const budgetTokensId = useId();
	const budgetPeriodId = useId();
	const settingsFormId = useId();

	const serverSoul = bot.soulMd ?? "";
	const soul = useTrackedText(bot.id, serverSoul, botHolder, "soul", "SOUL.md");
	const [savingSoul, setSavingSoul] = useState(false);

	const [localPauseStatus, setLocalPauseStatus] = useState<BotPauseDrainStatus | null | undefined>(undefined);
	const [localPaused, setLocalPaused] = useState<boolean | undefined>(undefined);
	const [localEpoch, setLocalEpoch] = useState<number | undefined>(undefined);
	const [pauseBusy, setPauseBusy] = useState(false);
	const [refreshingPause, setRefreshingPause] = useState(false);

	const [localProjectIds, setLocalProjectIds] = useState<readonly string[] | undefined>(undefined);
	const [busyProjectId, setBusyProjectId] = useState<string | null>(null);

	const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

	// Reset local overrides when switching bots or receiving fresh server props.
	useEffect(() => {
		setLocalPauseStatus(undefined);
		setLocalPaused(undefined);
		setLocalEpoch(undefined);
		setLocalProjectIds(undefined);
	}, [bot.id]);

	useEffect(() => {
		if (pauseStatus !== undefined) setLocalPauseStatus(undefined);
	}, [pauseStatus]);

	useEffect(() => {
		if (bot.paused !== undefined) setLocalPaused(undefined);
		if (bot.botEpoch !== undefined) setLocalEpoch(undefined);
	}, [bot.paused, bot.botEpoch]);

	useEffect(() => {
		if (grantedProjectIds !== undefined || bot.projectIds !== undefined) {
			setLocalProjectIds(undefined);
		}
	}, [grantedProjectIds, bot.projectIds]);

	const effectivePauseStatus = localPauseStatus !== undefined ? localPauseStatus : (pauseStatus ?? null);
	const effectiveBotEpoch = localEpoch ?? (typeof bot.botEpoch === "number" ? bot.botEpoch : effectivePauseStatus?.botEpoch);
	const effectivePaused = localPaused ?? (effectivePauseStatus ? effectivePauseStatus.paused : Boolean(bot.paused));
	const effectiveProjectIds = useMemo(
		() => localProjectIds ?? grantedProjectIds ?? bot.projectIds ?? [],
		[bot.projectIds, grantedProjectIds, localProjectIds],
	);

	// Poll `GET /api/v1/bots/:id/pause-status` while `pauseStatus?.status === "pause_committed"`.
	const canPollPause = Boolean(onRefreshPauseStatus || api);
	useEffect(() => {
		if (effectivePauseStatus?.status !== "pause_committed" || !canPollPause) return;
		let cancelled = false;
		const timer = setInterval(() => {
			const fetchStatus = onRefreshPauseStatus ? onRefreshPauseStatus() : api ? api.botPauseStatus(bot.id) : Promise.resolve(null);
			void fetchStatus
				.then((next) => {
					if (cancelled || !next) return;
					setLocalPauseStatus(next);
					setLocalPaused(next.paused);
					setLocalEpoch(next.botEpoch);
				})
				.catch(() => {
					// Transient poll errors retry on the next tick.
				});
		}, PAUSE_POLL_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [api, bot.id, canPollPause, effectivePauseStatus?.status, onRefreshPauseStatus]);

	const settingsDefaults = useMemo<BotSettingsFormValues>(
		() => ({
			enabled: bot.enabled,
			name: bot.name,
			slug: bot.slug,
			description: bot.description ?? "",
			preset: resolveBotPreset(bot),
			defaultModel: bot.defaultModel ?? "",
			defaultThinking: bot.defaultThinking ?? "",
			budgetUsd: formatUsdMicrosInput(bot.budgetCapUsdMicros),
			budgetTokens: typeof bot.budgetCapTokens === "number" ? String(bot.budgetCapTokens) : "",
			budgetPeriod: bot.budgetPeriod === "daily" ? "daily" : "monthly",
			blockUnpricedModels: Boolean(bot.blockUnpricedModels),
		}),
		[
			bot.blockUnpricedModels,
			bot.enabled,
			bot.budgetCapTokens,
			bot.budgetCapUsdMicros,
			bot.budgetPeriod,
			bot.defaultModel,
			bot.defaultThinking,
			bot.description,
			bot.name,
			bot.permissionMode,
			bot.preset,
			bot.slug,
		],
	);

	const settingsForm = useForm({
		defaultValues: settingsDefaults,
		validators: { onSubmit: botSettingsSchema },
		onSubmitInvalid: () => {
			setFeedback(null);
		},
		onSubmit: async ({ value }) => {
			setFeedback(null);
			const cleanSlug = value.slug.trim();
			const slugErr = validateBotSlug(cleanSlug);
			if (slugErr) {
				setFeedback({ tone: "error", text: slugErr });
				return;
			}
			const parsedMicros = parseUsdToMicros(value.budgetUsd);
			if (parsedMicros === "invalid") {
				setFeedback({ tone: "error", text: "Enter a valid non-negative USD budget cap." });
				return;
			}
			const cleanTokens = value.budgetTokens.trim();
			const parsedTokens = cleanTokens ? Number.parseInt(cleanTokens, 10) : null;
			const patch = buildBotSettingsPatch(value, settingsDefaults, parsedMicros, parsedTokens);
			if (Object.keys(patch).length === 0) return;
			try {
				await onUpdateBot(patch);
				setFeedback({ tone: "ok", text: "Saved bot settings." });
			} catch (failure) {
				setFeedback({ tone: "error", text: errorText(failure) });
			}
		},
	});

	const lastBotId = useRef(bot.id);
	const lastSettingsDefaults = useRef(settingsDefaults);
	useEffect(() => {
		const switched = lastBotId.current !== bot.id;
		const previous = lastSettingsDefaults.current;
		lastBotId.current = bot.id;
		lastSettingsDefaults.current = settingsDefaults;
		settingsForm.reset(switched ? settingsDefaults : rebaseBotSettingsValues(settingsForm.state.values, previous, settingsDefaults));
	}, [bot.id, settingsDefaults, settingsForm]);

	const soulBytes = utf8Length(soul.text);
	const soulOverLimit = soulBytes > BOT_SOUL_MD_MAX_BYTES;
	const soulDirty = soul.dirty;

	const savingSettings = useSelector(settingsForm.store, (s) => s.isSubmitting);
	const settingsDirty = useSelector(settingsForm.store, (s) => isBotSettingsDirty(s.values, settingsDefaults));
	useEffect(() => {
		onGuardChange?.({ dirty: settingsDirty, secret: false });
	}, [settingsDirty, onGuardChange]);

	const columnRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (openSection !== "projects") return;
		columnRef.current?.querySelector("[data-bot-projects-section]")?.scrollIntoView?.({ block: "start" });
	}, [openSection]);
	const selectedPreset = useSelector(settingsForm.store, (s) => s.values.preset);
	const slugFieldVal = useSelector(settingsForm.store, (s) => s.values.slug);
	const liveSlugError = slugFieldVal.trim() !== bot.slug ? validateBotSlug(slugFieldVal) : null;

	const handleSaveSoul = async () => {
		const submitted = soul.text;
		const soulErr = validateSoulMd(submitted);
		if (soulErr) {
			setFeedback({ tone: "error", text: soulErr });
			return;
		}
		setSavingSoul(true);
		setFeedback(null);
		soul.beginSave(submitted);
		try {
			await onUpdateBot({ soulMd: submitted });
			soul.markSaved(submitted);
			setFeedback({ tone: "ok", text: "Saved SOUL.md." });
		} catch (failure) {
			soul.failSave(submitted);
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setSavingSoul(false);
		}
	};

	const handlePause = async () => {
		if (!onPauseBot && !api) return;
		setPauseBusy(true);
		setFeedback(null);
		try {
			const res = onPauseBot ? await onPauseBot() : await api!.pauseBot(bot.id);
			if (res && typeof res === "object" && "drainStatus" in res) {
				setLocalPauseStatus(res.drainStatus);
				setLocalPaused(true);
				setLocalEpoch(res.botEpoch);
			} else {
				setLocalPaused(true);
			}
			setFeedback({ tone: "ok", text: "Paused bot and fenced active work." });
		} catch (failure) {
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setPauseBusy(false);
		}
	};

	const handleResume = async () => {
		if (!onResumeBot && !api) return;
		setPauseBusy(true);
		setFeedback(null);
		try {
			const res = onResumeBot ? await onResumeBot() : await api!.resumeBot(bot.id);
			setLocalPaused(false);
			if (res && typeof res === "object" && "botEpoch" in res) {
				setLocalEpoch(res.botEpoch);
				setLocalPauseStatus(null);
			} else {
				setLocalPauseStatus(null);
			}
			setFeedback({ tone: "ok", text: "Resumed bot." });
		} catch (failure) {
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setPauseBusy(false);
		}
	};

	const handleManualRefreshPause = async () => {
		if (!onRefreshPauseStatus && !api) return;
		setRefreshingPause(true);
		try {
			const next = onRefreshPauseStatus ? await onRefreshPauseStatus() : await api!.botPauseStatus(bot.id);
			if (next) {
				setLocalPauseStatus(next);
				setLocalPaused(next.paused);
				setLocalEpoch(next.botEpoch);
			}
		} catch (failure) {
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setRefreshingPause(false);
		}
	};

	const handleGrantProject = async (projectId: string) => {
		if (!onGrantProject && !api) return;
		setBusyProjectId(projectId);
		setFeedback(null);
		try {
			if (onGrantProject) {
				await onGrantProject(projectId);
				if (!effectiveProjectIds.includes(projectId)) {
					setLocalProjectIds([...effectiveProjectIds, projectId]);
				}
			} else {
				const res = await api!.grantBotProject(bot.id, projectId);
				setLocalProjectIds(res.projectIds);
			}
		} catch (failure) {
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setBusyProjectId(null);
		}
	};

	const handleRevokeProject = async (projectId: string) => {
		if (!onRevokeProject && !api) return;
		setBusyProjectId(projectId);
		setFeedback(null);
		try {
			if (onRevokeProject) {
				await onRevokeProject(projectId);
				setLocalProjectIds(effectiveProjectIds.filter((id) => id !== projectId));
			} else {
				const res = await api!.revokeBotProject(bot.id, projectId);
				setLocalProjectIds(res.projectIds);
			}
		} catch (failure) {
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setBusyProjectId(null);
		}
	};

	const handleConfirmDelete = async () => {
		setDeleting(true);
		setFeedback(null);
		try {
			await onDeleteBot();
			setDeleteConfirmOpen(false);
		} catch (failure) {
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setDeleting(false);
		}
	};

	const selectedPresetMeta = BOT_PRESET_OPTIONS.find((item) => item.preset === selectedPreset) ?? BOT_PRESET_OPTIONS[0]!;
	const ungrantedProjects = useMemo(
		() => (projects ?? []).filter((p) => !effectiveProjectIds.includes(p.id)),
		[effectiveProjectIds, projects],
	);
	const canManagePause = Boolean(onPauseBot || onResumeBot || api);
	const canManageProjects = Boolean(onGrantProject || onRevokeProject || api);

	return (
		<div className="min-h-0 flex-1 overflow-y-auto scroll-stable px-6 py-5" data-bot-identity-tab="">
			<div ref={columnRef} className="@container/bot-form mx-auto max-w-[820px] space-y-7">
				{feedback && (
					<DismissibleNotice tone={feedback.tone === "error" ? "red" : "green"} text={feedback.text} onDismiss={() => setFeedback(null)} />
				)}

				{/* SOUL.md persona editor — one explicit Save model */}
				<Section
					title="Persona"
					actions={
						<span className={cn("text-meta tnum", soulOverLimit ? "font-medium text-red" : "text-subtle")} data-bot-soul-bytes="">
							{formatSoulByteMeter(soulBytes)}
						</span>
					}
					data-bot-soul-section=""
				>
					<Field label="SOUL.md" htmlFor={soulId}>
						<Textarea
							id={soulId}
							rows={8}
							value={soul.text}
							onChange={(event) => soul.setText(event.target.value)}
							placeholder="# Purpose&#10;&#10;Describe this bot's persona, standing instructions, and boundaries."
							aria-invalid={soulOverLimit || undefined}
							className="resize-y"
							data-bot-soul-editor=""
						/>
					</Field>
					{soulOverLimit && (
						<p role="alert" className="mt-1 text-meta text-red" data-bot-soul-error="">
							{validateSoulMd(soul.text)}
						</p>
					)}
					{soul.conflict ? (
						<ConflictBar
							label="SOUL.md"
							serverText={serverSoul}
							saving={savingSoul}
							showingSaved={soul.showingSaved}
							onToggleSaved={() => soul.setShowingSaved((prev) => !prev)}
							onUseSaved={soul.useSaved}
							onSaveMine={() => void handleSaveSoul()}
						/>
					) : (
						<SaveBar
							dirty={soulDirty}
							saving={savingSoul}
							disabled={soulOverLimit}
							alwaysVisible
							onDiscard={soul.useSaved}
							onSave={() => void handleSaveSoul()}
							saveLabel="Save SOUL.md"
							savingLabel="Saving…"
							status={soulDirty ? undefined : <span className="text-meta text-subtle">No unsaved changes</span>}
							className="mt-2.5 rounded-md border-t-0 bg-soft px-3 py-2"
							data-bot-soul-savebar=""
						/>
					)}
				</Section>

				{/* Pause / Resume & authoritative PauseStatusLine */}
				<Section
					title="Execution fence"
					actions={
						<>
							<StatusLabel tone={effectivePaused ? "yellow" : "green"} data-bot-pause-badge="">
								{effectivePaused ? "Paused" : "Active"}
							</StatusLabel>
							{effectiveBotEpoch !== undefined && (
								<span className="text-meta text-subtle tnum" data-bot-epoch="">
									Epoch {effectiveBotEpoch}
								</span>
							)}
							{canManagePause && effectivePauseStatus?.status === "pause_committed" && (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									aria-busy={refreshingPause || undefined}
									disabled={refreshingPause}
									onClick={() => void handleManualRefreshPause()}
									data-bot-pause-refresh=""
								>
									<RefreshCw {...uiIcon(14)} />
									<span>{refreshingPause ? "Checking…" : "Refresh"}</span>
								</Button>
							)}
							{canManagePause &&
								(effectivePaused ? (
									<Button
										type="button"
										variant="secondary"
										size="sm"
										disabled={pauseBusy}
										onClick={() => void handleResume()}
										data-bot-resume=""
									>
										<Play {...uiIcon(14)} />
										<span>{pauseBusy ? "Resuming…" : "Resume bot"}</span>
									</Button>
								) : (
									<Button
										type="button"
										variant="secondary"
										size="sm"
										disabled={pauseBusy}
										onClick={() => void handlePause()}
										data-bot-pause=""
									>
										<Pause {...uiIcon(14)} />
										<span>{pauseBusy ? "Pausing…" : "Pause bot"}</span>
									</Button>
								))}
						</>
					}
					divider
					data-bot-pause-section=""
				>
					{/* Below the head, not in it: beside the buttons it would get a few words per line in the drawer. */}
					<p className="-mt-2 text-meta text-muted">
						Pausing increments the bot epoch, aborts active Cloud conversations, and fences connected nodes immediately.
					</p>
					<PauseStatusLine
						pauseStatus={effectivePauseStatus}
						{...(effectiveBotEpoch !== undefined ? { currentBotEpoch: effectiveBotEpoch } : {})}
						{...(nodes ? { nodes } : {})}
					/>
				</Section>

				{/* M:N Bot <-> Project access grants */}
				<Section
					title="Project access"
					actions={
						<span className="text-meta text-subtle tnum" data-bot-projects-count="">
							{effectiveProjectIds.length} granted
						</span>
					}
					divider
					data-bot-projects-section=""
				>
					{effectiveProjectIds.length === 0 ? (
						<p className="text-talk text-subtle" data-bot-projects-empty="">
							No projects granted yet.
						</p>
					) : (
						<RowList>
							{effectiveProjectIds.map((projectId) => {
								const proj = projects?.find((p) => p.id === projectId);
								const label = resolveProjectName(projects, projectId);
								const busy = busyProjectId === projectId;
								return (
									<Row
										key={projectId}
										data-bot-granted-project={projectId}
										title={label}
										description={
											proj && proj.name?.trim() && proj.name.trim() !== proj.key ? <span className="font-mono">{proj.key}</span> : undefined
										}
										right={
											canManageProjects && (
												<Button
													type="button"
													variant="ghost"
													size="sm"
													disabled={busy}
													onClick={() => void handleRevokeProject(projectId)}
													data-bot-revoke-project={projectId}
												>
													<X {...uiIcon(14)} />
													<span>{busy ? "Revoking…" : "Revoke"}</span>
												</Button>
											)
										}
									/>
								);
							})}
						</RowList>
					)}

					{canManageProjects && ungrantedProjects.length > 0 && (
						<div className="space-y-1.5 pt-2" data-bot-available-projects="">
							<div className="text-meta font-medium text-subtle">Available projects</div>
							<div className="flex flex-wrap gap-1.5">
								{ungrantedProjects.map((project) => {
									const label = project.name?.trim() || project.key;
									const busy = busyProjectId === project.id;
									return (
										<Button
											key={project.id}
											type="button"
											variant="secondary"
											size="sm"
											disabled={busy}
											onClick={() => void handleGrantProject(project.id)}
											data-bot-grant-project={project.id}
										>
											<Plus {...uiIcon(14)} />
											<span>{label}</span>
										</Button>
									);
								})}
							</div>
						</div>
					)}
				</Section>

				{/* Settings — one explicit manual-save form */}
				<form
					id={settingsFormId}
					noValidate
					onSubmit={(event) => {
						event.preventDefault();
						void settingsForm.handleSubmit();
					}}
					data-bot-settings-form=""
				>
					<Section title="Settings" divider data-bot-settings-section="">
						<RowList>
							<Row
								title="Enabled"
								description="When disabled, schedules, webhooks, and room mentions will not wake this bot."
								right={
									<settingsForm.Field name="enabled">
										{(field) => (
											<Switch
												checked={field.state.value}
												aria-label="Enable bot"
												onCheckedChange={(checked) => field.handleChange(checked)}
												data-bot-enabled-toggle=""
											/>
										)}
									</settingsForm.Field>
								}
							/>

							<Row layout="form" title="Name & handle">
								<div className="space-y-2">
									<div className="grid grid-cols-1 gap-2.5 @[560px]/bot-form:grid-cols-2">
										<settingsForm.Field name="name">
											{(field) => {
												const err = firstFieldError(field.state.meta.errors);
												return (
													<Field label="Display name" htmlFor={nameId} error={err}>
														<Input
															id={nameId}
															value={field.state.value}
															onBlur={field.handleBlur}
															onChange={(event) => field.handleChange(event.target.value)}
															aria-invalid={Boolean(err) || undefined}
															data-bot-settings-name=""
														/>
													</Field>
												);
											}}
										</settingsForm.Field>
										<settingsForm.Field name="slug">
											{(field) => {
												const err = firstFieldError(field.state.meta.errors) ?? liveSlugError ?? undefined;
												return (
													<Field label="Slug" htmlFor={slugId}>
														<Input
															id={slugId}
															mono
															aria-label="Bot slug"
															value={field.state.value}
															onBlur={field.handleBlur}
															onChange={(event) => field.handleChange(event.target.value)}
															placeholder="bot-slug"
															aria-invalid={Boolean(err) || undefined}
															data-bot-settings-slug=""
														/>
														{err && (
															<p role="alert" className="text-meta text-red" data-bot-slug-error="">
																{err}
															</p>
														)}
													</Field>
												);
											}}
										</settingsForm.Field>
									</div>
									<p className="text-meta text-subtle">
										Handles <code className="code-chip">all</code> and <code className="code-chip">everyone</code> are reserved.
									</p>
									{slugs && slugs.length > 0 && (
										<div className="space-y-1 pt-0.5" data-bot-slugs-list="">
											<div className="text-meta font-medium text-subtle">Handle history</div>
											<MetaLine
												items={slugs.map((entry) => (
													<span
														key={`${entry.slug}:${entry.slugRev}`}
														className="inline-flex items-center gap-1.5"
														data-bot-slug-entry={entry.slug}
														data-bot-slug-status={entry.status}
													>
														<StatusDot tone={entry.status === "active" ? "green" : "neutral"} size="sm" />
														<span className={cn("font-mono", entry.status !== "active" && "text-subtle line-through")}>@{entry.slug}</span>
														<span className="text-subtle">{entry.status === "active" ? "active" : "tombstone"}</span>
													</span>
												))}
											/>
										</div>
									)}
								</div>
							</Row>

							<Row layout="form" title="Description" htmlFor={descriptionId}>
								<settingsForm.Field name="description">
									{(field) => (
										<Input
											id={descriptionId}
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(event) => field.handleChange(event.target.value)}
											placeholder="Short one-line summary"
											data-bot-settings-description=""
										/>
									)}
								</settingsForm.Field>
							</Row>

							<Row layout="form" title="IAM preset" description={selectedPresetMeta.description} htmlFor={presetId}>
								<settingsForm.Field name="preset">
									{(field) => (
										<Select
											items={BOT_PRESET_SELECT_ITEMS}
											value={field.state.value}
											onValueChange={(next) => {
												if (next) field.handleChange(next);
											}}
										>
											<SelectTrigger id={presetId} size="sm" className="max-w-[260px] text-ui" data-bot-settings-preset="">
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												{BOT_PRESET_OPTIONS.map((opt) => (
													<SelectItem key={opt.preset} value={opt.preset}>
														{opt.label}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									)}
								</settingsForm.Field>
							</Row>

							<Row layout="form" title="Default model & effort">
								<div className="grid grid-cols-1 gap-2.5 @[560px]/bot-form:grid-cols-2">
									<settingsForm.Field name="defaultModel">
										{(field) => (
											<Field label="Model" htmlFor={modelId}>
												<Input
													id={modelId}
													mono
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													placeholder="e.g. anthropic/claude-sonnet-4-5"
													data-bot-settings-model=""
												/>
											</Field>
										)}
									</settingsForm.Field>
									<settingsForm.Field name="defaultThinking">
										{(field) => (
											<Field label="Effort" htmlFor={thinkingId}>
												<Select
													items={THINKING_OPTIONS}
													value={field.state.value}
													onValueChange={(next) => field.handleChange((next ?? "") as "" | AgentThinkingLevel)}
												>
													<SelectTrigger id={thinkingId} size="sm" aria-label="Default effort" data-bot-settings-thinking="">
														<SelectValue className="data-placeholder:text-ink" />
													</SelectTrigger>
													<SelectContent>
														{THINKING_OPTIONS.map((opt) => (
															<SelectItem key={opt.value || "default"} value={opt.value}>
																{opt.label}
															</SelectItem>
														))}
													</SelectContent>
												</Select>
											</Field>
										)}
									</settingsForm.Field>
								</div>
							</Row>

							<Row layout="form" title="Budget limits" data-bot-budget-section="">
								<div className="space-y-3">
									<div className="grid grid-cols-1 gap-2.5 @[560px]/bot-form:grid-cols-3">
										<settingsForm.Field name="budgetUsd">
											{(field) => {
												const err = firstFieldError(field.state.meta.errors);
												return (
													<Field label="USD cap" htmlFor={budgetUsdId} error={err}>
														<Input
															id={budgetUsdId}
															value={field.state.value}
															onBlur={field.handleBlur}
															onChange={(event) => field.handleChange(event.target.value)}
															placeholder="Unlimited"
															aria-invalid={Boolean(err) || undefined}
															className="tnum"
															data-bot-budget-usd=""
														/>
													</Field>
												);
											}}
										</settingsForm.Field>
										<settingsForm.Field name="budgetTokens">
											{(field) => {
												const err = firstFieldError(field.state.meta.errors);
												return (
													<Field label="Token cap" htmlFor={budgetTokensId} error={err}>
														<Input
															id={budgetTokensId}
															value={field.state.value}
															onBlur={field.handleBlur}
															onChange={(event) => field.handleChange(event.target.value)}
															placeholder="Unlimited"
															aria-invalid={Boolean(err) || undefined}
															className="tnum"
															data-bot-budget-tokens=""
														/>
													</Field>
												);
											}}
										</settingsForm.Field>
										<settingsForm.Field name="budgetPeriod">
											{(field) => (
												<Field label="Period" htmlFor={budgetPeriodId}>
													<Select
														items={BOT_BUDGET_PERIOD_OPTIONS}
														value={field.state.value}
														onValueChange={(next) => {
															if (next) field.handleChange(next);
														}}
													>
														<SelectTrigger id={budgetPeriodId} size="sm" data-bot-budget-period="">
															<SelectValue />
														</SelectTrigger>
														<SelectContent>
															{BOT_BUDGET_PERIOD_OPTIONS.map((opt) => (
																<SelectItem key={opt.value} value={opt.value}>
																	{opt.label}
																</SelectItem>
															))}
														</SelectContent>
													</Select>
												</Field>
											)}
										</settingsForm.Field>
									</div>

									<settingsForm.Field name="blockUnpricedModels">
										{(field) => (
											<div className="flex items-center justify-between gap-3">
												<span className="text-meta text-muted">Block models without pricing metadata</span>
												<Switch
													checked={field.state.value}
													aria-label="Block unpriced models"
													onCheckedChange={(checked) => field.handleChange(checked)}
													data-bot-budget-block-unpriced=""
												/>
											</div>
										)}
									</settingsForm.Field>
								</div>
							</Row>
						</RowList>
					</Section>
					<SaveBar
						dirty={settingsDirty}
						saving={savingSettings}
						alwaysVisible
						onDiscard={() => {
							settingsForm.reset(settingsDefaults);
							setFeedback(null);
						}}
						discardLabel="Reset"
						onSave={() => void settingsForm.handleSubmit()}
						saveLabel="Save settings"
						savingLabel="Saving…"
						status={settingsDirty ? undefined : <span className="text-meta text-subtle">No unsaved changes</span>}
						className="mt-2.5 rounded-md border-t-0 bg-soft px-3 py-2"
						data-bot-settings-savebar=""
					/>
				</form>

				{/* Danger zone */}
				<Section
					title="Delete bot"
					description="Permanently removes this bot, its schedules, signed webhooks, delivery logs, and Needs you queue."
					actions={
						<Button type="button" variant="destructive" size="default" onClick={() => setDeleteConfirmOpen(true)} data-delete-bot="">
							<Trash2 {...uiIcon(14)} />
							<span>Delete bot</span>
						</Button>
					}
					divider
					data-bot-danger-zone=""
				/>

				<AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
					<AlertDialogContent className="rounded-md" data-delete-bot-dialog="">
						<AlertDialogTitle>Delete {bot.name}?</AlertDialogTitle>
						<AlertDialogDescription>
							This permanently deletes <strong>{bot.name}</strong> (<code className="code-chip">@{bot.slug}</code>) and cascades all
							automations, signed webhooks, delivery logs, and Needs you items. This cannot be undone.
						</AlertDialogDescription>
						<AlertDialogFooter>
							<AlertDialogClose render={<Button type="button" variant="outline" disabled={deleting} />}>Cancel</AlertDialogClose>
							<Button
								type="button"
								variant="destructive"
								disabled={deleting}
								onClick={() => void handleConfirmDelete()}
								data-confirm-delete-bot=""
							>
								{deleting ? "Deleting…" : "Delete permanently"}
							</Button>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</div>
		</div>
	);
}
