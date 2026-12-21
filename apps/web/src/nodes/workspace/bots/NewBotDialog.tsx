import { useForm, useSelector } from "@tanstack/react-form";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import * as v from "valibot";
import { cx } from "../../../components/ui";
import { Button } from "../../../components/ui-shadcn/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../../../components/ui-shadcn/dialog";
import { FormField, firstFieldError, firstFormError } from "../../../components/ui-shadcn/form-field";
import { Input } from "../../../components/ui-shadcn/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui-shadcn/select";
import type { CreateBotRequest } from "../../../lib/api";
import type { NodeView } from "../../client";
import type { BotPermissionMode } from "../../contract";
import { BOT_PERMISSION_OPTIONS, deriveBotSlug, errorText } from "./types";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const BOT_PERMISSION_SELECT_ITEMS: readonly { value: BotPermissionMode; label: string }[] = BOT_PERMISSION_OPTIONS.map((opt) => ({
	value: opt.mode,
	label: opt.label,
}));

interface NewBotFormValues {
	name: string;
	slug: string;
	purpose: string;
	hostNodeId: string;
	permissionMode: BotPermissionMode;
}

const newBotSchema = v.object({
	name: v.pipe(v.string(), v.trim(), v.nonEmpty("Enter a name for this bot.")),
	slug: v.pipe(v.string(), v.trim(), v.regex(SLUG_RE, "Slug must start with a lowercase letter or digit and use only a-z, 0-9, -, or _.")),
	purpose: v.string(),
	hostNodeId: v.string(),
	permissionMode: v.picklist(["read-only", "propose-only", "full-access"]),
});

export interface NewBotDialogProps {
	open: boolean;
	nodes: readonly NodeView[];
	onOpenChange: (open: boolean) => void;
	onCreate: (input: CreateBotRequest) => Promise<void>;
}

export function NewBotDialog({ open, nodes, onOpenChange, onCreate }: NewBotDialogProps) {
	const nameId = useId();
	const slugId = useId();
	const purposeId = useId();
	const hostId = useId();
	const modeId = useId();

	const sortedNodes = useMemo(
		() => [...nodes].sort((a, b) => Number(b.info.online) - Number(a.info.online) || a.info.name.localeCompare(b.info.name)),
		[nodes],
	);
	const hostItems = useMemo(
		() => [
			{ value: "", label: "Unassigned" },
			...sortedNodes.map((node) => ({
				value: node.info.id,
				label: `${node.info.name}${node.info.online ? " (online)" : " (offline)"}`,
			})),
		],
		[sortedNodes],
	);
	const defaultHostId = sortedNodes.find((n) => n.info.online)?.info.id ?? sortedNodes[0]?.info.id ?? "";

	const slugTouchedRef = useRef(false);
	const [submitError, setSubmitError] = useState<string | null>(null);

	const defaultValues = useMemo<NewBotFormValues>(
		() => ({
			name: "",
			slug: "",
			purpose: "",
			hostNodeId: defaultHostId,
			permissionMode: "propose-only",
		}),
		[defaultHostId],
	);

	const form = useForm({
		defaultValues,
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
			const cleanName = value.name.trim();
			const cleanSlug = value.slug.trim();
			const cleanPurpose = value.purpose.trim();
			const soulMd = cleanPurpose ? `# ${cleanName}\n\n${cleanPurpose}\n` : `# ${cleanName}\n`;
			try {
				await onCreate({
					name: cleanName,
					slug: cleanSlug,
					...(cleanPurpose ? { description: cleanPurpose.slice(0, 240) } : {}),
					hostNodeId: value.hostNodeId || null,
					soulMd,
					permissionMode: value.permissionMode,
					enabled: true,
				});
				onOpenChange(false);
			} catch (failure) {
				setSubmitError(errorText(failure));
			}
		},
	});

	const wasOpenRef = useRef(false);
	useEffect(() => {
		const openedNow = open && !wasOpenRef.current;
		wasOpenRef.current = open;
		if (!openedNow) return;
		slugTouchedRef.current = false;
		setSubmitError(null);
		form.reset(defaultValues);
	}, [defaultValues, form, open]);

	const permissionMode = useSelector(form.store, (s) => s.values.permissionMode);
	const submitting = useSelector(form.store, (s) => s.isSubmitting);
	const hasName = useSelector(form.store, (s) => s.values.name.trim().length > 0);
	const validationError = useSelector(form.store, (s) => firstFormError(s.errors, s.fieldMeta));

	const selectedModeMeta = BOT_PERMISSION_OPTIONS.find((item) => item.mode === permissionMode) ?? BOT_PERMISSION_OPTIONS[0]!;
	const error = submitError ?? validationError;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-[460px] rounded-[14px]" data-new-bot-dialog="">
				<DialogTitle>New bot</DialogTitle>
				<DialogDescription>Create a named autonomous assistant backed by server state and assigned to one host machine.</DialogDescription>

				<form
					noValidate
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
					className="mt-4 space-y-3"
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
										className="rounded-[6px] font-sans text-[13px]"
										data-new-bot-name=""
									/>
								</FormField>
							)}
						</form.Field>
						<form.Field name="slug">
							{(field) => (
								<FormField label="Slug" htmlFor={slugId} labelClassName="font-medium">
									<Input
										id={slugId}
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) => {
											slugTouchedRef.current = true;
											field.handleChange(event.target.value.toLowerCase());
										}}
										placeholder="release-shepherd"
										aria-invalid={Boolean(firstFieldError(field.state.meta.errors)) || undefined}
										className="rounded-[6px]"
										data-new-bot-slug=""
									/>
								</FormField>
							)}
						</form.Field>
					</div>

					<form.Field name="purpose">
						{(field) => (
							<FormField
								label={
									<>
										Purpose <span className="font-normal text-subtle">(SOUL.md starter)</span>
									</>
								}
								htmlFor={purposeId}
								labelClassName="font-medium"
							>
								<textarea
									id={purposeId}
									rows={3}
									value={field.state.value}
									onBlur={field.handleBlur}
									onChange={(event) => field.handleChange(event.target.value)}
									placeholder="Watch CI failures, summarize regressions, and propose bounded fixes on feature branches."
									className="w-full resize-y rounded-[6px] border border-line-strong bg-raised px-2.5 py-2 text-[13px] leading-[1.5] text-ink outline-none placeholder:text-subtle focus:border-accent"
									data-new-bot-purpose=""
								/>
							</FormField>
						)}
					</form.Field>

					<div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
						<form.Field name="hostNodeId">
							{(field) => (
								<FormField label="Host machine" htmlFor={hostId} labelClassName="font-medium">
									<Select items={hostItems} value={field.state.value} onValueChange={(next) => field.handleChange(next ?? "")}>
										<SelectTrigger id={hostId} size="sm" className="text-[13px]" data-new-bot-host="">
											<SelectValue className="data-placeholder:text-ink" />
										</SelectTrigger>
										<SelectContent>
											{hostItems.map((opt) => (
												<SelectItem key={opt.value || "__unassigned__"} value={opt.value}>
													{opt.label}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</FormField>
							)}
						</form.Field>

						<form.Field name="permissionMode">
							{(field) => (
								<FormField label="Default permission" htmlFor={modeId} labelClassName="font-medium">
									<Select
										items={BOT_PERMISSION_SELECT_ITEMS}
										value={field.state.value}
										onValueChange={(next) => {
											if (next) field.handleChange(next);
										}}
									>
										<SelectTrigger id={modeId} size="sm" className="text-[13px]" data-new-bot-permission="">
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
								</FormField>
							)}
						</form.Field>
					</div>

					<p className="text-[12px] leading-[1.45] text-subtle">{selectedModeMeta.description}</p>

					{error && (
						<p role="alert" className={cx("text-[12px] text-red")} data-new-bot-error="">
							{error}
						</p>
					)}

					<DialogFooter>
						<Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
							Cancel
						</Button>
						<Button type="submit" disabled={submitting || !hasName} data-new-bot-submit="">
							{submitting ? "Creating…" : "Create bot"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
