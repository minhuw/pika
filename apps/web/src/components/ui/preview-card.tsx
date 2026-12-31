/**
 * shadcn/ui's preview card / hover card (Base UI flavour, `registry/bases/base/ui/hover-card.tsx`; MIT, see
 * SHADCN-LICENSE), styled with Pika's Graphite Flat Compact floating surface: portaled into `PortalContainer`,
 * collision-flipped against viewport edges, single `border-menu-line` hairline, `bg-float`, and ambient `shadow-float`.
 */
import { PreviewCard as PreviewCardPrimitive } from "@base-ui/react/preview-card";
import { usePortalContainer } from "./portal";
import { cn } from "./utils";

const PreviewCard = PreviewCardPrimitive.Root;

function PreviewCardTrigger<Payload = unknown>({ className, ...props }: PreviewCardPrimitive.Trigger.Props<Payload>) {
	return (
		<PreviewCardPrimitive.Trigger
			data-slot="preview-card-trigger"
			className={typeof className === "function" ? (state) => cn(className(state)) : cn(className)}
			{...props}
		/>
	);
}

const PREVIEW_CARD_POPUP =
	"surface-popover z-50 max-h-(--available-height) max-w-[calc(100vw-24px)] origin-(--transform-origin) overflow-y-auto p-3 text-talk text-ink outline-none transition-[opacity,scale,translate] duration-(--dur-enter) ease-(--ease-out-expo) data-starting-style:opacity-0 data-starting-style:scale-[var(--scale-pop)] data-[side=top]:data-starting-style:translate-y-1 data-[side=bottom]:data-starting-style:-translate-y-1 data-[side=right]:data-starting-style:-translate-x-1 data-[side=inline-end]:data-starting-style:-translate-x-1 data-[side=left]:data-starting-style:translate-x-1 data-[side=inline-start]:data-starting-style:translate-x-1 data-ending-style:opacity-0 data-ending-style:scale-[0.985] data-ending-style:duration-(--dur-exit) data-ending-style:ease-(--ease-exit) data-instant:duration-0 motion-reduce:transition-none";

function PreviewCardContent({
	anchor,
	align = "center",
	alignOffset = 0,
	side = "bottom",
	sideOffset = 6,
	collisionPadding = 8,
	collisionAvoidance,
	passive = false,
	keepMounted,
	className,
	...props
}: PreviewCardPrimitive.Popup.Props &
	Pick<
		PreviewCardPrimitive.Positioner.Props,
		"anchor" | "align" | "alignOffset" | "side" | "sideOffset" | "collisionPadding" | "collisionAvoidance"
	> & {
		keepMounted?: boolean;
		/** A glanceable card that never takes the pointer or focus. */
		passive?: boolean;
	}) {
	const container = usePortalContainer();
	return (
		<PreviewCardPrimitive.Portal container={container} keepMounted={keepMounted}>
			<PreviewCardPrimitive.Positioner
				data-slot="preview-card-positioner"
				data-passive={passive ? "" : undefined}
				className={cn("isolate z-50 outline-none", passive && "pointer-events-none")}
				positionMethod="fixed"
				anchor={anchor}
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
				collisionPadding={collisionPadding}
				{...(collisionAvoidance ? { collisionAvoidance } : {})}
			>
				<PreviewCardPrimitive.Popup
					data-slot="preview-card-content"
					data-passive={passive ? "" : undefined}
					className={
						typeof className === "function"
							? (state) => cn(PREVIEW_CARD_POPUP, passive && "pointer-events-none", className(state))
							: cn(PREVIEW_CARD_POPUP, passive && "pointer-events-none", className)
					}
					{...props}
					{...(passive ? { tabIndex: undefined } : {})}
				/>
			</PreviewCardPrimitive.Positioner>
		</PreviewCardPrimitive.Portal>
	);
}

export { PreviewCard, PreviewCardContent, PreviewCardTrigger };
