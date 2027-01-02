/**
 * Canonical radio group primitive built on Base UI (`@base-ui/react/radio-group` + `@base-ui/react/radio`,
 * MIT, see SHADCN-LICENSE). Base UI supplies the native radiogroup semantics: arrow-key navigation between
 * options with roving focus, Space to select the focused option, and a hidden native input per option for
 * forms. The visible control is a 14 px ring in the strong hairline with an ink dot when checked.
 */
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import { cn } from "./utils";

const RADIO_INTERACTIVE =
	"cursor-pointer outline-none transition-colors duration-(--dur-fast) focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph data-disabled:cursor-default";

const RADIO_ITEM_BASE =
	"relative flex size-3.5 shrink-0 items-center justify-center rounded-full border border-line-strong bg-raised text-ink data-checked:border-ink data-disabled:border-faint data-disabled:bg-soft data-disabled:text-faint";

function RadioGroup<Value = string>({ className, ...props }: RadioGroupPrimitive.Props<Value>) {
	return (
		<RadioGroupPrimitive
			data-slot="radio-group"
			className={typeof className === "function" ? (state) => cn(className(state)) : cn("flex flex-col gap-1.5", className)}
			{...props}
		/>
	);
}

function RadioGroupIndicator({ className, ...props }: RadioPrimitive.Indicator.Props) {
	return (
		<RadioPrimitive.Indicator
			data-slot="radio-group-indicator"
			className={
				typeof className === "function"
					? (state) => cn("flex size-1.5 rounded-full bg-current", className(state))
					: cn("flex size-1.5 rounded-full bg-current", className)
			}
			{...props}
		/>
	);
}

type RadioGroupItemProps<Value = string> = RadioPrimitive.Root.Props<Value> & {
	/** Omit the default 14 px circle chrome and dot indicator when wrapping a custom surface. */
	bare?: boolean;
};

function RadioGroupItem<Value = string>({ bare = false, className, children, ...props }: RadioGroupItemProps<Value>) {
	const base = bare ? RADIO_INTERACTIVE : cn(RADIO_INTERACTIVE, RADIO_ITEM_BASE);
	return (
		<RadioPrimitive.Root
			data-slot="radio-group-item"
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		>
			{!bare && <RadioGroupIndicator />}
			{children}
		</RadioPrimitive.Root>
	);
}

export { RadioGroup, RadioGroupIndicator, RadioGroupItem };
export type RadioGroupProps<Value = string> = RadioGroupPrimitive.Props<Value>;
export type { RadioGroupItemProps };
export type RadioGroupIndicatorProps = RadioPrimitive.Indicator.Props;
