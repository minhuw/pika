import { AlertTriangle, Check, FileCheck2 } from "lucide-react";
import { type ChangeEvent, useId, useState } from "react";
import { UI_ICON_STROKE } from "../components/icons";
import { ConfirmDialog } from "../components/ui";
import { Checkbox } from "../components/ui-shadcn/checkbox";
import {
	type CloudConversationSummary,
	type CloudLocalBackupVerificationResult,
	type CloudVerifiedExportReceipt,
	verifyLocalCloudBackupFile,
} from "../lib/cloud";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

function displayCloudTitle(conv: Pick<CloudConversationSummary, "name" | "id">): string {
	const name = conv.name?.trim();
	return name ? name : "Untitled conversation";
}

export interface CloudDeleteConfirmDialogProps {
	conversation: CloudConversationSummary;
	drainMode: boolean;
	verifiedReceipt?: CloudVerifiedExportReceipt | undefined;
	hasVerifiedExport: boolean;
	onVerifyLocalFile?: (conv: CloudConversationSummary, file: File) => Promise<CloudLocalBackupVerificationResult>;
	onConfirm: (options: { backupSavedConfirmed: boolean }) => void;
	onCancel: () => void;
}

/**
 * Shared confirmation dialog for permanently deleting a Cloud Conversation from either the left
 * sidebar row menu or the conversation canvas. For sealed / drain-mode decommissioning deletes,
 * separates "export checksum verified" from explicit confirmation that the NDJSON backup was
 * saved to disk (checkbox + optional local file SHA-256 re-check against `sealedSha256`).
 */
export function CloudDeleteConfirmDialog({
	conversation,
	drainMode,
	verifiedReceipt,
	hasVerifiedExport,
	onVerifyLocalFile,
	onConfirm,
	onCancel,
}: CloudDeleteConfirmDialogProps) {
	const checkboxId = useId();
	const fileInputId = useId();
	const isSealed = conversation.lifecycleState === "sealed";
	const isSealPending = Boolean(conversation.sealPending) && !isSealed;
	const requiresVerifiedExport = isSealed || isSealPending || drainMode;
	const expectedSha = verifiedReceipt?.sealedSha256 ?? conversation.sealedSha256 ?? null;
	const expectedEntryId = verifiedReceipt?.sealedEntryId ?? conversation.sealedEntryId ?? null;

	const [backupSavedChecked, setBackupSavedChecked] = useState(false);
	const [localFileCheck, setLocalFileCheck] = useState<{
		status: "idle" | "checking" | "verified" | "mismatch";
		message?: string;
	}>({ status: "idle" });

	const handleLocalFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (!file) return;
		setLocalFileCheck({ status: "checking", message: `Hashing ${file.name}…` });
		try {
			const result = onVerifyLocalFile ? await onVerifyLocalFile(conversation, file) : await verifyLocalCloudBackupFile(file, conversation);
			if (result.verified) {
				setLocalFileCheck({
					status: "verified",
					message: `Verified ${file.name} · sha256 ${result.computedSha256.slice(0, 12)}… matches sealed manifest.`,
				});
				setBackupSavedChecked(true);
			} else {
				setLocalFileCheck({
					status: "mismatch",
					message: result.reason,
				});
				setBackupSavedChecked(false);
			}
		} catch (cause) {
			setLocalFileCheck({
				status: "mismatch",
				message: cause instanceof Error ? cause.message : String(cause),
			});
			setBackupSavedChecked(false);
		}
	};

	const confirmDisabled =
		requiresVerifiedExport &&
		(!isSealed ||
			!hasVerifiedExport ||
			!backupSavedChecked ||
			localFileCheck.status === "checking" ||
			localFileCheck.status === "mismatch");

	return (
		<ConfirmDialog
			label="delete-cloud-conversation"
			title={`Delete “${displayCloudTitle(conversation)}”?`}
			confirmLabel="Delete conversation"
			confirmDisabled={confirmDisabled}
			onConfirm={() => {
				if (confirmDisabled) return;
				onConfirm({ backupSavedConfirmed: requiresVerifiedExport ? backupSavedChecked : false });
			}}
			onCancel={onCancel}
		>
			<div className="space-y-3 text-[13px] text-muted">
				<p>This permanently deletes this Cloud Conversation, withdraws its Archive mirror stream, and queues durable storage cleanup.</p>

				{requiresVerifiedExport && (!isSealed || !hasVerifiedExport) && (
					<p className="rounded-[6px] border border-yellow/30 bg-yellow-soft px-3 py-2 text-[12px] text-yellow">
						{isSealPending
							? "Sealing confirmation is in progress. Wait for sealing to complete, then export and verify NDJSON before deleting."
							: isSealed
								? "Export and verify this sealed conversation's NDJSON checksum before deleting."
								: "Seal, export, and verify this conversation's NDJSON checksum before deleting in drain mode."}
					</p>
				)}

				{requiresVerifiedExport && isSealed && hasVerifiedExport && (
					<div className="space-y-2.5" data-cloud-sealed-delete-checks="">
						<div className="rounded-[6px] border border-line bg-soft px-3 py-2 text-[12px] text-muted">
							Export checksum verified
							{expectedEntryId !== null ? ` (entry #${expectedEntryId}` : ""}
							{expectedSha
								? `${expectedEntryId !== null ? " · " : " ("}sha256 ${expectedSha.slice(0, 12)}…)`
								: expectedEntryId !== null
									? ")"
									: ""}
							. Browser download initiation does not guarantee the file finished saving to disk.
						</div>

						<label
							htmlFor={checkboxId}
							className="flex cursor-pointer items-start gap-2 rounded-[6px] border border-line bg-raised px-3 py-2 text-[12px] text-ink"
						>
							<Checkbox
								id={checkboxId}
								checked={backupSavedChecked}
								disabled={localFileCheck.status === "checking" || localFileCheck.status === "mismatch"}
								onCheckedChange={(checked) => setBackupSavedChecked(Boolean(checked))}
								data-cloud-confirm-backup-saved=""
								className="mt-0.5"
							/>
							<span>I confirm I have saved the exported NDJSON backup file locally.</span>
						</label>

						<div className="space-y-1.5 rounded-[6px] border border-line bg-soft/60 px-3 py-2 text-[12px]">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="inline-flex items-center gap-1.5 font-medium text-ink">
									<FileCheck2 size={13} {...ICON} className="text-muted" />
									<span>Re-verify saved file (optional)</span>
								</span>
								<div className="flex items-center gap-2">
									{localFileCheck.status === "mismatch" && (
										<button
											type="button"
											onClick={() => setLocalFileCheck({ status: "idle" })}
											className="rounded-[4px] px-1.5 py-0.5 text-[11px] text-muted hover:bg-hover hover:text-ink"
											data-cloud-clear-backup-file=""
										>
											Clear
										</button>
									)}
									<label
										htmlFor={fileInputId}
										className="inline-flex h-[24px] cursor-pointer items-center rounded-[4px] border border-line bg-raised px-2 text-[11px] font-medium text-ink transition-colors hover:bg-hover"
									>
										Choose .ndjson…
									</label>
									<input
										id={fileInputId}
										type="file"
										accept=".ndjson,application/x-ndjson,text/plain"
										onChange={(event) => void handleLocalFileChange(event)}
										className="sr-only"
										data-cloud-verify-backup-file=""
									/>
								</div>
							</div>
							<p className="text-[11px] text-subtle">
								Select your saved backup file to re-compute its SHA-256 checksum locally against the sealed manifest.
							</p>
							{localFileCheck.status === "checking" && (
								<p className="text-[11px] text-muted" role="status" data-cloud-backup-file-status="checking">
									{localFileCheck.message}
								</p>
							)}
							{localFileCheck.status === "verified" && (
								<p
									className="flex items-center gap-1.5 text-[11px] font-medium text-green"
									role="status"
									data-cloud-backup-file-status="verified"
								>
									<Check size={12} {...ICON} className="shrink-0" />
									<span>{localFileCheck.message}</span>
								</p>
							)}
							{localFileCheck.status === "mismatch" && (
								<p
									className="flex items-start gap-1.5 text-[11px] font-medium text-red"
									role="alert"
									data-cloud-backup-file-status="mismatch"
								>
									<AlertTriangle size={12} {...ICON} className="mt-0.5 shrink-0" />
									<span>{localFileCheck.message}</span>
								</p>
							)}
						</div>
					</div>
				)}
			</div>
		</ConfirmDialog>
	);
}
