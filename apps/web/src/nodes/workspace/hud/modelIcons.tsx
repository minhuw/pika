import { Box, Check, Gauge, Hourglass, Receipt, TrendingUp, Wrench, Zap } from "lucide-react";
import { UI_ICON_STROKE } from "../../../components/icons";
import { withAlpha } from "../../../lib/color";
import { cn } from "../../../components/ui";
import type { ServiceTier } from "./types";

import { isModelLogoMaker, isModelMaker, modelMaker, modelMakerOwner, type ModelMaker } from "../../../lib/modelMaker";
import { ModelLogo } from "../../../components/model-icons/registry";

export type CatalogMaker = ModelMaker | "other";

/**
 * The canonical bare-model maker matcher (`lib/modelMaker`). Provider/gateway prefixes are never inspected: a routed
 * id such as `codex/muse-ember-1.1` is Muse, and `google-vertex/llama-4-maverick` is Meta.
 */
export function inferMaker(_providerId?: string, modelId?: string): CatalogMaker {
	const maker = modelId ? modelMaker(modelId) : undefined;
	return maker ?? "other";
}

const MAKER_COMPANIES: Readonly<Record<string, string>> = {
	claude: "Anthropic",
	gemini: "Google",
	openai: "OpenAI",
	deepseek: "DeepSeek",
	grok: "xAI",
	zai: "Z.ai",
	kimi: "Moonshot AI",
	qwen: "Alibaba",
	mistral: "Mistral",
	minimax: "MiniMax",
};

export const makerCompanyName = (maker: string | undefined): string | undefined => {
	if (!maker || maker === "other") return undefined;
	if (maker in MAKER_COMPANIES) return MAKER_COMPANIES[maker];
	return isModelMaker(maker) ? modelMakerOwner(maker) : undefined;
};

export const makerColorVar = (maker: string | undefined): string => {
	if (!maker || maker === "other") return "var(--color-ink)";
	if (maker in MAKER_COMPANIES) return `var(--color-chart-${maker}, var(--color-model-${maker}))`;
	if (maker === "qwen" || maker === "minimax" || maker === "mistral") return `var(--color-model-${maker})`;
	return "var(--color-ink)";
};

export function MakerLogo({ maker, size = 14, className }: { maker: string; size?: number; className?: string }) {
	if (isModelLogoMaker(maker)) {
		return (
			<span className={cn("inline-flex shrink-0 items-center justify-center", className)} data-hud-maker={maker}>
				<ModelLogo maker={maker} dim={size} />
			</span>
		);
	}
	return (
		<svg
			viewBox="0 0 16 16"
			width={size}
			height={size}
			fill="none"
			stroke="currentColor"
			strokeWidth={1.45}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={cn("shrink-0 text-muted", className)}
			data-hud-maker={maker}
		>
			<rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
			<circle cx="8" cy="8" r="2.2" />
		</svg>
	);
}

const COMPANY_TO_MAKER: Readonly<Record<string, CatalogMaker>> = {
	OpenAI: "openai",
	DeepSeek: "deepseek",
	"Z.ai": "zai",
	"Moonshot AI": "kimi",
	Alibaba: "qwen",
	Mistral: "mistral",
	MiniMax: "minimax",
	Anthropic: "claude",
	Google: "gemini",
	xAI: "grok",
	"Google Cloud": "vertexai",
	Amazon: "bedrock",
	Meta: "meta",
	Perplexity: "perplexity",
	Cohere: "cohere",
	"Fireworks AI": "fireworks",
};
interface LogoPath {
	d: string;
	fill: string;
}

const COMPANY_PATHS: Readonly<Record<string, readonly LogoPath[]>> = {
	Anthropic: [
		{
			fill: "currentColor",
			d: "M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z",
		},
	],
	Google: [
		{
			fill: "#4285F4",
			d: "M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z",
		},
		{
			fill: "#34A853",
			d: "M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z",
		},
		{
			fill: "#FBBC05",
			d: "M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29A11.99 11.99 0 000 12c0 1.94.46 3.77 1.29 5.38l3.98-3.09z",
		},
		{
			fill: "#EA4335",
			d: "M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z",
		},
	],
	xAI: [{ fill: "currentColor", d: "M2.3 3.2h4.1l5.2 7.2 5.4-7.2h4l-7.4 9.8 7.8 10.8h-4.1l-5.6-7.7-5.8 7.7H2l7.8-10.3L2.3 3.2z" }],
};

export function CompanyLogo({ company, size = 11, className }: { company: string; size?: number; className?: string }) {
	const mappedMaker = COMPANY_TO_MAKER[company];
	if (mappedMaker) return <MakerLogo maker={mappedMaker} size={size} className={className} />;
	const paths = COMPANY_PATHS[company];
	if (!paths) return null;
	return (
		<svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" className={cn("shrink-0", className)}>
			{paths.map((p, i) => (
				<path key={i} fill={p.fill} d={p.d} />
			))}
		</svg>
	);
}

const TIER_ICONS: Readonly<Record<ServiceTier, typeof Gauge>> = { flex: Hourglass, fast: Zap, standard: Gauge };

export function ServiceTierIcon({ tier, size = 11, className }: { tier: ServiceTier; size?: number; className?: string }) {
	const TierIcon = TIER_ICONS[tier];
	return <TierIcon size={size} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className={cn("shrink-0", className)} />;
}

const EFFORT_BAR_HEIGHTS = [3.5, 5.5, 7.5, 9.5, 11.5] as const;

export function EffortBars({ bars, muted = false, className }: { bars: number; muted?: boolean; className?: string }) {
	const activeCount = Math.max(0, Math.min(5, Math.round(bars)));
	return (
		<span className={cn("inline-flex h-2.5 items-end gap-[1.5px]", className)} aria-hidden="true" data-hud-effort-bars={activeCount}>
			{EFFORT_BAR_HEIGHTS.map((height, idx) => {
				const lit = !muted && idx < activeCount;
				return (
					<span
						key={height}
						className="w-[2px]"
						style={{
							height: `${height}px`,
							background: withAlpha(lit ? "var(--color-hud-think)" : "var(--color-line-strong)", lit ? 100 : 45),
						}}
					/>
				);
			})}
		</span>
	);
}

export const CubeTokensIcon = ({ size = 12, className }: { size?: number; className?: string }) => (
	<Box size={size} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className={cn("shrink-0 text-subtle", className)} />
);
export const ReceiptCostIcon = ({ size = 12, className }: { size?: number; className?: string }) => (
	<Receipt
		size={size}
		strokeWidth={UI_ICON_STROKE}
		absoluteStrokeWidth
		aria-hidden="true"
		className={cn("shrink-0 text-subtle", className)}
	/>
);
export const WrenchToolIcon = ({ size = 11, className }: { size?: number; className?: string }) => (
	<Wrench size={size} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className={cn("shrink-0", className)} />
);
export const CompareIcon = ({ size = 11, className }: { size?: number; className?: string }) => (
	<TrendingUp size={size} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className={cn("shrink-0", className)} />
);
export const GreenCheckIcon = ({ size = 11, className }: { size?: number; className?: string }) => (
	<Check
		size={size}
		strokeWidth={2}
		absoluteStrokeWidth
		stroke="var(--color-green)"
		aria-hidden="true"
		className={cn("shrink-0", className)}
	/>
);

export function WaterfallIcon({ size = 11, className }: { size?: number; className?: string }) {
	return (
		<svg width={size} height={size} viewBox="0 0 14 14" fill="currentColor" aria-hidden="true" className={cn("shrink-0", className)}>
			<rect x="1.5" y="2" width="4.5" height="2" rx="0.6" fill={withAlpha("currentColor", 90)} />
			<rect x="4" y="6" width="6.5" height="2" rx="0.6" fill={withAlpha("currentColor", 75)} />
			<rect x="7.5" y="10" width="5" height="2" rx="0.6" fill={withAlpha("currentColor", 60)} />
		</svg>
	);
}

export function ParetoIcon({ size = 11, className }: { size?: number; className?: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.45}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={cn("shrink-0", className)}
		>
			<path d="M2.5 12.5 6.5 7.5 13.5 3.5" strokeDasharray="2.5 2" />
			<circle cx="6.5" cy="7.5" r="1.6" fill="currentColor" stroke="none" />
			<circle cx="13.5" cy="3.5" r="1.6" fill="currentColor" stroke="none" />
		</svg>
	);
}

/** Mechanical compress glyph for context compaction (top & bottom chevrons converge inward on button hover). */
export function CompactCompressIcon({ size = 12, className }: { size?: number; className?: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={cn("shrink-0 overflow-visible", className)}
		>
			<path
				d="M5.25 2.5 8 5.25 10.75 2.5"
				className="transition-transform duration-150 ease-out group-hover/compact:translate-y-[1.25px]"
			/>
			<line x1="2.75" y1="8" x2="13.25" y2="8" strokeDasharray="1.6 1.8" className="text-subtle" />
			<path
				d="M5.25 13.5 8 10.75 10.75 13.5"
				className="transition-transform duration-150 ease-out group-hover/compact:-translate-y-[1.25px]"
			/>
		</svg>
	);
}
