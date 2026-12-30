/**
 * Canonical Pika tooltip primitive built on Base UI (`@base-ui/react/tooltip`, MIT, see SHADCN-LICENSE).
 * `TooltipContent` also accepts Base UI's `anchor` so one tooltip can follow whichever control the pointer rests on.
 */
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

function Tooltip(props: TooltipPrimitive.Root.Props) {
	return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

function TooltipTrigger(props: TooltipPrimitive.Trigger.Props) {
	return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

const TOOLTIP_POPUP =
	"pointer-events-none flex w-fit max-w-[320px] origin-(--transform-origin) items-center gap-2 rounded-sm bg-tip px-2 py-1 text-ui text-tip-ink shadow-float [overflow-wrap:anywhere] transition-[opacity,scale,translate] duration-(--dur-micro) ease-(--ease-out-expo) data-starting-style:opacity-0 data-starting-style:scale-[var(--scale-pop)] data-[side=top]:data-starting-style:translate-y-1 data-[side=bottom]:data-starting-style:-translate-y-1 data-[side=right]:data-starting-style:-translate-x-1 data-[side=inline-end]:data-starting-style:-translate-x-1 data-[side=left]:data-starting-style:translate-x-1 data-[side=inline-start]:data-starting-style:translate-x-1 data-ending-style:opacity-0 data-ending-style:scale-[0.985] data-ending-style:duration-(--dur-exit) data-ending-style:ease-(--ease-exit) data-instant:duration-0 motion-reduce:transition-none";

function TooltipContent({
	anchor,
	side = "bottom",
	sideOffset = 6,
	align = "center",
	alignOffset = 0,
	collisionPadding = 4,
	className,
	children,
	...props
}: TooltipPrimitive.Popup.Props &
	Pick<TooltipPrimitive.Positioner.Props, "anchor" | "align" | "alignOffset" | "side" | "sideOffset" | "collisionPadding">) {
	const container = usePortalContainer();
	return (
		<TooltipPrimitive.Portal container={container}>
			<TooltipPrimitive.Positioner
				className="pointer-events-none isolate z-[60]"
				positionMethod="fixed"
				anchor={anchor}
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				collisionPadding={collisionPadding}
			>
				<TooltipPrimitive.Popup data-slot="tooltip-content" className={cn(TOOLTIP_POPUP, className)} {...props}>
					{children}
				</TooltipPrimitive.Popup>
			</TooltipPrimitive.Positioner>
		</TooltipPrimitive.Portal>
	);
}

export { Tooltip, TooltipContent, TooltipTrigger };
