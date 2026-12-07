import { useSyncExternalStore } from "react";
import { cx } from "../../components/ui";
import {
	getDevLatencyController,
	getDevLatencyState,
	subscribeDevLatency,
	type DevLatencyPreset,
} from "../dev-latency";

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
			className="fixed right-3 bottom-3 z-50 flex items-center gap-1 rounded-[6px] border border-menu-line bg-float/95 px-2 py-1 font-mono text-[11px] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))] backdrop-blur-xs select-none"
		>
			<span className="pr-1 text-[10px] font-medium tracking-wide text-subtle uppercase">RTT</span>
			<div className="flex items-center gap-0.5" role="group" aria-label="Latency presets">
				{PRESET_OPTIONS.map((option) => {
					const active = state.preset === option.preset;
					return (
						<button
							key={option.preset}
							type="button"
							aria-pressed={active}
							data-dev-latency-preset={option.preset}
							onClick={() => controller.setPreset(option.preset)}
							className={cx(
								"h-[22px] rounded-[4px] px-1.5 text-[11px] transition-colors duration-(--dur-micro) outline-none focus-visible:outline-2 focus-visible:outline-accent",
								active
									? option.preset === "off"
										? "bg-ink font-medium text-page"
										: "bg-yellow-soft font-medium text-yellow"
									: "text-muted hover:bg-hover hover:text-ink",
							)}
						>
							{option.label}
						</button>
					);
				})}
			</div>
			<button
				type="button"
				aria-label="Hide Dev Latency HUD"
				data-dev-latency-close=""
				onClick={() => controller.setHudEnabled(false)}
				className="ml-0.5 inline-flex size-[20px] items-center justify-center rounded-[4px] text-subtle transition-colors duration-(--dur-micro) hover:bg-hover hover:text-ink"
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
			</button>
		</aside>
	);
}
