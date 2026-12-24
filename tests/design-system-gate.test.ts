import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const stylesCssPath = path.join(repoRoot, "apps", "web", "src", "styles.css");
const workspaceCssPath = path.join(repoRoot, "apps", "web", "src", "nodes", "chrome", "workspace.css");

const GUARDED_WORKSPACE_FILES = [
	"apps/web/src/nodes/workspace/FloatingHighlightsCard.tsx",
	"apps/web/src/nodes/workspace/InspectorDrilldown.tsx",
	"apps/web/src/nodes/workspace/inspectorChatrooms.ts",
	"apps/web/src/nodes/workspace/inspectorMemory.ts",
	"apps/web/src/nodes/chrome/Chrome.tsx",
	"apps/web/src/nodes/workspace/AgentRail.tsx",
	"apps/web/src/nodes/workspace/SidebarSearch.tsx",
	"apps/web/src/nodes/workspace/ComposerDock.tsx",
	"apps/web/src/nodes/workspace/ModeStatusPill.tsx",
	"apps/web/src/nodes/workspace/ConversationsView.tsx",
	"apps/web/src/nodes/workspace/hud/HudBezel.tsx",
	"apps/web/src/nodes/workspace/hud/ContextDetailsDialog.tsx",
	"apps/web/src/nodes/workspace/ModelPickerPopover.tsx",
	"apps/web/src/nodes/workspace/hud/ModelCatalogChart.tsx",
	"apps/web/src/nodes/workspace/hud/WaterfallPopover.tsx",
	"apps/web/src/nodes/workspace/hud/ToolStatsPopover.tsx",
	"apps/web/src/nodes/workspace/LspStatusPill.tsx",
	"apps/web/src/nodes/workspace/CodeStatusBar.tsx",
	"apps/web/src/nodes/workspace/SearchPanel.tsx",
	"apps/web/src/nodes/workspace/LspReferenceDrawer.tsx",
	"apps/web/src/nodes/workspace/LspTargetView.tsx",
	"apps/web/src/components/settings/NodeLspSettingsPanel.tsx",
	"apps/web/src/components/Messenger.tsx",
	"apps/web/src/components/RoomBoard.tsx",
	"apps/web/src/components/messenger/Sidebar.tsx",
	"apps/web/src/components/messenger/ThreadHeader.tsx",
	"apps/web/src/components/messenger/MessageList.tsx",
	"apps/web/src/components/messenger/Composer.tsx",
	"apps/web/src/components/messenger/RoomMembersRail.tsx",
	"apps/web/src/components/messenger/MessageReader.tsx",
	"apps/web/src/components/messenger/RoomDialogs.tsx",
	"apps/web/src/components/messenger/primitives.tsx",
	"apps/web/src/pages/Chatrooms.tsx",
	"apps/web/src/pages/workspace/useChatroomsWorkspace.tsx",
] as const;

const RING_STROKE_RE = /\b0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+1px\b/i;
const OFF_SCALE_FONT_RE = /\btext-\[(?:9|9\.5|10|10\.5|11\.5|12\.5|13\.5)px\]/g;

interface CssVarViolation {
	file: string;
	line: number;
	name: string;
	value: string;
}

interface FontScaleViolation {
	file: string;
	line: number;
	token: string;
}

function findShadowRingViolations(fileLabel: string, cssText: string): CssVarViolation[] {
	const violations: CssVarViolation[] = [];
	const lines = cssText.split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const match = line.match(/^\s*(--(?:[a-z0-9-]+-)?shadow(?:-[a-z0-9-]+)?)\s*:\s*([^;]+);?/i);
		if (!match) continue;
		const name = match[1]!;
		const value = match[2]!.trim();
		if (RING_STROKE_RE.test(value)) {
			violations.push({ file: fileLabel, line: i + 1, name, value });
		}
	}
	return violations;
}

function findOffScaleFontSizes(fileLabel: string, sourceText: string): FontScaleViolation[] {
	const violations: FontScaleViolation[] = [];
	const lines = sourceText.split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		for (const match of line.matchAll(OFF_SCALE_FONT_RE)) {
			violations.push({ file: fileLabel, line: i + 1, token: match[0] });
		}
	}
	return violations;
}

describe("Pika Design System ratchet gate (`docs/specs/DESIGN_SYSTEM.md`)", () => {
	it("enforces strict shadow-vs-border separation (zero `0 0 0 1px` rings in any shadow token)", () => {
		const stylesCss = readFileSync(stylesCssPath, "utf8");
		const workspaceCss = readFileSync(workspaceCssPath, "utf8");

		const violations = [
			...findShadowRingViolations("apps/web/src/styles.css", stylesCss),
			...findShadowRingViolations("apps/web/src/nodes/chrome/workspace.css", workspaceCss),
		];

		expect(
			violations,
			`Shadow CSS variables must never embed \`0 0 0 1px\` border rings (use explicit \`border\` instead):\n${violations
				.map((v) => `  ${v.file}:${v.line} ${v.name}: ${v.value}`)
				.join("\n")}`,
		).toEqual([]);

		for (const token of ["--shadow-composer", "--shadow-popover", "--shadow-float", "--shadow-hud", "--shadow-hud-float"]) {
			const matches = stylesCss.match(new RegExp(`${token}:`, "g")) ?? [];
			expect(matches.length, `${token} must be defined in both light and dark themes in styles.css`).toBe(2);
		}
	});

	it("defines canonical semantic surface classes and proportional radii in styles.css", () => {
		const stylesCss = readFileSync(stylesCssPath, "utf8");

		for (const surfaceClass of [".surface-composer", ".surface-popover", ".surface-inspector"]) {
			expect(stylesCss, `Missing required semantic surface class ${surfaceClass} in styles.css`).toContain(surfaceClass);
		}

		for (const radiusRule of [
			"--radius-xs: 4px;",
			"--radius-sm: 6px;",
			"--radius-md: 12px;",
			"--radius-lg: 14px;",
		]) {
			expect(stylesCss, `Missing proportional radius token \`${radiusRule}\` in styles.css`).toContain(radiusRule);
		}
	});

	it("forbids off-scale micro font sizes in redesigned core workspace chrome & inspector files", () => {
		const violations: FontScaleViolation[] = [];
		for (const relPath of GUARDED_WORKSPACE_FILES) {
			const fullPath = path.join(repoRoot, relPath);
			const source = readFileSync(fullPath, "utf8");
			violations.push(...findOffScaleFontSizes(relPath, source));
		}

		expect(
			violations,
			`Off-scale micro font sizes violate the integer type scale (11 / 12 / 13 / 14 / 15 / 16px+):\n${violations
				.map((v) => `  ${v.file}:${v.line} -> ${v.token}`)
				.join("\n")}`,
		).toEqual([]);
	});

	it("validates gate matchers catch real violations cleanly", () => {
		expect(
			findShadowRingViolations(
				"sample.css",
				"--shadow-popover: 0 12px 24px rgb(0 0 0 / 0.2), 0 0 0 1px rgb(0 0 0 / 0.1);\n--ws-composer-shadow: 0 0 0 1px rgb(0 0 0 / 0.15);",
			),
		).toHaveLength(2);
		expect(
			findShadowRingViolations("sample.css", "--shadow-popover: 0 12px 32px -8px rgb(28 27 25 / 0.14);"),
		).toEqual([]);
		expect(
			findOffScaleFontSizes("sample.tsx", 'className="text-[9px] text-[10.5px] text-[11.5px] text-[12.5px] text-[12px]"').map(
				(v) => v.token,
			),
		).toEqual(["text-[9px]", "text-[10.5px]", "text-[11.5px]", "text-[12.5px]"]);
	});
});
