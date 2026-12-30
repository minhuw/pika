/**
 * Canonical single-selection segmented control built on Base UI `ToggleGroup`.
 * Supports both declarative `options` tuples/objects and composable `SegmentedControlItem` children
 * (replacing both the retired `ui.tsx` `Segmented` and `documents/Switch.tsx`).
 */
import type { ComponentProps, ReactNode } from "react";
import { ToggleGroup, ToggleGroupItem } from "./toggle-group";
import { cn } from "./utils";

export type SegmentedOption<T extends string> =
	| readonly [T, ReactNode]
	| {
			value: T;
			label: ReactNode;
			disabled?: boolean;
			title?: string;
	  };

export interface SegmentedControlProps<T extends string>
	extends Omit<ComponentProps<"div">, "defaultValue" | "onChange" | "dir"> {
	/** Accessible label (`aria-label`) describing the control group. */
	label: string;
	value: T;
	onChange: (value: T) => void;
	/** Declarative option tuples (`[value, label]`) or option objects. Omit when passing `SegmentedControlItem` children. */
	options?: readonly SegmentedOption<T>[];
	size?: "xs" | "sm" | "md";
	variant?: "default" | "quiet";
	fullWidth?: boolean;
	children?: ReactNode;
}

export function SegmentedControl<T extends string>({
	label,
	value,
	onChange,
	options,
	size = "md",
	variant = "default",
	fullWidth = false,
	children,
	className,
	...props
}: SegmentedControlProps<T>) {
	return (
		<ToggleGroup<T>
			aria-label={label}
			value={[value]}
			size={size}
			variant={variant}
			fullWidth={fullWidth}
			className={className}
			onValueChange={(next) => {
				const chosen = next[0];
				if (chosen !== undefined && chosen !== value) onChange(chosen);
			}}
			{...props}
		>
			{options
				? options.map((entry) => {
						if (Array.isArray(entry)) {
							const [key, text] = entry as readonly [T, ReactNode];
							return (
								<ToggleGroupItem key={key} value={key} size={size} fullWidth={fullWidth}>
									{text}
								</ToggleGroupItem>
							);
						}
						const opt = entry as { value: T; label: ReactNode; disabled?: boolean; title?: string };
						return (
							<ToggleGroupItem
								key={opt.value}
								value={opt.value}
								size={size}
								fullWidth={fullWidth}
								disabled={opt.disabled}
								title={opt.title}
							>
								{opt.label}
							</ToggleGroupItem>
						);
					})
				: children}
		</ToggleGroup>
	);
}

export interface SegmentedControlItemProps
	extends Omit<ComponentProps<typeof ToggleGroupItem>, "fullWidth"> {
	/** Compact square padding for icon-only segments (requires `aria-label`). */
	icon?: boolean;
}

export function SegmentedControlItem({
	icon = false,
	size = "sm",
	className,
	...props
}: SegmentedControlItemProps) {
	return <ToggleGroupItem size={size} className={cn(icon && "w-6.5 px-0", className)} {...props} />;
}
