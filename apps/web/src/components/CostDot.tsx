import { COST_DIAMETERS, type CostScale, costStep, formatCost } from "../lib/format";
import { cn } from "./ui";

/** A cost as a dot on the fixed four-step magnitude ramp, the same sizes on the strip map, the tree, and the lists. */
export function CostDot({ cost, scale, className }: { cost: number | null | undefined; scale: CostScale; className?: string }) {
	const step = costStep(cost, scale);
	const size = COST_DIAMETERS[step];
	return (
		<span
			className={cn("inline-flex size-[10px] shrink-0 items-center justify-center", className)}
			title={formatCost(cost)}
			aria-hidden="true"
			data-cost-step={step}
		>
			<span className={cn("rounded-full", cost ? "bg-ink" : "border border-ink/40")} style={{ width: size, height: size }} />
		</span>
	);
}
