import type { DocCommand, DocPage } from "../src/docs/types.ts";

type Source = Pick<DocPage, "source" | "slug" | "title" | "description" | "section">;

const extensions = [
	["commit", "Commit", "Turn in-scope changes into a self-contained patch series."],
	["recap", "Recap", "Return to a session with its goal, decisions, and next step."],
	["continue-session", "Continue session", "Continue a pika-recorded session with optional instructions."],
	["agents-md", "Agents MD", "Check and improve agent context files."],
	["quality", "Quality", "Review for bugs, verify behavior, and clean up changed code."],
	["writer", "Writer", "Eight prompts for drafting, reviewing, and refining conference papers."],
	["agent-browser", "Agent Browser", "Automate web browsers with isolated per-session daemons and inline screenshots."],
	["agent-desktop", "Agent Desktop", "Automate native desktop apps with headless accessibility refs and inline screenshots."],
	["orchestration", "Orchestration", "Unified WorkerRuntime, git worktree auto-land, Swarm board, Herder verified runs, and opt-in Council deliberation."],
	["bot", "Bot", "Runtime-enforced Bot identity, permission modes, machine-change awareness, and structured memory and needs tools."],
	["goal", "Goal", "Work toward an objective within a session."],
	["molt", "Molt", "Start a fresh session keeping model and thinking level, or hand off work to a clean session."],
	["language", "Language", "Choose the response language for current and future sessions."],
	["spokesman", "Spokesman", "Optionally rewrite final replies with a secondary communicator model."],
	["session-name", "Session Name", "Name unnamed sessions automatically and refresh titles as context grows."],
	["scratch", "Scratch", "Keep side checkouts inside project closures, confirm external writes, and clean up with /scratch gc."],
	["processes", "Processes", "Run dev servers and background jobs with readiness notifications, logs, and /ps."],
	["fff", "FFF", "Search repository files and content with FFF-backed tools and @ file mentions."],
	["pika", "pika", "Capture sessions, relay messages, recall past work, and consolidate memory."],
	["magpie-provider", "Magpie provider", "Discover gateway models through a native Pi provider."],
] as const;

/** The complete publication boundary. Never discover content with a filesystem glob. */
export const DOC_SOURCES: readonly Source[] = [
	{ source: "README.md", slug: "overview", title: "Pi extensions", section: "Getting started", description: "Extensions, prompts, skills, and a theme for the Pi coding agent." },
	{ source: "docs/installation.md", slug: "installation", title: "Installation", section: "Getting started", description: "Install the collection, resolve duplicate packages, and connect optional services." },
	{ source: "docs/configuration.md", slug: "configuration", title: "Configuration", section: "Getting started", description: "Set appearance and language, connect services, and enable workflows." },
	...extensions.map(([directory, title, description]) => ({
		source: `packages/agent-modules/${directory}/README.md`, slug: `extensions/${directory}`, title, description, section: "Reference",
	})),
	{ source: "docs/guides/performance.md", slug: "guides/performance", title: "Performance", section: "Guides", description: "Measure performance and improve it with reproducible evidence." },
	{ source: "docs/guides/delegation.md", slug: "guides/delegation", title: "Delegation", section: "Guides", description: "Choose an individual agent, a scripted workflow, or a durable Herder run." },
	{ source: "docs/guides/code-review.md", slug: "guides/code-review", title: "Code review", section: "Guides", description: "Review changes, verify behavior, and apply focused cleanup." },
	{ source: "crates/pika-server/README.md", slug: "pika", title: "pika deployment", section: "pika", description: "Build, deploy, and operate the self-hosted pika service." },
	{ source: "docs/development.md", slug: "development", title: "Development", section: "Development", description: "Work on the collection and run its development checks." },
];

const commandEntries: [string, string, string][] = [
	["commit", "commit", "Commit existing changes as self-contained patches."],
	["recap", "recap", "Summarize the current session and next step."],
	["continue-session", "continue-session", "Continue a pika-recorded session with optional instructions."],
	["agents-md", "agents-md", "Review and improve agent context files."],
	["review", "quality", "Report correctness bugs, security issues, and regressions without editing."],
	["simplify", "quality", "Apply minimal, behavior-preserving cleanup."],
	["verify", "quality", "Verify behavior against acceptance criteria without repairs."],
	["deslop", "quality", "Remove unnecessary generated-looking code when evidence justifies it."],
	["conference-reviewer", "writer", "Write a scored conference-style review."],
	["evaluate", "writer", "Assess logical flow, structure, and readability."],
	["grammar-checker", "writer", "Proofread academic text in multiple passes."],
	["paper-validator", "writer", "Find missing evidence and weaknesses in a draft."],
	["polish", "writer", "Refine academic prose while preserving LaTeX."],
	["selection", "writer", "Suggest three scored word or phrase candidates."],
	["summary", "writer", "Summarize a section while retaining its claims."],
	["validation", "writer", "Evaluate a marked word or phrase."],
	["agent-browser", "agent-browser", "Inspect active browser sessions, close daemons, or run diagnostics."],
	["agent-desktop", "agent-desktop", "Inspect desktop sessions, close tracked sessions, check permissions, or run diagnostics."],
	["agents", "orchestration", "Inspect worker roles, session worker status, and per-role model overrides."],
	["council", "orchestration", "Convene the three-model technical council on an architectural or design question."],
	["swarm", "orchestration", "Toggle swarm mode, inspect or clear the swarm board, or set the default."],
	["herder", "orchestration", "Start or manage a verified coding run."],
	["herder-improve", "orchestration", "Audit a repository and choose improvements for a Herder run."],
	["herder-simplify", "orchestration", "Audit a repository and choose simplifications for a Herder run."],
	["goal", "goal", "Start and manage work toward an objective."],
	["molt", "molt", "Start a fresh session with the current model and thinking level."],
	["handoff", "molt", "Have the model write a handover and continue in a fresh session."],
	["language", "language", "Choose the model's response language."],
	["spokesman", "spokesman", "Configure the secondary communicator model and rewrite mode."],
	["scratch", "scratch", "Inspect project scratch directories, manage external write rules, and run scratch garbage collection."],
	["ps", "processes", "List managed background processes, view logs, restart, or stop them."],
	["fff-health", "fff", "Inspect FFF sidecar, index, and database health."],
	["fff-rescan", "fff", "Trigger a fresh FFF file scan for the current workspace."],
	["fff-mode", "fff", "Show or switch the FFF tool and autocomplete mode."],
	["pika", "pika", "Inspect upload status or configure repository project identity."],
	["relay", "pika", "Check relay status, send messages, join or leave rooms, or toggle relay for this session."],
	["memory", "pika", "Check memory dream status, start or stop a dream, or view the memory log."],
	["magpie-refresh", "magpie-provider", "Refresh the gateway's model catalog."],
	["magpie-native-compaction", "magpie-provider", "Check whether native compaction is enabled for the selected model."],
	["fast", "magpie-provider", "Toggle priority Fast mode for eligible Magpie Responses models."],
	["magpie-auto-continue", "magpie-provider", "Inspect, toggle, cancel, or resume automatic retry after a quota reset."],
];

export const DOC_COMMANDS: DocCommand[] = commandEntries.map(([command, extension, description]) => ({
	command: `/${command}`, extension, description, slug: `extensions/${extension}`,
}));
