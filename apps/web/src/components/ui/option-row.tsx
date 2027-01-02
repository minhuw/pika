/**
 * A question's option row built on Base UI `RadioGroupItem` (`kind="single"`) and `Checkbox`
 * (`kind="multi"`): 16 px selection glyph, label, optional detail, `Recommended` badge and a
 * trailing slot (for example a keycap or an action). A tap selects; it never sends.
 */
import type { KeyboardEvent, ReactNode } from "react";
import { Icon, uiIcon } from "../icons";
import { Checkbox, CheckboxIndicator, type CheckboxProps } from "./checkbox";
import { RadioGroupIndicator, RadioGroupItem, type RadioGroupItemProps } from "./radio-group";
import { cn } from "./utils";

export type OptionRowKind = "single" | "multi";

const OPTION_ROW_BASE =
	"group/opt flex w-full items-start gap-2.5 rounded-sm border border-line bg-page px-3 py-2 text-left transition-colors not-data-disabled:hover:border-line-strong not-data-disabled:hover:bg-sidebar/55 data-checked:border-ink/45 data-checked:bg-soft data-disabled:border-line data-checked:data-disabled:border-line data-checked:not-data-disabled:hover:border-ink/45 data-checked:not-data-disabled:hover:bg-soft";

const GLYPH_BASE =
	"mt-0.5 inline-flex size-4 shrink-0 items-center justify-center border border-line-strong bg-page transition-colors group-data-checked/opt:border-accent group-data-checked/opt:bg-accent group-data-disabled/opt:border-faint group-data-disabled/opt:bg-soft group-data-checked/opt:group-data-disabled/opt:border-faint group-data-checked/opt:group-data-disabled/opt:bg-faint";

function handleEnterKey(event: KeyboardEvent<HTMLElement> & { preventBaseUIHandler: () => void }, disabled: boolean | undefined) {
	if (event.key !== "Enter") return;
	event.preventBaseUIHandler();
	if (!disabled && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
		event.preventDefault();
		event.currentTarget.click();
	}
}

interface OptionRowShared {
	label: string;
	detail?: string;
	recommended?: boolean;
	badge?: string;
	end?: ReactNode;
	disabled?: boolean;
	className?: string;
}

export type OptionRowProps =
	| (OptionRowShared &
			Omit<RadioGroupItemProps<string>, "children" | "className" | "value" | "disabled" | "bare"> & {
				kind: "single";
				value: string;
			})
	| (OptionRowShared &
			Omit<CheckboxProps, "children" | "className" | "checked" | "onCheckedChange" | "disabled"> & {
				kind: "multi";
				checked: boolean;
				onSelect: () => void;
			});

function OptionRowBody({
	label,
	detail,
	recommended,
	badge,
	end,
}: Pick<OptionRowShared, "label" | "detail" | "recommended" | "badge" | "end">) {
	return (
		<>
			<span className="min-w-0 flex-1">
				<span className="flex flex-wrap items-center gap-1.5">
					<span className="text-ui font-medium text-ink group-data-disabled/opt:text-faint">{label}</span>
					{recommended && (
						<span className="rounded-xs bg-green-soft px-1.5 py-px font-sans text-meta font-medium text-green group-data-disabled/opt:bg-soft group-data-disabled/opt:text-faint">
							Recommended
						</span>
					)}
					{badge && (
						<span className="rounded-xs bg-code px-1.5 py-px font-mono text-meta text-muted group-data-disabled/opt:text-faint">
							{badge}
						</span>
					)}
				</span>
				{detail && <span className="mt-0.5 block text-meta text-muted group-data-disabled/opt:text-faint">{detail}</span>}
			</span>
			{end && <span className="ml-auto mt-px shrink-0">{end}</span>}
		</>
	);
}

export function OptionRow(props: OptionRowProps) {
	if (props.kind === "single") {
		const { kind: _kind, value, label, detail, recommended, badge, end, disabled, className, onKeyDown, ...rest } = props;
		return (
			<RadioGroupItem
				bare
				value={value}
				disabled={disabled}
				data-slot="option-row"
				className={cn(OPTION_ROW_BASE, className)}
				onKeyDown={(event) => {
					onKeyDown?.(event);
					if (!event.defaultPrevented) handleEnterKey(event, disabled);
				}}
				{...rest}
			>
				<span aria-hidden="true" className={cn(GLYPH_BASE, "rounded-full")}>
					<RadioGroupIndicator className="size-1.5 rounded-full bg-on-accent" />
				</span>
				<OptionRowBody label={label} detail={detail} recommended={recommended} badge={badge} end={end} />
			</RadioGroupItem>
		);
	}

	const { kind: _kind, checked, onSelect, label, detail, recommended, badge, end, disabled, className, onKeyDown, ...rest } = props;
	return (
		<Checkbox
			checked={checked}
			disabled={disabled}
			onCheckedChange={() => onSelect()}
			data-slot="option-row"
			className={cn(OPTION_ROW_BASE, className)}
			onKeyDown={(event) => {
				onKeyDown?.(event);
				if (!event.defaultPrevented) handleEnterKey(event, disabled);
			}}
			{...rest}
		>
			<span aria-hidden="true" className={cn(GLYPH_BASE, "rounded-xs text-on-accent")}>
				<CheckboxIndicator>
					<Icon name="check" {...uiIcon(14)} />
				</CheckboxIndicator>
			</span>
			<OptionRowBody label={label} detail={detail} recommended={recommended} badge={badge} end={end} />
		</Checkbox>
	);
}
