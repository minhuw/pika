/**
 * shadcn/ui's badge (`registry/bases/base/ui/badge.tsx`; MIT, see SHADCN-LICENSE), styled with Pika's unified
 * semantic soft-surface tones (>=4.5:1 ink contrast).
 */
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "./utils";

const badgeVariants = cva(
	"inline-flex max-w-full items-center gap-1 truncate rounded-[4px] px-1.5 text-[11px] leading-[18px] font-medium whitespace-nowrap tnum",
	{
		variants: {
			variant: {
				neutral: "bg-soft text-muted",
				accent: "bg-accent-soft text-accent",
				red: "bg-red-soft text-red",
				green: "bg-green-soft text-green",
				yellow: "bg-yellow-soft text-yellow",
				blue: "bg-blue-soft text-blue",
			},
		},
		defaultVariants: { variant: "neutral" },
	},
);

function Badge({ className, variant, ...props }: ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
	return <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
