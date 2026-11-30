/**
 * Canonical standalone Pika agent-module manifest.
 *
 * `AGENT_RUNTIME_MODULES` lists the 21 runtime modules loaded by Pi/agent-host
 * in order, with `./pika/index.ts` strictly last so payload capture runs last.
 *
 * `AGENT_SKILL_DIRS` lists the 6 static prompt/skill-only module directories
 * (no runtime entry point).
 */
export const AGENT_RUNTIME_MODULES = [
	"./magpie-provider/index.ts",
	"./goal/index.ts",
	"./molt/index.ts",
	"./language/index.ts",
	"./soul/index.ts",
	"./spokesman/index.ts",
	"./delegation/index.ts",
	"./selfdrive/index.ts",
	"./session-name/index.ts",
	"./autoresearch/index.ts",
	"./benchmark/index.ts",
	"./subagents/src/index.ts",
	"./council/index.ts",
	"./herder/index.ts",
	"./agent-browser/index.ts",
	"./agent-desktop/index.ts",
	"./agents-md/index.ts",
	"./fff/index.ts",
	"./workspace/index.ts",
	"./processes/index.ts",
	"./pika/index.ts",
] as const;

export const AGENT_SKILL_DIRS = [
	"./commit/prompts",
	"./continue-session/prompts",
	"./recap/prompts",
	"./quality/prompts",
	"./writer/prompts",
	"./ui-sdk/entry",
] as const;

export const AGENT_SKILLS = [
	"./herder/skills",
	"./ui-sdk/entry",
	"./agent-browser/skills",
	"./agent-desktop/skills",
] as const;

export const AGENT_PROMPTS = [
	"./commit/prompts/commit.md",
	"./continue-session/prompts/continue-session.md",
	"./recap/prompts/recap.md",
	"./quality/prompts/simplify.md",
	"./quality/prompts/review.md",
	"./quality/prompts/verify.md",
	"./quality/prompts/deslop.md",
	"./benchmark/prompts/benchmark.md",
	"./writer/prompts/conference-reviewer.md",
	"./writer/prompts/evaluate.md",
	"./writer/prompts/grammar-checker.md",
	"./writer/prompts/paper-validator.md",
	"./writer/prompts/polish.md",
	"./writer/prompts/selection.md",
	"./writer/prompts/summary.md",
	"./writer/prompts/validation.md",
	"./agents-md/prompts/agents-md.md",
] as const;
