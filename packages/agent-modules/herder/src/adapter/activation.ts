import { join } from "node:path";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { auditSkillDir, PROMPT_TYPE, SKILL_PATH, SKILLS_DIR } from "./prompts.ts";
import { FOLLOW_UP_TYPE } from "./session.ts";
import { hasStandingGrants } from "./standing.ts";

export const HERDER_TOOL_NAMES = [
	"herder_run", "herder_workflow", "herder_step", "herder_integrate",
	"herder_check", "herder_verify", "herder_deliver", "herder_pick_findings",
] as const;

export const SKILL_LOCATIONS_MESSAGE = "herder:skill-locations";
export const HERDER_MENTION_RE = /\bherder(?:[-_][a-z_]+)?\b/i;

const ACTIVE_BRANCH_TYPES = new Set<string>([PROMPT_TYPE, FOLLOW_UP_TYPE, SKILL_LOCATIONS_MESSAGE]);

const skillLocationsContent = () => [
	"Herder skills (read SKILL.md only when running that workflow):",
	`- herder: ${SKILL_PATH}`,
	`- herder-improve: ${join(auditSkillDir("improve"), "SKILL.md")}`,
	`- herder-simplify: ${join(auditSkillDir("simplify"), "SKILL.md")}`,
].join("\n");

export function activateHerderTools(pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">): void {
	if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
	const active = pi.getActiveTools();
	if (HERDER_TOOL_NAMES.every((name) => active.includes(name))) return;
	pi.setActiveTools([...new Set([...active, ...HERDER_TOOL_NAMES])]);
}

function hasHerderBranchState(branch: readonly SessionEntry[] | undefined): boolean {
	return !!branch?.some(
		(e) =>
			((e.type === "custom" || e.type === "custom_message") && ACTIVE_BRANCH_TYPES.has(e.customType)) ||
			(e.type === "custom" && e.customType === "pi-extensions.command" && (e.data as { extension?: unknown } | undefined)?.extension === "herder") ||
			(e.type === "message" && e.message.role === "toolResult" && typeof e.message.toolName === "string" && e.message.toolName.startsWith("herder_")),
	);
}

function hasSkillLocationsSinceCompaction(branch: readonly SessionEntry[] | undefined): boolean {
	if (!branch) return false;
	const lastCompaction = branch.findLastIndex((e) => e.type === "compaction");
	return (lastCompaction >= 0 ? branch.slice(lastCompaction + 1) : branch).some(
		(e) => e.type === "custom_message" && e.customType === SKILL_LOCATIONS_MESSAGE,
	);
}

export function registerActivation(pi: ExtensionAPI): void {
	if (typeof pi.on !== "function") return;
	const restore = (_event: unknown, ctx: { sessionManager?: { getBranch?: () => SessionEntry[] } }) => {
		if (hasStandingGrants() || hasHerderBranchState(ctx.sessionManager?.getBranch?.())) activateHerderTools(pi);
	};
	pi.on("session_start", restore);
	pi.on("session_tree", restore);
	const skillLocations = (branch: readonly SessionEntry[] | undefined) =>
		hasSkillLocationsSinceCompaction(branch)
			? undefined
			: { message: { customType: SKILL_LOCATIONS_MESSAGE, content: skillLocationsContent(), display: false } };

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType === "custom") {
			if (event.message.customType === PROMPT_TYPE || event.message.customType === FOLLOW_UP_TYPE) {
				activateHerderTools(pi);
				return undefined;
			}
			if (hasStandingGrants() || (typeof event.message.content === "string" && HERDER_MENTION_RE.test(event.message.content))) {
				activateHerderTools(pi);
				return skillLocations(ctx.sessionManager?.getBranch?.());
			}
			return undefined;
		}
		if (event.messageType === "user" && typeof event.prompt === "string" && HERDER_MENTION_RE.test(event.prompt)) {
			activateHerderTools(pi);
			return event.prompt.includes(SKILLS_DIR) ? undefined : skillLocations(ctx.sessionManager?.getBranch?.());
		}
		return undefined;
	});
}
