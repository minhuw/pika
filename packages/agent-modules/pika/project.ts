import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../host-context.ts";
import { writeFileAtomic } from "./atomic-write.ts";
import { checkDaemonAccess } from "./config.ts";
import { inspectRepository, PROJECT_CONFIG, type ProjectConfig, type RepositoryState, validProjectName } from "./repository.ts";
import { cwdOf, errorText, isChildLink, isConversation, isErrno, omitUndefined } from "./util.ts";

const NAME_CHOICE = "None of these: I'll type a project name";
const PROJECT_STATE_KEY = "pika.project";
interface Shared { asking: Set<string>; declined: Set<string> }
const shared = (host: AgentHostContext): Shared =>
	host.getOrCreateState<Shared>(PROJECT_STATE_KEY, () => ({ asking: new Set(), declined: new Set() }));

export type IdentityChanged = (ctx: ExtensionContext) => Promise<void>;

/** Creates `dir` with a `.gitignore` of `*`, never touching an existing `.gitignore`. */
export async function ensureIgnoredDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" }).catch((error: unknown) => {
		if (!isErrno(error, "EEXIST")) throw error;
	});
}

async function writeProjectConfig(checkout: string, config: ProjectConfig): Promise<string> {
	const file = join(checkout, PROJECT_CONFIG);
	await ensureIgnoredDir(dirname(file));
	await writeFileAtomic(file, `${JSON.stringify(config, null, "\t")}\n`, { sync: false });
	return file;
}

function describeIdentity(state: RepositoryState): string {
	const { project, repository } = state.info;
	if (!project) return "it is not in a git repository pika can name";
	const where = repository ? `project ${project}, identified by ${repository}` : `project ${project} on this device only (it has no remote URL)`;
	const why = state.config && state.checkout ? `saved in ${join(state.checkout, PROJECT_CONFIG)}` : "from its remotes: origin, else the only remote";
	return `${where}; ${why}`;
}

async function askName(ui: ExtensionUIContext, folder: string, fallback: string): Promise<string | undefined> {
	let title = `pika: project name for ${folder}? (Enter = "${fallback}") Your sessions and memory here are grouped under it.`;
	for (;;) {
		const answer = await ui.input(title, fallback);
		if (answer === undefined) return undefined;
		const typed = answer.trim() || fallback;
		const name = validProjectName(typed);
		if (name) return name;
		title = `pika: "${typed}" can't be a project name (no / or \\, not . or .., at most 255 bytes). Project name for ${folder}? (Enter = "${fallback}")`;
	}
}

async function askIdentity(ui: ExtensionUIContext, state: RepositoryState, current?: string): Promise<ProjectConfig | undefined> {
	const folder = state.folder!;
	const candidates = state.remotes.filter((remote) => remote.url);
	if (candidates.length) {
		const title = current
			? `pika: which remote identifies ${folder}? (now: ${current})`
			: state.question === "stale"
				? `pika: which remote identifies ${folder} now? The saved one, "${state.config?.remote}", is gone or has no web URL.`
				: `pika: which remote identifies ${folder}? It has several and none is "origin"; your sessions and memory here are grouped under its URL.`;
		const options = candidates.map((remote) => `${remote.name}  ${remote.url}`);
		const choice = await ui.select(title, [...options, NAME_CHOICE]);
		if (choice === undefined) return undefined;
		const index = options.indexOf(choice);
		if (index >= 0) return omitUndefined<ProjectConfig>({ remote: candidates[index]!.name, project: state.config?.project || undefined });
	}
	const name = await askName(ui, folder, state.config?.project ?? folder);
	return name === undefined ? undefined : { remote: null, project: name };
}

async function save(ctx: ExtensionContext, cwd: string, checkout: string, config: ProjectConfig, changed: IdentityChanged): Promise<void> {
	let file: string;
	try { file = await writeProjectConfig(checkout, config); }
	catch (error) {
		ctx.ui.notify(`pika: could not save ${join(checkout, PROJECT_CONFIG)}: ${errorText(error)}. Nothing changed.`, "error");
		return;
	}
	const state = await inspectRepository(cwd);
	await changed(ctx).catch(() => undefined);
	ctx.ui.notify(
		`pika: this repository is now ${describeIdentity(state)}.\nSaved to ${file}, which git ignores; /pika project changes it. Uploads and memory tools use it now; a memory index this session already loaded stays until a new session.`,
		"info",
	);
}

export async function projectCommand(
	ctx: ExtensionCommandContext,
	changed: IdentityChanged,
	host: AgentHostContext = createAgentHostContext(),
): Promise<void> {
	if (isConversation(host)) { ctx.ui.notify("pika: conversation sessions are not associated with a project.", "info"); return; }
	const cwd = cwdOf(ctx);
	const state = await inspectRepository(cwd);
	const current = describeIdentity(state);
	if (!state.info.project) { ctx.ui.notify(`pika: ${cwd} is not in a git repository pika can name, so it has no project.`, "info"); return; }
	if (!state.checkout) {
		ctx.ui.notify(`pika: this repository is ${current}. It has no main checkout (a bare repository or a submodule) to keep ${PROJECT_CONFIG} in.`, "info");
		return;
	}
	if (!ctx.hasUI) { ctx.ui.notify(`pika: this repository is ${current}. Run /pika project in an interactive session to change it.`, "info"); return; }
	shared(host).declined.delete(state.checkout);
	const config = await askIdentity(ctx.ui, state, current);
	if (!config) { ctx.ui.notify("pika: nothing changed.", "info"); return; }
	await save(ctx, cwd, state.checkout, config, changed);
}

export function projectExtension(
	pi: ExtensionAPI,
	changed: IdentityChanged,
	host: AgentHostContext = createAgentHostContext(),
): void {
	let ended = false;

	async function ask(ctx: ExtensionContext, cwd: string): Promise<void> {
		const state = await inspectRepository(cwd);
		const checkout = state.checkout;
		if (!state.question || !checkout || ended) return;
		const { asking, declined } = shared(host);
		if (asking.has(checkout) || declined.has(checkout)) return;
		asking.add(checkout);
		try {
			const config = await askIdentity(ctx.ui, state);
			if (ended) return;
			if (!config) {
				declined.add(checkout);
				ctx.ui.notify(`pika: this repository stays ${describeIdentity(state)} for now. pika asks again when pi next starts here; /pika project answers now.`, "info");
				return;
			}
			await save(ctx, cwd, checkout, config, changed);
		} finally { asking.delete(checkout); }
	}

	pi.on("session_start", (_event, ctx) => {
		ended = false;
		if (isConversation(host) || ctx.mode !== "tui" || isChildLink(ctx)) return;
		const cwd = cwdOf(ctx);
		if (!checkDaemonAccess(host, cwd).ok) return;
		void ask(ctx, cwd).catch(() => undefined);
	});
	pi.on("session_shutdown", () => { ended = true; });
}
