/**
 * shadcn/ui's checkbox (Base UI flavour, `registry/bases/base/ui/checkbox.tsx`; MIT, see SHADCN-LICENSE), styled
 * with Pika's unified tokens: a 14 px box in the strong hairline, filled with the accent when checked.
 */
import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox";
import { cn } from "./utils";

const CHECKBOX_INTERACTIVE =
	"cursor-pointer outline-none transition-colors duration-(--dur-fast) focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph data-disabled:cursor-default";

const CHECKBOX_BOX_BASE =
	"peer relative flex size-3.5 shrink-0 items-center justify-center rounded-xs border border-line-strong bg-raised text-on-accent data-checked:border-accent data-checked:bg-accent data-disabled:border-faint data-disabled:bg-soft data-checked:data-disabled:border-faint data-checked:data-disabled:bg-faint";

function CheckboxIndicator({ className, ...props }: CheckboxPrimitive.Indicator.Props) {
	return (
		<CheckboxPrimitive.Indicator
			data-slot="checkbox-indicator"
			className={typeof className === "function" ? (state) => cn("flex", className(state)) : cn("flex", className)}
			{...props}
		/>
	);
}

function Checkbox({ className, children, ...props }: CheckboxPrimitive.Root.Props) {
	const base = children === undefined ? cn(CHECKBOX_INTERACTIVE, CHECKBOX_BOX_BASE) : CHECKBOX_INTERACTIVE;
	return (
		<CheckboxPrimitive.Root
			{...props}
			data-slot="checkbox"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
		>
			{children === undefined ? (
				<CheckboxIndicator>
					<svg
						width="10"
						height="10"
						viewBox="0 0 16 16"
						fill="none"
						stroke="currentColor"
						strokeWidth="2.2"
						strokeLinecap="round"
						strokeLinejoin="round"
						aria-hidden="true"
					>
						<path d="M3.5 8.4 6.6 11.4 12.5 4.6" />
					</svg>
				</CheckboxIndicator>
			) : (
				children
			)}
		</CheckboxPrimitive.Root>
	);
}

export { Checkbox, CheckboxIndicator };
export type CheckboxProps = CheckboxPrimitive.Root.Props;
export type CheckboxIndicatorProps = CheckboxPrimitive.Indicator.Props;
