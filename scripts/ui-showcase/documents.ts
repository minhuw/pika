/**
 * Seeded cloud documents for the Real-App 11-View Pika Lookbook harness.
 *
 * Uses `@pika/documents/memory` (the real document authority and client engine) to create:
 * - a rich-text release spec in Review mode with open proposals plus comment threads;
 * - a multi-file LaTeX paper with a saved version and later agent edits for the history diff;
 * - the release notes and the table of release blockers that the messages of View 10 refer to.
 *
 * Created only in `entry.tsx` (DEV build of the showcase entry); never part of any production bundle.
 */
import { createTextAnchor, sourceOf, textModule } from "../../packages/docs-text/src/index.ts";
import { addSourceFile, fileAnchor, latexModule, renameSourceFile, sourceFiles } from "../../packages/docs-source/src/index.ts";
import { createMemoryTables, type MemoryTables } from "../../packages/docs-table/src/memory/index.ts";
import type { AgentRef, DocumentSession } from "../../packages/documents/src/index.ts";
import { NOTES_EDIT, RELEASE_BLOCKERS_ID, RELEASE_NOTES, RELEASE_NOTES_ID } from "./release-documents";

export const TEXT_DOC_ID = "doc_Rs8pLm2QxV5tYb9KdN3wHc";
export const LATEX_DOC_ID = "doc_Ic6mGw4TzP7vXf2RjB8nLq";

const ATLAS: AgentRef = { sessionId: "sess-ag-review", name: "Atlas", nodeId: "macbook", agentId: "ag-review" };
const NOVA: AgentRef = { sessionId: "sess-ag-translate", name: "Nova", nodeId: "macbook", agentId: "ag-translate" };
const PIKA_DEV: AgentRef = { sessionId: "sess-bot-pika-dev", name: "Pika Dev", nodeId: "macbook", agentId: "bot_pika_dev" };
const ROOM_ATLAS: AgentRef = { sessionId: "sess-ag-clippy", name: "Atlas", nodeId: "linux-build-01", agentId: "ag-clippy" };

const TEXT_TITLE = "Pika 0.12.0 Release Spec — 资源回收与界面设计";

const TEXT_SOURCE = `# Pika 0.12.0 Release Spec — 资源回收与界面设计

Pika 0.12.0 将「资源回收」与「界面收敛」放进同一条发布列车：存储层按类回收孤儿对象，前端把分散的面板收拢为单一可导航的工作区。本文档由 owner 与 agent 共同维护，所有改动以建议形式出现在右侧边栏。

## 背景与目标

这一版围绕三条硬性约束展开：旧版 Desktop 与 pika-node 在滚动升级期间必须保持可读；Node Storage GC 不能删除任何仍被引用的对象；所有界面状态都要在 1920×1080 与手机宽度下可用。

- **按类回收（Class A / B / C）**：先在节点本地扫描，再提交 intent，最终由 sweep 统一清理。
- **30 天软删除保留**：文档与房间消息进入 Trash 后才允许 GC。
- **一本清单**：\`docs/specs/DESIGN_SYSTEM.md\` 保持唯一的设计规则来源。

## 1. 存储回收与 GC 边界

对象存储保持后端无关：本地使用文件系统，Cloudflare 使用 R2，二者的 key 生成规则完全一致。GC 扫描把候选对象分为“可清理”“需要人工确认”和“受保护”三类，任何一类都不会在 owner 确认前自动删除。

### Node Storage GC 面板

Nodes 页面新增 Node Storage GC 面板，展示 \`vm_stat\` 内存压力、孤儿对象数量与最近一次 sweep 的时间。面板只在节点在线且能力协商成功时出现，离线节点保留最后一次快照。

## 2. 界面与设计系统

共享 token 定义在 \`apps/web/src/styles.css\`，阴影只用于浮层，行与卡片之间以 1px hairline 分隔。左侧边栏是唯一导航场所，Needs you 卡片使用黄色作为“等待 owner”的唯一信号。

## 3. 风险与回滚

若 sweep 过程中发现校验和不匹配，任务会立即中止并保留 intent，等待下一次扫描重新确认。回滚只需关闭节点端的 GC 能力标记，所有已删除对象仍可在 30 天内从 R2 的版本桶恢复。
`;

const MAIN_TEX = `\\documentclass[11pt]{article}
\\usepackage{graphicx}
\\usepackage{booktabs}
\\usepackage{amsmath}
\\title{Pika: Object-Storage-Native Agents with Incremental Garbage Collection}
\\author{Minhu Wang \\and Pika Labs}
\\date{ICML 2026 submission}
\\begin{document}
\\maketitle
\\begin{abstract}
We present Pika, an agent workspace whose durable state lives entirely in object storage.
Incremental garbage collection keeps storage bounded while preserving every conversation and document.
\\end{abstract}
\\input{sections/intro}
\\input{sections/method}
\\input{sections/results}
\\bibliographystyle{plain}
\\bibliography{refs}
\\end{document}
`;

const INTRO_TEX = `\\section{Introduction}
Long-running agent sessions produce far more intermediate objects than useful history. Existing systems either delete eagerly, losing replayability, or keep everything and pay unbounded storage cost. Pika separates object lifecycles into three classes and sweeps them incrementally.
\\label{sec:intro}
`;

const METHOD_TEX = `\\section{Incremental Sweep}
We maintain a per-node intent log. A sweep pass reads the intent log, validates each candidate against live references, and only then unlinks objects from the store. The pass is idempotent: a torn intent is retried on the next tick.
\\label{sec:method}
`;

const RESULTS_TEX = `\\section{Results}
On a one-year corpus of 1.2M trajectory objects, incremental sweep keeps steady-state storage at 38\\% of the uncompressed baseline while adding less than 2\\% latency to normal writes.
\\label{sec:results}
`;

const REFS_BIB = `@inproceedings{pika2025,
  title={Pika: Durable Agent Workspaces},
  author={Wang, Minhu and Labs, Pika},
  booktitle={ICML},
  year={2025}
}
@article{durableobjects2024,
  title={Durable Objects at Scale},
  author={Cloudflare Research},
  journal={Systems Letters},
  year={2024}
}
`;

async function whenLive(session: DocumentSession, timeoutMs = 5_000): Promise<void> {
	const start = Date.now();
	while (session.connection.get().state !== "live") {
		if (Date.now() - start > timeoutMs) throw new Error(`document ${session.id} never became live`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** The address of the text block that contains `needle`, as given by the text module's read format. */
function textBlockAddress(doc: DocumentSession["doc"], needle: string): string {
	const read = textModule.read(doc, { maxBytes: 2_000_000 }).content;
	const blocks = [...read.matchAll(/^@(\S+) ~(\S+)\n([\s\S]*?)\n\n(?=@b|$)/gm)];
	const found = blocks.find((match) => match[3]!.includes(needle));
	if (!found) throw new Error(`text block containing ${JSON.stringify(needle)} not found`);
	return found[1]!;
}

function anchorOfText(session: DocumentSession, needle: string): ReturnType<typeof createTextAnchor> {
	const text = sourceOf(session.doc).toString();
	const at = text.indexOf(needle);
	if (at < 0) throw new Error(`text ${JSON.stringify(needle)} not found`);
	return createTextAnchor(session.doc, at, at + needle.length);
}

/** The two documents of View 10: notes with three open comments, last edited by Pika Dev, and a table with two rows. */
async function seedReleaseDocuments(memory: MemoryTables): Promise<void> {
	memory.seed({ id: RELEASE_BLOCKERS_ID, title: "Release blockers" });
	const blockers = memory.tableAgent(ROOM_ATLAS);
	const column = memory.table(RELEASE_BLOCKERS_ID).reads.describe().columns[0]!.id;
	const schema = blockers.editSchema(RELEASE_BLOCKERS_ID, [
		{ op: "update_column", column, name: "Blocker" },
		{ op: "add_column", name: "Owner", type: "text" },
		{ op: "add_column", name: "Status", type: "select", options: ["Open", "In progress"] },
	]);
	if (!schema.ok) throw new Error(`Release blockers: ${schema.message}`);
	const rows = blockers.editRows(RELEASE_BLOCKERS_ID, [
		{ insert: { Blocker: "Worker clippy gate after the latest commit", Owner: "Pika Dev", Status: "In progress" } },
		{ insert: { Blocker: "Desktop QA pass on macOS", Owner: "Juno", Status: "Open" } },
	]);
	if (!rows.ok) throw new Error(`Release blockers: ${JSON.stringify(rows.refused)}`);

	memory.add({ id: RELEASE_NOTES_ID, type: "text", title: "v0.12.0 release notes", source: RELEASE_NOTES.replace(NOTES_EDIT.after, NOTES_EDIT.before) });
	const session = memory.client.open(RELEASE_NOTES_ID);
	await whenLive(session);
	session.createThread(anchorOfText(session, "warm paper theme"), "Name the setting that switches it, or people will look for it.");
	session.createThread(anchorOfText(session, "Update Desktop and every node"), "Does the order matter here? 如果先升级节点会怎样？");
	session.createThread(anchorOfText(session, "An older server cannot open the file after that."), "Say how to go back: restore the copy and start 0.11 again.");
	await session.flush();
	session.close();
	memory.agent(PIKA_DEV).edit(RELEASE_NOTES_ID, [
		{
			op: "replace_text",
			address: textBlockAddress(memory.authority(RELEASE_NOTES_ID).doc, NOTES_EDIT.before),
			expected: NOTES_EDIT.before,
			content: NOTES_EDIT.after,
		},
	]);
}

export async function seedShowcaseDocuments(): Promise<{ memory: MemoryTables; docs: { text: string; latex: string } }> {
	let ago = 4 * 60_000;
	const memory = await createMemoryTables({ text: textModule, modules: [latexModule], now: () => Date.now() - ago });
	await seedReleaseDocuments(memory);
	ago = 0;
	memory.add({ id: LATEX_DOC_ID, type: "latex", title: "ICML 2026 — Pika GC", source: MAIN_TEX });
	memory.add({ id: TEXT_DOC_ID, type: "text", title: TEXT_TITLE, source: TEXT_SOURCE });

	// --- LaTeX paper: extra files, an initial saved version, then agent edits for the history diff.
	const latexAuthority = memory.authority(LATEX_DOC_ID);
	latexAuthority.doc.transact(() => {
		addSourceFile(latexAuthority.doc, "sections/intro.tex", INTRO_TEX, "sec-intro");
		addSourceFile(latexAuthority.doc, "sections/method.tex", METHOD_TEX, "sec-method");
		addSourceFile(latexAuthority.doc, "sections/results.tex", RESULTS_TEX, "sec-results");
		addSourceFile(latexAuthority.doc, "refs.bib", REFS_BIB, "refs");
		renameSourceFile(latexAuthority.doc, "main", "icml-2026-pika-gc.tex");
	});
	const latexSession = memory.client.open(LATEX_DOC_ID);
	await whenLive(latexSession);
	await latexSession.createVersion("ICML camera-ready · 46f1b6e");
	if (latexSession.review) await latexSession.review.setMode("review");
	const methodFile = sourceFiles(latexSession.doc).find((file) => file.path === "sections/method.tex");
	const methodText = methodFile?.text?.toString() ?? "";
	const labelAt = methodText.indexOf("\\label{sec:method}");
	if (methodFile?.text && labelAt >= 0) {
		const thread = latexSession.createThread(
			fileAnchor(methodFile, labelAt, labelAt + "\\label{sec:method}".length),
			"Keep this label stable for the rebuttal cross-references.",
		);
		await latexSession.flush();
		memory
			.agent(ATLAS)
			.reply(LATEX_DOC_ID, thread.id, "Will do — every \\ref{sec:method} in the rebuttal already points here.");
	}
	if (latexSession.review) await latexSession.review.setMode("direct");
	latexSession.close();
	// A direct edit (applied) so the saved version and the live source differ in History.
	memory.agent(ATLAS).edit(LATEX_DOC_ID, [
		{
			op: "replace",
			address: "sections/results.tex",
			expected: "steady-state storage at 38\\% of the uncompressed baseline while adding less than 2\\% latency to normal writes.",
			content: "steady-state storage at 31\\% of the uncompressed baseline while adding less than 1.4\\% latency to normal writes, and under 2\\% when a sweep runs concurrently with a live agent turn.",
		},
	]);
	// Review mode: an open proposal in sections/method.tex for the source editor view.
	const reviewSession = memory.client.open(LATEX_DOC_ID);
	await whenLive(reviewSession);
	if (reviewSession.review) await reviewSession.review.setMode("review");
	reviewSession.close();
	memory.agent(ATLAS).edit(LATEX_DOC_ID, [
		{
			op: "replace",
			address: "sections/method.tex",
			expected: "The pass is idempotent: a torn intent is retried on the next tick.",
			content: "The pass is idempotent: a torn intent is retried on the next tick, and every unlink is preceded by a checksum check against the R2 version bucket.",
		},
	]);

	// --- Rich-text release spec: Review mode, two agent proposals and three comment threads.
	const textSession = memory.client.open(TEXT_DOC_ID);
	await whenLive(textSession);
	if (textSession.review) await textSession.review.setMode("review");

	const backgroundThread = textSession.createThread(
		anchorOfText(textSession, "三条硬性约束"),
		"这三条顺序对吗？我想把「旧版保持可读」放到第一位，因为它决定 GC 能否在滚动升级期间运行。",
	);
	const gcThread = textSession.createThread(
		anchorOfText(textSession, "Node Storage GC"),
		"面板里是否也要显示最近一次 sweep 的耗时？目前只有时间点，回滚时不好判断。",
	);
	const rollbackThread = textSession.createThread(
		anchorOfText(textSession, "所有已删除对象仍可在 30 天内从 R2 的版本桶恢复"),
		"确认一下：版本桶本身也要纳入 30 天 TTL，否则回滚窗口会无限延长。",
	);
	await textSession.flush();
	memory.agent(ATLAS).reply(TEXT_DOC_ID, backgroundThread.id, "同意，把「旧版保持可读」提到第一位，并在下一段补一句滚动升级期间 GC 默认关闭。");
	memory.agent(NOVA).reply(TEXT_DOC_ID, gcThread.id, "可以，面板会补上耗时与释放字节数；回滚时按最后一次成功 sweep 的时间点判断。");
	memory.agent(NOVA).reply(TEXT_DOC_ID, rollbackThread.id, "对，版本桶使用独立的 30 天 TTL，过期后才会进入 Class C 清理队列。");
	textSession.close();

	memory.agent(ATLAS).edit(TEXT_DOC_ID, [
		{
			op: "replace_text",
			address: textBlockAddress(memory.authority(TEXT_DOC_ID).doc, "三条硬性约束"),
			expected: "旧版 Desktop 与 pika-node 在滚动升级期间必须保持可读",
			content: "旧版 Desktop、pika-node 以及自建服务器在滚动升级期间都必须保持可读，且 GC 默认关闭直到全部节点完成能力协商",
		},
	]);
	memory.agent(NOVA).edit(TEXT_DOC_ID, [
		{
			op: "replace_text",
			address: textBlockAddress(memory.authority(TEXT_DOC_ID).doc, "展示 `vm_stat` 内存压力"),
			expected: "最近一次 sweep 的时间",
			content: "最近一次 sweep 的时间、耗时与释放的对象字节数",
		},
	]);
	memory.agent(ATLAS).edit(TEXT_DOC_ID, [
		{
			op: "replace_text",
			address: textBlockAddress(memory.authority(TEXT_DOC_ID).doc, "共享 token 定义在"),
			expected: "阴影只用于浮层，行与卡片之间以 1px hairline 分隔",
			content: "阴影只用于浮层（Drawer / Dialog / Popover），行与卡片之间以 1px hairline 分隔，绝不用阴影替代边框",
		},
	]);

	return { memory, docs: { text: TEXT_DOC_ID, latex: LATEX_DOC_ID } };
}
