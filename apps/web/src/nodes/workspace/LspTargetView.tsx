/**
 * Read-only header banner for `LspTargetTab` (`kind: "lsp-target"`, `RFC-011` §4.3.2 #2, `docs/specs/DESIGN_SYSTEM.md`).
 * Displays read-only stdlib / external dependency provenance, 1-based line slice badge, and truncation notice.
 */
import { Lock } from "lucide-react";
import { uiIcon } from "../../components/icons";
import { homePath } from "../client";
import { sanitize } from "../contract";
import type { LspTargetTab } from "../editor";

export interface LspTargetHeaderProps {
	tab: LspTargetTab;
	home: string;
}

export function LspTargetHeader({ tab, home }: LspTargetHeaderProps) {
	const displayPath = homePath(sanitize(tab.path), home);
	return (
		<div
			data-lsp-target-header=""
			className="flex min-h-7 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-soft px-3 py-1 text-meta text-muted"
		>
			<span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-xs bg-hover px-1.5 text-meta font-medium text-ink">
				<Lock {...uiIcon(14)} className="shrink-0 text-subtle" />
				<span>Read-only</span>
			</span>
			<span className="min-w-0 flex-1 truncate font-mono text-meta text-ink" title={sanitize(tab.path)}>
				{displayPath}
			</span>
			{tab.status === "ready" && (
				<span className="tnum shrink-0 font-mono text-meta text-subtle" data-lsp-target-range="">
					L{tab.startLine}–{tab.endLine}
					{tab.totalLines !== undefined ? ` / ${tab.totalLines}` : ""}
				</span>
			)}
			{(tab.truncated || tab.lineTruncated) && (
				<span className="shrink-0 text-meta text-yellow" data-lsp-target-truncated="">
					{tab.lineTruncated ? "Long lines trimmed" : "Slice truncated"}
				</span>
			)}
		</div>
	);
}
