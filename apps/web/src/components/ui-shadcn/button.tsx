/**
 * shadcn/ui's button (Base UI flavour, `registry/bases/base/ui/button.tsx`; MIT, see SHADCN-LICENSE), styled with
 * Pika's unified semantic tokens: `default` in the accent, `outline` framed in the strong hairline, `ghost` quiet,
 * and `destructive` in the error tone.
 */
import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./utils";

const buttonVariants = cva(
	"inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[4px] font-medium whitespace-nowrap transition-colors duration-150 outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:cursor-default disabled:opacity-50 data-disabled:opacity-50",
	{
		variants: {
			variant: {
				default: "bg-accent text-on-accent not-disabled:hover:bg-[color-mix(in_srgb,var(--color-accent)_88%,var(--color-ink))]",
				outline: "border border-line-strong bg-raised text-ink not-disabled:hover:bg-[color-mix(in_srgb,var(--color-ink)_5%,var(--color-raised))]",
				ghost: "text-muted not-disabled:hover:bg-hover not-disabled:hover:text-ink",
				destructive: "bg-red-glyph text-on-red not-disabled:hover:bg-[color-mix(in_srgb,var(--color-red-glyph)_88%,var(--color-ink))]",
			},
			size: {
				default: "h-7 px-2.5 text-[13px]",
				md: "h-8 px-3 text-[13px]",
				sm: "h-6 px-2 text-[12px]",
			},
		},
		defaultVariants: { variant: "default", size: "default" },
	},
);

function Button({ className, variant, size, ...props }: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
	return <ButtonPrimitive data-slot="button" className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}

export { Button, buttonVariants };
