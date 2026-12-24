import { useForm, useSelector } from "@tanstack/react-form";
import { Save, Trash2, Undo2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import * as v from "valibot";
import { UI_ICON_STROKE } from "../../../components/icons";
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
import type { UpdateBotRequest } from "../../../lib/api";
import { type AgentThinkingLevel, type BotPermissionMode, type BotRecord, LIMITS, utf8Length } from "../../contract";
import { BOT_PERMISSION_OPTIONS, errorText, formatByteSize } from "./types";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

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

export interface BotIdentityTabProps {
	bot: BotRecord;
	onUpdateBot: (input: UpdateBotRequest) => Promise<void>;
	onUndoMemory: () => Promise<void>;
	onDeleteBot: () => Promise<void>;
	onSelectChatroom?: (roomName: string) => void;
}

export function BotIdentityTab({ bot, onUpdateBot, onUndoMemory, onDeleteBot, onSelectChatroom }: BotIdentityTabProps) {
	const soulId = useId();
	const memoryId = useId();
	const nameId = useId();
	const descriptionId = useId();
	const permissionId = useId();
	const modelId = useId();
	const thinkingId = useId();
	const cwdId = useId();
	const chatroomsId = useId();

	const [soulMd, setSoulMd] = useState(bot.soulMd ?? "");
	const [memoryMd, setMemoryMd] = useState(bot.memoryMd ?? "");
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

	const botSyncKey = `${bot.id}:${bot.revision}`;
	useEffect(() => {
		if (!botSyncKey) return;
		setSoulMd(bot.soulMd ?? "");
		setMemoryMd(bot.memoryMd ?? "");
		setEnabled(bot.enabled);
		settingsForm.reset(settingsDefaults);
	}, [bot.enabled, bot.memoryMd, bot.soulMd, botSyncKey, settingsDefaults, settingsForm]);

	const soulBytes = utf8Length(soulMd);
	const memoryBytes = utf8Length(memoryMd);
	const soulDirty = soulMd !== (bot.soulMd ?? "");
	const memoryDirty = memoryMd !== (bot.memoryMd ?? "");

	const savingSettings = useSelector(settingsForm.store, (s) => s.isSubmitting);
	const settingsDirty = useSelector(settingsForm.store, (s) => isBotSettingsDirty(s.values, settingsDefaults));
	const permissionMode = useSelector(settingsForm.store, (s) => s.values.permissionMode);

	const handleSaveSoul = async () => {
		if (soulBytes > LIMITS.maxBotMemoryBytes) {
			setFeedback({ tone: "error", text: `SOUL.md exceeds the ${formatByteSize(LIMITS.maxBotMemoryBytes)} limit.` });
			return;
		}
		setSavingSoul(true);
		setFeedback(null);
		try {
			await onUpdateBot({ soulMd });
			setFeedback({ tone: "ok", text: "Saved SOUL.md." });
		} catch (failure) {
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setSavingSoul(false);
		}
	};

	const handleSaveMemory = async () => {
		if (memoryBytes > LIMITS.maxBotMemoryBytes) {
			setFeedback({ tone: "error", text: `MEMORY.md exceeds the ${formatByteSize(LIMITS.maxBotMemoryBytes)} limit.` });
			return;
		}
		setSavingMemory(true);
		setFeedback(null);
		try {
			await onUpdateBot({ memoryMd });
			setFeedback({ tone: "ok", text: "Saved MEMORY.md." });
		} catch (failure) {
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

	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5" data-bot-identity-tab="">
			<div className="mx-auto max-w-[820px] space-y-7">
				{feedback && (
					<div
						role={feedback.tone === "error" ? "alert" : "status"}
						className={
							feedback.tone === "error"
								? "flex items-center justify-between gap-2 rounded-[6px] bg-red-soft px-3 py-2 text-[12px] text-red"
								: "flex items-center justify-between gap-2 rounded-[6px] bg-green-soft px-3 py-2 text-[12px] text-green"
						}
					>
						<span>{feedback.text}</span>
						<button type="button" onClick={() => setFeedback(null)} className="text-[12px] underline">
							Dismiss
						</button>
					</div>
				)}

				{/* SOUL.md editor */}
				<section aria-label="SOUL.md" className="space-y-2" data-bot-soul-section="">
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<label htmlFor={soulId} className="font-mono text-[13px] font-semibold text-ink">
								SOUL.md
							</label>
							<span className="text-[12px] text-subtle">Identity, goals, and operating principles</span>
						</div>
						<div className="flex items-center gap-2">
							<span className="text-[11px] text-subtle tnum">
								{formatByteSize(soulBytes)} / {formatByteSize(LIMITS.maxBotMemoryBytes)}
							</span>
							<Button
								type="button"
								variant={soulDirty ? "default" : "outline"}
								size="sm"
								disabled={savingSoul || !soulDirty}
								onClick={() => void handleSaveSoul()}
								data-save-soul=""
							>
								<Save size={11} {...ICON} />
								<span>{savingSoul ? "Saving…" : "Save"}</span>
							</Button>
						</div>
					</div>
					<textarea
						id={soulId}
						rows={8}
						value={soulMd}
						onChange={(event) => setSoulMd(event.target.value)}
						placeholder="# Purpose&#10;&#10;Describe this bot's role, tone, and boundaries."
						className="w-full resize-y rounded-[6px] border border-line-strong bg-raised px-3 py-2.5 font-mono text-[13px] leading-[1.55] text-ink outline-none placeholder:text-subtle focus:border-accent"
						data-bot-soul-editor=""
					/>
				</section>

				{/* MEMORY.md editor */}
				<section aria-label="MEMORY.md" className="space-y-2 border-t border-line pt-6" data-bot-memory-section="">
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<label htmlFor={memoryId} className="font-mono text-[13px] font-semibold text-ink">
								MEMORY.md
							</label>
							<span className="text-[12px] text-subtle">Portable cross-machine memory</span>
						</div>
						<div className="flex items-center gap-2">
							<span className="text-[11px] text-subtle tnum">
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
									<Undo2 size={11} {...ICON} />
									<span>{undoingMemory ? "Undoing…" : "Undo"}</span>
								</Button>
							)}
							<Button
								type="button"
								variant={memoryDirty ? "default" : "outline"}
								size="sm"
								disabled={savingMemory || !memoryDirty}
								onClick={() => void handleSaveMemory()}
								data-save-memory=""
							>
								<Save size={11} {...ICON} />
								<span>{savingMemory ? "Saving…" : "Save"}</span>
							</Button>
						</div>
					</div>
					<textarea
						id={memoryId}
						rows={8}
						value={memoryMd}
						onChange={(event) => setMemoryMd(event.target.value)}
						placeholder="Facts, repo conventions, and recurring context remembered across runs."
						className="w-full resize-y rounded-[6px] border border-line-strong bg-raised px-3 py-2.5 font-mono text-[13px] leading-[1.55] text-ink outline-none placeholder:text-subtle focus:border-accent"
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
						<h2 className="text-[14px] font-semibold tracking-[-0.01em] text-ink">Settings</h2>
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
								<div className="text-[13px] font-medium text-ink">Enabled</div>
								<p className="text-[12px] text-subtle">When paused, schedules, webhooks, and chatroom mentions do not wake this bot.</p>
							</div>
							<Switch
								checked={enabled}
								aria-label="Enable bot"
								onCheckedChange={(checked) => void handleToggleEnabled(checked)}
								data-bot-enabled-toggle=""
							/>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={nameId} className="pt-1 text-[13px] font-medium text-ink">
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
													className="rounded-[6px] font-sans text-[13px]"
													data-bot-settings-name=""
												/>
												<div className="flex h-7 items-center rounded-[6px] bg-soft px-2.5 font-mono text-[12px] text-subtle">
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
							<label htmlFor={descriptionId} className="pt-1 text-[13px] font-medium text-ink">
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
										className="rounded-[6px] font-sans text-[13px]"
										data-bot-settings-description=""
									/>
								)}
							</settingsForm.Field>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={permissionId} className="pt-1 text-[13px] font-medium text-ink">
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
											<SelectTrigger id={permissionId} size="sm" className="max-w-[260px] text-[13px]" data-bot-settings-permission="">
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
										<p className="text-[12px] text-subtle">{selectedPermMeta.description}</p>
									</div>
								)}
							</settingsForm.Field>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={modelId} className="pt-1 text-[13px] font-medium text-ink">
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
											className="rounded-[6px]"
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
												className="text-[13px]"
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
							<label htmlFor={cwdId} className="pt-1 text-[13px] font-medium text-ink">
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
												className="rounded-[6px]"
												data-bot-settings-cwd=""
											/>
											{err ? (
												<FormError>{err}</FormError>
											) : (
												<p className="text-[12px] text-subtle">
													Absolute path starting with / on the host machine. Leave blank to use the bot's isolated workspace.
												</p>
											)}
										</div>
									);
								}}
							</settingsForm.Field>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label htmlFor={chatroomsId} className="pt-1 text-[13px] font-medium text-ink">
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
											className="rounded-[6px]"
											data-bot-settings-chatrooms=""
										/>
										<p className="text-[12px] text-subtle">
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
															className="inline-flex h-6 items-center gap-1 rounded-[6px] bg-soft px-2 font-mono text-[12px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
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
							<h2 className="text-[13px] font-semibold text-ink">Delete bot</h2>
							<p className="text-[12px] text-subtle">
								Permanently removes this bot, its schedules, signed webhooks, delivery logs, run history, and Needs you queue.
							</p>
						</div>
						<Button type="button" variant="destructive" size="default" onClick={() => setDeleteConfirmOpen(true)} data-delete-bot="">
							<Trash2 size={13} {...ICON} />
							<span>Delete bot</span>
						</Button>
					</div>
				</section>

				<AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
					<AlertDialogContent className="rounded-[14px]" data-delete-bot-dialog="">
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
