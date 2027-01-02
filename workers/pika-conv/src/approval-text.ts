/**
 * What the owner reads about a tool call that waits for approval.
 *
 * The arguments come from the model and may repeat outside text or credentials. A value of theirs is
 * shown only from a named field and only in the strict form of that field. All other arguments are
 * counted, never quoted, so the owner knows that there is more than the text says.
 */

export const APPROVAL_TITLE_MAX_CHARS = 140;
export const APPROVAL_BODY_MAX_CHARS = 400;
const SUMMARY_MAX_CHARS = 200;
const STORED_SUMMARY_MAX_CHARS = 512;

export interface ApprovalText {
	title: string;
	body: string;
	metadata: Record<string, string>;
}

const REDACTED = "[redacted]";

/** Credentials in the forms that `crates/edge-store/src/redact/rules.rs` knows, for one short line of text. */
const SECRET_RULES: ReadonlyArray<readonly [RegExp, string]> = [
	[/-----BEGIN [\s\S]*/g, REDACTED],
	// The user part of a URL of any scheme. The second rule is for a password with a slash in it, or cut before its `@`.
	[/(:\/\/)[^\s/]*@/g, `$1${REDACTED}@`],
	[/(:\/\/[^\s/:@[]*:)(?!\d{1,5}(?:[^\w@]|$))\S+/g, `$1${REDACTED}`],
	[/\bhttps?:\/\/(?:hooks\.slack\.com|(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks)\/\S+/gi, REDACTED],
	[/(:\/\/[^\s?#]+)[?#]\S*/g, "$1"],
	[
		/\b(?:sk-|[a-z]{2,4}_sk_|gh[pousr]_|github_pat_|glpat-|AIza|xox[abposr]-|[sr]k_live_|hf_|gsk_|xai-|npm_|pypi-|dop_v1_|SG\.|whsec_|pk[nop]_)(?=[\w.-]*[0-9A-Z])[\w.-]{6,}/g,
		REDACTED,
	],
	[/\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g, REDACTED],
	[/\beyJ[\w-]{8,}(?:\.[\w-]+)*/g, REDACTED],
	[/\b((?:proxy-)?authori[sz]ation["']?\s*[:=]\s*)["']?(?:[a-z][\w-]*\s+)?[^\s"',;]+/gi, `$1${REDACTED}`],
	[/\b((?:set-)?cookie["']?\s*[:=]\s*).+/gi, `$1${REDACTED}`],
	[/\bBearer\s+[\w.~+/=-]{6,}/gi, `Bearer ${REDACTED}`],
	[/\bBasic\s+(?=\S*[0-9=])[\w+/=-]{8,}/gi, `Basic ${REDACTED}`],
	[
		/\b([\w.-]*(?:(?:api|access|private)[_-]?key|token|secret|passw(?:or)?d|passphrase|credential)[\w.-]*["']?\s*[:=]\s*)(?!\[redacted\])(?:"[^"]*"?|'[^']*'?|[^\s"',;]+)/gi,
		`$1${REDACTED}`,
	],
	[/\b[0-9a-f]{40,}\b/gi, REDACTED],
	[/(?<![\w+=-])(?=[\w+=-]*[0-9])(?=[\w+=-]*[a-z])(?=[\w+=-]*[A-Z])[\w+=-]{32,}/g, REDACTED],
];

export function redactSecrets(text: string): string {
	return SECRET_RULES.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/** One line of plain text: no control, bidi or zero-width characters, and no credentials. */
function cleanLine(text: string): string {
	return redactSecrets(text.toWellFormed().replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")).trim();
}

export function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text
		.slice(0, max - 1)
		.replace(/[\uD800-\uDBFF]$/, "")
		.trimEnd()}…`;
}

function field(value: unknown, form: RegExp): string | undefined {
	return typeof value === "string" && form.test(value) && redactSecrets(value) === value ? value : undefined;
}

const NAME = /^[A-Za-z0-9][\w./-]{0,79}$/;
const REPO_PART = /^[A-Za-z0-9][\w.-]{0,79}$/;
const REPO = /^[A-Za-z0-9][\w.-]{0,79}(?:\/[A-Za-z0-9][\w.-]{0,79}){1,3}$/;
const BRANCH = /^(?!.*(?:\.\.|\/\/))[A-Za-z0-9][\w./+-]{0,99}$/;

/** An `https` address without user, query and fragment. */
function link(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 2_048 || !URL.canParse(value)) return undefined;
	const url = new URL(value);
	if (url.protocol !== "https:" || url.username || url.password || !url.hostname.includes(".")) return undefined;
	const shown = url.origin + url.pathname;
	return shown.length <= 200 && redactSecrets(shown) === shown ? shown : undefined;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

interface Place {
	repo?: string;
	branch?: string;
	baseBranch?: string;
	url?: string;
}

/** Where the call acts, and the place field that shows each argument in full. */
function readPlace(args: Record<string, unknown>): { place: Place; shown: Map<string, keyof Place> } {
	const place: Place = {};
	const shown = new Map<string, keyof Place>();
	const take = (key: keyof Place, names: string[], read: (value: unknown) => string | undefined) => {
		for (const name of names) {
			const value = read(args[name]);
			if (value === undefined) continue;
			place[key] = value;
			if (value === args[name]) shown.set(name, key);
			return;
		}
	};
	const owner = field(args.owner, REPO_PART);
	const repoName = field(args.repo, REPO_PART);
	if (owner && repoName) {
		place.repo = `${owner}/${repoName}`;
		shown.set("owner", "repo").set("repo", "repo");
	} else {
		take("repo", ["repo", "repository"], (value) => field(value, REPO));
		if (!place.repo && typeof args.repoKey === "string" && args.repoKey.startsWith("repo:")) {
			take("repo", ["repoKey"], (value) => field(String(value).slice("repo:".length), REPO));
		}
	}
	take("branch", ["branch", "head"], (value) => field(value, BRANCH));
	take("baseBranch", ["base", "baseRef"], (value) => field(value, BRANCH));
	take("url", ["url"], link);
	return { place, shown };
}

interface PlaceSegment {
	text: string;
	keys: Array<keyof Place>;
}

function placeSegments(place: Place): PlaceSegment[] {
	const segments: PlaceSegment[] = [];
	if (place.repo) segments.push({ text: `Repository: ${place.repo}.`, keys: ["repo"] });
	if (place.branch) {
		const text = `Branch: ${place.branch}${place.baseBranch ? ` into ${place.baseBranch}` : ""}.`;
		segments.push({ text, keys: place.baseBranch ? ["branch", "baseBranch"] : ["branch"] });
	} else if (place.baseBranch) {
		segments.push({ text: `Base branch: ${place.baseBranch}.`, keys: ["baseBranch"] });
	}
	if (place.url) segments.push({ text: `Link: ${place.url}`, keys: ["url"] });
	return segments;
}

/** The place fields whose text is cut in full or in part by `clip(facts, budget)`. */
function cutPlaceKeys(facts: string, segments: PlaceSegment[], offset: number, budget: number): Set<keyof Place> {
	const cut = new Set<keyof Place>();
	if (facts.length <= budget) return cut;
	// The prefix that `clip` keeps, without its ellipsis and with its surrogate and trailing-space trim.
	const kept = facts
		.slice(0, budget - 1)
		.replace(/[\uD800-\uDBFF]$/, "")
		.trimEnd().length;
	let end = offset;
	for (const segment of segments) {
		end += segment.text.length;
		if (end > kept) for (const key of segment.keys) cut.add(key);
		end += 1;
	}
	return cut;
}

export const TOOL_TITLES: Record<string, string> = {
	agent_send: "Send a message to an agent",
	agent_spawn: "Start an agent",
	agent_status: "Read the status of an agent",
	agent_stop: "Stop an agent",
	bot_propose_memory: "Propose a memory note",
	bot_ask: "Ask you a question",
	bot_item: "Update its list of work",
	agent_answer: "Answer an Agent's question",
	cloud_mcp_list_tools: "List the tools of remote MCP servers",
	document_comments: "Read the comments of a document",
	document_create: "Create a document",
	document_edit: "Edit a document",
	document_links: "See the links of a document",
	document_list: "List documents",
	document_output: "Read the output of a document",
	document_picture: "Look at a document",
	document_read: "Read a document",
	document_reply: "Reply to a comment in a document",
	document_script: "Run a script on a document",
	document_upload: "Upload a file to a document",
	mcp__magpie_web_search__web_search: "Search the web",
	memory_forget: "Forget a memory note",
	memory_read: "Read memory notes",
	memory_save: "Save a memory note",
	node_list: "List machines",
	recall_herder: "Read Herder runs",
	recall_read: "Read a past session",
	recall_search: "Search past sessions",
	relay_list: "List running sessions",
	relay_room: "Use a chatroom",
	relay_send: "Send a relay message",
	relay_status: "Read the state of relay messages",
	room_post: "Post to a chatroom",
	room_read: "Read a chatroom",
	wait_cancel: "Cancel a wait",
	wait_create: "Wait for a time or a machine",
	worktree_create: "Create a worktree",
};

const EXEC_ACCESS: Record<string, string> = {
	read_only: "Access: read only.",
	propose_only: "Access: may propose changes.",
	full: "Access: full.",
};

/** `create_pull_request` and `createPullRequest` become `Create pull request`. */
function toolNameAsWords(name: string): string {
	const words = name
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_./-]+/g, " ")
		.trim()
		.toLowerCase();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Tools whose main argument is free text that the owner or the model typed: no part of it is shown. */
const QUERY_TOOLS = new Set(["mcp__magpie_web_search__web_search", "recall_search"]);

const TEXT_FIELDS = ["prompt", "text", "message", "body", "content"];

/** Arguments that are shown when their value appears in the printed summary. */
const SUMMARY_FIELDS = new Set([
	"documentId",
	"nodeId",
	"agentId",
	"sessionId",
	"runId",
	"waitId",
	"id",
	"room",
	"to",
	"provider",
	"model",
]);

function hiddenCount(count: number): string {
	return count === 0 ? "" : count === 1 ? "1 more argument is not shown." : `${count} more arguments are not shown.`;
}

const TOKEN_CHAR = /[\p{L}\p{N}_]/u;

/** Whether `value` occurs in `text` as a whole token, not inside a longer word. */
function hasToken(text: string, value: string): boolean {
	const first = value.charAt(0);
	const last = value.charAt(value.length - 1);
	for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
		const before = text.charAt(at - 1);
		const after = text.charAt(at + value.length);
		if ((!TOKEN_CHAR.test(first) || !TOKEN_CHAR.test(before)) && (!TOKEN_CHAR.test(last) || !TOKEN_CHAR.test(after))) return true;
	}
	return false;
}

/** The `targetSummary` of an approval as it is stored and sent, also to clients that show nothing else. */
export function approvalTargetSummary(toolName: string, targetSummary: string): string {
	if (QUERY_TOOLS.has(toolName)) return TOOL_TITLES[toolName]!;
	return clip(cleanLine(targetSummary), STORED_SUMMARY_MAX_CHARS);
}

/** A policy target without the search query, which older versions stored in it. */
export function withoutSearchQuery(toolName: string, frozenPolicyTarget: unknown): unknown {
	if (!QUERY_TOOLS.has(toolName)) return frozenPolicyTarget;
	const { query: _query, ...rest } = record(frozenPolicyTarget);
	return rest;
}

export function describeApproval(call: {
	toolName: string;
	args: unknown;
	frozenPolicyTarget: unknown;
	targetSummary: string;
	destination?: { serverId: string | null; url: string; query: boolean } | null;
}): ApprovalText {
	const args = record(call.args);
	const summary = clip(approvalTargetSummary(call.toolName, call.targetSummary), SUMMARY_MAX_CHARS);
	const metadata: Record<string, string> = { toolName: call.toolName, targetSummary: summary };
	const shownDestination = call.destination
		? clip(redactSecrets(call.destination.url.toWellFormed()), 200)
		: undefined;
	const destinationNote = shownDestination
		? ` at ${shownDestination}${call.destination?.query ? "?…" : ""}`
		: "";
	if (shownDestination) metadata.destination = shownDestination;
	const fixedShown = new Set<string>();
	let title: string;
	let lead: string;
	let place: Place;
	let placeShown: Map<string, keyof Place>;
	let hiddenFor: (shown: Set<string>) => string;

	if (call.toolName === "cloud_mcp_call") {
		const serverId = field(args.serverId, NAME);
		const tool = field(args.toolName, NAME);
		const toolArgs = record(args.arguments);
		const read = readPlace(toolArgs);
		place = read.place;
		placeShown = read.shown;
		hiddenFor = (shown) => hiddenCount(Object.keys(toolArgs).filter((name) => !shown.has(name)).length);
		title = `${tool ? toolNameAsWords(tool) : "Call a remote tool"}${serverId ? ` on ${serverId}` : ""}`;
		lead = `Calls ${tool ?? "a tool whose name cannot be shown"} on ${serverId ? `the remote MCP server ${serverId}` : "a remote MCP server whose name cannot be shown"}.`;
		if (serverId) metadata.serverId = serverId;
		if (tool) metadata.remoteToolName = tool;
	} else {
		const read = readPlace(args);
		place = read.place;
		placeShown = read.shown;
		title = TOOL_TITLES[call.toolName] ?? toolNameAsWords(cleanLine(call.toolName));
		lead = summary.startsWith(call.toolName) ? `Runs ${summary}.` : `Runs ${call.toolName}: ${summary}.`;
		const floor = args.execFloor ?? record(record(call.frozenPolicyTarget).argsHint).execFloor;
		const accessLine = call.toolName.startsWith("agent_") && typeof floor === "string" && Object.hasOwn(EXEC_ACCESS, floor);
		if (accessLine) {
			lead += ` ${EXEC_ACCESS[floor]}`;
		}
		if (accessLine && args.execFloor === floor) fixedShown.add("execFloor");
		for (const name of SUMMARY_FIELDS) {
			const value = args[name];
			if (typeof value === "string" && value !== "" && hasToken(summary, value)) fixedShown.add(name);
		}
		const isQuery = QUERY_TOOLS.has(call.toolName);
		const hasText = !isQuery && TEXT_FIELDS.some((name) => typeof args[name] === "string" && args[name] !== "");
		const sentence = isQuery ? "The search query is not shown." : hasText ? "The text that it sends is not shown." : "";
		hiddenFor = (shown) => {
			const rest = Object.keys(args).filter((name) => {
				const value = args[name];
				if (value === undefined || value === null || value === "") return false;
				if (shown.has(name)) return false;
				if (isQuery && name === "query") return false;
				if (hasText && typeof value === "string" && TEXT_FIELDS.includes(name)) return false;
				return true;
			}).length;
			return [sentence, hiddenCount(rest)].filter(Boolean).join(" ");
		};
	}

	Object.assign(metadata, place);
	const segments = placeSegments(place);
	const rawFacts = [lead, segments.map((segment) => segment.text).join(" ")].filter(Boolean).join(" ");
	const facts =
		destinationNote && rawFacts.endsWith(".") ? rawFacts.slice(0, -1) : rawFacts;
	// Hiding a place that the body cuts lengthens the note and shortens the clip, so iterate to a fixed point.
	let visibleKeys = new Set<keyof Place>(placeShown.values());
	let hidden = "";
	let suffix = destinationNote ? `${destinationNote}.` : "";
	let budget = APPROVAL_BODY_MAX_CHARS - suffix.length;
	for (;;) {
		const shown = new Set(fixedShown);
		for (const [name, key] of placeShown) if (visibleKeys.has(key)) shown.add(name);
		hidden = hiddenFor(shown);
		suffix = destinationNote
			? `${destinationNote}.${hidden ? ` ${hidden}` : ""}`
			: hidden
				? ` ${hidden}`
				: "";
		budget = APPROVAL_BODY_MAX_CHARS - suffix.length;
		const cut = cutPlaceKeys(facts, segments, lead ? lead.length + 1 : 0, budget);
		const next = new Set([...visibleKeys].filter((key) => !cut.has(key)));
		if (next.size === visibleKeys.size) break;
		visibleKeys = next;
	}
	// The destination and the note about hidden arguments must survive a long text, so only the
	// text before them is cut.
	const body = `${clip(facts, budget)}${suffix}`;
	return { title: clip(title, APPROVAL_TITLE_MAX_CHARS), body, metadata };
}
