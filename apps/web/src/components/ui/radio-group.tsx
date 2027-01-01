/**
 * Canonical radio group primitive built on Base UI (`@base-ui/react/radio-group` + `@base-ui/react/radio`,
 * MIT, see SHADCN-LICENSE). Base UI supplies the native radiogroup semantics: arrow-key navigation between
 * options with roving focus, Space to select the focused option, and a hidden native input per option for
 * forms. The visible control is a 14 px ring in the strong hairline with an ink dot when checked.
 */
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import { cn } from "./utils";

const RADIO_ITEM_BASE =
	"relative flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-full border border-line-strong bg-raised text-ink outline-none transition-colors duration-(--dur-fast) focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph data-checked:border-ink data-disabled:cursor-default data-disabled:border-faint data-disabled:bg-soft data-disabled:text-faint";

function RadioGroup<Value = string>({ className, ...props }: RadioGroupPrimitive.Props<Value>) {
	return (
		<RadioGroupPrimitive
			data-slot="radio-group"
			className={typeof className === "function" ? (state) => cn(className(state)) : cn("flex flex-col gap-1.5", className)}
			{...props}
		/>
	);
}

function RadioGroupItem<Value = string>({ className, children, ...props }: RadioPrimitive.Root.Props<Value>) {
	return (
		<RadioPrimitive.Root
			data-slot="radio-group-item"
			className={typeof className === "function" ? (state) => cn(RADIO_ITEM_BASE, className(state)) : cn(RADIO_ITEM_BASE, className)}
			{...props}
		>
			<RadioPrimitive.Indicator data-slot="radio-group-indicator" className="flex size-1.5 rounded-full bg-current" />
			{children}
		</RadioPrimitive.Root>
	);
}

export { RadioGroup, RadioGroupItem };
export type RadioGroupProps<Value = string> = RadioGroupPrimitive.Props<Value>;
export type RadioGroupItemProps<Value = string> = RadioPrimitive.Root.Props<Value>;
