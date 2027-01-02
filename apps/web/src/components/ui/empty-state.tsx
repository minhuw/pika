import type { ReactNode } from "react";
import { Button } from "./button";
import { Callout } from "./callout";

export function EmptyState({ title, visual, children }: { title: string; visual?: ReactNode; children?: ReactNode }) {
	return (
		<div className="py-16 text-center" data-state="empty">
			{visual && <div className="mb-4 flex justify-center">{visual}</div>}
			<div className="text-read font-medium">{title}</div>
			{children && <div className="mt-1 text-ui text-muted">{children}</div>}
		</div>
	);
}

export function ErrorState({
	error,
	onRetry,
	title = "Something went wrong",
	retryLabel = "Try again",
}: {
	error: unknown;
	onRetry?: () => void;
	title?: string;
	retryLabel?: string;
}) {
	const message = error instanceof Error ? error.message : String(error);
	return (
		<div className="py-6" data-state="error">
			<Callout tone="red" title={title}>
				{message && <div className="text-ui">{message}</div>}
				{onRetry && (
					<Button type="button" variant="secondary" size="xs" onClick={onRetry} className="mt-2">
						{retryLabel}
					</Button>
				)}
			</Callout>
		</div>
	);
}
