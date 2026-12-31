/**
 * shadcn/ui's popover (Base UI flavour, `registry/bases/base/ui/popover.tsx`; MIT, see SHADCN-LICENSE), styled to
 * pika's floating surfaces: portaled into `PortalContainer`, collision-flipped against viewport edges, with a 12 px
 * radius, strong hairline, raised ground, and two-layer float shadow.
 */
import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

function Popover(props: PopoverPrimitive.Root.Props) {
	return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger(props: PopoverPrimitive.Trigger.Props) {
	return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

const POPOVER_POPUP =
	"z-50 max-h-(--available-height) origin-(--transform-origin) overflow-y-auto rounded-md border border-menu-line bg-float text-ui text-ink shadow-popover outline-none transition-[opacity,scale,translate] duration-(--dur-enter) ease-(--ease-out-expo) data-starting-style:opacity-0 data-starting-style:scale-[var(--scale-pop)] data-[side=top]:data-starting-style:translate-y-1 data-[side=bottom]:data-starting-style:-translate-y-1 data-[side=right]:data-starting-style:-translate-x-1 data-[side=inline-end]:data-starting-style:-translate-x-1 data-[side=left]:data-starting-style:translate-x-1 data-[side=inline-start]:data-starting-style:translate-x-1 data-ending-style:opacity-0 data-ending-style:scale-[0.985] data-ending-style:duration-(--dur-exit) data-ending-style:ease-(--ease-exit) data-instant:duration-0 motion-reduce:transition-none";

function PopoverContent({
	anchor,
	align = "start",
	alignOffset = 0,
	side = "bottom",
	sideOffset = 4,
	collisionBoundary,
	collisionPadding = 8,
	collisionAvoidance,
	className,
	...props
}: PopoverPrimitive.Popup.Props &
	Pick<
		PopoverPrimitive.Positioner.Props,
		"anchor" | "align" | "alignOffset" | "side" | "sideOffset" | "collisionBoundary" | "collisionPadding" | "collisionAvoidance"
	>) {
	const container = usePortalContainer();
	return (
		<PopoverPrimitive.Portal container={container}>
			<PopoverPrimitive.Positioner
				className="isolate z-50 outline-none has-data-press-through:pointer-events-none"
				positionMethod="fixed"
				anchor={anchor}
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				collisionBoundary={collisionBoundary}
				collisionPadding={collisionPadding}
				collisionAvoidance={collisionAvoidance}
			>
				<PopoverPrimitive.Popup data-slot="popover-content" className={cn(POPOVER_POPUP, className)} {...props} />
			</PopoverPrimitive.Positioner>
		</PopoverPrimitive.Portal>
	);
}

export { Popover, PopoverContent, PopoverTrigger };
