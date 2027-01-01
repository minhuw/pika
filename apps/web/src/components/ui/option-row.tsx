/**
 * A question's option row: radio or checkbox glyph, label, optional detail, `Recommended` badge and
 * a trailing slot (for example a keycap or an action). A tap selects; it never sends.
 */
import type { ReactNode } from "react";
import { Icon, uiIcon } from "../icons";
import { Pressable, type PressableProps } from "./pressable";
import { cn } from "./utils";

export type OptionRowKind = "single" | "multi";

function SelectionGlyph({ kind, checked }: { kind: OptionRowKind; checked: boolean }) {
	if (kind === "single") {
		return (
			<span
				aria-hidden="true"
				className={cn(
					"mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
					checked ? "border-accent bg-accent" : "border-line-strong bg-page",
				)}
			>
				{checked && <span className="size-1.5 rounded-full bg-on-accent" />}
			</span>
		);
	}
	return (
		<span
			aria-hidden="true"
			className={cn(
				"mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-xs border transition-colors",
				checked ? "border-accent bg-accent text-on-accent" : "border-line-strong bg-page text-transparent",
			)}
		>
			<Icon name="check" {...uiIcon(14)} />
		</span>
	);
}

export interface OptionRowProps extends Omit<PressableProps, "children" | "onClick" | "role" | "aria-checked"> {
	kind: OptionRowKind;
	checked: boolean;
	label: string;
	detail?: string;
	recommended?: boolean;
	badge?: string;
	end?: ReactNode;
	disabled?: boolean;
	onSelect: () => void;
}

export function OptionRow({
	kind,
	checked,
	label,
	detail,
	recommended,
	badge,
	end,
	disabled,
	onSelect,
	className,
	...props
}: OptionRowProps) {
	return (
		<Pressable
			role={kind === "single" ? "radio" : "checkbox"}
			aria-checked={checked}
			disabled={disabled}
			onClick={onSelect}
			data-slot="option-row"
			data-selected={checked ? "true" : "false"}
			className={cn(
				"group/opt flex w-full cursor-pointer items-start gap-2.5 rounded-sm border px-3 py-2 text-left transition-colors disabled:cursor-default disabled:opacity-60",
				checked ? "border-ink/45 bg-soft" : "border-line bg-page hover:border-line-strong hover:bg-sidebar/55",
				className,
			)}
			{...props}
		>
			<SelectionGlyph kind={kind} checked={checked} />
			<span className="min-w-0 flex-1">
				<span className="flex flex-wrap items-center gap-1.5">
					<span className="text-ui font-medium text-ink">{label}</span>
					{recommended && (
						<span className="rounded-xs bg-green-soft px-1.5 py-px font-sans text-meta font-medium text-green">Recommended</span>
					)}
					{badge && <span className="rounded-xs bg-code px-1.5 py-px font-mono text-meta text-muted">{badge}</span>}
				</span>
				{detail && <span className="mt-0.5 block text-meta text-muted">{detail}</span>}
			</span>
			{end && <span className="ml-auto mt-px shrink-0">{end}</span>}
		</Pressable>
	);
}

export { SelectionGlyph };
