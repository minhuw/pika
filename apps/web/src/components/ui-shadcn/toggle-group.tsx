/**
 * shadcn/ui's toggle group (Base UI flavour, `registry/bases/base/ui/toggle-group.tsx`; MIT, see SHADCN-LICENSE),
 * styled as Pika's recessed segmented control (`bg-soft` track with an elevated `bg-raised` pressed segment).
 */
import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./utils";

const toggleGroupVariants = cva("shrink-0 items-stretch gap-0.5 rounded-[6px] border border-line bg-sidebar p-0.5", {
	variants: {
		size: {
			sm: "h-7",
			md: "h-8",
		},
		fullWidth: {
			false: "inline-flex",
			true: "flex w-full",
		},
	},
	defaultVariants: { size: "md", fullWidth: false },
});

const toggleGroupItemVariants = cva(
	"inline-flex items-center justify-center rounded-[4px] font-medium whitespace-nowrap text-muted transition-colors duration-[120ms] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent data-pressed:bg-raised data-pressed:text-ink data-pressed:shadow-[0_1px_2px_rgb(28_27_25/0.06)]",
	{
		variants: {
			size: {
				sm: "px-2.5 text-[12px]",
				md: "px-3 text-[13px]",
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
	size,
	fullWidth,
	...props
}: ToggleGroupPrimitive.Props<Value> & VariantProps<typeof toggleGroupVariants>) {
	return <ToggleGroupPrimitive data-slot="toggle-group" className={cn(toggleGroupVariants({ size, fullWidth }), className)} {...props} />;
}

function ToggleGroupItem({
	className,
	size,
	fullWidth,
	...props
}: TogglePrimitive.Props & VariantProps<typeof toggleGroupItemVariants>) {
	return <TogglePrimitive data-slot="toggle-group-item" className={cn(toggleGroupItemVariants({ size, fullWidth }), className)} {...props} />;
}

export { ToggleGroup, ToggleGroupItem, toggleGroupItemVariants, toggleGroupVariants };
