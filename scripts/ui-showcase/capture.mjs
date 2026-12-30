#!/usr/bin/env node
/**
 * Real-App 10-View UI Showcase harness.
 *
 * Boots the real `@pika/web` app (Vite dev server + the exact production `<App />`) against an in-memory fixture
 * backend (HTTP + node WebSocket protocol), drives it in headless Chrome at 1920×1080 @ 2x (3840×2160 Retina),
 * and writes the 10 canonical views in Light Warm Paper and Dark themes.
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

async function openAgentWorkspace(page, webUrl) {
	await page.goto(`${webUrl}/workspace/macbook/agent:ag-ui`, { waitUntil: "domcontentloaded", timeout: 60_000 });
	await ready(page, "[data-workspace]", 60_000);
	await ready(page, "[data-agent-list]", 60_000);
	await page.waitForTimeout(900);
}

/** The 10 canonical views. Each navigates the real app, opens real controls, asserts populated DOM, then is captured. */
const VIEWS = [
	{
		id: "01-agent-workspace",
		title: "Local Agent Workspace — rich multi-turn conversation, full sidebar, Session Inspector",
		async run({ page, webUrl }) {
			await openAgentWorkspace(page, webUrl);
			await ready(page, "[data-agent-assistant]", 45_000);
			await ready(page, "[data-composer-frame]", 45_000);
			// Open the real right-hand Session Inspector (Terminals, Chatrooms, Memory, Changes).
			await click(page, "[data-toggle-highlights]");
			await ready(page, "[data-floating-highlights]", 15_000);
			await page.waitForSelector("[data-highlights-section='changes']", { timeout: 15_000 }).catch(() => {});
			await page.waitForTimeout(1500);
			// Show the changes section and the rich tool-call transcript together.
			await page.evaluate(() => {
				const section = document.querySelector("[data-highlights-section='changes']");
				section?.scrollIntoView({ block: "nearest" });
			});
			await page.waitForTimeout(400);
		},
	},
	{
		id: "02-new-thread",
		title: "New Thread empty state with the open target / worktree popover",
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
		},
	},
	{
		id: "03-cloud-conversation",
		title: "Cloud Conversation — bilingual rich transcript + ComposerFrame with Tools popover",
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
			await page.waitForTimeout(600);
		},
	},
	{
		id: "04-documents-latex-history",
		title: "Documents — LaTeX paper with Version History diff and Restore this version",
		async run({ page, webUrl }) {
			await page.goto(`${webUrl}/workspace/documents/doc_icml_latex`, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await ready(page, "[data-workspace]", 60_000);
			await ready(page, "[data-document-canvas-area]", 60_000);
			await ready(page, "[data-document-sidebar='latex']", 30_000);
			await page.waitForTimeout(1300);
			await click(page, "[data-document-menu]");
			await click(page, "[data-document-panel-toggle='history']");
			await ready(page, "[data-document-history]", 15_000);
			await page.waitForTimeout(500);
			await click(page, "[data-show-version]");
			await ready(page, "[data-history-diff]", 15_000);
			await page.waitForSelector("[data-diff-row]", { timeout: 10_000 });
			await ready(page, "[data-restore-this-version]", 10_000);
			await page.waitForTimeout(700);
		},
	},
	{
		id: "05-documents-text-suggest",
		title: "Documents — Rich text Release Spec in Review mode with inline suggestions, margin proposals and comments",
		async run({ page, webUrl }) {
			await page.goto(`${webUrl}/workspace/documents/doc_release_spec`, { waitUntil: "domcontentloaded", timeout: 60_000 });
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
		title: "Bots Workspace — populated bot sidebar and working @pika-dev bot",
		async run({ page, webUrl }) {
			await openAgentWorkspace(page, webUrl);
			await click(page, "[data-rail-domain='bots']");
			await ready(page, "[data-bots-sidebar]", 20_000);
			await ready(page, "[data-bots-canvas]", 20_000);
			await page.waitForSelector("[data-bot-row]", { timeout: 20_000 });
			await page.waitForTimeout(1700);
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
		title: "Needs you Attention inbox with expanded approval and the global ⌘K Command Palette",
		async run({ page, webUrl }) {
			await openAgentWorkspace(page, webUrl);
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
