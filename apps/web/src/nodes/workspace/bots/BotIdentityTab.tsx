import { type Holder, OpenField } from "@pika/outbox";
import { useForm, useSelector } from "@tanstack/react-form";
import { Save, Trash2, Undo2 } from "lucide-react";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import * as v from "valibot";
import { PlainTextarea } from "../../../components/PlainField";
import { uiIcon } from "../../../components/icons";
import {
	AlertDialog,
	AlertDialogClose,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogTitle,
} from "../../../components/ui-shadcn/alert-dialog";
import { Button } from "../../../components/ui-shadcn/button";
import { FormError, firstFieldError } from "../../../components/ui-shadcn/form-field";
import { Input } from "../../../components/ui-shadcn/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui-shadcn/select";
import { Switch } from "../../../components/ui-shadcn/switch";
import { ApiContext, type BotPauseDrainStatus, type UpdateBotRequest } from "../../../lib/api";
import { outboxForScope } from "../../../lib/outbox";
import { type FieldEntryData, isFieldEntryData, wholeWords } from "../../../lib/useField";
import { type AgentThinkingLevel, type BotPermissionMode, type BotRecord, LIMITS, utf8Length } from "../../contract";
import { PauseStatusLine } from "../AgentCollaboration";
import { BOT_PERMISSION_OPTIONS, errorText, formatByteSize } from "./types";


const BOT_PERMISSION_SELECT_ITEMS: readonly { value: BotPermissionMode; label: string }[] = BOT_PERMISSION_OPTIONS.map((opt) => ({
	value: opt.mode,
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
	name: string;
	description: string;
	permissionMode: BotPermissionMode;
	defaultModel: string;
	defaultThinking: "" | AgentThinkingLevel;
	defaultCwd: string;
	chatroomsText: string;
}

const botSettingsSchema = v.object({
	name: v.pipe(v.string(), v.trim(), v.nonEmpty("Bot name cannot be empty.")),
	description: v.string(),
	permissionMode: v.picklist(["read-only", "propose-only", "full-access"]),
	defaultModel: v.string(),
	defaultThinking: v.picklist(["", "off", "minimal", "low", "medium", "high", "xhigh", "max"]),
	defaultCwd: v.pipe(
		v.string(),
		v.trim(),
		v.check((val) => val === "" || val.startsWith("/"), "Working directory must be an absolute path starting with /."),
	),
	chatroomsText: v.string(),
});

function isBotSettingsDirty(values: BotSettingsFormValues, defaults: BotSettingsFormValues): boolean {
	return (
		values.name.trim() !== defaults.name ||
		values.description.trim() !== defaults.description ||
		values.permissionMode !== defaults.permissionMode ||
		values.defaultModel.trim() !== defaults.defaultModel ||
		values.defaultThinking !== defaults.defaultThinking ||
		values.defaultCwd.trim() !== defaults.defaultCwd ||
		values.chatroomsText.trim() !== defaults.chatroomsText
	);
}

function useTrackedText(botId: string, serverText: string, holder: Holder | undefined, fieldKey: "soul" | "memory", label: string) {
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
		// Case D14: restore any unsaved draft for this bot file from `@pika/outbox` after a reload or bot switch.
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
			// Our own save arrived on the prop: advance base without overwriting extra typing or raising a conflict.
			current = { ...current, base: serverText, seenServer: serverText, pendingSaved: undefined, conflicted: false };
		} else if (current.text === current.base) {
			// Untouched field: accept the updated server text silently.
			current = { ...current, text: serverText, base: serverText, seenServer: serverText, pendingSaved: undefined, conflicted: false };
		} else if (current.text === serverText) {
			// Server caught up to the exact text in the field.
			current = { ...current, base: serverText, seenServer: serverText, pendingSaved: undefined, conflicted: false };
			if (showingSaved) setShowingSaved(false);
		} else {
			// Genuine remote edit while the owner has unsaved changes: keep owner's text and ask them to choose.
			current = { ...current, seenServer: serverText, pendingSaved: undefined, conflicted: true };
		}
		setState(current);
	} else if (current.conflicted && current.text === serverText) {
		current = { ...current, base: serverText, pendingSaved: undefined, conflicted: false };
		setState(current);
		if (showingSaved) setShowingSaved(false);
	}

	const dirty = current.text !== current.base;
	// Keep React render pure (Minor 4): discard outbox entry in an effect when text matches server/base.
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
	dataAttr,
}: {
	label: string;
	serverText: string;
	saving: boolean;
	showingSaved: boolean;
	onToggleSaved: () => void;
	onUseSaved: () => void;
	onSaveMine: () => void;
	dataAttr: "soul" | "memory";
}) {
	return (
		<div
			role="alert"
			className="space-y-2 rounded-sm bg-yellow-soft px-3 py-2 text-meta text-ink"
			{...(dataAttr === "soul" ? { "data-bot-soul-conflict": "" } : { "data-bot-memory-conflict": "" })}
		>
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
	bot: BotRecord;
	/** Authoritative pause drain status from `GET /api/v1/bots/:id` or `GET /api/v1/bots/:id/pause-status`. */
	pauseStatus?: BotPauseDrainStatus | null;
	/** Optional node summaries used to format pending connected node names in `PauseStatusLine`. */
	nodes?: readonly { id: string; name: string }[];
	/** Optional storage scope separating servers/accounts; defaults to the active API scope. */
	scope?: string;
	onUpdateBot: (input: UpdateBotRequest) => Promise<void>;
	onUndoMemory: () => Promise<void>;
	onDeleteBot: () => Promise<void>;
	onSelectChatroom?: (roomName: string) => void;
}

export function BotIdentityTab({ bot, pauseStatus, nodes, scope, onUpdateBot, onUndoMemory, onDeleteBot, onSelectChatroom }: BotIdentityTabProps) {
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
	const memoryId = useId();
	const nameId = useId();
	const descriptionId = useId();
	const permissionId = useId();
	const modelId = useId();
	const thinkingId = useId();
	const cwdId = useId();
	const chatroomsId = useId();

	const serverSoul = bot.soulMd ?? "";
	const serverMemory = bot.memoryMd ?? "";
	const soul = useTrackedText(bot.id, serverSoul, botHolder, "soul", "SOUL.md");
	const memory = useTrackedText(bot.id, serverMemory, botHolder, "memory", "MEMORY.md");
	const [savingSoul, setSavingSoul] = useState(false);
	const [savingMemory, setSavingMemory] = useState(false);
	const [undoingMemory, setUndoingMemory] = useState(false);

	const [enabled, setEnabled] = useState(bot.enabled);
	const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

	const settingsDefaults = useMemo<BotSettingsFormValues>(
		() => ({
			name: bot.name,
			description: bot.description ?? "",
			permissionMode: bot.permissionMode,
			defaultModel: bot.defaultModel ?? "",
			defaultThinking: bot.defaultThinking ?? "",
			defaultCwd: bot.defaultCwd ?? "",
			chatroomsText: (bot.chatrooms ?? []).join(", "),
		}),
		[bot.chatrooms, bot.defaultCwd, bot.defaultModel, bot.defaultThinking, bot.description, bot.name, bot.permissionMode],
	);

	const settingsForm = useForm({
		defaultValues: settingsDefaults,
		validators: { onSubmit: botSettingsSchema },
		onSubmitInvalid: () => {
			setFeedback(null);
		},
		onSubmit: async ({ value }) => {
			setFeedback(null);
			try {
				const chatrooms = value.chatroomsText
					.split(/[,\n]/)
					.map((item) => item.trim().replace(/^#/, ""))
					.filter(Boolean);
				await onUpdateBot({
					name: value.name.trim(),
					description: value.description.trim(),
					permissionMode: value.permissionMode,
					defaultModel: value.defaultModel.trim() || null,
					defaultThinking: value.defaultThinking || null,
					defaultCwd: value.defaultCwd.trim() || null,
					chatrooms,
					enabled,
				});
				setFeedback({ tone: "ok", text: "Saved bot settings." });
			} catch (failure) {
				setFeedback({ tone: "error", text: errorText(failure) });
			}
		},
	});

	const lastBotId = useRef(bot.id);
	const lastSettingsDefaults = useRef(settingsDefaults);
	useEffect(() => {
		setEnabled(bot.enabled);
	}, [bot.id, bot.enabled]);
	useEffect(() => {
		const switched = lastBotId.current !== bot.id;
		const previous = lastSettingsDefaults.current;
		lastBotId.current = bot.id;
		lastSettingsDefaults.current = settingsDefaults;
		if (switched || !isBotSettingsDirty(settingsForm.state.values, previous)) {
			settingsForm.reset(settingsDefaults);
		}
	}, [bot.id, settingsDefaults, settingsForm]);

	const soulBytes = utf8Length(soul.text);
	const memoryBytes = utf8Length(memory.text);
	const soulDirty = soul.dirty;
	const memoryDirty = memory.dirty;

	const savingSettings = useSelector(settingsForm.store, (s) => s.isSubmitting);
	const settingsDirty = useSelector(settingsForm.store, (s) => isBotSettingsDirty(s.values, settingsDefaults));
	const permissionMode = useSelector(settingsForm.store, (s) => s.values.permissionMode);

	const handleSaveSoul = async () => {
		const submitted = soul.text;
		if (utf8Length(submitted) > LIMITS.maxBotMemoryBytes) {
			setFeedback({ tone: "error", text: `SOUL.md exceeds the ${formatByteSize(LIMITS.maxBotMemoryBytes)} limit.` });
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

	const handleSaveMemory = async () => {
		const submitted = memory.text;
		if (utf8Length(submitted) > LIMITS.maxBotMemoryBytes) {
			setFeedback({ tone: "error", text: `MEMORY.md exceeds the ${formatByteSize(LIMITS.maxBotMemoryBytes)} limit.` });
			return;
		}
		setSavingMemory(true);
		setFeedback(null);
		memory.beginSave(submitted);
		try {
			await onUpdateBot({ memoryMd: submitted });
			memory.markSaved(submitted);
			setFeedback({ tone: "ok", text: "Saved MEMORY.md." });
		} catch (failure) {
			memory.failSave(submitted);
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setSavingMemory(false);
		}
	};

	const handleUndoMemory = async () => {
		setUndoingMemory(true);
		setFeedback(null);
		try {
			await onUndoMemory();
			setFeedback({ tone: "ok", text: "Restored previous MEMORY.md snapshot." });
		} catch (failure) {
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setUndoingMemory(false);
		}
	};

	const handleToggleEnabled = async (checked: boolean) => {
		setEnabled(checked);
		setFeedback(null);
		try {
			await onUpdateBot({ enabled: checked });
		} catch (failure) {
			setEnabled(bot.enabled);
			setFeedback({ tone: "error", text: errorText(failure) });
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

	const selectedPermMeta = BOT_PERMISSION_OPTIONS.find((item) => item.mode === permissionMode) ?? BOT_PERMISSION_OPTIONS[0]!;
	const rawBotEpoch = (bot as BotRecord & { botEpoch?: unknown }).botEpoch;
	const currentBotEpoch = typeof rawBotEpoch === "number" ? rawBotEpoch : undefined;

	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5" data-bot-identity-tab="">
			<div className="mx-auto max-w-[820px] space-y-7">
				{feedback && (
					<div
						role={feedback.tone === "error" ? "alert" : "status"}
						className={
							feedback.tone === "error"
								? "flex items-center justify-between gap-2 rounded-sm bg-red-soft px-3 py-2 text-meta text-red"
								: "flex items-center justify-between gap-2 rounded-sm bg-green-soft px-3 py-2 text-meta text-green"
						}
					>
						<span>{feedback.text}</span>
						<button type="button" onClick={() => setFeedback(null)} className="text-ui underline">
							Dismiss
						</button>
					</div>
				)}

				{/* SOUL.md editor */}
				<section aria-label="SOUL.md" className="space-y-2" data-bot-soul-section="">
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<label htmlFor={soulId} className="font-mono text-ui font-semibold text-ink">
								SOUL.md
							</label>
							<span className="text-meta text-subtle">Identity, goals, and operating principles</span>
						</div>
						<div className="flex items-center gap-2">
							<span className="text-meta text-subtle tnum">
								{formatByteSize(soulBytes)} / {formatByteSize(LIMITS.maxBotMemoryBytes)}
							</span>
							<Button
								type="button"
								variant={soulDirty && !soul.conflict ? "default" : "outline"}
								size="sm"
								disabled={savingSoul || !soulDirty}
								onClick={() => void handleSaveSoul()}
								data-save-soul=""
							>
								<Save {...uiIcon(14)} />
								<span>{savingSoul ? "Saving…" : "Save"}</span>
							</Button>
						</div>
					</div>
					{soul.conflict && (
						<ConflictBar
							label="SOUL.md"
							serverText={serverSoul}
							saving={savingSoul}
							showingSaved={soul.showingSaved}
							onToggleSaved={() => soul.setShowingSaved((prev) => !prev)}
							onUseSaved={soul.useSaved}
							onSaveMine={() => void handleSaveSoul()}
							dataAttr="soul"
						/>
					)}
					<PlainTextarea
						id={soulId}
						rows={8}
						value={soul.text}
						onChange={(event) => soul.setText(event.target.value)}
						placeholder="# Purpose&#10;&#10;Describe this bot's role, tone, and boundaries."
						className="w-full resize-y rounded-sm border border-line-strong bg-raised px-3 py-2.5 font-mono text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph"
						data-bot-soul-editor=""
					/>
				</section>

				{/* MEMORY.md editor */}
				<section aria-label="MEMORY.md" className="space-y-2 border-t border-line pt-6" data-bot-memory-section="">
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<label htmlFor={memoryId} className="font-mono text-ui font-semibold text-ink">
								MEMORY.md
							</label>
							<span className="text-meta text-subtle">Portable cross-machine memory</span>
						</div>
						<div className="flex items-center gap-2">
							<span className="text-meta text-subtle tnum">
								{formatByteSize(memoryBytes)} / {formatByteSize(LIMITS.maxBotMemoryBytes)}
							</span>
							{bot.hasUndo && (
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={undoingMemory}
									onClick={() => void handleUndoMemory()}
									data-undo-memory=""
								>
									<Undo2 {...uiIcon(14)} />
									<span>{undoingMemory ? "Undoing…" : "Undo"}</span>
								</Button>
							)}
							<Button
								type="button"
								variant={memoryDirty && !memory.conflict ? "default" : "outline"}
								size="sm"
								disabled={savingMemory || !memoryDirty}
								onClick={() => void handleSaveMemory()}
								data-save-memory=""
							>
								<Save {...uiIcon(14)} />
								<span>{savingMemory ? "Saving…" : "Save"}</span>
							</Button>
						</div>
					</div>
					{memory.conflict && (
						<ConflictBar
							label="MEMORY.md"
							serverText={serverMemory}
							saving={savingMemory}
							showingSaved={memory.showingSaved}
							onToggleSaved={() => memory.setShowingSaved((prev) => !prev)}
							onUseSaved={memory.useSaved}
							onSaveMine={() => void handleSaveMemory()}
							dataAttr="memory"
						/>
					)}
					<PlainTextarea
						id={memoryId}
						rows={8}
						value={memory.text}
						onChange={(event) => memory.setText(event.target.value)}
						placeholder="Facts, repo conventions, and recurring context remembered across runs."
						className="w-full resize-y rounded-sm border border-line-strong bg-raised px-3 py-2.5 font-mono text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph"
						data-bot-memory-editor=""
					/>
				</section>

				{/* Settings rows */}
				<form
					noValidate
					onSubmit={(event) => {
						event.preventDefault();
						void settingsForm.handleSubmit();
					}}
					className="border-t border-line pt-6"
					data-bot-settings-form=""
				>
					<div className="flex items-center justify-between pb-3">
						<h2 className="text-ui font-semibold text-ink">Settings</h2>
						<div className="flex items-center gap-1.5">
							{settingsDirty && (
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={savingSettings}
									onClick={() => {
										settingsForm.reset(settingsDefaults);
										setFeedback(null);
									}}
									data-reset-bot-settings=""
								>
									Reset
								</Button>
							)}
							<Button
								type="submit"
								variant={settingsDirty ? "default" : "outline"}
								size="sm"
								disabled={savingSettings || !settingsDirty}
								data-save-bot-settings=""
							>
								{savingSettings ? "Saving…" : "Save settings"}
							</Button>
						</div>
					</div>

					<div className="divide-y divide-line border-t border-line">
						<div className="flex items-center justify-between gap-4 py-3">
							<div className="min-w-0">
								<div className="text-ui font-medium text-ink">Enabled</div>
								<p className="text-meta text-subtle">When paused, schedules, webhooks, and chatroom mentions do not wake this bot.</p>
								<PauseStatusLine
									pauseStatus={pauseStatus ?? null}
									{...(currentBotEpoch !== undefined ? { currentBotEpoch } : {})}
									{...(nodes ? { nodes } : {})}
								/>
							</div>
							<Switch
								checked={enabled}
								aria-label="Enable bot"
								onCheckedChange={(checked) => void handleToggleEnabled(checked)}
								data-bot-enabled-toggle=""
							/>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={nameId} className="pt-1 text-ui font-medium text-ink">
								Name &amp; slug
							</label>
							<settingsForm.Field name="name">
								{(field) => {
									const err = firstFieldError(field.state.meta.errors);
									return (
										<div className="space-y-1">
											<div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
												<Input
													id={nameId}
													value={field.state.value}
													onBlur={field.handleBlur}
													onChange={(event) => field.handleChange(event.target.value)}
													aria-invalid={Boolean(err) || undefined}
													className="rounded-sm font-sans text-ui"
													data-bot-settings-name=""
												/>
												<div className="flex h-7 items-center rounded-sm bg-soft px-2.5 font-mono text-meta text-subtle">
													@{bot.slug}
												</div>
											</div>
											<FormError>{err}</FormError>
										</div>
									);
								}}
							</settingsForm.Field>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={descriptionId} className="pt-1 text-ui font-medium text-ink">
								Description
							</label>
							<settingsForm.Field name="description">
								{(field) => (
									<Input
										id={descriptionId}
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) => field.handleChange(event.target.value)}
										placeholder="Short one-line summary"
										className="rounded-sm font-sans text-ui"
										data-bot-settings-description=""
									/>
								)}
							</settingsForm.Field>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={permissionId} className="pt-1 text-ui font-medium text-ink">
								Default permission
							</label>
							<settingsForm.Field name="permissionMode">
								{(field) => (
									<div className="space-y-1">
										<Select
											items={BOT_PERMISSION_SELECT_ITEMS}
											value={field.state.value}
											onValueChange={(next) => {
												if (next) field.handleChange(next);
											}}
										>
											<SelectTrigger id={permissionId} size="sm" className="max-w-[260px] text-ui" data-bot-settings-permission="">
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												{BOT_PERMISSION_OPTIONS.map((opt) => (
													<SelectItem key={opt.mode} value={opt.mode}>
														{opt.label}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
										<p className="text-meta text-subtle">{selectedPermMeta.description}</p>
									</div>
								)}
							</settingsForm.Field>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={modelId} className="pt-1 text-ui font-medium text-ink">
								Default model &amp; effort
							</label>
							<div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
								<settingsForm.Field name="defaultModel">
									{(field) => (
										<Input
											id={modelId}
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(event) => field.handleChange(event.target.value)}
											placeholder="e.g. anthropic/claude-sonnet-4-5"
											className="rounded-sm"
											data-bot-settings-model=""
										/>
									)}
								</settingsForm.Field>
								<settingsForm.Field name="defaultThinking">
									{(field) => (
										<Select
											items={THINKING_OPTIONS}
											value={field.state.value}
											onValueChange={(next) => field.handleChange((next ?? "") as "" | AgentThinkingLevel)}
										>
											<SelectTrigger
												id={thinkingId}
												size="sm"
												aria-label="Default effort"
												className="text-ui"
												data-bot-settings-thinking=""
											>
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
									)}
								</settingsForm.Field>
							</div>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={cwdId} className="pt-1 text-ui font-medium text-ink">
								Working directory
							</label>
							<settingsForm.Field name="defaultCwd">
								{(field) => {
									const err = firstFieldError(field.state.meta.errors);
									return (
										<div className="space-y-1">
											<Input
												id={cwdId}
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder="/Users/you/repo"
												aria-invalid={Boolean(err) || undefined}
												className="rounded-sm"
												data-bot-settings-cwd=""
											/>
											{err ? (
												<FormError>{err}</FormError>
											) : (
												<p className="text-meta text-subtle">
													Absolute path starting with / on the host machine. Leave blank to use the bot's isolated workspace.
												</p>
											)}
										</div>
									);
								}}
							</settingsForm.Field>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={chatroomsId} className="pt-1 text-ui font-medium text-ink">
								Subscribed chatrooms
							</label>
							<settingsForm.Field name="chatroomsText">
								{(field) => (
									<div className="space-y-1">
										<Input
											id={chatroomsId}
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(event) => field.handleChange(event.target.value)}
											placeholder="ops, engineering"
											className="rounded-sm"
											data-bot-settings-chatrooms=""
										/>
										<p className="text-meta text-subtle">
											Comma-separated room names. Mention <code className="code-chip">@{bot.slug}</code> in these rooms to wake this bot.
										</p>
										{onSelectChatroom && (bot.chatrooms?.length ?? 0) > 0 && (
											<div className="flex flex-wrap items-center gap-1.5 pt-1" data-bot-chatroom-links="">
												{(bot.chatrooms ?? []).map((room) => {
													const clean = room.replace(/^#/, "");
													return (
														<button
															key={clean}
															type="button"
															onClick={() => onSelectChatroom(clean)}
															data-bot-open-chatroom={clean}
															className="inline-flex h-6 items-center gap-1 rounded-sm bg-soft px-2 font-mono text-meta text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11"
														>
															<span>#{clean}</span>
														</button>
													);
												})}
											</div>
										)}
									</div>
								)}
							</settingsForm.Field>
						</div>
					</div>
				</form>

				{/* Danger zone */}
				<section aria-label="Danger zone" className="border-t border-line pt-5" data-bot-danger-zone="">
					<div className="flex items-center justify-between gap-4">
						<div>
							<h2 className="text-ui font-semibold text-ink">Delete bot</h2>
							<p className="text-meta text-subtle">
								Permanently removes this bot, its schedules, signed webhooks, delivery logs, run history, and Needs you queue.
							</p>
						</div>
						<Button type="button" variant="destructive" size="default" onClick={() => setDeleteConfirmOpen(true)} data-delete-bot="">
							<Trash2 {...uiIcon(14)} />
							<span>Delete bot</span>
						</Button>
					</div>
				</section>

				<AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
					<AlertDialogContent className="rounded-md" data-delete-bot-dialog="">
						<AlertDialogTitle>Delete {bot.name}?</AlertDialogTitle>
						<AlertDialogDescription>
							This permanently deletes <strong>{bot.name}</strong> (<code className="code-chip">@{bot.slug}</code>) and cascades all
							automations, signed webhooks, delivery logs, runs, and Needs you items. This cannot be undone.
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
