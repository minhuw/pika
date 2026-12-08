import { useEffect, useId, useMemo, useState } from "react";
import { cx } from "../../../components/ui";
import { Button } from "../../../components/ui-shadcn/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../../../components/ui-shadcn/dialog";
import { Input } from "../../../components/ui-shadcn/input";
import type { CreateBotRequest } from "../../../lib/api";
import type { NodeView } from "../../client";
import type { BotPermissionMode } from "../../contract";
import { BOT_PERMISSION_OPTIONS, deriveBotSlug, errorText } from "./types";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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
	const defaultHostId = sortedNodes.find((n) => n.info.online)?.info.id ?? sortedNodes[0]?.info.id ?? "";

	const [name, setName] = useState("");
	const [slug, setSlug] = useState("");
	const [slugTouched, setSlugTouched] = useState(false);
	const [purpose, setPurpose] = useState("");
	const [hostNodeId, setHostNodeId] = useState(defaultHostId);
	const [permissionMode, setPermissionMode] = useState<BotPermissionMode>("propose-only");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) return;
		setName("");
		setSlug("");
		setSlugTouched(false);
		setPurpose("");
		setHostNodeId(defaultHostId);
		setPermissionMode("propose-only");
		setError(null);
	}, [defaultHostId, open]);

	const effectiveSlug = slugTouched ? slug.trim() : deriveBotSlug(name);
	const selectedModeMeta = BOT_PERMISSION_OPTIONS.find((item) => item.mode === permissionMode) ?? BOT_PERMISSION_OPTIONS[0]!;

	const handleSubmit = async (event: React.FormEvent) => {
		event.preventDefault();
		const cleanName = name.trim();
		if (!cleanName) {
			setError("Enter a name for this bot.");
			return;
		}
		if (!SLUG_RE.test(effectiveSlug)) {
			setError("Slug must start with a lowercase letter or digit and use only a-z, 0-9, -, or _.");
			return;
		}
		setSubmitting(true);
		setError(null);
		try {
			const cleanPurpose = purpose.trim();
			const soulMd = cleanPurpose ? `# ${cleanName}\n\n${cleanPurpose}\n` : `# ${cleanName}\n`;
			await onCreate({
				name: cleanName,
				slug: effectiveSlug,
				...(cleanPurpose ? { description: cleanPurpose.slice(0, 240) } : {}),
				hostNodeId: hostNodeId || null,
				soulMd,
				permissionMode,
				enabled: true,
			});
			onOpenChange(false);
		} catch (failure) {
			setError(errorText(failure));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-[460px] rounded-[14px]" data-new-bot-dialog="">
				<DialogTitle>New bot</DialogTitle>
				<DialogDescription>Create a named autonomous assistant backed by server state and assigned to one host machine.</DialogDescription>

				<form onSubmit={(event) => void handleSubmit(event)} className="mt-4 space-y-3">
					<div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
						<div className="space-y-1">
							<label htmlFor={nameId} className="block text-[12px] font-medium text-muted">
								Name
							</label>
							<Input
								id={nameId}
								value={name}
								onChange={(event) => {
									const next = event.target.value;
									setName(next);
									if (!slugTouched) setSlug(deriveBotSlug(next));
									if (error) setError(null);
								}}
								placeholder="Release Shepherd"
								autoFocus
								className="rounded-[6px] font-sans text-[13px]"
								data-new-bot-name=""
							/>
						</div>
						<div className="space-y-1">
							<label htmlFor={slugId} className="block text-[12px] font-medium text-muted">
								Slug
							</label>
							<Input
								id={slugId}
								value={effectiveSlug}
								onChange={(event) => {
									setSlugTouched(true);
									setSlug(event.target.value.toLowerCase());
									if (error) setError(null);
								}}
								placeholder="release-shepherd"
								className="rounded-[6px]"
								data-new-bot-slug=""
							/>
						</div>
					</div>

					<div className="space-y-1">
						<label htmlFor={purposeId} className="block text-[12px] font-medium text-muted">
							Purpose <span className="font-normal text-subtle">(SOUL.md starter)</span>
						</label>
						<textarea
							id={purposeId}
							rows={3}
							value={purpose}
							onChange={(event) => setPurpose(event.target.value)}
							placeholder="Watch CI failures, summarize regressions, and propose bounded fixes on feature branches."
							className="w-full resize-y rounded-[6px] border border-line-strong bg-raised px-2.5 py-2 text-[13px] leading-[1.5] text-ink outline-none placeholder:text-subtle focus:border-accent"
							data-new-bot-purpose=""
						/>
					</div>

					<div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
						<div className="space-y-1">
							<label htmlFor={hostId} className="block text-[12px] font-medium text-muted">
								Host machine
							</label>
							<select
								id={hostId}
								value={hostNodeId}
								onChange={(event) => setHostNodeId(event.target.value)}
								className="h-7 w-full rounded-[6px] border border-line-strong bg-raised px-2 text-[13px] text-ink outline-none focus:border-accent"
								data-new-bot-host=""
							>
								<option value="">Unassigned</option>
								{sortedNodes.map((node) => (
									<option key={node.info.id} value={node.info.id}>
										{node.info.name}
										{node.info.online ? " (online)" : " (offline)"}
									</option>
								))}
							</select>
						</div>

						<div className="space-y-1">
							<label htmlFor={modeId} className="block text-[12px] font-medium text-muted">
								Default permission
							</label>
							<select
								id={modeId}
								value={permissionMode}
								onChange={(event) => setPermissionMode(event.target.value as BotPermissionMode)}
								className="h-7 w-full rounded-[6px] border border-line-strong bg-raised px-2 text-[13px] text-ink outline-none focus:border-accent"
								data-new-bot-permission=""
							>
								{BOT_PERMISSION_OPTIONS.map((opt) => (
									<option key={opt.mode} value={opt.mode}>
										{opt.label}
									</option>
								))}
							</select>
						</div>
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
						<Button type="submit" disabled={submitting || !name.trim()} data-new-bot-submit="">
							{submitting ? "Creating…" : "Create bot"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
