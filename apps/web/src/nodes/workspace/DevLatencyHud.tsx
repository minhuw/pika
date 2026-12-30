import { useSyncExternalStore } from "react";
import { cn, IconButton, Pressable } from "../../components/ui";
import { type DevLatencyPreset, getDevLatencyController, getDevLatencyState, subscribeDevLatency } from "../dev-latency";

const PRESET_OPTIONS: readonly { preset: DevLatencyPreset; label: string }[] = [
	{ preset: "off", label: "0ms" },
	{ preset: "150ms", label: "150ms" },
	{ preset: "300ms", label: "300ms" },
	{ preset: "bursty", label: "Bursty" },
];

/**
 * Opt-in Dev Latency HUD pill (`localStorage["pika.dev.latencyHud"] === "1"`).
 * Only rendered behind `import.meta.env.DEV` so production builds completely eliminate this module
 * and `dev-latency.ts` via tree-shaking.
 */
export function DevLatencyHud() {
	const state = useSyncExternalStore(subscribeDevLatency, getDevLatencyState, getDevLatencyState);
	if (!state.hudEnabled) return null;

	const controller = getDevLatencyController();

	return (
		<aside
			aria-label="Dev relay latency simulator"
			data-dev-latency-hud=""
			data-dev-latency-active={state.preset}
			className="fixed right-3 bottom-3 z-50 flex items-center gap-1 rounded-sm border border-menu-line bg-float/95 px-2 py-1 font-mono text-meta text-ink shadow-float backdrop-blur-xs select-none"
		>
			<span className="pr-1 text-meta font-medium text-subtle">RTT</span>
			<div className="flex items-center gap-0.5" role="group" aria-label="Latency presets">
				{PRESET_OPTIONS.map((option) => {
					const active = state.preset === option.preset;
					return (
						<Pressable
							key={option.preset}
							type="button"
							aria-pressed={active}
							data-dev-latency-preset={option.preset}
							onClick={() => controller.setPreset(option.preset)}
							className={cn(
								"h-6 rounded-xs px-1.5 text-meta transition-colors duration-(--dur-micro) outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph",
								active
									? option.preset === "off"
										? "bg-ink font-medium text-page"
										: "bg-yellow-soft font-medium text-yellow"
									: "text-muted hover:bg-hover hover:text-ink",
							)}
						>
							{option.label}
						</Pressable>
					);
				})}
			</div>
			<IconButton
				type="button"
				data-dev-latency-close=""
				onClick={() => controller.setHudEnabled(false)}
				className="ml-0.5 inline-flex size-5 items-center justify-center rounded-xs text-subtle transition-colors duration-(--dur-micro) hover:bg-hover hover:text-ink"
				label="Hide Dev Latency HUD"
			>
				<svg
					width="10"
					height="10"
					viewBox="0 0 12 12"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeLinecap="round"
					aria-hidden="true"
				>
					<path d="M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5" />
				</svg>
			</IconButton>
		</aside>
	);
}
