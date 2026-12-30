import { useForm, useSelector } from "@tanstack/react-form";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import * as v from "valibot";
import { PlainTextarea } from "../../../components/PlainField";
import { cx } from "../../../components/ui";
import { Button } from "../../../components/ui-shadcn/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../../../components/ui-shadcn/dialog";
import { FormField, firstFieldError, firstFormError } from "../../../components/ui-shadcn/form-field";
import { Input } from "../../../components/ui-shadcn/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui-shadcn/select";
import type { CreateBotRequest } from "../../../lib/api";
import { CLOUD_BOTS_UNAVAILABLE_MESSAGE, formatBotsError } from "../../../lib/relay";
import { BOT_SOUL_MD_MAX_BYTES, type BotPreset, type LogicalProject } from "../../../lib/types";
import type { NodeView } from "../../client";
import { utf8Length } from "../../contract";
import {
	BOT_PRESET_OPTIONS,
	deriveBotSlug,
	errorText,
	formatSoulByteMeter,
	validateBotSlug,
	validateSoulMd,
} from "./types";

const BOT_PRESET_SELECT_ITEMS: readonly { value: BotPreset; label: string }[] = BOT_PRESET_OPTIONS.map((opt) => ({
	value: opt.preset,
	label: opt.label,
}));

interface NewBotFormValues {
	name: string;
	slug: string;
	description: string;
	preset: BotPreset;
	soulMd: string;
}

const newBotSchema = v.object({
	name: v.pipe(v.string(), v.trim(), v.nonEmpty("Enter a name for this bot.")),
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
	soulMd: v.pipe(
		v.string(),
		v.rawCheck(({ dataset, addIssue }) => {
			if (!dataset.typed) return;
			const err = validateSoulMd(dataset.value);
			if (err) addIssue({ message: err });
		}),
	),
});

export interface NewBotDialogProps {
	open: boolean;
	/** Optional for backward compatibility; Cloud Bots require zero connected nodes. */
	nodes?: readonly NodeView[];
	/** Optional logical Projects for initial M:N Bot <-> Project access grants. */
	projects?: readonly LogicalProject[];
	/** True when the connected server does not support Cloud Bots (e.g. standalone `pika-server`). */
	cloudUnavailable?: boolean;
	/** Optional human-readable explanation when Cloud Bots are unavailable. */
	cloudUnavailableMessage?: string;
	onOpenChange: (open: boolean) => void;
	onCreate: (input: CreateBotRequest) => Promise<void>;
}

const DEFAULT_VALUES: NewBotFormValues = {
	name: "",
	slug: "",
	description: "",
	preset: "proposer",
	soulMd: "",
};

export function NewBotDialog({
	open,
	projects,
	cloudUnavailable = false,
	cloudUnavailableMessage,
	onOpenChange,
	onCreate,
}: NewBotDialogProps) {
	const nameId = useId();
	const slugId = useId();
	const descriptionId = useId();
	const presetId = useId();
	const soulId = useId();
	const unavailableReasonId = useId();
	const unavailableMessage = cloudUnavailableMessage?.trim() || CLOUD_BOTS_UNAVAILABLE_MESSAGE;

	const slugTouchedRef = useRef(false);
	const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
	const [submitError, setSubmitError] = useState<string | null>(null);

	const form = useForm({
		defaultValues: DEFAULT_VALUES,
		validators: { onSubmit: newBotSchema },
		listeners: {
			onChange: () => {
				setSubmitError(null);
			},
		},
		onSubmitInvalid: () => {
			setSubmitError(null);
		},
		onSubmit: async ({ value }) => {
			setSubmitError(null);
			if (cloudUnavailable) {
				setSubmitError(unavailableMessage);
				return;
			}
			const cleanName = value.name.trim();
			const cleanSlug = value.slug.trim();
			const slugErr = validateBotSlug(cleanSlug);
			if (slugErr) {
				setSubmitError(slugErr);
				return;
			}
			const soulErr = validateSoulMd(value.soulMd);
			if (soulErr) {
				setSubmitError(soulErr);
				return;
			}
			const cleanDescription = value.description.trim();
			try {
				await onCreate({
					name: cleanName,
					slug: cleanSlug,
					...(cleanDescription ? { description: cleanDescription } : {}),
					soulMd: value.soulMd,
					preset: value.preset,
					...(selectedProjectIds.length > 0 ? { projectIds: selectedProjectIds } : {}),
					enabled: true,
				});
				onOpenChange(false);
			} catch (failure) {
				setSubmitError(formatBotsError(failure, errorText));
			}
		},
	});

	const wasOpenRef = useRef(false);
	useEffect(() => {
		const openedNow = open && !wasOpenRef.current;
		wasOpenRef.current = open;
		if (!openedNow) return;
		slugTouchedRef.current = false;
		setSelectedProjectIds([]);
		setSubmitError(null);
		form.reset(DEFAULT_VALUES);
	}, [form, open]);

	const preset = useSelector(form.store, (s) => s.values.preset);
	const slugValue = useSelector(form.store, (s) => s.values.slug);
	const soulValue = useSelector(form.store, (s) => s.values.soulMd);
	const submitting = useSelector(form.store, (s) => s.isSubmitting);
	const hasName = useSelector(form.store, (s) => s.values.name.trim().length > 0);
	const validationError = useSelector(form.store, (s) => firstFormError(s.errors, s.fieldMeta));

	const soulBytes = useMemo(() => utf8Length(soulValue), [soulValue]);
	const soulOverLimit = soulBytes > BOT_SOUL_MD_MAX_BYTES;
	const liveSlugError = slugValue.trim() ? validateBotSlug(slugValue) : null;
	const selectedPresetMeta = BOT_PRESET_OPTIONS.find((item) => item.preset === preset) ?? BOT_PRESET_OPTIONS[0]!;
	const error = submitError ?? validationError;

	const toggleProject = (projectId: string) => {
		setSelectedProjectIds((prev) =>
			prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId],
		);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-[500px] overflow-x-hidden rounded-md" data-new-bot-dialog="">
				<DialogTitle>New bot</DialogTitle>
				<DialogDescription>
					Create a Cloud Bot with a bounded <code className="code-chip">SOUL.md</code> persona, an IAM preset, and optional project access.
				</DialogDescription>

				{cloudUnavailable && (
					<p
						id={unavailableReasonId}
						className="mt-3 rounded-sm bg-yellow-soft px-3 py-2 text-meta text-yellow"
						data-new-bot-unavailable=""
					>
						{unavailableMessage}
					</p>
				)}

				<form
					noValidate
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
					className="mt-4 min-w-0 space-y-3"
				>
					<div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
						<form.Field name="name">
							{(field) => (
								<FormField label="Name" htmlFor={nameId} labelClassName="font-medium">
									<Input
										id={nameId}
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) => {
											const next = event.target.value;
											field.handleChange(next);
											if (!slugTouchedRef.current) {
												form.setFieldValue("slug", deriveBotSlug(next));
											}
										}}
										placeholder="Release Shepherd"
										autoFocus
										aria-invalid={Boolean(firstFieldError(field.state.meta.errors)) || undefined}
										className="rounded-sm font-sans text-ui"
										data-new-bot-name=""
									/>
								</FormField>
							)}
						</form.Field>
						<form.Field name="slug">
							{(field) => {
								const fieldErr = firstFieldError(field.state.meta.errors) ?? liveSlugError ?? undefined;
								return (
									<FormField label="Slug" htmlFor={slugId} labelClassName="font-medium" error={fieldErr}>
										<Input
											id={slugId}
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(event) => {
												slugTouchedRef.current = true;
												field.handleChange(event.target.value);
											}}
											placeholder="release-shepherd"
											aria-invalid={Boolean(fieldErr) || undefined}
											className="rounded-sm"
											data-new-bot-slug=""
										/>
									</FormField>
								);
							}}
						</form.Field>
					</div>

					<form.Field name="description">
						{(field) => (
							<FormField label="Description" htmlFor={descriptionId} labelClassName="font-medium">
								<Input
									id={descriptionId}
									value={field.state.value}
									onBlur={field.handleBlur}
									onChange={(event) => field.handleChange(event.target.value)}
									placeholder="Short one-line summary of this bot's role"
									className="rounded-sm font-sans text-ui"
									data-new-bot-description=""
								/>
							</FormField>
						)}
					</form.Field>

					<form.Field name="preset">
						{(field) => (
							<FormField label="IAM preset" htmlFor={presetId} labelClassName="font-medium">
								<Select
									items={BOT_PRESET_SELECT_ITEMS}
									value={field.state.value}
									onValueChange={(next) => {
										if (next) field.handleChange(next);
									}}
								>
									<SelectTrigger id={presetId} size="sm" className="text-ui" data-new-bot-preset="">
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
							</FormField>
						)}
					</form.Field>

					<p className="text-meta text-subtle" data-new-bot-preset-desc="">
						{selectedPresetMeta.description}
					</p>

					<form.Field name="soulMd">
						{(field) => {
							const fieldErr =
								firstFieldError(field.state.meta.errors) ??
								(soulOverLimit ? validateSoulMd(field.state.value) ?? undefined : undefined);
							return (
								<div className="space-y-1">
									<div className="flex items-center justify-between gap-2">
										<label htmlFor={soulId} className="text-ui font-medium text-ink">
											<span className="font-mono">SOUL.md</span>{" "}
											<span className="font-normal text-subtle">(persona &amp; standing instructions)</span>
										</label>
										<span
											className={cx("text-meta tnum", soulOverLimit ? "font-medium text-red" : "text-subtle")}
											data-new-bot-soul-bytes=""
										>
											{formatSoulByteMeter(soulBytes)}
										</span>
									</div>
									<PlainTextarea
										id={soulId}
										rows={4}
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) => field.handleChange(event.target.value)}
										placeholder="# Persona&#10;&#10;Watch CI failures, summarize regressions, and propose bounded fixes."
										aria-invalid={Boolean(fieldErr) || undefined}
										className="w-full resize-y rounded-sm border border-line-strong bg-raised px-2.5 py-2 font-mono text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph aria-invalid:border-red-glyph"
										data-new-bot-soul=""
									/>
									{fieldErr && (
										<p role="alert" className="text-meta text-red" data-new-bot-soul-error="">
											{fieldErr}
										</p>
									)}
								</div>
							);
						}}
					</form.Field>

					{projects && projects.length > 0 && (
						<div className="min-w-0 space-y-1.5" data-new-bot-projects="">
							<div className="text-ui font-medium text-ink">
								Project access <span className="font-normal text-subtle">(optional)</span>
							</div>
							<div className="max-h-36 divide-y divide-line overflow-y-auto overflow-x-hidden rounded-sm border border-line bg-raised">
								{projects.map((project) => {
									const checked = selectedProjectIds.includes(project.id);
									const displayName = project.name?.trim() || project.key;
									const showSecondaryKey = Boolean(project.name?.trim() && project.name.trim() !== project.key);
									return (
										<label
											key={project.id}
											className="flex min-w-0 cursor-pointer items-start gap-2.5 px-2.5 py-2 text-ui text-ink hover:bg-hover"
											data-new-bot-project-row={project.id}
										>
											<input
												type="checkbox"
												checked={checked}
												onChange={() => toggleProject(project.id)}
												className="mt-[3px] size-3.5 shrink-0 accent-accent"
												data-new-bot-project={project.id}
											/>
											<span className="min-w-0 flex-1 overflow-hidden">
												<span className="block truncate font-medium text-ink" title={displayName} data-new-bot-project-name={project.id}>
													{displayName}
												</span>
												{showSecondaryKey && (
													<span className="block truncate font-mono text-meta text-subtle" title={project.key} data-new-bot-project-key={project.id}>
														{project.key}
													</span>
												)}
											</span>
										</label>
									);
								})}
							</div>
						</div>
					)}

					{error && (
						<p role="alert" className="text-talk text-red" data-new-bot-error="">
							{error}
						</p>
					)}

					<DialogFooter>
						<Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={submitting || !hasName || cloudUnavailable}
							title={cloudUnavailable ? unavailableMessage : undefined}
							aria-describedby={cloudUnavailable ? unavailableReasonId : undefined}
							data-new-bot-submit=""
						>
							{submitting ? "Creating…" : "Create bot"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
