/**
 * Read-only header banner for `LspTargetTab` (`kind: "lsp-target"`, `RFC-011` §4.3.2 #2, `docs/specs/DESIGN_SYSTEM.md`).
 * Displays read-only stdlib / external dependency provenance, 1-based line slice badge, and truncation notice.
 */
import { Lock } from "lucide-react";
import { UI_ICON_STROKE } from "../../components/icons";
import { homePath } from "../client";
import { sanitize } from "../contract";
import type { LspTargetTab } from "../editor";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

export interface LspTargetHeaderProps {
	tab: LspTargetTab;
	home: string;
}

export function LspTargetHeader({ tab, home }: LspTargetHeaderProps) {
	const displayPath = homePath(sanitize(tab.path), home);
	return (
		<div
			data-lsp-target-header=""
			className="flex min-h-[32px] shrink-0 flex-wrap items-center gap-2 border-b border-line bg-soft px-3 py-1 text-[12px] text-muted"
		>
			<span className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-[4px] bg-hover px-1.5 text-[11px] font-medium text-ink">
				<Lock size={11} {...ICON} className="shrink-0 text-subtle" />
				<span>Read-only</span>
			</span>
			<span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink" title={sanitize(tab.path)}>
				{displayPath}
			</span>
			{tab.status === "ready" && (
				<span className="tnum shrink-0 font-mono text-[11px] text-subtle" data-lsp-target-range="">
					L{tab.startLine}–{tab.endLine}
					{tab.totalLines !== undefined ? ` / ${tab.totalLines}` : ""}
				</span>
			)}
			{(tab.truncated || tab.lineTruncated) && (
				<span className="shrink-0 text-[11px] text-yellow" data-lsp-target-truncated="">
					{tab.lineTruncated ? "Long lines trimmed" : "Slice truncated"}
				</span>
			)}
		</div>
	);
}
