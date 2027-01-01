/**
 * Semantic structural button primitive built on Base UI (`@base-ui/react/button`, MIT, see SHADCN-LICENSE).
 *
 * `Pressable` is for interactive elements that carry their own layout instead of a button chrome: sidebar / list /
 * tree rows, draggable workspace tabs, and inline document marks. It defaults to `type="button"`, forwards the
 * ref, passes drag and keyboard handlers through, and carries the one crisp focus ring
 * (`focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40`) so structural rows never lose
 * their keyboard focus cue. Variants only adjust structure; callers keep owning row padding and surface state.
 *
 * The base defaults describe a horizontal structural button (`inline-flex items-center gap-1.5`, `shrink-0` so rows
 * never squish inside flex stacks). `items-center` is cross-axis, so a row whose children stack vertically must use
 * `variant="stack"` (which switches to `flex-col items-stretch`) instead of adding `flex-col` to a horizontal row.
 * A horizontal flex item that must shrink or truncate adds `shrink`.
 */
import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./utils";

const pressableVariants = cva(
	"inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-left transition-colors duration-(--dur-fast) outline-none select-none focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none disabled:cursor-default disabled:text-faint disabled:[&_*]:text-faint data-disabled:cursor-default data-disabled:text-faint data-disabled:[&_*]:text-faint motion-reduce:transition-none",
	{
		variants: {
			variant: {
				unstyled: "",
				row: "w-full min-w-0 justify-start",
				stack: "flex w-full min-w-0 flex-col items-stretch",
				chip: "rounded-sm px-1.5 font-medium",
			},
		},
		defaultVariants: { variant: "unstyled" },
	},
);

type PressableProps = ButtonPrimitive.Props & VariantProps<typeof pressableVariants>;

function Pressable({ className, variant, type = "button", ...props }: PressableProps) {
	return <ButtonPrimitive data-slot="pressable" type={type} className={cn(pressableVariants({ variant }), className)} {...props} />;
}

export { Pressable, type PressableProps, pressableVariants };
