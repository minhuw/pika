#!/usr/bin/env node
/**
 * Real-App 11-View Pika Lookbook (Pika LB) harness.
 *
 * Boots the real `@pika/web` app (Vite dev server + the exact production `<App />`) against an in-memory fixture
 * backend (HTTP + node WebSocket protocol), drives it in headless Chrome at 1920×1080 @ 2x (3840×2160 Retina),
 * and writes the 11 canonical Pika Lookbook views in Light Warm Paper and Dark themes.
 *
 * Usage:
 *   pnpm run ui:showcase -- --out <dir> [--only 01,03] [--theme light|dark|both] [--keep-png] [--verbose]
 */
import fs from "node:fs";
import path from "node:path";
import {
	DEVICE_SCALE_FACTOR,
	VIEWPORT,
	assertClean,
	bootShowcase,
	convertToWebp,
	openViewPage,
	settle,
} from "./harness.mjs";

function parseArgs(argv) {
	let outDir = path.join(process.cwd(), "apps/web/.ui-showcase");
	let only = null;
	let themes = ["light", "dark"];
	let keepPng = false;
	let verbose = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") continue;
		if (arg === "--out" && argv[i + 1]) outDir = path.resolve(argv[++i]);
		else if (arg.startsWith("--out=")) outDir = path.resolve(arg.slice("--out=".length));
		else if (arg === "--only" && argv[i + 1]) only = new Set(argv[++i].split(",").map((s) => s.trim().toLowerCase()));
		else if (arg.startsWith("--only=")) only = new Set(arg.slice("--only=".length).split(",").map((s) => s.trim().toLowerCase()));
		else if (arg === "--theme" && argv[i + 1]) {
			const value = argv[++i];
			themes = value === "both" ? ["light", "dark"] : [value];
		} else if (arg.startsWith("--theme=")) {
			const value = arg.slice("--theme=".length);
			themes = value === "both" ? ["light", "dark"] : [value];
		} else if (arg === "--keep-png") keepPng = true;
		else if (arg === "--verbose" || arg === "-v") verbose = true;
		else if (arg === "-h" || arg === "--help") {
			console.log("Usage: pnpm run ui:showcase -- --out <dir> [--only 01,03] [--theme light|dark|both] [--keep-png] [--verbose]");
			process.exit(0);
		}
	}
	return { outDir, only, themes, keepPng, verbose };
}

const BENIGN_CONSOLE = [/React does not recognize the `.*` prop on a DOM element/];

async function ready(page, selector, timeout = 45_000) {
	await page.waitForSelector(selector, { timeout });
}

async function click(page, selector, timeout = 20_000) {
	const locator = page.locator(selector).first();
	await locator.waitFor({ state: "visible", timeout });
	await locator.click();
}

async function boxInsideViewport(page, selector, label) {
	const box = await page.locator(selector).first().boundingBox();
	if (!box) throw new Error(`${label}: nothing rendered for ${selector}`);
	if (box.x < -1 || box.y < -1 || box.x + box.width > VIEWPORT.width + 1 || box.y + box.height > VIEWPORT.height + 1) {
		throw new Error(`${label}: ${selector} is outside the viewport (${JSON.stringify(box)})`);
	}
	return box;
}

function boxesOverlap(a, b) {
	return !(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);
}

async function openAgentWorkspace(page, webUrl) {
	await page.goto(`${webUrl}/workspace/macbook/agent:ag-ui`, { waitUntil: "domcontentloaded", timeout: 60_000 });
	await ready(page, "[data-workspace]", 60_000);
	await ready(page, "[data-agent-list]", 60_000);
	await page.waitForTimeout(900);
}

/** The 11 canonical Pika Lookbook views. Each navigates the real app, opens real controls, asserts populated DOM, then is captured. */
const VIEWS = [
	{
		id: "01-agent-workspace",
		title:
			"Local Agent Workspace — compact Projects sidebar, 14 state rings, Inbound/Outbound collaboration strips, and the Live-Resources Floating Inspector (AgentFace Subagents, live Processes with :5173 port, blue running Terminal, collapsed Board / Changes +36 −10 / Chatrooms)",
		async run({ page, webUrl }) {
			await openAgentWorkspace(page, webUrl);
			await ready(page, "[data-agent-assistant]", 45_000);
			await ready(page, "[data-composer-frame]", 45_000);
			// Hydrate every changed file's real diff tab through Changes (opened from the compact row's ⋯ menu).
			await page.locator("[data-agent-row='agent:ag-ui'][data-agent-has-changes]").waitFor({ state: "visible", timeout: 20_000 });
			await page.locator("[data-agent-row='agent:ag-ui']").hover();
			await page.waitForTimeout(180);
			await click(page, "[data-agent-row='agent:ag-ui'] [data-row-actions] button");
			await ready(page, "[data-menu-item='open-changes']", 10_000);
			await click(page, "[data-menu-item='open-changes']");
			await ready(page, "[data-changes]", 20_000);
			await page.locator("[data-changes] [data-change]").first().waitFor({ state: "visible", timeout: 20_000 });
			const changes = page.locator("[data-changes] [data-change]");
			const changeCount = await changes.count();
			for (let i = 0; i < changeCount; i += 1) {
				await changes.nth(i).click();
				await page.waitForTimeout(350);
			}
			// Return to Agent mode with the hydrated worktree diff stats.
			await click(page, "[data-mode-switcher-trigger]");
			await ready(page, "[data-mode-arc-overlay]", 10_000);
			await click(page, '[data-major-mode="agent"]');
			await ready(page, "[data-agent-assistant]", 20_000);
			await ready(page, "[data-composer-frame]", 20_000);
			await page.waitForSelector("[data-agent-row='agent:ag-ui'][data-agent-has-changes]", { state: "visible", timeout: 20_000 });
			// Open the real Live-Resources Floating Inspector (Subagents, Processes, Terminals, collapsed Board / Changes / Chatrooms / Memory).
			await click(page, "[data-toggle-highlights]");
			await ready(page, "[data-floating-highlights]", 15_000);
			await ready(page, "[data-highlights-section='subagents']", 15_000);
			await ready(page, "[data-highlights-section='processes']", 15_000);
			await ready(page, "[data-highlights-section='terminals']", 15_000);
			await ready(page, "[data-highlights-summary='board']", 15_000);
			await ready(page, "[data-highlights-summary='changes']", 15_000);
			await ready(page, "[data-highlights-summary='chatrooms']", 15_000);
			await ready(page, "[data-highlights-section='subagents'] [data-agent-face] .agent-face-art[data-avatar-pack='model']", 10_000);
			await ready(page, "[data-highlights-process='proc-web']", 15_000);
			await ready(page, "[data-highlights-process='proc-typecheck']", 15_000);
			await ready(page, "[data-highlights-process-port=':5173']", 10_000);
			await page
				.locator("[data-highlights-summary='changes']")
				.filter({ hasText: "+36 −10" })
				.waitFor({ state: "visible", timeout: 20_000 });
			const inspectorText = await page.locator("[data-floating-highlights]").innerText();
			for (const needle of ["Subagents", "web", ":5173", "typecheck", "zsh", "Board", "Changes", "+36 −10", "Chatrooms"]) {
				if (!inspectorText.includes(needle)) throw new Error(`01-agent-workspace: floating Inspector is missing ${JSON.stringify(needle)}`);
			}
			// Keep the new Inbound & Outbound CollaborationStrips visible in the main transcript viewport.
			await ready(page, "[data-collaboration-strip='inbound']", 10_000);
			await ready(page, "[data-collaboration-strip='outbound']", 10_000);
			await page.evaluate(() => {
				document.querySelector("[data-collaboration-strip='inbound']")?.scrollIntoView({ block: "center" });
			});
			await page.waitForTimeout(700);
			await boxInsideViewport(page, "[data-collaboration-strip='inbound']", "01-agent-workspace");
			await boxInsideViewport(page, "[data-collaboration-strip='outbound']", "01-agent-workspace");
		},
	},
	{
		id: "02-new-thread",
		title: "New Agent creator with the focused Folder / Repo picker opened side=\"top\" above the composer",
		async run({ page, webUrl }) {
			await page.goto(`${webUrl}/workspace/macbook`, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await ready(page, "[data-workspace]", 60_000);
			await ready(page, "[data-agent-list]", 60_000);
			await page.waitForTimeout(600);
			await click(page, "[data-new-rpc-agent]");
			await ready(page, "[data-draft-thread]", 20_000);
			await page.waitForTimeout(600);
			await click(page, "[data-draft-target-trigger]");
			await ready(page, "[data-draft-target-popover]", 10_000);
			await page.waitForTimeout(600);
			const popover = await page.locator("[data-draft-target-popover]").boundingBox();
			const textarea = await page.locator("[data-draft-thread] [data-composer-textarea]").boundingBox();
			if (popover && textarea && boxesOverlap(popover, textarea)) {
				throw new Error(`02-new-thread: Folder picker overlaps the composer textarea (${JSON.stringify({ popover, textarea })})`);
			}
		},
	},
	{
		id: "03-cloud-conversation",
		title: "Cloud Conversation — bilingual rich transcript + single-row composer bar (Fast ▾ + 文A) with compact 3-row Tools popover",
		async run({ page, webUrl }) {
			await page.goto(`${webUrl}/workspace/cloud/cc_rollout`, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await ready(page, "[data-workspace]", 60_000);
			await ready(page, "[data-cloud-conversation-canvas]", 60_000);
			await ready(page, '[data-cloud-message-role="assistant"]', 45_000);
			await page.waitForTimeout(900);
			await page.evaluate(() => {
				const transcript = document.querySelector("[data-cloud-transcript]");
				if (transcript) transcript.scrollTop = Math.min(transcript.scrollHeight, 420);
			});
			await click(page, "[data-cloud-tools-trigger]");
			await ready(page, "[data-cloud-tools-popover]", 10_000);
			await ready(page, "[data-cloud-service-tier]", 8_000);
			await ready(page, "[data-cloud-language-picker]", 8_000);
			await page.waitForTimeout(600);
		},
	},
	{
		id: "04-documents-latex-history",
		title: "Documents — full-width LaTeX History diff (source toolbar/status hidden) with the compact History dropdown Popover open",
		async run({ page, webUrl }) {
			await page.goto(`${webUrl}/workspace/documents/doc_Ic6mGw4TzP7vXf2RjB8nLq`, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await ready(page, "[data-workspace]", 60_000);
			await ready(page, "[data-document-canvas-area]", 60_000);
			await ready(page, "[data-document-sidebar='latex']", 30_000);
			await page.waitForTimeout(1300);
			// Open the new compact Clock dropdown Popover and pick the saved camera-ready version.
			await click(page, "[data-history-trigger]");
			await ready(page, "[data-history-popover]", 10_000);
			await ready(page, "[data-document-history]", 10_000);
			await page.waitForSelector("[data-show-version]", { timeout: 10_000 });
			await click(page, "[data-show-version]");
			await ready(page, "[data-history-diff]", 15_000);
			await page.waitForSelector("[data-diff-row]", { timeout: 10_000 });
			await ready(page, "[data-restore-this-version]", 10_000);
			await page.waitForTimeout(500);
			// Re-open the History dropdown Popover over the full-width diff.
			await click(page, "[data-history-trigger]");
			await ready(page, "[data-history-popover]", 10_000);
			await ready(page, "[data-document-history]", 10_000);
			const text = await page.locator("body").innerText();
			if (text.includes("Compiler offline")) throw new Error("04-documents-latex-history: false Compiler offline state showed during History diff");
			await page.waitForTimeout(700);
		},
	},
	{
		id: "05-documents-text-suggest",
		title: "Documents — Rich text Release Spec in Review mode with inline suggestions, margin proposals and comments",
		async run({ page, webUrl }) {
			await page.goto(`${webUrl}/workspace/documents/doc_Rs8pLm2QxV5tYb9KdN3wHc`, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await ready(page, "[data-workspace]", 60_000);
			await ready(page, "[data-document-canvas-area]", 60_000);
			await ready(page, '[data-text-view="rich"]', 30_000);
			await page.waitForSelector("[data-proposal]", { timeout: 20_000 });
			await page.waitForSelector("[data-document-thread]", { timeout: 20_000 });
			await page.waitForTimeout(1500);
		},
	},
	{
		id: "06-bots-workspace",
		title:
			"Bots Workspace — five Bots with what each does and what waits, Pika Dev's home chat waiting for two agents, and Bot Home with needs, running work, projects and automations",
		async run({ page, webUrl }) {
			const id = "06-bots-workspace";
			const textOf = async (selector) => (await page.locator(selector).allInnerTexts()).join(" ").replace(/\s+/g, " ");
			const expectWords = (where, text, words) => {
				for (const word of words) {
					if (!text.includes(word)) throw new Error(`${id}: ${where} is missing ${JSON.stringify(word)}: ${JSON.stringify(text.slice(0, 1_200))}`);
				}
			};
			// Only this page sees mac-studio and its two agents (`BOTS_VIEW_COOKIE` in backend.ts).
			await page.context().addCookies([{ name: "pika-showcase-view", value: "bots", url: webUrl }]);
			await openAgentWorkspace(page, webUrl);
			await click(page, "[data-rail-domain='bots']");
			await ready(page, "[data-bots-sidebar]", 20_000);
			await ready(page, "[data-bots-canvas]", 20_000);
			await ready(page, "[data-bot-row='bot_oncall_triage']", 20_000);
			const order = await page.locator("[data-bot-row]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-bot-row")));
			const expected = ["bot_pika_dev", "bot_ci_watcher", "bot_release_train", "bot_paper_reviewer", "bot_oncall_triage"];
			if (order.join() !== expected.join()) throw new Error(`${id}: Bots are not in the server's order: ${order.join(", ")}`);

			// A bot_need only records a decision. Pika Dev has none, so look at the one of Paper Reviewer first.
			await click(page, "[data-bot-row='bot_paper_reviewer']");
			await click(page, "[data-bot-need-toggle='att-paper-table3']");
			await ready(page, "[data-bot-need-body='att-paper-table3']", 10_000);
			const report = await textOf("[data-bot-need-row='att-paper-table3'][data-bot-need-kind='bot_need']");
			expectWords("the bot_need row", report, ["Update Table 3", "Resolve", "Dismiss"]);
			if (report.includes("Approve")) throw new Error(`${id}: a bot_need offers Approve, but nothing would run: ${JSON.stringify(report)}`);

			await click(page, "[data-bot-row='bot_pika_dev']");
			await ready(page, "[data-bot-home='bot_pika_dev']", 20_000);
			await ready(page, "[data-bot-chat-transcript]", 20_000);
			await ready(page, "[data-bot-worked]", 20_000);
			await ready(page, "[data-bot-waiting-agents]", 20_000);
			for (const need of ["att-dev-digest-failed", "att-dev-pull-request", "att-dev-release-notes"]) {
				await ready(page, `[data-bot-home='bot_pika_dev'] [data-bot-need-row='${need}']`, 15_000);
			}
			await click(page, "[data-bot-need-toggle='att-dev-pull-request']");
			await ready(page, "[data-bot-need-body='att-dev-pull-request']", 10_000);

			expectWords("the sidebar", await textOf("[data-bots-sidebar]"), [
				"Pika Dev",
				"3 working",
				"Widen the replay",
				"核对限流测试与重放窗口",
				"GitHub main push",
				"12 earlier",
				"CI Watcher",
				"1 working",
				"Release Train",
				"3h ago",
				"Paper Reviewer",
				"1h ago",
				"Oncall Triage",
				"Paused",
			]);
			expectWords("the canvas", await textOf("[data-bots-canvas]"), [
				"Pika Dev",
				"Main is red after wrangler 4.61",
				"Worked 41s · 5 tools",
				"Worked 1m 25s · 9 tools",
				"已知问题写成了提案",
				"Waiting for 2 agents",
			]);
			expectWords("Bot Home", await textOf("[data-bot-home='bot_pika_dev']"), [
				"Needs you",
				"Staging health digest failed",
				"Open a pull request",
				"bot/pika-dev/pin-biome",
				"Approve",
				"Deny",
				"v0.12 发布说明：补充已知问题",
				"In progress",
				"Recent",
				"Pin Biome in the catalog",
				"Look around",
				"Projects",
				"pika",
				"Automations",
				"9 AM",
				"1 PM",
				"6 PM",
				"On push",
			]);
			const wrong = await page
				.locator("[data-bot-need-kind='bot_need']")
				.filter({ hasText: "Approve" })
				.count();
			if (wrong > 0) throw new Error(`${id}: ${wrong} bot_need rows offer Approve`);
			await boxInsideViewport(page, "[data-bot-waiting-agents]", id);
			// The safe action of a closed row shows under the pointer.
			await page.locator("[data-bot-need-row='att-dev-digest-failed']").hover();
			await ready(page, "[data-bot-need-quick='att-dev-digest-failed']", 5_000);
			await page.waitForTimeout(1_000);
		},
	},
	{
		id: "07-fleet-machine",
		title: "Fleet — Machine Overview with KPI cards, sandbox status, Node Storage GC and agents",
		async run({ page, webUrl }) {
			await openAgentWorkspace(page, webUrl);
			await click(page, "[data-fleet-trigger]");
			await ready(page, "[data-fleet-canvas]", 20_000);
			await ready(page, "[data-fleet-node='macbook']", 15_000);
			await click(page, "[data-fleet-node='macbook']");
			await ready(page, '[data-machine-canvas], [data-node-storage]', 20_000);
			await ready(page, "[data-node-storage]", 20_000);
			await page.waitForTimeout(800);
			await click(page, "[data-node-storage-scan]");
			await page.waitForSelector("[data-node-storage-row]", { timeout: 15_000 });
			await page.waitForTimeout(900);
		},
	},
	{
		id: "08-attention-cmdk",
		title: "Needs you Attention inbox opened from the sidebar bell toggle with expanded approval and centered ⌘K Command Palette",
		async run({ page, webUrl }) {
			await openAgentWorkspace(page, webUrl);
			// The sidebar bell toggles Needs you open; expand the approval card beside the centered ⌘K palette.
			await click(page, "[data-needs-toggle]");
			await ready(page, "[data-pinned-needs-you]", 15_000);
			await page.waitForTimeout(400);
			if (await page.locator("[data-needs-more]").count()) {
				await click(page, "[data-needs-more]");
				await page.waitForTimeout(400);
			}
			await click(page, "[data-pinned-attention-row='att-approve-diff']");
			await ready(page, "[data-attention-inline-panel='att-approve-diff']", 10_000);
			await page.waitForTimeout(400);
			await page.keyboard.press("Meta+k");
			await page.waitForSelector("[data-command-palette]", { timeout: 5000 }).catch(async () => {
				await click(page, "button[aria-label='Quick search']");
				await ready(page, "[data-command-palette]", 5000);
			});
			await page.locator("[data-command-palette-input]").fill("pika");
			await page.waitForTimeout(700);
		},
	},
	{
		id: "09-settings-workspace",
		title: "Settings — Models & Providers in dirty state with docked SaveBar",
		async run({ page, webUrl }) {
			await page.goto(`${webUrl}/settings/models`, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await ready(page, "[data-client-settings]", 60_000);
			await page.waitForSelector("[data-provider-row]", { timeout: 45_000 });
			await page.waitForTimeout(1400);
			await page.locator("[data-provider-name]").first().fill("Magpie Cloud Production");
			await ready(page, "[data-providers-save-bar]", 10_000);
			await page.waitForTimeout(400);
			await page.evaluate(() => {
				const scroller = [...document.querySelectorAll("div")].find(
					(node) => node.scrollHeight > 2000 && node.clientHeight > 900 && getComputedStyle(node).overflowY === "auto",
				);
				if (scroller) scroller.scrollTop = 260;
			});
			await page.waitForTimeout(500);
		},
	},
	{
		id: "10-rooms-collab",
		title: "Rooms — #pika-012-release multi-actor collaboration with populated ComposerFrame draft",
		async run({ page, webUrl }) {
			await page.goto(`${webUrl}/workspace/chatrooms/pika-012-release`, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await ready(page, "[data-workspace]", 60_000);
			await ready(page, "[data-imessage-stream]", 60_000);
			await ready(page, "[data-imessage-input]", 30_000);
			await ready(page, "[data-chatrooms-sidebar]", 30_000);
			await page.waitForTimeout(1200);
			await page
				.locator("[data-imessage-input]")
				.fill("@pika-dev 太好了 — once worker clippy is green, cut v0.12.0-rc2 and post the changelog here.");
			await page.waitForTimeout(500);
			// The document card with its title and excerpt, the inline link with its title, and the members rail.
			await page
				.locator("[data-document-embed]")
				.filter({ hasText: "v0.12.0 release notes" })
				.filter({ hasText: "Chatrooms, cloud documents" })
				.first()
				.waitFor({ state: "visible", timeout: 20_000 });
			await page.locator("[data-imessage-bubble='rm-4']").filter({ hasText: "Release blockers" }).waitFor({ state: "visible", timeout: 20_000 });
			await page.waitForFunction(() => !document.querySelector("[data-imessage-stream] [data-slot='skeleton']"), null, { timeout: 20_000 });
			await ready(page, "[data-imessage-room-members]", 15_000);
			const text = await page.locator("body").innerText();
			for (const noise of ["hop ", "Room history only", "minhu minhu"]) {
				if (text.includes(noise)) throw new Error(`10-rooms-collab: the page says ${JSON.stringify(noise)}`);
			}
		},
	},
	{
		id: "11-documents-latex-editor",
		title:
			"Documents — LaTeX Split editor with inline highlighted Agent change + anchored Proposal popover, multi-file tree, rendered preview pages and unified status line",
		async run({ page, webUrl }) {
			await page.goto(`${webUrl}/workspace/documents/doc_Ic6mGw4TzP7vXf2RjB8nLq`, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await ready(page, "[data-workspace]", 60_000);
			await ready(page, "[data-document-canvas-area]", 60_000);
			await ready(page, "[data-document-sidebar='latex']", 30_000);
			// Select sections/method.tex in the multi-file tree so the status line shows its filename, caret and live counts.
			await page.locator('[data-typst-file="sections/method.tex"] button').first().click();
			await ready(page, "[data-split='split']", 20_000);
			await ready(page, "[data-source-toolbar]", 15_000);
			await ready(page, "[data-document-status-line]", 15_000);
			await ready(page, '[data-latex-status="idle"]', 30_000);
			await ready(page, "[data-problem-warnings='1']", 10_000);
			await ready(page, "[data-problem-errors='0']", 10_000);
			await ready(page, '[data-source-pages][data-page-count="4"]', 10_000);
			await ready(page, "[data-zoom-menu-trigger]", 10_000);
			await ready(page, "[data-source-caret]", 10_000);
			await page.waitForSelector("[data-typst-page='1'] img", { timeout: 20_000 });
			const status = await page.locator("[data-document-status-line]").innerText();
			if (!status.includes("Up to date") || !status.includes("Fit width") || !status.includes("method.tex")) {
				throw new Error(`11-documents-latex-editor: unexpected status line: ${JSON.stringify(status)}`);
			}
			// The source editor has inline highlights only: no strip and no margin rail by default.
			await ready(page, "[data-source-editor] .doc-mark-change", 20_000);
			await ready(page, "[data-source-editor] .doc-mark-thread", 20_000);
			if (await page.locator("[data-source-notes]").count()) {
				throw new Error("11-documents-latex-editor: unexpected permanent source notes strip");
			}
			if (await page.locator("[data-document-margin]").count()) {
				throw new Error("11-documents-latex-editor: unexpected permanent document margin rail");
			}
			if (await page.locator("[data-source-note-popover]").count()) {
				throw new Error("11-documents-latex-editor: a source note popover is open before any click");
			}
			// Click the highlighted Agent change: the anchored Proposal card opens beside the highlighted source span.
			await page.locator("[data-source-editor] .doc-mark-change").first().click();
			await ready(page, "[data-change-popover] [data-proposal]", 15_000);
			await ready(page, "[data-change-popover] [data-proposal-action='accept']", 10_000);
			await ready(page, "[data-change-popover] [data-proposal-action='reject']", 10_000);
			await ready(page, "[data-change-popover] [data-ask-proposal]", 10_000);
			await ready(page, "[data-change-popover] [data-stack-count]", 10_000);
			const popover = await boxInsideViewport(page, "[data-change-popover]", "11-documents-latex-editor");
			const mark = await page.locator("[data-source-editor] .doc-mark-change").first().boundingBox();
			if (mark && boxesOverlap(popover, mark)) {
				throw new Error(`11-documents-latex-editor: popover covers the highlighted change (${JSON.stringify({ popover, mark })})`);
			}
			const editorBox = await page.locator("[data-source-editor]").first().boundingBox();
			const previewBox = await page.locator("[data-typst-page='1']").first().boundingBox();
			if (!editorBox || !previewBox || previewBox.width < 120 || previewBox.height < 120) {
				throw new Error(`11-documents-latex-editor: PDF preview is not clearly visible (${JSON.stringify({ editorBox, previewBox })})`);
			}
			if (previewBox.x < editorBox.x + editorBox.width - 2) {
				throw new Error(`11-documents-latex-editor: PDF preview is not on the right of the source editor (${JSON.stringify({ editorBox, previewBox })})`);
			}
			await page.waitForTimeout(1000);
		},
	},
];

function pngSize(buffer) {
	if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("screenshot is not a PNG");
	return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	fs.mkdirSync(args.outDir, { recursive: true });
	const harness = await bootShowcase({ verbose: args.verbose });
	const { webUrl, browser } = harness;
	const manifest = [];
	let failures = 0;

	try {
		for (const view of VIEWS) {
			const id = view.id;
			if (args.only && !args.only.has(id.slice(0, 2)) && !args.only.has(id)) continue;
			for (const theme of args.themes) {
				const { context, page, consoleErrors, pageErrors } = await openViewPage(browser, webUrl, theme, { verbose: args.verbose });
				try {
					await view.run({ page, webUrl, theme });
					await assertClean(page, `${id}-${theme}`);
					await settle(page);
					const pngPath = path.join(args.outDir, `${id}-${theme}.png`);
					const png = await page.screenshot({ path: pngPath, fullPage: false, type: "png" });
					const size = pngSize(png);
					if (size.width !== VIEWPORT.width * DEVICE_SCALE_FACTOR || size.height !== VIEWPORT.height * DEVICE_SCALE_FACTOR) {
						throw new Error(`expected ${VIEWPORT.width * DEVICE_SCALE_FACTOR}x${VIEWPORT.height * DEVICE_SCALE_FACTOR}, got ${size.width}x${size.height}`);
					}
					const webpPath = path.join(args.outDir, `${id}-${theme}.webp`);
					const converted = convertToWebp(pngPath, webpPath);
					if (converted && !args.keepPng) fs.rmSync(pngPath, { force: true });
					const finalPath = converted ? webpPath : pngPath;
					const stat = fs.statSync(finalPath);
					const relevantConsole = consoleErrors.filter((msg) => !BENIGN_CONSOLE.some((pattern) => pattern.test(msg)));
					const fallbackErrors = relevantConsole.map((msg) => `console: ${msg}`).concat(pageErrors.map((msg) => `pageerror: ${msg.split("\n")[0]}`));
					manifest.push({
						file: path.basename(finalPath),
						id,
						view: view.title,
						theme,
						width: size.width,
						height: size.height,
						logicalWidth: VIEWPORT.width,
						logicalHeight: VIEWPORT.height,
						deviceScaleFactor: DEVICE_SCALE_FACTOR,
						bytes: stat.size,
					});
					const notes = [];
					if (relevantConsole.length) notes.push(`${relevantConsole.length} console`);
					if (pageErrors.length) notes.push(`${pageErrors.length} page`);
					if (stat.size > 700 * 1024) notes.push("> 700 KB");
					console.log(
						`[ui-showcase] OK   ${path.basename(finalPath)}  ${size.width}x${size.height}  ${(stat.size / 1024).toFixed(0)} KB${notes.length ? `  [${notes.join(", ")}]` : ""}`,
					);
					if (relevantConsole.length || pageErrors.length) {
						failures += 1;
						for (const msg of fallbackErrors.slice(0, 6)) console.error(`    ${msg}`);
					}
				} catch (error) {
					failures += 1;
					console.error(`[ui-showcase] FAIL ${id}-${theme}: ${error instanceof Error ? error.message : String(error)}`);
					if (args.verbose && error instanceof Error && error.stack) console.error(error.stack);
					try {
						const debugPath = path.join(args.outDir, `debug-${id}-${theme}.png`);
						await page.screenshot({ path: debugPath });
						console.error(`  debug screenshot -> ${debugPath}`);
					} catch {
						// ignore
					}
					for (const msg of [...consoleErrors, ...pageErrors].slice(0, 8)) console.error(`    ${msg.split("\n")[0]}`);
				} finally {
					await context.close();
				}
			}
		}

		const manifestPath = path.join(args.outDir, "manifest.json");
		let existing = [];
		if (fs.existsSync(manifestPath)) {
			try {
				const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
				if (Array.isArray(parsed)) existing = parsed;
				else if (Array.isArray(parsed.shots)) existing = parsed.shots;
			} catch {
				// ignore
			}
		}
		const merged = new Map(existing.map((item) => [item.file, item]));
		for (const item of manifest) merged.set(item.file, item);
		const shots = [...merged.values()].sort((a, b) => a.file.localeCompare(b.file));
		const totalBytes = shots.reduce((sum, item) => sum + (item.bytes ?? 0), 0);
		fs.writeFileSync(
			manifestPath,
			`${JSON.stringify(
				{
					viewport: { ...VIEWPORT, deviceScaleFactor: DEVICE_SCALE_FACTOR },
					totalBytes,
					shots,
				},
				null,
				2,
			)}\n`,
		);
		console.log(`[ui-showcase] ${shots.length} shots, ${(totalBytes / 1024 / 1024).toFixed(2)} MB total -> ${manifestPath}`);
	} finally {
		await harness.close();
	}
	if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
