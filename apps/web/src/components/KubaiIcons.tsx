/**
 * Kubai-inspired layered Graphite icons (`icons.kubai.design` structural formula adapted for Pika).
 *
 * Strictly monochrome warm-Graphite multi-layer depth (back tinted plane -> mid content motif -> crisp 1.5px front stroke),
 * with restrained hover micro-motion that automatically disables under `prefers-reduced-motion`.
 *
 * Scope (`docs/specs/DESIGN_SYSTEM.md`):
 * - Empty-state & onboarding focal hero icons (`32px–44px`)
 * All high-frequency `11–16px` UI controls remain crisp single-stroke Lucide icons (`components/icons.tsx`).
 */

import { cn } from "./ui";

export interface KubaiHeroIconProps {
	size?: number;
	className?: string;
}

/**
 * 3-layer Graphite hero icon for the empty Workspace / Terminal canvas (`44px`).
 * Back tilted card -> raised terminal frame -> crisp `>_` prompt + mini accent star.
 */
export function KubaiWorkspaceEmptyHero({ size = 44, className }: KubaiHeroIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 48 48"
			fill="none"
			aria-hidden="true"
			data-kubai-hero="workspace-empty"
			className={cn("group/hero shrink-0 text-ink select-none", className)}
		>
			{/* Layer 1: tilted soft back plate */}
			<rect
				x="10"
				y="9"
				width="28"
				height="24"
				rx="6"
				fill="currentColor"
				fillOpacity="0.06"
				stroke="currentColor"
				strokeOpacity="0.16"
				strokeWidth="1.2"
				transform="rotate(-5 24 21)"
				className="origin-center transition-transform duration-[220ms] ease-(--ease-out-expo) group-hover/hero:scale-[1.03] motion-reduce:transition-none"
			/>
			{/* Layer 2: raised foreground canvas card */}
			<rect
				x="9"
				y="13"
				width="30"
				height="23"
				rx="6"
				fill="var(--color-raised)"
				stroke="currentColor"
				strokeOpacity="0.22"
				strokeWidth="1.25"
			/>
			{/* Subtle top bar wash */}
			<path d="M9.6 19h28.8" stroke="currentColor" strokeOpacity="0.1" strokeWidth="1" />
			<circle cx="13.5" cy="16" r="1" fill="currentColor" fillOpacity="0.28" />
			<circle cx="17" cy="16" r="1" fill="currentColor" fillOpacity="0.2" />
			{/* Layer 3: crisp prompt motif */}
			<path
				d="m15.5 24 3.5 3-3.5 3"
				stroke="currentColor"
				strokeOpacity="0.78"
				strokeWidth="1.6"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<path d="M22 30h7.5" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.6" strokeLinecap="round" />
			{/* Accent sparkle badge */}
			<path
				d="M37.5 8.5 38.4 11.1 41 12 38.4 12.9 37.5 15.5 36.6 12.9 34 12 36.6 11.1 37.5 8.5Z"
				fill="currentColor"
				fillOpacity="0.16"
				stroke="currentColor"
				strokeOpacity="0.55"
				strokeWidth="1.15"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

/** 3-layer Graphite hero icon for the empty Code mode canvas (`44px`). */
export function KubaiCodeEmptyHero({ size = 44, className }: KubaiHeroIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 48 48"
			fill="none"
			aria-hidden="true"
			data-kubai-hero="code-empty"
			className={cn("shrink-0 text-ink select-none", className)}
		>
			<rect
				x="13"
				y="8"
				width="23"
				height="29"
				rx="5"
				fill="currentColor"
				fillOpacity="0.06"
				stroke="currentColor"
				strokeOpacity="0.15"
				strokeWidth="1.2"
				transform="rotate(6 24 22)"
			/>
			<rect
				x="11"
				y="10"
				width="26"
				height="29"
				rx="5.5"
				fill="var(--color-raised)"
				stroke="currentColor"
				strokeOpacity="0.22"
				strokeWidth="1.25"
			/>
			<path
				d="m19.5 21.5-3.5 3.5 3.5 3.5M28.5 21.5 32 25l-3.5 3.5M25.2 19.8l-2.4 10.4"
				stroke="currentColor"
				strokeOpacity="0.72"
				strokeWidth="1.55"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

/** 3-layer Graphite hero icon for the `Start a conversation` empty screen (`44px`). */
export function KubaiConversationHero({ size = 44, className }: KubaiHeroIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 48 48"
			fill="none"
			aria-hidden="true"
			data-kubai-hero="conversation-empty"
			className={cn("shrink-0 text-ink select-none", className)}
		>
			{/* Back reply bubble */}
			<rect
				x="17"
				y="9"
				width="23"
				height="17"
				rx="5.5"
				fill="currentColor"
				fillOpacity="0.07"
				stroke="currentColor"
				strokeOpacity="0.16"
				strokeWidth="1.2"
			/>
			{/* Front main message card */}
			<path
				d="M34 29.5a5 5 0 0 1-5 5H16.5L10 39V20.5a5 5 0 0 1 5-5h14a5 5 0 0 1 5 5v9Z"
				fill="var(--color-raised)"
				stroke="currentColor"
				strokeOpacity="0.24"
				strokeWidth="1.25"
				strokeLinejoin="round"
			/>
			<path d="M16.5 23h11M16.5 27.5h7" stroke="currentColor" strokeOpacity="0.62" strokeWidth="1.6" strokeLinecap="round" />
			<path
				d="M36.5 14 37.3 16.2 39.5 17 37.3 17.8 36.5 20 35.7 17.8 33.5 17 35.7 16.2 36.5 14Z"
				fill="currentColor"
				fillOpacity="0.18"
				stroke="currentColor"
				strokeOpacity="0.52"
				strokeWidth="1.1"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

/** 3-layer Graphite hero icon for the empty Bots canvas (`44px`). */
export function KubaiBotsEmptyHero({ size = 44, className }: KubaiHeroIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 48 48"
			fill="none"
			aria-hidden="true"
			data-kubai-hero="bots-empty"
			className={cn("shrink-0 text-ink select-none", className)}
		>
			{/* Layer 1: tilted soft back plate */}
			<rect
				x="11"
				y="11"
				width="26"
				height="24"
				rx="6.5"
				fill="currentColor"
				fillOpacity="0.06"
				stroke="currentColor"
				strokeOpacity="0.16"
				strokeWidth="1.2"
				transform="rotate(-5 24 23)"
			/>
			{/* Antenna */}
			<path d="M24 14.5V9.5" stroke="currentColor" strokeOpacity="0.48" strokeWidth="1.45" strokeLinecap="round" />
			<circle cx="24" cy="8.2" r="2" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeOpacity="0.52" strokeWidth="1.2" />
			{/* Layer 2: raised foreground automaton card */}
			<rect
				x="10"
				y="14.5"
				width="28"
				height="22.5"
				rx="6.5"
				fill="var(--color-raised)"
				stroke="currentColor"
				strokeOpacity="0.24"
				strokeWidth="1.25"
			/>
			{/* Side lugs */}
			<path d="M7.5 23.5v4.5M40.5 23.5v4.5" stroke="currentColor" strokeOpacity="0.4" strokeWidth="1.5" strokeLinecap="round" />
			{/* Layer 3: optical eyes & calm status bar */}
			<circle cx="19" cy="24" r="2" fill="currentColor" fillOpacity="0.78" />
			<circle cx="29" cy="24" r="2" fill="currentColor" fillOpacity="0.78" />
			<path d="M19.5 30.5h9" stroke="currentColor" strokeOpacity="0.5" strokeWidth="1.6" strokeLinecap="round" />
		</svg>
	);
}

/** Compact 3-layer Graphite icon for the floating Inspector empty state (`32px`). */
export function KubaiInspectorEmptyHero({ size = 32, className }: KubaiHeroIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 36 36"
			fill="none"
			aria-hidden="true"
			data-kubai-hero="inspector-empty"
			className={cn("shrink-0 text-ink select-none", className)}
		>
			<rect
				x="8"
				y="6"
				width="20"
				height="14"
				rx="3.5"
				fill="currentColor"
				fillOpacity="0.07"
				stroke="currentColor"
				strokeOpacity="0.16"
				strokeWidth="1.15"
			/>
			<rect
				x="6"
				y="12"
				width="24"
				height="16"
				rx="4"
				fill="var(--color-raised)"
				stroke="currentColor"
				strokeOpacity="0.22"
				strokeWidth="1.2"
			/>
			<path d="M11.5 18h13M11.5 22.5h8" stroke="currentColor" strokeOpacity="0.52" strokeWidth="1.45" strokeLinecap="round" />
		</svg>
	);
}
