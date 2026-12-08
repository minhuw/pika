/**
 * Kubai-inspired layered Graphite icons (`icons.kubai.design` structural formula adapted for Pika).
 *
 * Strictly monochrome warm-Graphite multi-layer depth (back tinted plane -> mid content motif -> crisp 1.5px front stroke),
 * with restrained hover micro-motion that automatically disables under `prefers-reduced-motion`.
 *
 * Scope (`docs/specs/DESIGN_SYSTEM.md`):
 * - Far-left Activity Rail primary domain icons (`20px`)
 * - Empty-state & onboarding focal hero icons (`32px–44px`)
 * All high-frequency `11–16px` UI controls remain crisp single-stroke Lucide icons (`components/icons.tsx`).
 */

import { cx } from "./ui";

export interface KubaiRailIconProps {
	size?: number;
	active?: boolean;
	className?: string;
}

export interface KubaiHeroIconProps {
	size?: number;
	className?: string;
}

/** Layered dual-sparkle icon for the `Agents` Activity Rail domain. */
export function KubaiAgentsIcon({ size = 20, active = false, className }: KubaiRailIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			data-kubai-icon="agents"
			className={cx("shrink-0 overflow-visible", className)}
		>
			{/* Back tinted core layer */}
			<path
				d="M11.5 3.2 13.3 8.7 18.8 10.5 13.3 12.3 11.5 17.8 9.7 12.3 4.2 10.5 9.7 8.7 11.5 3.2Z"
				fill="currentColor"
				fillOpacity={active ? 0.16 : 0.08}
				stroke="none"
				className="origin-[11.5px_10.5px] transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:scale-[1.08] motion-reduce:transition-none"
			/>
			{/* Primary sparkle outline */}
			<path
				d="M11.5 3.2 13.3 8.7 18.8 10.5 13.3 12.3 11.5 17.8 9.7 12.3 4.2 10.5 9.7 8.7 11.5 3.2Z"
				className="origin-[11.5px_10.5px] transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:scale-[1.04] motion-reduce:transition-none"
			/>
			{/* Companion mini-sparkle with subtle hover rotation */}
			<path
				d="M19 15.2 19.7 17.3 21.8 18 19.7 18.7 19 20.8 18.3 18.7 16.2 18 18.3 17.3 19 15.2Z"
				fill="currentColor"
				fillOpacity={active ? 0.25 : 0.12}
				className="origin-[19px_18px] transition-transform duration-[220ms] ease-(--ease-out-expo) group-hover/rail:rotate-12 group-hover/rail:scale-[1.1] motion-reduce:transition-none"
			/>
		</svg>
	);
}

/** Layered speech card icon for the `Conversations` Activity Rail domain. */
export function KubaiConversationsIcon({ size = 20, active = false, className }: KubaiRailIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			data-kubai-icon="conversations"
			className={cx("shrink-0 overflow-visible", className)}
		>
			{/* Subtle depth back-plate */}
			<rect
				x="5.5"
				y="3.5"
				width="15.5"
				height="13.5"
				rx="2.5"
				fill="currentColor"
				fillOpacity={active ? 0.14 : 0.07}
				stroke="none"
				className="transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:translate-x-[0.8px] group-hover/rail:-translate-y-[0.8px] motion-reduce:transition-none"
			/>
			{/* Foreground speech bubble */}
			<path d="M20.5 14.8a2.2 2.2 0 0 1-2.2 2.2H8.2L4 20.5V5.7a2.2 2.2 0 0 1 2.2-2.2h12.1a2.2 2.2 0 0 1 2.2 2.2Z" />
			{/* Inner reading lines gently gliding on hover */}
			<g className="transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:translate-x-[0.75px] motion-reduce:transition-none">
				<path d="M8.5 8.5h7" />
				<path d="M8.5 12h4.5" />
			</g>
		</svg>
	);
}

/** Layered warm-Graphite automaton silhouette for the `Bots` Activity Rail domain. */
export function KubaiBotsIcon({ size = 20, active = false, className }: KubaiRailIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			data-kubai-icon="bots"
			className={cx("shrink-0 overflow-visible", className)}
		>
			{/* Recessed chassis back-plate */}
			<rect
				x="4.2"
				y="7.4"
				width="15.6"
				height="12.2"
				rx="3.4"
				fill="currentColor"
				fillOpacity={active ? 0.15 : 0.07}
				stroke="none"
				className="origin-center transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:scale-[1.05] motion-reduce:transition-none"
			/>
			{/* Top signal antenna gently lifting on hover */}
			<g className="transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:-translate-y-[0.75px] motion-reduce:transition-none">
				<path d="M12 7.4V4.5" />
				<circle cx="12" cy="3.6" r="1.05" fill="currentColor" fillOpacity={active ? 0.35 : 0.16} />
			</g>
			{/* Automaton chassis outline & side lugs */}
			<rect x="4.2" y="7.4" width="15.6" height="12.2" rx="3.4" />
			<path d="M2.6 12.2v2.6" />
			<path d="M21.4 12.2v2.6" />
			{/* Optical visor eyes & steady status bar */}
			<circle cx="9.4" cy="12.6" r="1.15" fill="currentColor" stroke="none" />
			<circle cx="14.6" cy="12.6" r="1.15" fill="currentColor" stroke="none" />
			<path d="M9.6 16.2h4.8" />
		</svg>
	);
}

/** Layered channel icon for the `Chatrooms` Activity Rail domain. */
export function KubaiChatroomsIcon({ size = 20, active = false, className }: KubaiRailIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			data-kubai-icon="chatrooms"
			className={cx("shrink-0 overflow-visible", className)}
		>
			{/* Recessed channel tile backing */}
			<rect
				x="4"
				y="4"
				width="16"
				height="16"
				rx="4"
				fill="currentColor"
				fillOpacity={active ? 0.14 : 0.06}
				stroke="none"
				className="origin-center transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:scale-[1.06] motion-reduce:transition-none"
			/>
			{/* Crisp hash channels */}
			<g className="origin-center transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:scale-[1.03] motion-reduce:transition-none">
				<path d="M4.5 9.2h15" />
				<path d="M4.5 14.8h15" />
				<path d="M10.2 3.8 8.2 20.2" />
				<path d="M15.8 3.8 13.8 20.2" />
			</g>
		</svg>
	);
}

/** Layered clock/history dial for the `Pika Archive` Activity Rail domain. */
export function KubaiArchiveIcon({ size = 20, active = false, className }: KubaiRailIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			data-kubai-icon="archive"
			className={cx("shrink-0 overflow-visible", className)}
		>
			<circle cx="12" cy="12" r="8.8" fill="currentColor" fillOpacity={active ? 0.14 : 0.06} stroke="none" />
			<circle cx="12" cy="12" r="8.8" />
			<g className="origin-[12px_12px] transition-transform duration-[220ms] ease-(--ease-out-expo) group-hover/rail:rotate-12 motion-reduce:transition-none">
				<path d="M12 7.2V12l3.1 1.9" />
			</g>
		</svg>
	);
}

/** Layered telemetry pulse icon for the `Active fleet` Activity Rail operational domain. */
export function KubaiFleetIcon({ size = 20, active = false, className }: KubaiRailIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			data-kubai-icon="fleet"
			className={cx("shrink-0 overflow-visible", className)}
		>
			{/* Recessed telemetry frame back-plate */}
			<rect
				x="3.2"
				y="4.2"
				width="17.6"
				height="15.6"
				rx="4"
				fill="currentColor"
				fillOpacity={active ? 0.14 : 0.06}
				stroke="none"
				className="origin-center transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:scale-[1.04] motion-reduce:transition-none"
			/>
			{/* Crisp outer telemetry frame */}
			<rect x="3.2" y="4.2" width="17.6" height="15.6" rx="4" />
			{/* Live pulse waveform */}
			<path
				d="M6.3 12.2h2.4l1.8-3.6 2.8 6.6 1.8-3h2.6"
				className="origin-center transition-transform duration-[180ms] ease-(--ease-out-expo) group-hover/rail:scale-[1.05] motion-reduce:transition-none"
			/>
		</svg>
	);
}

/** Layered precision gear for the `Settings` Activity Rail utility button. */
export function KubaiSettingsIcon({ size = 18, active = false, className }: KubaiRailIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			data-kubai-icon="settings"
			className={cx(
				"shrink-0 origin-center transition-transform duration-[260ms] ease-(--ease-out-expo) group-hover/rail:rotate-45 motion-reduce:transition-none",
				className,
			)}
		>
			<circle cx="12" cy="12" r="5.5" fill="currentColor" fillOpacity={active ? 0.16 : 0.08} stroke="none" />
			<circle cx="12" cy="12" r="3" />
			<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
		</svg>
	);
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
			className={cx("group/hero shrink-0 text-ink select-none", className)}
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
			className={cx("shrink-0 text-ink select-none", className)}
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
			className={cx("shrink-0 text-ink select-none", className)}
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
			className={cx("shrink-0 text-ink select-none", className)}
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
			className={cx("shrink-0 text-ink select-none", className)}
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
