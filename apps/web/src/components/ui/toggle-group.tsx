/**
 * Canonical Pika toggle group primitive built on Base UI (`@base-ui/react/toggle-group`, MIT, see SHADCN-LICENSE).
 * Styled as a recessed segmented track with crisp active-segment separation in both Warm Paper light mode and dark mode.
 */
import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./utils";

const toggleGroupVariants = cva("shrink-0 items-stretch gap-0.5 rounded-sm p-0.5", {
	variants: {
		variant: {
			default: "border border-line bg-soft dark:bg-sidebar",
			quiet: "border-0 bg-soft",
		},
		size: {
			xs: "h-6",
			sm: "h-7",
			md: "h-7",
		},
		fullWidth: {
			false: "inline-flex",
			true: "flex w-full",
		},
	},
	defaultVariants: { variant: "default", size: "md", fullWidth: false },
});

const toggleGroupItemVariants = cva(
	"inline-flex items-center justify-center rounded-xs border border-transparent font-medium whitespace-nowrap text-muted transition-colors duration-(--dur-fast) hover:bg-transparent hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-blue-glyph disabled:cursor-default disabled:text-faint disabled:[&_*]:text-faint data-disabled:cursor-default data-disabled:text-faint data-disabled:[&_*]:text-faint data-pressed:border-line data-pressed:bg-raised data-pressed:text-ink data-pressed:shadow-xs data-pressed:hover:bg-raised dark:data-pressed:border-white/10 dark:data-pressed:bg-[#2f2f2c] dark:data-pressed:text-ink-strong dark:data-pressed:shadow-none dark:data-pressed:hover:bg-[#2f2f2c] data-pressed:disabled:text-faint data-pressed:data-disabled:text-faint",
	{
		variants: {
			size: {
				xs: "px-2 text-meta",
				sm: "px-2.5 text-ui",
				md: "px-3 text-ui",
			},
			fullWidth: {
				false: "",
				true: "min-w-0 flex-1",
			},
		},
		defaultVariants: { size: "md", fullWidth: false },
	},
);

function ToggleGroup<Value extends string>({
	className,
	variant,
	size,
	fullWidth,
	...props
}: ToggleGroupPrimitive.Props<Value> & VariantProps<typeof toggleGroupVariants>) {
	return (
		<ToggleGroupPrimitive
			data-slot="toggle-group"
			className={cn(toggleGroupVariants({ variant, size, fullWidth }), className)}
			{...props}
		/>
	);
}

function ToggleGroupItem({ className, size, fullWidth, ...props }: TogglePrimitive.Props & VariantProps<typeof toggleGroupItemVariants>) {
	return (
		<TogglePrimitive data-slot="toggle-group-item" className={cn(toggleGroupItemVariants({ size, fullWidth }), className)} {...props} />
	);
}

export { ToggleGroup, ToggleGroupItem, toggleGroupItemVariants, toggleGroupVariants };
