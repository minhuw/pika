import type { ReactNode } from "react";
import { Callout } from "../components/ui/callout";
import { CLOUD_STORAGE_FULL_MESSAGE, CLOUD_STORAGE_WARNING_RATIO } from "../lib/cloud";

export { CLOUD_STORAGE_WARNING_RATIO };

/** Shared storage warning/full notice for Cloud and persistent Bot chats. */
export function CloudStorageNotice({
	ratio,
	full,
	action,
	className,
}: {
	ratio: number;
	full: boolean;
	action?: ReactNode;
	className?: string;
}) {
	return (
		<div className={className} data-cloud-storage-notice={full ? "full" : "warning"}>
			<Callout tone={full ? "red" : "yellow"}>
				<div className="flex flex-wrap items-center justify-between gap-2 text-ui">
					<span>
						{full
							? CLOUD_STORAGE_FULL_MESSAGE
							: `This conversation is at ${Math.floor(ratio * 100)}% of its storage limit.`}
					</span>
					{action}
				</div>
			</Callout>
		</div>
	);
}
