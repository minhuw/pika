/** Displays attached `<workspace_context>` items as compact chips inside user messages. */
import { Code, FileText, Globe, Paperclip, Terminal } from "lucide-react";
import { uiIcon } from "../../components/icons";
import { cn } from "../../components/ui";
import { sanitize } from "../contract";
import type { ParsedContextChip } from "./surfaceContext";

function ChipIcon({ kind }: { kind: string }) {
	const props = { ...uiIcon(14), className: "shrink-0 text-subtle", "aria-hidden": true as const };
	if (kind === "document-selection") return <FileText {...props} />;
	if (kind === "code-selection") return <Code {...props} />;
	if (kind === "browser-element" || kind === "browser-region") return <Globe {...props} />;
	if (kind === "terminal-selection") return <Terminal {...props} />;
	return <Paperclip {...props} />;
}

export function MessageContextChips({
	chips,
	className,
}: {
	chips: readonly ParsedContextChip[];
	className?: string;
}) {
	if (chips.length === 0) return null;
	return (
		<div className={cn("flex flex-wrap items-center gap-1.5", className)} data-message-context-chips="">
			{chips.map((chip, index) => {
				const label = sanitize(chip.label);
				return (
					<span
						key={`${chip.kind}:${label}:${index}`}
						title={label}
						data-message-context-chip={chip.kind}
						className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-xs border border-line bg-page px-2 text-meta text-ink"
					>
						<ChipIcon kind={chip.kind} />
						<span className="min-w-0 truncate">{label}</span>
					</span>
				);
			})}
		</div>
	);
}
