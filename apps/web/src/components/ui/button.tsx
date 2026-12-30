/**
 * Canonical Pika button and icon-button primitives built on Base UI (`@base-ui/react/button`, MIT, see SHADCN-LICENSE).
 *
 * Variants:
 * - `default` / `primary`: high-emphasis solid CTA (at most one per pane/card); drops to a quiet soft fill when disabled.
 * - `secondary`: borderless soft fill (`bg-soft hover:bg-soft-hover text-ink`), default for in-pane secondary actions.
 * - `outline`: hairline-bordered surface button when a button sits on a soft-tinted ground.
 * - `ghost`: quiet toolbar and icon actions.
 * - `destructive`: danger actions; drops to a quiet soft fill when disabled.
 *
 * Sizes follow the closed 24 / 28 px control scale (`DESIGN_SYSTEM.md`):
 * `xs` (24 px), `sm` / `default` / `md` (28 px), plus square `icon-xs` (24 px) and `icon-sm` / `icon` (28 px).
 */
import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";
import { cn } from "./utils";

const SOLID_PRIMARY =
	"bg-accent text-on-accent not-disabled:hover:opacity-90 disabled:bg-soft disabled:text-faint disabled:opacity-100 data-disabled:bg-soft data-disabled:text-faint data-disabled:opacity-100";

const buttonVariants = cva(
	"inline-flex shrink-0 items-center justify-center gap-1.5 rounded-sm font-medium whitespace-nowrap transition-colors duration-(--dur-fast) outline-none select-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:cursor-default disabled:opacity-50 data-disabled:cursor-default data-disabled:opacity-50",
	{
		variants: {
			variant: {
				default: SOLID_PRIMARY,
				primary: SOLID_PRIMARY,
				secondary:
					"bg-soft text-ink not-disabled:hover:bg-soft-hover disabled:text-faint disabled:opacity-70 data-disabled:text-faint data-disabled:opacity-70",
				outline: "border border-line-strong bg-raised text-ink not-disabled:hover:bg-soft",
				ghost: "text-muted not-disabled:hover:bg-hover not-disabled:hover:text-ink",
				destructive:
					"bg-red-glyph text-on-red not-disabled:hover:opacity-90 disabled:bg-soft disabled:text-faint disabled:opacity-100 data-disabled:bg-soft data-disabled:text-faint data-disabled:opacity-100",
			},
			size: {
				xs: "h-6 px-2 text-meta",
				sm: "h-7 px-2.5 text-ui",
				default: "h-7 px-3 text-ui",
				md: "h-7 px-3 text-ui",
				"icon-xs": "size-6 p-0 text-meta",
				"icon-sm": "size-7 p-0 text-ui",
				icon: "size-7 p-0 text-ui",
			},
		},
		defaultVariants: { variant: "default", size: "default" },
	},
);

type ButtonProps = ButtonPrimitive.Props & VariantProps<typeof buttonVariants>;

function Button({ className, variant, size, ...props }: ButtonProps) {
	return <ButtonPrimitive data-slot="button" className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}

interface IconButtonProps extends Omit<ButtonProps, "size" | "aria-label"> {
	/** Required accessible label for screen readers (tooltips are never a substitute for an accessible name). */
	label: string;
	size?: "icon-xs" | "icon-sm" | "icon";
	/** Pass `true` to show `label` in a Base UI Tooltip, or custom content (e.g. label + shortcut). */
	tooltip?: ReactNode | boolean;
	tooltipSide?: "top" | "bottom" | "left" | "right";
}

function IconButton({
	label,
	variant = "ghost",
	size = "icon-sm",
	tooltip,
	tooltipSide = "bottom",
	title,
	...props
}: IconButtonProps) {
	const button = (
		<Button
			variant={variant}
			size={size}
			aria-label={label}
			title={tooltip ? undefined : title}
			{...props}
		/>
	);
	if (!tooltip) return button;
	return (
		<Tooltip>
			<TooltipTrigger render={button} />
			<TooltipContent side={tooltipSide}>{tooltip === true ? label : tooltip}</TooltipContent>
		</Tooltip>
	);
}

export { Button, buttonVariants, IconButton, type ButtonProps, type IconButtonProps };
