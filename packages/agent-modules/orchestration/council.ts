/**
 * packages/agent-modules/orchestration/council.ts — Opt-in Council extension entry.
 *
 * Referenced by `AGENT_OPTIONAL_MODULES.council.entry` in `packages/agent-modules/manifest.ts`
 * and loaded strictly before `./pika/index.ts` when `"council"` is enabled.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCouncil } from "./src/council/index.ts";
import { getOrchestrationKernel } from "./src/kernel.ts";

export default function councilOptionalExtension(pi: ExtensionAPI): void {
	registerCouncil(pi, getOrchestrationKernel());
}

export {
	assertCouncilModelsAvailable,
	buildRound1Prompt,
	buildRound2Prompt,
	COUNCIL_MEMBER_IDS,
	COUNCIL_MEMBERS,
	COUNCIL_MENTION_RE,
	COUNCIL_REPORT_MESSAGE_TYPE,
	formatCouncilReport,
	registerCouncil,
	resolveCouncilMembers,
	rotatePeersForMember,
	scrubModelIdentity,
} from "./src/council/index.ts";
