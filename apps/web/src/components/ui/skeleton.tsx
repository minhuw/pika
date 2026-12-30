/**
 * Canonical skeleton primitives (`Skeleton`, `SkeletonLines`).
 */
import type { ComponentProps } from "react";
import { cn } from "./utils";

function Skeleton({ className, ...props }: ComponentProps<"div">) {
	return <div data-slot="skeleton" aria-hidden="true" className={cn("skeleton", className)} {...props} />;
}

function SkeletonLines({ lines = 3 }: { lines?: number }) {
	return (
		<div className="space-y-2.5" aria-busy="true" aria-label="Loading">
			{Array.from({ length: lines }, (_, i) => (
				<Skeleton key={i} className={cn("h-4", i === lines - 1 ? "w-2/3" : "w-full")} />
			))}
		</div>
	);
}

export { Skeleton, SkeletonLines };
