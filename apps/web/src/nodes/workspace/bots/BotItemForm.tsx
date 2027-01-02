/**
 * Form inside `BotItemDrawer` for creating or editing a Bot item. In create mode, `requestId` is minted once on
 * mount so a second Save after a lost reply replays the same key and creates only one item. In edit mode, only
 * fields the owner actually changed relative to when the form opened are sent in PATCH.
 */
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { Button } from "../../../components/ui/button";
import { Field, FormError } from "../../../components/ui/form-field";
import { Input } from "../../../components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui/select";
import { Textarea } from "../../../components/ui/textarea";
import { useToast } from "../../../components/ui/toast";
import {
	ApiError,
	apiErrorCode,
	type BotItemDetail,
	type BotItemStatus,
	type CreateBotItemRequest,
	type UpdateBotItemRequest,
} from "../../../lib/api";
import { generateCloudRequestId } from "../../../lib/cloud";
import { BOT_ITEM_STATUS_LABELS, BOT_ITEM_STATUSES, parseBotItemLink } from "./botItems";
import { errorText } from "./types";

function parseLinksLines(raw: string): string[] {
	return raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index]);
}

type FormFieldKey = "title" | "body" | "note" | "links";

type FieldErrors = Partial<Record<FormFieldKey, string>>;

function findRejectedLinkLine(rawMessage: string, linksText: string): { line: number; tooLong: boolean } | undefined {
	const lines = linksText.split(/\r?\n/);
	const quoted = /unknown link "([^"]+)"/i.exec(rawMessage)?.[1];
	if (quoted) {
		const idx = lines.findIndex((line) => line.trim() === quoted);
		if (idx >= 0) return { line: idx + 1, tooLong: lines[idx]!.trim().length > 512 };
	}
	for (let i = 0; i < lines.length; i += 1) {
		const trimmed = lines[i]!.trim();
		if (!trimmed) continue;
		if (trimmed.length > 512) return { line: i + 1, tooLong: true };
		if (parseBotItemLink(trimmed).kind === "unknown") return { line: i + 1, tooLong: false };
	}
	return undefined;
}

/** Maps a server refusal to plain-language field or form feedback without leaking raw error codes. */
export function classifyBotItemFormError(
	failure: unknown,
	linksText: string,
): { field?: FormFieldKey; message: string } {
	const code = apiErrorCode(failure);
	const status = failure instanceof ApiError ? failure.status : undefined;
	const raw = errorText(failure).trim();

	if (code === "item_not_found" || status === 404) {
		return { message: "This item is gone." };
	}
	if (code === "too_many_items" || /too_many_items|too many.*items/i.test(raw)) {
		return { message: "Too many open items. Close one before adding another." };
	}
	if (/\btitle\b/i.test(raw)) {
		return {
			field: "title",
			message: /200|at most|long/i.test(raw) ? "Title is too long (at most 200 characters)." : "Enter a title.",
		};
	}
	if (/\bbody\b/i.test(raw)) {
		return { field: "body", message: "Details too long (at most 8,192 bytes)." };
	}
	if (/\bnote\b/i.test(raw)) {
		return { field: "note", message: "Note is too long (at most 1,000 characters)." };
	}
	if (/\blink/i.test(raw)) {
		if (/at most \d+ links/i.test(raw)) {
			return { field: "links", message: "At most 8 links." };
		}
		const bad = findRejectedLinkLine(raw, linksText);
		if (bad) {
			return {
				field: "links",
				message: bad.tooLong
					? `Line ${bad.line} is too long (at most 512 characters).`
					: `Line ${bad.line} is not accepted. Use an https address, an Agent or a document.`,
			};
		}
		return { field: "links", message: "Link is not accepted. Use an https address, an Agent or a document." };
	}
	return { message: raw ? `Not saved: ${raw}` : "Not saved" };
}

export interface BotItemFormGuard {
	dirty: boolean;
	saving: boolean;
}

export type BotItemFormProps =
	| {
			mode: "create";
			initial?: undefined;
			onSubmit: (input: CreateBotItemRequest) => Promise<void>;
			onCancel: () => void;
			onGuardChange?: (guard: BotItemFormGuard) => void;
	  }
	| {
			mode: "edit";
			initial: BotItemDetail;
			onSubmit: (input: UpdateBotItemRequest) => Promise<void>;
			onCancel: () => void;
			onGuardChange?: (guard: BotItemFormGuard) => void;
	  };

export function BotItemForm(props: BotItemFormProps) {
	const { mode, initial, onCancel, onGuardChange } = props;
	const toast = useToast();
	const titleId = useId();
	const statusId = useId();
	const bodyId = useId();
	const noteId = useId();
	const linksId = useId();

	// Freeze the starting values captured when the form opens so edit only sends what the owner changed.
	const [baseline] = useState(() => ({
		title: initial?.title ?? "",
		body: initial?.body ?? "",
		status: initial?.status ?? ("planned" as BotItemStatus),
		links: initial ? [...initial.links] : [],
		linksText: initial ? initial.links.join("\n") : "",
	}));

	const [requestId] = useState(() => generateCloudRequestId());
	const [title, setTitle] = useState(baseline.title);
	const [status, setStatus] = useState<BotItemStatus>(baseline.status);
	const [body, setBody] = useState(baseline.body);
	const [note, setNote] = useState("");
	const [linksText, setLinksText] = useState(baseline.linksText);
	const [saving, setSaving] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

	const mountedRef = useRef(true);
	const onGuardChangeRef = useRef(onGuardChange);
	onGuardChangeRef.current = onGuardChange;
	const toastRef = useRef(toast);
	toastRef.current = toast;

	const dirty =
		mode === "create"
			? title.trim().length > 0 ||
				body.trim().length > 0 ||
				note.trim().length > 0 ||
				linksText.trim().length > 0 ||
				status !== "planned"
			: title !== baseline.title ||
				body !== baseline.body ||
				status !== baseline.status ||
				note.trim().length > 0 ||
				linksText !== baseline.linksText;

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			onGuardChangeRef.current?.({ dirty: false, saving: false });
		};
	}, []);

	useEffect(() => {
		onGuardChangeRef.current?.({ dirty, saving });
	}, [dirty, saving]);

	const trimmedTitle = title.trim();

	const clearFieldError = (field: FormFieldKey) => {
		setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev));
	};

	const submit = async () => {
		if (saving || !trimmedTitle) return;
		const links = parseLinksLines(linksText);
		const trimmedNote = note.trim();

		if (mode === "edit") {
			const patch: UpdateBotItemRequest = {};
			if (trimmedTitle !== baseline.title) patch.title = trimmedTitle;
			if (body !== baseline.body) patch.body = body;
			if (status !== baseline.status) patch.status = status;
			if (trimmedNote) patch.note = trimmedNote;
			if (!sameStringList(links, baseline.links)) patch.links = links;
			if (Object.keys(patch).length === 0) {
				onCancel();
				return;
			}
			setSaving(true);
			onGuardChangeRef.current?.({ dirty, saving: true });
			setFormError(null);
			setFieldErrors({});
			try {
				await props.onSubmit(patch);
			} catch (failure) {
				const classified = classifyBotItemFormError(failure, linksText);
				if (mountedRef.current) {
					if (classified.field) setFieldErrors({ [classified.field]: classified.message });
					else setFormError(classified.message);
				} else {
					toastRef.current.show(classified.message);
				}
			} finally {
				if (mountedRef.current) {
					setSaving(false);
					onGuardChangeRef.current?.({ dirty, saving: false });
				}
			}
			return;
		}

		setSaving(true);
		onGuardChangeRef.current?.({ dirty, saving: true });
		setFormError(null);
		setFieldErrors({});
		try {
			await props.onSubmit({
				requestId,
				title: trimmedTitle,
				status,
				...(body ? { body } : {}),
				...(trimmedNote ? { note: trimmedNote } : {}),
				...(links.length > 0 ? { links } : {}),
			});
		} catch (failure) {
			const classified = classifyBotItemFormError(failure, linksText);
			if (mountedRef.current) {
				if (classified.field) setFieldErrors({ [classified.field]: classified.message });
				else setFormError(classified.message);
			} else {
				toastRef.current.show(classified.message);
			}
		} finally {
			if (mountedRef.current) {
				setSaving(false);
				onGuardChangeRef.current?.({ dirty, saving: false });
			}
		}
	};

	const handleSubmit = (event: FormEvent) => {
		event.preventDefault();
		void submit();
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
		if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return;
		event.preventDefault();
		void submit();
	};

	return (
		<form onSubmit={handleSubmit} onKeyDown={handleKeyDown} className="space-y-4" data-bot-item-form={mode}>
			<Field label="Title" htmlFor={titleId} required {...(fieldErrors.title ? { error: fieldErrors.title } : {})}>
				<Input
					id={titleId}
					value={title}
					aria-invalid={Boolean(fieldErrors.title)}
					onChange={(event) => {
						setTitle(event.target.value);
						clearFieldError("title");
					}}
					disabled={saving}
					autoFocus
					data-bot-item-form-title=""
				/>
			</Field>

			<Field label="Status" htmlFor={statusId}>
				<Select
					value={status}
					onValueChange={(value) => {
						if (value) setStatus(value as BotItemStatus);
					}}
					disabled={saving}
				>
					<SelectTrigger id={statusId} aria-label="Status" data-bot-item-form-status="">
						<SelectValue>{BOT_ITEM_STATUS_LABELS[status]}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{BOT_ITEM_STATUSES.map((entry) => (
							<SelectItem key={entry} value={entry} data-bot-item-form-status-option={entry}>
								{BOT_ITEM_STATUS_LABELS[entry]}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</Field>

			<Field label="Details" htmlFor={bodyId} {...(fieldErrors.body ? { error: fieldErrors.body } : {})}>
				<Textarea
					id={bodyId}
					rows={5}
					value={body}
					aria-invalid={Boolean(fieldErrors.body)}
					onChange={(event) => {
						setBody(event.target.value);
						clearFieldError("body");
					}}
					disabled={saving}
					data-bot-item-form-body=""
				/>
			</Field>

			<Field label="Note" htmlFor={noteId} {...(fieldErrors.note ? { error: fieldErrors.note } : {})}>
				<Textarea
					id={noteId}
					rows={2}
					value={note}
					aria-invalid={Boolean(fieldErrors.note)}
					onChange={(event) => {
						setNote(event.target.value);
						clearFieldError("note");
					}}
					disabled={saving}
					data-bot-item-form-note=""
				/>
			</Field>

			<Field label="Links" htmlFor={linksId} {...(fieldErrors.links ? { error: fieldErrors.links } : {})}>
				<Textarea
					id={linksId}
					mono
					rows={3}
					value={linksText}
					aria-invalid={Boolean(fieldErrors.links)}
					onChange={(event) => {
						setLinksText(event.target.value);
						clearFieldError("links");
					}}
					disabled={saving}
					data-bot-item-form-links=""
				/>
			</Field>

			{formError && <FormError data-bot-item-form-error="">{formError}</FormError>}

			<div className="flex items-center justify-end gap-2 pt-1">
				<Button type="button" variant="secondary" size="sm" disabled={saving} onClick={onCancel} data-bot-item-form-cancel="">
					Cancel
				</Button>
				<Button type="submit" variant="primary" size="sm" disabled={saving || !trimmedTitle} data-bot-item-form-save="">
					Save
				</Button>
			</div>
		</form>
	);
}
