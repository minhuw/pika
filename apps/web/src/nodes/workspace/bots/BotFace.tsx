/**
 * `BotFace`: a Bot in the same circle as an agent. The picture says which Bot it is, never which model it runs on: with
 * the pack `model` it comes from the built-in desk-bots, otherwise from the pack of the owner. The ring says what the
 * Bot does; what waits for the owner stands beside it as a count.
 */
import { FaceDisc, FaceSprite } from "../../../components/AgentFace";
import { useAvatarPackState } from "../../../lib/avatarPacks";
import { BUILT_IN_AVATAR_PACKS } from "../../avatar-packs/customPackStore";
import type { AgentRing } from "../agentRing";
import type { BotFaceState } from "./botActivity";

const DESK_BOTS = BUILT_IN_AVATAR_PACKS.find((pack) => pack.id === "desk-bots");

const RING: Readonly<Record<BotFaceState, AgentRing | undefined>> = {
	delegating: "delegate",
	working: "think",
	idle: undefined,
	paused: undefined,
};

export interface BotFaceProps {
	botId: string;
	name: string;
	/** The tile of the sheet, from `botFaceSlots`. */
	slotIndex: number;
	state: BotFaceState;
	/** Agents that work for the Bot: one to three dots on the ring. */
	workingAgentCount?: number;
	dim?: 24 | 28 | 32 | 42;
	/** `off` says who and not what it does, as beside a message. */
	ring?: "live" | "off";
	className?: string;
}

export function BotFace({ botId, name, slotIndex, state, workingAgentCount = 1, dim = 24, ring: ringMode = "live", className }: BotFaceProps) {
	const { activeId, sheet: ownSheet } = useAvatarPackState();
	const packId = activeId === "model" ? "desk-bots" : activeId;
	const sheet = activeId === "model" ? DESK_BOTS?.spriteUrl : ownSheet;
	const ring = ringMode === "off" ? "off" : RING[state];
	return (
		<FaceDisc dim={dim} ring={ring} subagents={workingAgentCount} className={className} data-bot-face={botId} data-bot-state={state}>
			{sheet ? (
				<FaceSprite packId={packId} sheet={sheet} slot={slotIndex} />
			) : (
				// The pack of the owner is still being read. Another picture here would change under the eye.
				<span className="agent-face-art">
					<span className="agent-face-letter">{[...name.trim()][0]?.toUpperCase()}</span>
				</span>
			)}
			{ring ? null : (
				<svg className="agent-face-ring bot-face-outline" viewBox="0 0 24 24" data-bot-face-outline="">
					<circle cx="12" cy="12" r="11" />
				</svg>
			)}
		</FaceDisc>
	);
}
