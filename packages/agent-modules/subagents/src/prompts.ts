/**
 * prompts.ts — System prompt builder for subagents.
 */

import type { AgentConfig, EnvInfo } from "./types.js";

export interface PromptExtras {
	memoryBlock?: string;
	skillBlocks?: { name: string; content: string }[];
	worktreeBase?: string;
	workflowChild?: boolean;
	delegationGuideline?: boolean;
}

/** Build the system prompt for an agent in `"replace"` or `"append"` mode. */
export function buildAgentPrompt(
	config: AgentConfig,
	cwd: string,
	env: EnvInfo,
	parentSystemPrompt?: string,
	extras?: PromptExtras,
	options?: { addendumOnly?: boolean },
): string {
	const activeAgentTag = `<active_agent name="${config.name}"/>\n\n`;

	const envBlock = `# Environment
Working directory: ${cwd}
${env.isGitRepo ? `Git repository: yes\nBranch: ${env.branch}` : "Not a git repository"}
Platform: ${env.platform}`;

	const worktreeBlock = extras?.worktreeBase
		? `\n\n<worktree_isolation>
Your working directory is an isolated git worktree copy of ${extras.worktreeBase}.
Work only inside it — never in ${extras.worktreeBase}, even if other instructions name that path as your working directory.
</worktree_isolation>`
		: "";

	const workflowBlock = extras?.workflowChild
		? `\n\n<workflow_child>
Your final message IS the return value of this task. A workflow script captures it and passes it to the next stage; no person reads it.
Return only the answer, in exactly the shape the prompt asks for — no preamble, no summary of what you did, no offer to continue.
</workflow_child>`
		: "";

	const delegationBlock = extras?.delegationGuideline
		? "\n\nYou are already the dedicated agent for this task. Do the work directly — do not re-delegate your entire assignment to another single subagent."
		: "";

	const extraSections: string[] = [];
	if (extras?.memoryBlock) extraSections.push(extras.memoryBlock);
	if (extras?.skillBlocks?.length) {
		for (const skill of extras.skillBlocks) extraSections.push(`\n# Preloaded Skill: ${skill.name}\n${skill.content}`);
	}
	const extrasSuffix = extraSections.length > 0 ? `\n\n${extraSections.join("\n")}` : "";

	if (config.promptMode === "append") {
		const identity = parentSystemPrompt || genericBase;
		const bridge = `<sub_agent_context>
You are operating as a sub-agent invoked to handle a specific task.
- Use the read tool instead of cat/head/tail
- Use the edit tool instead of sed/awk
- Use the write tool instead of echo/heredoc
- Use the find tool instead of bash find/ls for file search
- Use the grep tool instead of bash grep/rg for content search
- Make independent tool calls in parallel
- Use absolute file paths
- Do not use emojis
- Be concise but complete
</sub_agent_context>`;

		const customSection = config.systemPrompt?.trim() ? `\n\n<agent_instructions>\n${config.systemPrompt}\n</agent_instructions>` : "";

		const addendum = `${bridge}\n\n${activeAgentTag}${envBlock}${worktreeBlock}${workflowBlock}${delegationBlock}${customSection}${extrasSuffix}`;
		if (options?.addendumOnly) return addendum;
		// Place parent prompt verbatim first to preserve KV prompt-prefix caching.
		return `${identity}\n\n${addendum}`;
	}

	const replaceHeader = `You are a pi coding agent sub-agent.
You have been invoked to handle a specific task autonomously.

${envBlock}`;

	return `${activeAgentTag}${replaceHeader}${worktreeBlock}${workflowBlock}${delegationBlock}\n\n${config.systemPrompt}${extrasSuffix}`;
}

/** Return the portion of the parent's rendered prompt before its `<skills>` / `<cwd>` sections. */
export function inheritableParentPrompt(rendered: string, cwd: string): string {
	const cwdAt = rendered.lastIndexOf(`\n\n<cwd>\n${cwd.replace(/\\/g, "/")}\n</cwd>`);
	if (cwdAt < 0) return rendered;
	const head = rendered.slice(0, cwdAt);
	if (!head.endsWith("\n</skills>")) return head;
	const skillsAt = head.lastIndexOf("\n\n<skills>\n");
	return skillsAt < 0 ? head : head.slice(0, skillsAt);
}

const genericBase = `# Role
You are a coding agent for complex, multi-step tasks.
You have full access to read, write, edit files, and execute commands.
Do what has been asked; nothing more, nothing less.`;
