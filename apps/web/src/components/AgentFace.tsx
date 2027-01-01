/**
 * `AgentFace`: the one circular agent disc with a model mark or avatar-pack sprite inside and one of 14 GPU-only state
 * rings around it (`ringOf`). Only `transform` and `opacity` animate; whole SVG layers move, never inner paths.
 * Geometry, keyframes and finite attention timing match the verified 14-ring compact reference.
 */
import { Sparkles } from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { avatarSlot, avatarSpriteStyle, useAvatarPackState } from "../lib/avatarPacks";
import { bareModelOf } from "../lib/model";
import { isModelLogoMaker, modelMaker } from "../lib/modelMaker";
import { type AgentRing, ringOf } from "../nodes/workspace/agentRing";
import { agentRawSection, type Placement } from "../nodes/workspace/inbox";
import { syncPhase } from "../nodes/workspace/status";
import type { AgentInfo, AgentTelemetrySnapshot } from "../nodes/contract";
import { uiIcon } from "./icons";
import { ModelLogo } from "./model-icons/registry";
import { withAlpha } from "../lib/color";
import { cn } from "./ui";

export { ringOf } from "../nodes/workspace/agentRing";
export type { AgentRing };

export interface AgentTelemetrySource {
	get: (node: string, agentId: string) => AgentTelemetrySnapshot | undefined;
	subscribe: (node: string, agentId: string, listener: () => void) => () => void;
}

export interface AgentFaceProps {
	agent: AgentInfo;
	placement?: Placement | undefined;
	node?: string | undefined;
	/** 16 px inline in a sentence, 24 px in rows and project headers, 28 px beside a message, 32 px in the hover card, 42 px in Settings pack previews. */
	dim?: 16 | 24 | 28 | 32 | 42;
	/** Alias of `dim`. */
	size?: 16 | 24 | 28 | 32 | 42;
	/** `off` says who and not how: the art fills the disc, without a ring, a cutout or a dimmed rest. */
	ring?: "live" | "off";
	offline?: boolean;
	/** Force the official model-logo disc regardless of the active avatar pack (e.g. nested subagent rows). */
	packOverride?: "model" | undefined;
	telemetrySource?: AgentTelemetrySource | undefined;
	/** Externally throttled telemetry snapshot (used by the K2 hover card so its face shares the card's cadence). */
	telemetrySnapshot?: AgentTelemetrySnapshot | undefined;
	/** Never open a separate telemetry subscription when the parent already drives a throttled snapshot. */
	disableTelemetrySubscription?: boolean | undefined;
	/** Explicit identity key; changing it resets ring dwell/hold state immediately. */
	identityKey?: string | undefined;
	className?: string;
}

type StyleVars = CSSProperties & Record<string, string | number | undefined>;

const P = (d: number, r = 11): number[] =>
	[12 + r * Math.sin((d * Math.PI) / 180), 12 - r * Math.cos((d * Math.PI) / 180)].map((v) => Number(v.toFixed(2))) as number[];
const arc = (a: number, b: number, r = 11): string => `M${P(a, r)}A${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${P(b, r)}`;
const dot = (d: number, r: number, c = "fill", R = 11): ReactNode => {
	const [x, y] = P(d, R) as [number, number];
	return <circle key={`${d}-${r}-${c}`} cx={x} cy={y} r={r} className={c} />;
};
const full = (c = ""): ReactNode => <circle cx="12" cy="12" r="11" pathLength="100" className={c} />;
const head = (d: number): ReactNode => {
	const a = P(d - 13, 13.6);
	const b = P(d + 7, 11);
	const c = P(d - 13, 8.9);
	return <path key={`head-${d}`} d={`M${a}L${b}L${c}Z`} className="fill" />;
};
const tail = (): ReactNode => {
	const a = P(119, 11.6);
	const b = P(135, 15.6);
	const c = P(151, 11.6);
	return <path d={`M${a}L${b}L${c}Z`} className="fill" strokeLinejoin="round" />;
};
const wave = (a: number, b: number, n: number, amp: number): string => {
	let out = "";
	const N = n * 2;
	for (let i = 0; i <= N; i += 1) {
		const d = a + ((b - a) * i) / N;
		const r = 11 + (i === 0 || i === N ? 0 : i % 2 ? amp : -amp);
		out += `${i ? "L" : "M"}${P(d, r)}`;
	}
	return out;
};

const svg = (inner: ReactNode, cls = "", style?: StyleVars): ReactNode => (
	<svg className={cn("agent-face-ring", cls)} viewBox="0 0 24 24" style={style} aria-hidden="true">
		{inner}
	</svg>
);

const clampSubagents = (n: number | undefined): number => Math.max(1, Math.min(3, Math.trunc(n ?? 3)));

/** Exact ring geometry for all fourteen states. */
export function AgentRingGlyph({ ring, subagents }: { ring: AgentRing; subagents?: number }): ReactNode {
	switch (ring) {
		case "approve":
			return svg(
				<>
					{full("heavy")}
					{dot(45, 3.5, "gap")}
				</>,
				"m",
			);
		case "ask":
			return svg(
				<>
					{full("heavy")}
					{tail()}
				</>,
				"m",
			);
		case "cutoff":
			return (
				<>
					{svg(<path d={arc(24, 156)} className="heavy" strokeLinecap="round" />, "m", { "--reach": "-5%" })}
					{svg(<path d={arc(204, 336)} className="heavy" strokeLinecap="round" />, "m", { "--reach": "5%" })}
				</>
			);
		case "failed":
			return svg(
				<>
					<path d={arc(53, 217)} className="heavy" transform="translate(1.1 -1.1)" />
					<path d={arc(233, 397)} className="heavy" transform="translate(-1.1 1.1)" />
				</>,
			);
		case "done":
			return svg(full(), "m");
		case "stalled":
			return svg(<circle cx="12" cy="12" r="11" pathLength="100" strokeDasharray="4 3.143" />, "m");
		case "retry":
			return svg(
				<>
					<path d={arc(10, 128)} />
					{head(134)}
					<path d={arc(190, 308)} />
					{head(314)}
				</>,
				"m",
			);
		case "delegate": {
			const dots = [[60, 2.3], [29, 1.9], [3, 1.6]].slice(0, clampSubagents(subagents));
			return (
				<>
					{svg(full("track"))}
					{svg(<>{dots.map(([d, r]) => dot(d!, r!))}</>, "m")}
				</>
			);
		}
		case "edit":
			return (
				<>
					{svg(full("track"))}
					{svg(
						<>
							<path d={arc(-90, 96)} className="heavy" strokeLinecap="round" />
							{[122, 146, 170, 194].map((d) => dot(d, 1.15))}
						</>,
						"m",
					)}
				</>
			);
		case "run":
			return svg(<circle cx="12" cy="12" r="11" pathLength="100" className="gear" strokeDasharray="7 5.5" strokeDashoffset="3.5" />, "m");
		case "think":
			return (
				<>
					{svg(full("track"))}
					{svg(
						<>
							<path d={arc(0, 36)} style={{ stroke: withAlpha("currentColor", 30) }} />
							<path d={arc(36, 72)} style={{ stroke: withAlpha("currentColor", 60) }} />
							<path d={arc(72, 126)} strokeLinecap="round" />
						</>,
						"m",
					)}
				</>
			);
		case "queued":
			return svg(
				<>
					{dot(156, 1.7)}
					{dot(180, 1.7)}
					{dot(204, 1.7)}
				</>,
				"m",
			);
		case "quota":
			return (
				<>
					{svg(<path d={arc(-128, 128)} strokeLinecap="round" style={{ stroke: withAlpha("currentColor", 75) }} />)}
					{svg(
						<>
							<path d={arc(-150, -112)} className="gear" strokeLinecap="round" />
							{dot(-150, 2.4)}
						</>,
						"m",
					)}
				</>
			);
		case "network":
			return (
				<>
					{svg(<path d={arc(142, 398)} className="heavy" strokeLinecap="round" />)}
					{svg(<path d={wave(50, 130, 4, 2.1)} strokeLinejoin="miter" strokeLinecap="round" />, "m")}
				</>
			);
	}
}

const FINITE_RINGS: ReadonlySet<AgentRing> = new Set(["approve", "ask", "cutoff", "quota", "network"]);
const FINITE_TOTAL_MS = 25 * 4_800;
const LIVE_TOOL_RINGS: ReadonlySet<AgentRing> = new Set(["edit", "run", "retry"]);
const LIVE_DEBOUNCE_MS = 180;
const LIVE_MIN_DWELL_MS = 1_800;

/** Debounces live tool phases and holds each at least 1.8 s before snapping back; freezes while `held`. */
function useDebouncedRing(incoming: AgentRing | undefined, held: boolean, identity: string): AgentRing | undefined {
	const [shown, setShown] = useState<AgentRing | undefined>(incoming);
	const shownRef = useRef<AgentRing | undefined>(incoming);
	const identityRef = useRef(identity);
	const changedAtRef = useRef(Date.now());
	const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	// Identity change (e.g. warm switch to another agent): drop all dwell/hold state synchronously.
	useEffect(() => {
		if (identityRef.current === identity) return;
		identityRef.current = identity;
		clearTimeout(timerRef.current);
		timerRef.current = undefined;
		changedAtRef.current = Date.now();
		shownRef.current = incoming;
		setShown(incoming);
	}, [identity, incoming]);
	useEffect(() => {
		if (identityRef.current !== identity) return;
		if (held) {
			clearTimeout(timerRef.current);
			return;
		}
		if (incoming === shownRef.current) {
			clearTimeout(timerRef.current);
			return;
		}
		const now = Date.now();
		let delay = 0;
		if (incoming !== undefined && LIVE_TOOL_RINGS.has(incoming)) delay = LIVE_DEBOUNCE_MS;
		if (shownRef.current !== undefined && LIVE_TOOL_RINGS.has(shownRef.current)) {
			delay = Math.max(delay, LIVE_MIN_DWELL_MS - (now - changedAtRef.current));
		}
		if (delay <= 0) {
			changedAtRef.current = now;
			shownRef.current = incoming;
			setShown(incoming);
			return;
		}
		timerRef.current = setTimeout(() => {
			changedAtRef.current = Date.now();
			shownRef.current = incoming;
			setShown(incoming);
		}, delay);
		return () => clearTimeout(timerRef.current);
	}, [incoming, held, identity]);
	useEffect(() => () => clearTimeout(timerRef.current), []);
	if (identityRef.current !== identity) return incoming;
	return shown;
}

function useLiveTelemetry(
	agent: AgentInfo,
	node: string | undefined,
	telemetrySource: AgentTelemetrySource | undefined,
): AgentTelemetrySnapshot | undefined {
	const [, setTick] = useState(0);
	useEffect(() => {
		if (!telemetrySource || !node) return;
		return telemetrySource.subscribe(node, agent.agentId, () => setTick((v) => v + 1));
	}, [telemetrySource, node, agent.agentId]);
	const live = telemetrySource && node ? telemetrySource.get(node, agent.agentId) : undefined;
	return live ?? agent.telemetry;
}

export interface FaceDiscProps {
	dim: 16 | 24 | 28 | 32 | 42;
	/** `off`: the picture fills the disc, without a ring or a cut. */
	ring?: AgentRing | "off" | undefined;
	/** Dots of the `delegate` ring, 1 to 3. */
	subagents?: number | undefined;
	style?: CSSProperties | undefined;
	className?: string | undefined;
	/** The picture, and what stands around it when there is no ring. */
	children: ReactNode;
	[data: `data-${string}`]: string | undefined;
}

/** The circle that agents and Bots share: the cut in its ground, the picture and the ring. */
export function FaceDisc({ dim, ring, subagents, style, className, children, ...data }: FaceDiscProps) {
	return (
		<span
			className={cn("agent-face", className)}
			data-size={dim}
			data-ring={ring ?? "rest"}
			{...data}
			style={style}
			aria-hidden="true"
			onAnimationStart={syncPhase}
		>
			{ring !== "off" && <span className="agent-face-cut" />}
			{children}
			{ring && ring !== "off" ? <AgentRingGlyph ring={ring} {...(subagents !== undefined ? { subagents } : {})} /> : null}
		</span>
	);
}

/** One tile of an avatar pack inside the circle. */
export function FaceSprite({ packId, sheet, slot }: { packId: string; sheet: string; slot: number }) {
	return <span className="agent-face-art" style={avatarSpriteStyle(sheet, slot)} data-avatar-pack={packId} data-avatar-slot={slot} />;
}

const defaultPlacement = (agent: AgentInfo): Placement => ({
	section: agentRawSection(agent),
	since: agent.createdAt ?? Date.now(),
	changedAt: agent.updatedAt ?? agent.createdAt ?? Date.now(),
	held: false,
	stale: false,
});

export function AgentFace({
	agent,
	placement,
	node,
	dim,
	size,
	ring: ringMode = "live",
	offline = false,
	packOverride,
	telemetrySource,
	telemetrySnapshot,
	disableTelemetrySubscription = false,
	identityKey,
	className,
}: AgentFaceProps) {
	const resolvedDim = dim ?? size ?? 24;
	const { activeId, sheet } = useAvatarPackState();
	const ringOff = ringMode === "off";
	const liveTelemetry = useLiveTelemetry(agent, node, disableTelemetrySubscription || ringOff ? undefined : telemetrySource);
	const telemetry = telemetrySnapshot !== undefined ? telemetrySnapshot : (liveTelemetry ?? agent.telemetry);
	const effectiveAgent = telemetry === agent.telemetry ? agent : { ...agent, telemetry };
	const effectivePlacement = placement ?? defaultPlacement(agent);
	const identity = identityKey ?? `${node ?? ""}\u0000${agent.agentId}`;
	const incomingRing = ringOff ? undefined : ringOf(effectiveAgent, effectivePlacement, effectivePlacement.section);
	const ring = useDebouncedRing(incomingRing, effectivePlacement.held, identity);
	const [fresh, setFresh] = useState(false);
	const previousRing = useRef<AgentRing | undefined>(undefined);
	const freshIdentity = useRef(identity);
	useEffect(() => {
		if (freshIdentity.current !== identity) {
			freshIdentity.current = identity;
			previousRing.current = undefined;
			setFresh(false);
			return;
		}
		const previous = previousRing.current;
		previousRing.current = ring;
		if (previous === undefined || previous === ring) {
			if (ring !== "failed" && ring !== "done") setFresh(false);
			return;
		}
		setFresh(ring === "failed" || ring === "done");
	}, [identity, ring]);

	const packSheet = packOverride === "model" || activeId === "model" ? undefined : sheet;
	const slot = avatarSlot(agent.face, agent.agentId);
	let art: ReactNode;
	if (packSheet) {
		art = <FaceSprite packId={activeId} sheet={packSheet} slot={slot} />;
	} else {
		const bare = bareModelOf(agent.model);
		const maker = bare ? modelMaker(bare) : undefined;
		const logoMaker = maker && isModelLogoMaker(maker) ? maker : undefined;
		let content: ReactNode;
		if (logoMaker) content = <ModelLogo maker={logoMaker} dim={18} />;
		else if (bare) content = <span className="agent-face-letter">{[...bare][0]?.toUpperCase()}</span>;
		else content = <Sparkles {...uiIcon(14)} className="text-subtle" />;
		art = (
			<span className="agent-face-art" data-avatar-pack="model" data-face-art="">
				{content}
			</span>
		);
	}

	const vars: StyleVars = {};
	if (ring && FINITE_RINGS.has(ring)) {
		const elapsed = Math.max(0, Date.now() - effectivePlacement.since);
		vars["--ring-delay"] = `-${Math.min(elapsed, FINITE_TOTAL_MS)}ms`;
	}

	return (
		<FaceDisc
			dim={resolvedDim}
			ring={ringOff ? "off" : ring}
			subagents={agent.subagents}
			style={vars}
			className={className}
			data-agent-face=""
			{...(offline && !ringOff ? { "data-offline": "" } : {})}
			{...(fresh ? { "data-fresh": "" } : {})}
		>
			{art}
		</FaceDisc>
	);
}
