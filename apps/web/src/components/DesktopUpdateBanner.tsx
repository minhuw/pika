import { useSyncExternalStore } from "react";
import { useDesktopUpdater } from "../lib/desktop";
import { Icon, uiIcon } from "./icons";
import { Button } from "./ui/button";

let dismissedUpdateKey: string | null = null;
const dismissListeners = new Set<() => void>();

function subscribeDismissed(listener: () => void): () => void {
	dismissListeners.add(listener);
	return () => dismissListeners.delete(listener);
}

function getDismissedKey(): string | null {
	return dismissedUpdateKey;
}

function setDismissedKey(next: string | null): void {
	if (dismissedUpdateKey === next) return;
	dismissedUpdateKey = next;
	for (const listener of [...dismissListeners]) listener();
}

/** Test helper to clear session-scoped banner dismissal state between renders. */
export function resetDismissedDesktopUpdateBanner(): void {
	setDismissedKey(null);
}

/**
 * Slim, calm update-ready bar for Pika Desktop (`docs/specs/DESIGN_SYSTEM.md`).
 * Renders ONLY when a signed macOS update has finished downloading (`status === "downloaded"`).
 */
export function DesktopUpdateBanner() {
	const { state, restarting, restartError, restartErrorKind, restart } = useDesktopUpdater();
	const dismissedKey = useSyncExternalStore(subscribeDismissed, getDismissedKey);

	if (state?.status !== "downloaded") return null;

	const updateKey = `${state.availableVersion ?? ""}:${state.availableBuildNumber ?? ""}`;
	if (dismissedKey === updateKey) return null;

	const versionLabel = state.availableVersion ? `v${state.availableVersion}` : "new version";

	return (
		<div
			role="status"
			data-desktop-update-banner=""
			className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-soft px-3 py-1.5 text-ui text-ink"
		>
			<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
				<Icon name="download" {...uiIcon(14)} className="shrink-0 text-green" />
				<span className="truncate font-medium">
					Update <span className="font-mono text-meta tnum">{versionLabel}</span> ready — Restart to update
				</span>
				{restartError && (
					<span
						data-desktop-update-banner-error={restartErrorKind ?? "error"}
						className={restartErrorKind === "deferred" ? "text-meta text-yellow" : "text-meta text-red"}
					>
						{restartError}
					</span>
				)}
			</div>
			<div className="flex shrink-0 items-center gap-1.5">
				<Button
					type="button"
					size="sm"
					disabled={restarting}
					onClick={() => void restart()}
					data-desktop-update-banner-restart=""
				>
					{restarting ? "Restarting…" : "Restart"}
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={restarting}
					onClick={() => setDismissedKey(updateKey)}
					data-desktop-update-banner-later=""
				>
					Later
				</Button>
			</div>
		</div>
	);
}
