import { Save, Trash2, Undo2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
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
import { Input } from "../../../components/ui-shadcn/input";
import { Switch } from "../../../components/ui-shadcn/switch";
import type { UpdateBotRequest } from "../../../lib/api";
import {
	type AgentThinkingLevel,
	type BotPermissionMode,
	type BotRecord,
	LIMITS,
	utf8Length,
} from "../../contract";
import { BOT_PERMISSION_OPTIONS, errorText, formatByteSize } from "./types";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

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

export interface BotIdentityTabProps {
	bot: BotRecord;
	onUpdateBot: (input: UpdateBotRequest) => Promise<void>;
	onUndoMemory: () => Promise<void>;
	onDeleteBot: () => Promise<void>;
}

export function BotIdentityTab({ bot, onUpdateBot, onUndoMemory, onDeleteBot }: BotIdentityTabProps) {
	const soulId = useId();
	const memoryId = useId();

	const [soulMd, setSoulMd] = useState(bot.soulMd ?? "");
	const [memoryMd, setMemoryMd] = useState(bot.memoryMd ?? "");
	const [savingSoul, setSavingSoul] = useState(false);
	const [savingMemory, setSavingMemory] = useState(false);
	const [undoingMemory, setUndoingMemory] = useState(false);

	const [name, setName] = useState(bot.name);
	const [description, setDescription] = useState(bot.description ?? "");
	const [permissionMode, setPermissionMode] = useState<BotPermissionMode>(bot.permissionMode);
	const [defaultModel, setDefaultModel] = useState(bot.defaultModel ?? "");
	const [defaultThinking, setDefaultThinking] = useState<"" | AgentThinkingLevel>(bot.defaultThinking ?? "");
	const [defaultCwd, setDefaultCwd] = useState(bot.defaultCwd ?? "");
	const [chatroomsText, setChatroomsText] = useState((bot.chatrooms ?? []).join(", "));
	const [enabled, setEnabled] = useState(bot.enabled);
	const [savingSettings, setSavingSettings] = useState(false);

	const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

	useEffect(() => {
		setSoulMd(bot.soulMd ?? "");
		setMemoryMd(bot.memoryMd ?? "");
		setName(bot.name);
		setDescription(bot.description ?? "");
		setPermissionMode(bot.permissionMode);
		setDefaultModel(bot.defaultModel ?? "");
		setDefaultThinking(bot.defaultThinking ?? "");
		setDefaultCwd(bot.defaultCwd ?? "");
		setChatroomsText((bot.chatrooms ?? []).join(", "));
		setEnabled(bot.enabled);
	}, [
		bot.chatrooms,
		bot.defaultCwd,
		bot.defaultModel,
		bot.defaultThinking,
		bot.description,
		bot.enabled,
		bot.id,
		bot.memoryMd,
		bot.name,
		bot.permissionMode,
		bot.revision,
		bot.soulMd,
	]);

	const soulBytes = utf8Length(soulMd);
	const memoryBytes = utf8Length(memoryMd);
	const soulDirty = soulMd !== (bot.soulMd ?? "");
	const memoryDirty = memoryMd !== (bot.memoryMd ?? "");

	const settingsDirty =
		name.trim() !== bot.name ||
		description.trim() !== (bot.description ?? "") ||
		permissionMode !== bot.permissionMode ||
		defaultModel.trim() !== (bot.defaultModel ?? "") ||
		(defaultThinking || null) !== (bot.defaultThinking ?? null) ||
		defaultCwd.trim() !== (bot.defaultCwd ?? "") ||
		chatroomsText.trim() !== (bot.chatrooms ?? []).join(", ");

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

	const handleSaveSettings = async (event: React.FormEvent) => {
		event.preventDefault();
		const cleanName = name.trim();
		if (!cleanName) {
			setFeedback({ tone: "error", text: "Bot name cannot be empty." });
			return;
		}
		const cleanCwd = defaultCwd.trim();
		if (cleanCwd && !cleanCwd.startsWith("/")) {
			setFeedback({ tone: "error", text: "Working directory must be an absolute path starting with /." });
			return;
		}
		setSavingSettings(true);
		setFeedback(null);
		try {
			const chatrooms = chatroomsText
				.split(/[,\n]/)
				.map((item) => item.trim().replace(/^#/, ""))
				.filter(Boolean);
			await onUpdateBot({
				name: cleanName,
				description: description.trim(),
				permissionMode,
				defaultModel: defaultModel.trim() || null,
				defaultThinking: defaultThinking || null,
				defaultCwd: cleanCwd || null,
				chatrooms,
				enabled,
			});
			setFeedback({ tone: "ok", text: "Saved bot settings." });
		} catch (failure) {
			setFeedback({ tone: "error", text: errorText(failure) });
		} finally {
			setSavingSettings(false);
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
				<form onSubmit={(event) => void handleSaveSettings(event)} className="border-t border-line pt-6" data-bot-settings-form="">
					<div className="flex items-center justify-between pb-3">
						<h2 className="text-[14px] font-semibold tracking-[-0.01em] text-ink">Settings</h2>
						<Button type="submit" variant={settingsDirty ? "default" : "outline"} size="sm" disabled={savingSettings || !settingsDirty} data-save-bot-settings="">
							{savingSettings ? "Saving…" : "Save settings"}
						</Button>
					</div>

					<div className="divide-y divide-line border-t border-line">
						<div className="flex items-center justify-between gap-4 py-3">
							<div className="min-w-0">
								<div className="text-[13px] font-medium text-ink">Enabled</div>
								<p className="text-[12px] text-subtle">When paused, schedules, webhooks, and chatroom mentions do not wake this bot.</p>
							</div>
							<Switch checked={enabled} aria-label="Enable bot" onCheckedChange={(checked) => void handleToggleEnabled(checked)} data-bot-enabled-toggle="" />
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label className="pt-1 text-[13px] font-medium text-ink">Name &amp; slug</label>
							<div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
								<Input
									value={name}
									onChange={(event) => setName(event.target.value)}
									className="rounded-[6px] font-sans text-[13px]"
									data-bot-settings-name=""
								/>
								<div className="flex h-7 items-center rounded-[6px] bg-soft px-2.5 font-mono text-[12px] text-subtle">
									@{bot.slug}
								</div>
							</div>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label className="pt-1 text-[13px] font-medium text-ink">Description</label>
							<Input
								value={description}
								onChange={(event) => setDescription(event.target.value)}
								placeholder="Short one-line summary"
								className="rounded-[6px] font-sans text-[13px]"
								data-bot-settings-description=""
							/>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label className="pt-1 text-[13px] font-medium text-ink">Default permission</label>
							<div className="space-y-1">
								<select
									value={permissionMode}
									onChange={(event) => setPermissionMode(event.target.value as BotPermissionMode)}
									className="h-7 w-full max-w-[260px] rounded-[6px] border border-line-strong bg-raised px-2 text-[13px] text-ink outline-none focus:border-accent"
									data-bot-settings-permission=""
								>
									{BOT_PERMISSION_OPTIONS.map((opt) => (
										<option key={opt.mode} value={opt.mode}>
											{opt.label}
										</option>
									))}
								</select>
								<p className="text-[12px] text-subtle">{selectedPermMeta.description}</p>
							</div>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label className="pt-1 text-[13px] font-medium text-ink">Default model &amp; effort</label>
							<div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
								<Input
									value={defaultModel}
									onChange={(event) => setDefaultModel(event.target.value)}
									placeholder="e.g. anthropic/claude-sonnet-4-5"
									className="rounded-[6px]"
									data-bot-settings-model=""
								/>
								<select
									value={defaultThinking}
									onChange={(event) => setDefaultThinking(event.target.value as "" | AgentThinkingLevel)}
									className="h-7 w-full rounded-[6px] border border-line-strong bg-raised px-2 text-[13px] text-ink outline-none focus:border-accent"
									data-bot-settings-thinking=""
								>
									{THINKING_OPTIONS.map((opt) => (
										<option key={opt.value || "default"} value={opt.value}>
											{opt.label}
										</option>
									))}
								</select>
							</div>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label className="pt-1 text-[13px] font-medium text-ink">Working directory</label>
							<div className="space-y-1">
								<Input
									value={defaultCwd}
									onChange={(event) => setDefaultCwd(event.target.value)}
									placeholder="/Users/you/repo"
									className="rounded-[6px]"
									data-bot-settings-cwd=""
								/>
								<p className="text-[12px] text-subtle">Absolute path starting with / on the host machine. Leave blank to use the bot's isolated workspace.</p>
							</div>
						</div>

						<div className="grid grid-cols-[180px_1fr] items-start gap-4 py-3 max-sm:grid-cols-1">
							<label className="pt-1 text-[13px] font-medium text-ink">Subscribed chatrooms</label>
							<div className="space-y-1">
								<Input
									value={chatroomsText}
									onChange={(event) => setChatroomsText(event.target.value)}
									placeholder="ops, engineering"
									className="rounded-[6px]"
									data-bot-settings-chatrooms=""
								/>
								<p className="text-[12px] text-subtle">
									Comma-separated room names. Mention <code className="code-chip">@{bot.slug}</code> in these rooms to wake this bot.
								</p>
							</div>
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
							<Button type="button" variant="destructive" disabled={deleting} onClick={() => void handleConfirmDelete()} data-confirm-delete-bot="">
								{deleting ? "Deleting…" : "Delete permanently"}
							</Button>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</div>
		</div>
	);
}
