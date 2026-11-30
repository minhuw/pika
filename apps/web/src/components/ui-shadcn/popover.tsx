/**
 * shadcn/ui's popover (Base UI flavour, `registry/bases/base/ui/popover.tsx`; MIT, see SHADCN-LICENSE), styled to
 * pika's floating surfaces: portaled into `PortalContainer`, collision-flipped against viewport edges, with a 6 px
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

function PopoverClose(props: PopoverPrimitive.Close.Props) {
	return <PopoverPrimitive.Close data-slot="popover-close" {...props} />;
}

const POPOVER_POPUP =
	"z-50 max-h-(--available-height) overflow-y-auto rounded-[6px] border border-line-strong bg-raised text-[13px] text-ink shadow-float outline-none";

function PopoverContent({
	anchor,
	align = "start",
	alignOffset = 0,
	side = "bottom",
	sideOffset = 4,
	collisionPadding = 8,
	className,
	...props
}: PopoverPrimitive.Popup.Props &
	Pick<PopoverPrimitive.Positioner.Props, "anchor" | "align" | "alignOffset" | "side" | "sideOffset" | "collisionPadding">) {
	const container = usePortalContainer();
	return (
		<PopoverPrimitive.Portal container={container}>
			<PopoverPrimitive.Positioner
				className="isolate z-50 outline-none"
				positionMethod="fixed"
				anchor={anchor}
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				collisionPadding={collisionPadding}
			>
				<PopoverPrimitive.Popup data-slot="popover-content" className={cn(POPOVER_POPUP, className)} {...props} />
			</PopoverPrimitive.Positioner>
		</PopoverPrimitive.Portal>
	);
}

export { Popover, PopoverClose, PopoverContent, PopoverTrigger };
