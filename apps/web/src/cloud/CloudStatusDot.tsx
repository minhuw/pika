import { Lock } from "lucide-react";
import { UI_ICON_STROKE } from "../components/icons";
import { cx } from "../components/ui";
import type { CloudConversationStatus, CloudLifecycleState } from "../lib/cloud";
import { WorkingRing } from "../nodes/workspace/status";

const CLOUD_STATUS_LABELS: Readonly<Record<CloudConversationStatus, string>> = {
	idle: "Idle",
	running: "Running",
	queued: "Queued",
	paused: "Paused",
	interrupted: "Interrupted",
	error: "Error",
};

export function cloudStatusLabel(status: CloudConversationStatus, lifecycleState?: CloudLifecycleState): string {
	if (lifecycleState === "sealed") return "Sealed (read-only)";
	return CLOUD_STATUS_LABELS[status] ?? "Idle";
}

/** Semantic status indicator for Cloud Conversations (`idle|running|queued|paused|interrupted|error` + `sealed`). */
export function CloudStatusDot({
	status,
	lifecycleState,
	size = 11,
	className,
}: {
	status: CloudConversationStatus;
	lifecycleState?: CloudLifecycleState;
	size?: number;
	className?: string;
}) {
	const label = cloudStatusLabel(status, lifecycleState);
	if (lifecycleState === "sealed") {
		return (
			<span
				role="img"
				aria-label={label}
				title={label}
				data-cloud-status="sealed"
				className={cx("inline-flex shrink-0 items-center justify-center text-subtle", className)}
				style={{ width: size, height: size }}
			>
				<Lock size={size} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
			</span>
		);
	}

	if (status === "running") {
		return (
			<span
				role="img"
				aria-label={label}
				title={label}
				data-cloud-status="running"
				className={cx("inline-flex shrink-0 items-center justify-center", className)}
				style={{ width: size, height: size }}
			>
				<WorkingRing size={size} />
			</span>
		);
	}

	const dotClass =
		status === "queued"
			? "bg-blue"
			: status === "paused" || status === "interrupted"
				? "bg-yellow-glyph"
				: status === "error"
					? "bg-red-glyph"
					: "border-[1.4px] border-subtle/80 bg-transparent";

	return (
		<span
			role="img"
			aria-label={label}
			title={label}
			data-cloud-status={status}
			className={cx("inline-flex shrink-0 items-center justify-center", className)}
			style={{ width: size, height: size }}
		>
			<span className={cx("block size-[7px] rounded-full", dotClass)} />
		</span>
	);
}
