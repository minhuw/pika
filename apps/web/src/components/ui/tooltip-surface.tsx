/**
 * Tooltip surface for floating breakdowns positioned by their owner (such as a chart card that follows the pointer).
 * It carries the tooltip role in one canonical place so no raw element outside `components/ui/` has to.
 */
import type { ComponentProps, Ref } from "react";
import { cn } from "./utils";

export interface TooltipSurfaceProps extends ComponentProps<"div"> {
	ref?: Ref<HTMLDivElement>;
}

function TooltipSurface({ className, ...props }: TooltipSurfaceProps) {
	return <div role="tooltip" data-slot="tooltip-surface" className={cn("pointer-events-none", className)} {...props} />;
}

export { TooltipSurface };
