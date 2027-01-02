import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const stylesCssPath = path.join(repoRoot, "apps", "web", "src", "styles.css");
const workspaceCssPath = path.join(repoRoot, "apps", "web", "src", "nodes", "chrome", "workspace.css");

const GUARDED_WORKSPACE_FILES = [
	"apps/web/src/nodes/workspace/FloatingHighlightsCard.tsx",
	"apps/web/src/nodes/workspace/InspectorDrilldown.tsx",
	"apps/web/src/nodes/workspace/AgentBoardView.tsx",
	"apps/web/src/nodes/workspace/AgentHoverCard.tsx",
	"apps/web/src/components/AgentFace.tsx",
	"apps/web/src/nodes/settings/AvatarPackSettingsSection.tsx",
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
	"apps/web/src/components/DocumentEmbed.tsx",
	"apps/web/src/components/Messenger.tsx",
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

/** Documents: the shared shell and every mode, so that a new mode is covered without being listed. */
const DOCUMENT_FILES = readdirSync(path.join(repoRoot, "apps/web/src/documents"), { recursive: true, encoding: "utf8" })
	.filter((file) => /\.(?:tsx?|css)$/.test(file))
	.map((file) => path.posix.join("apps/web/src/documents", file.split(path.sep).join("/")));

const RING_STROKE_RE = /\b0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+1px\b/i;
const OFF_SCALE_FONT_RE = /\btext-\[(?:9|9\.5|10|10\.5|11\.5|12\.5|13\.5)px\]/g;

const webSrc = path.join(repoRoot, "apps", "web", "src");
const baselinePath = path.join(repoRoot, "tests", "design-scale-baseline.json");

/**
 * The closed scales of `styles.css` and `icons.tsx`. Text 12, 13, 16, 20, 24 px on line heights 20, 22, 26, 28, 32 px and
 * weights 400, 500, 600; icons 14 and 16 px; controls 24, 28, and 44 px; radii 0, 4, 6, and 12 px or a circle; no letter
 * spacing. Heights of other things (avatars, panels) are free, so only the usual heights of controls beside the scale are counted.
 */
const SCALE_RULES = {
	text: /\btext-(?:\[(?!(?:12|13|16|20|24)px\])[\d.]+(?:px|r?em)\]|(?:xs|sm|base|lg|xl|[2-9]xl)\b)|\bfont-size:\s*(?!(?:12|13|16|20|24)px)[\d.]+px/g,
	lineHeight: /(?<![\w-])line-height:\s*(?!(?:var\(|(?:20|22|26|28|32)px\b|1(?![.\d])|normal\b|inherit\b))[\d.]+(?:px)?|\bleading-(?!none\b|5\b|\[(?:20|22|26|28|32)px\]|var\(--text-[\w-]+\))[\w.\[\]()-]+/g,
	weight: /(?<![\w-])font-weight:\s*(?!(?:(?:400|500|600)\b|\d+\s+\d+\b|var\(|inherit\b|normal\b))[\w.]+|\bfont-(?:thin|extralight|light|bold|extrabold|black)\b/g,
	fontSize: /\bfontSize=(?:"(?!(?:12|13|16|20|24))[\d.]+"|\{(?!(?:12|13|16|20|24)\})[\d.]+\})/g,
	icon: /(?<=<[A-Z][\w.]*\b[^<>]{0,200}?)\bsize=\{(?!(?:14|16)\})[\d.]+\}/g,
	height: /\b(?:min-)?h-(?:8|9|10|\[(?:22|26|30|32|34|36|38|40)px\])(?![\w.[-])/g,
	radius:
		/\brounded(?:-[trblse]{1,2})?-(?:\[(?!(?:0|4|6|12)px\])[\d.]+px\]|(?:lg|xl|[2-9]xl)\b)|\bborder-radius:\s*(?!(?:0|4|6|12|9{3,4})px)[\d.]+px/g,
	tracking: /\btracking-(?!normal\b)[\w[-]|\bletter-spacing:(?!\s*(?:0(?![.\d])|normal\b))/g,
} as const;

type ScaleRule = keyof typeof SCALE_RULES;
type ScaleCounts = Partial<Record<ScaleRule, number>>;

function countOffScale(source: string): ScaleCounts {
	const counts: ScaleCounts = {};
	for (const rule of Object.keys(SCALE_RULES) as ScaleRule[]) {
		const found = source.match(SCALE_RULES[rule])?.length ?? 0;
		if (found > 0) counts[rule] = found;
	}
	return counts;
}

/** What each file of the web app has outside the scales today, one line per file; files without any are left out. */
function measureWebApp(): Record<string, ScaleCounts> {
	const measured: Record<string, ScaleCounts> = {};
	for (const { file, source } of webAppSources()) {
		const counts = countOffScale(source);
		if (Object.keys(counts).length > 0) measured[file] = counts;
	}
	return measured;
}

/**
 * The baseline to write: strictly non-increasing ratchet. Listed files keep the smaller of their old and new number
 * for each rule (dropping any rule/file that reached zero). Unlisted files are NEVER blessed into the baseline —
 * a brand-new file with off-scale sizes must be fixed in source, not absorbed into the JSON.
 */
function nextBaseline(baseline: Record<string, ScaleCounts>, measured: Record<string, ScaleCounts>): Record<string, ScaleCounts> {
	const next: Record<string, ScaleCounts> = {};
	for (const [file, counts] of Object.entries(measured)) {
		if (!Object.hasOwn(baseline, file)) continue;
		const listed = baseline[file]!;
		const kept: ScaleCounts = {};
		for (const [rule, count] of Object.entries(counts) as [ScaleRule, number][]) {
			const allowed = Math.min(listed[rule] ?? 0, count);
			if (allowed > 0) kept[rule] = allowed;
		}
		if (Object.keys(kept).length > 0) next[file] = kept;
	}
	return next;
}

/**
 * Bars that are drawn from a number instead of a class: `const TOP_BAR_HEIGHT = 36`, `style={{ height: 36 }}`, and
 * `height: 36px` in a stylesheet, for the usual heights beside 24, 28, and 44 px. Rows and notices of virtual lists
 * (`ROW_HEIGHT`, `TREE_NOTICE_HEIGHT`) are not bars.
 */
const BAR_HEIGHT_RULES = {
	code: /\bconst (?!\w*(?:ROW|NOTICE)_)\w*HEIGHT\s*(?::\s*\w+\s*)?=\s*(?:22|26|30|32|34|36|38|40)\b(?!\.)|\bstyle=\{\{[^{}]*\b(?:minH|h)eight:\s*["']?(?:22|26|30|32|34|36|38|40)(?:px)?\b(?!\.)/g,
	css: /(?<![\w-])(?:min-)?height:\s*(?:22|26|30|32|34|36|38|40)px/g,
} as const;

/** The one bar outside the heights, by file and declaration. */
const BAR_HEIGHT_EXCEPTIONS: Record<string, string> = {
	"nodes/workspace/drop-zone.ts: const TAB_STRIP_HEIGHT = 36":
		"the tabs of a split are a place to drop on, not a control, and stay below the 44 px bar",
};

function findBarHeights(file: string, source: string): string[] {
	return (source.match(file.endsWith(".css") ? BAR_HEIGHT_RULES.css : BAR_HEIGHT_RULES.code) ?? []).map((found) => `${file}: ${found}`);
}

interface CachedWebAppFile {
	file: string;
	source: string;
	lines: readonly string[];
}

let cachedWebAppSources: readonly CachedWebAppFile[] | undefined;

function webAppSources(): readonly CachedWebAppFile[] {
	if (!cachedWebAppSources) {
		cachedWebAppSources = readdirSync(webSrc, { recursive: true, encoding: "utf8" })
			.filter((file) => /\.(?:tsx?|css)$/.test(file))
			.map((file) => file.split(path.sep).join("/"))
			.sort()
			.map((file) => {
				const source = readFileSync(path.join(webSrc, file), "utf8");
				return { file, source, lines: source.split(/\r?\n/) };
			});
	}
	return cachedWebAppSources;
}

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

/** Every line of the web app in which `rule` finds something, as "file:line: what". */
function findInWebApp(rule: RegExp, exceptions: Readonly<Record<string, string>> = {}): string[] {
	return webAppSources()
		.filter(({ file }) => !Object.hasOwn(exceptions, file))
		.flatMap(({ file, lines }) =>
			lines.flatMap((line, index) => (line.match(rule) ?? []).map((found) => `${file}:${index + 1}: ${found}`)),
		);
}

function isAllowedOpacityValue(raw: string): boolean {
	const value = raw.replace(/!important/gi, "").trim();
	if (/^(?:0+(?:\.0+)?|1(?:\.0+)?)$/.test(value)) return true;
	return /^var\(\s*--opacity-(?:disabled|outgoing)\s*\)$/.test(value.replace(/\s+/g, " "));
}

function allowedOpacityExpression(expr: ts.Expression): boolean {
	if (ts.isParenthesizedExpression(expr)) return allowedOpacityExpression(expr.expression);
	if (ts.isNumericLiteral(expr)) return isAllowedOpacityValue(expr.getText());
	if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return isAllowedOpacityValue(expr.text);
	if (ts.isConditionalExpression(expr)) return allowedOpacityExpression(expr.whenTrue) && allowedOpacityExpression(expr.whenFalse);
	return false;
}

function propertyNameText(name: ts.PropertyName): string | undefined {
	if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
	return undefined;
}

/** `opacity` in object literals (inline styles and data), JSX/SVG attributes, and `style.opacity` assignments. */
function findTsxOpacityViolations(fileLabel: string, source: string): string[] {
	const sf = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.Latest, true, fileLabel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
	const violations: string[] = [];
	const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
	const report = (node: ts.Node, value: string) => violations.push(`${fileLabel}:${lineOf(node)}: opacity ${value}`);
	function visit(node: ts.Node) {
		if (ts.isPropertyAssignment(node) && propertyNameText(node.name) === "opacity") {
			if (!allowedOpacityExpression(node.initializer)) report(node, node.initializer.getText(sf));
		} else if (ts.isShorthandPropertyAssignment(node) && node.name.text === "opacity") {
			report(node, "shorthand");
		} else if (ts.isJsxAttribute(node) && node.name.getText(sf) === "opacity") {
			const init = node.initializer;
			if (!init || ts.isStringLiteral(init)) {
				if (!init || !isAllowedOpacityValue(init.text)) report(node, init?.getText(sf) ?? "(empty)");
			} else if (ts.isJsxExpression(init) && init.expression) {
				if (!allowedOpacityExpression(init.expression)) report(node, init.expression.getText(sf));
			} else report(node, init.getText(sf));
		} else if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isPropertyAccessExpression(node.left) &&
			node.left.name.text === "opacity"
		) {
			if (!allowedOpacityExpression(node.right)) report(node, node.right.getText(sf));
		}
		ts.forEachChild(node, visit);
	}
	visit(sf);
	return violations;
}

function blankCss(text: string): string {
	return text.replace(/[^\n]/g, " ");
}

/** Masks comments and `@keyframes` bodies so their intermediate opacity steps are not read as declarations. */
function maskCssOpacityExempt(cssText: string): string {
	let css = cssText.replace(/\/\*[\s\S]*?\*\//g, (comment) => blankCss(comment));
	let out = "";
	let last = 0;
	const keyframes = /@(?:-webkit-)?keyframes\s+[\w-]+\s*\{/g;
	let match = keyframes.exec(css);
	while (match) {
		const open = match.index + match[0].length - 1;
		let depth = 0;
		let end = css.length;
		for (let i = open; i < css.length; i += 1) {
			if (css[i] === "{") depth += 1;
			else if (css[i] === "}") {
				depth -= 1;
				if (depth === 0) {
					end = i + 1;
					break;
				}
			}
		}
		out += css.slice(last, match.index) + blankCss(css.slice(match.index, end));
		last = end;
		keyframes.lastIndex = end;
		match = keyframes.exec(css);
	}
	return out + css.slice(last);
}

function findCssOpacityViolations(fileLabel: string, cssText: string): string[] {
	const masked = maskCssOpacityExempt(cssText);
	const violations: string[] = [];
	masked.split(/\r?\n/).forEach((line, index) => {
		for (const match of line.matchAll(/(?<![\w-])opacity\s*:\s*([^;{}\n]+)/g)) {
			const value = match[1]!.trim();
			if (!isAllowedOpacityValue(value)) violations.push(`${fileLabel}:${index + 1}: opacity: ${value}`);
		}
	});
	return violations;
}

/** What runs has the ring of a working agent (`WorkingRing`); the icon of a refresh button stays still. */
const SPINNER_RE = /\banimate-spin\b/g;

/** Labels are written in sentence case; an abbreviation as RTT is typed in capitals. */
const UPPERCASE_RE = /(?<![\w-])uppercase(?![\w-])/g;
const UPPERCASE_EXCEPTIONS: Readonly<Record<string, string>> = {
	"docs/docs.css": "the separate documentation site, which has a look of its own",
};

/**
 * A link to a file or a place in the app is blue and has its underline only under the pointer; a web link is ink with an
 * underline. So nothing is blue and underlined at rest, and nothing turns blue only under the pointer.
 */
const LINK_RE =
	/\bdecoration-blue\b|(?<![\w:/-])hover:text-blue\b|(?<![\w:-])text-blue(?=[^"'`]*(?<![\w:-])underline(?![\w-]))|(?<![\w:-])underline(?![\w-])(?=[^"'`]*(?<![\w:-])text-blue\b)/g;

/** Amber is the token `yellow`, so a class with `amber` draws nothing; a checked box or a chosen option is ink. */
const COLOUR_RE = /\b(?:text|bg|border|fill|stroke)-amber\b|(?<![\w-])accent-blue\b|\bchecked \? "[^"]*\b(?:border|bg|text)-blue\b/g;

/** The size of an icon in an object that is spread into it, as `{ ...ICON, size: 11 }`, which the `icon` rule does not see. */
const SPREAD_ICON_RE = /\{ (?:\.\.\.\w+, )?size: (?!(?:14|16)\b(?!\.))[\d.]+/g;
const SPREAD_ICON_EXCEPTIONS: Readonly<Record<string, string>> = {
	"nodes/workspace/RunTimeline.tsx": "the compact timeline of a run still has signs of 11 px beside its text",
};

/** Glass is only in `.surface-inspector`, which is a rule of `styles.css`, not a class of Tailwind. */
const GLASS_RE = /\bbackdrop-blur\b/g;
const GLASS_EXCEPTIONS: Readonly<Record<string, string>> = {
	"nodes/workspace/DevLatencyHud.tsx": "a tool for developers, which floats over any view",
};

/** Paired inline-code backticks (e.g. ``(`pika.sandbox`)``) inside JSX text or single/double-quoted UI strings. */
const BACKTICK_INLINE_RE = /`[^`\s\r\n][^`\r\n]*`/;

/**
 * Opacity only shows or hides (0 and 100), marks a disabled control (`opacity-disabled`), or marks something dragged
 * or on its way out (`opacity-outgoing`). Quieter text and icons use the colour tokens `muted` and `subtle`, never an
 * alpha text colour; fills and strokes are solid colours too. Animations keep their intermediate opacity steps inside
 * `@keyframes`.
 *
 * What this gate cannot see: an opacity value computed at runtime through a variable or prop, transparency baked into
 * a colour (`rgb(… / 0.5)`, `color-mix`, a CSS custom property), or SVG `fillOpacity`/`strokeOpacity` attributes.
 */
const OPACITY_RE = /(?<![\w-])opacity-(?!(?:0|100|disabled|outgoing)(?![\w./-]))[^\s"'`]+/g;
const TEXT_ALPHA_RE =
	/(?<![\w-])text-(?:[a-z][a-z0-9-]*|\[[^\]]+\])\/(?!(?:0|100)(?![\w./-]))(?:\d+(?:\.\d+)?%?|\[[^\]]+\])/g;
const MARK_ALPHA_RE =
	/(?<![\w-])(?:fill|stroke)-[^\s"'`]+\/(?!(?:0|100)(?![\w./-]))(?:\d+(?:\.\d+)?%?|\[[^\]]+\])/g;

/**
 * Frozen post-Wave-A ceilings for raw HTML controls and hand-rolled ARIA widgets outside `apps/web/src/components/ui/`.
 * Wave B and all subsequent PRs may ONLY drive these numbers DOWN — never upward.
 */
const COMPONENT_BYPASS_CEILINGS = {
	rawButton: 0,
	rawInput: 0,
	rawTextarea: 0,
	customRoleTablist: 0,
	customRoleDialog: 0,
	customRoleSwitch: 0,
	customRoleButton: 0,
	customRoleTooltip: 0,
} as const;

type BypassCategory = keyof typeof COMPONENT_BYPASS_CEILINGS;

interface AstAuditResult {
	baseUiImportsOutsideUi: string[];
	toastMountsOutsideUi: string[];
	toastMountsInUi: string[];
	rawSelectOutsideUi: string[];
	handRolledSelectionRoles: string[];
	backtickCopy: string[];
	bypassCounts: Record<BypassCategory, number>;
}

const SELECTION_ROLES = new Set(["radio", "checkbox", "radiogroup"]);
const SELECTION_ROLE_FILES = new Set(["components/ui/radio-group.tsx", "components/ui/checkbox.tsx"]);

/**
 * Resolves the finite set of string role literals an expression can yield (ignoring `undefined`, `null`, and
 * `false`). Returns `null` if any branch is dynamic (for example `role={role}` from a variable or call).
 */
function resolveStaticRoleValues(expr: ts.Expression): string[] | null {
	if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
	if (
		expr.kind === ts.SyntaxKind.UndefinedKeyword ||
		expr.kind === ts.SyntaxKind.NullKeyword ||
		expr.kind === ts.SyntaxKind.FalseKeyword ||
		(ts.isIdentifier(expr) && expr.text === "undefined")
	) {
		return [];
	}
	if (
		ts.isParenthesizedExpression(expr) ||
		ts.isAsExpression(expr) ||
		ts.isSatisfiesExpression(expr) ||
		ts.isNonNullExpression(expr) ||
		ts.isTypeAssertionExpression(expr)
	) {
		return resolveStaticRoleValues(expr.expression);
	}
	if (ts.isConditionalExpression(expr)) {
		const whenTrue = resolveStaticRoleValues(expr.whenTrue);
		const whenFalse = resolveStaticRoleValues(expr.whenFalse);
		return whenTrue && whenFalse ? [...whenTrue, ...whenFalse] : null;
	}
	if (ts.isBinaryExpression(expr)) {
		const op = expr.operatorToken.kind;
		if (op === ts.SyntaxKind.AmpersandAmpersandToken) return resolveStaticRoleValues(expr.right);
		if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
			const left = resolveStaticRoleValues(expr.left);
			const right = resolveStaticRoleValues(expr.right);
			return left && right ? [...left, ...right] : null;
		}
	}
	if (ts.isElementAccessExpression(expr)) {
		let target: ts.Expression = expr.expression;
		while (ts.isParenthesizedExpression(target)) target = target.expression;
		if (ts.isObjectLiteralExpression(target)) {
			const collected: string[] = [];
			for (const prop of target.properties) {
				if (!ts.isPropertyAssignment(prop)) return null;
				const vals = resolveStaticRoleValues(prop.initializer);
				if (!vals) return null;
				collected.push(...vals);
			}
			return collected;
		}
		if (ts.isArrayLiteralExpression(target)) {
			const collected: string[] = [];
			for (const el of target.elements) {
				if (ts.isSpreadElement(el)) return null;
				const vals = resolveStaticRoleValues(el);
				if (!vals) return null;
				collected.push(...vals);
			}
			return collected;
		}
	}
	return null;
}

/** Collects string literals nested anywhere inside an expression so forbidden selection roles are still flagged inside dynamic expressions. */
function collectEmbeddedRoleLiterals(expr: ts.Expression): string[] {
	const found: string[] = [];
	function walk(node: ts.Node) {
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			if (SELECTION_ROLES.has(node.text)) found.push(node.text);
			return;
		}
		if (ts.isConditionalExpression(node)) {
			walk(node.whenTrue);
			walk(node.whenFalse);
			return;
		}
		ts.forEachChild(node, walk);
	}
	walk(expr);
	return found;
}

function auditTsxSource(file: string, source: string): AstAuditResult {
	const result: AstAuditResult = {
		baseUiImportsOutsideUi: [],
		toastMountsOutsideUi: [],
		toastMountsInUi: [],
		rawSelectOutsideUi: [],
		handRolledSelectionRoles: [],
		backtickCopy: [],
		bypassCounts: {
			rawButton: 0,
			rawInput: 0,
			rawTextarea: 0,
			customRoleTablist: 0,
			customRoleDialog: 0,
			customRoleSwitch: 0,
			customRoleButton: 0,
			customRoleTooltip: 0,
		},
	};
	const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
	const inUi = file.startsWith("components/ui/");
	const inSelectionPrimitive = SELECTION_ROLE_FILES.has(file);
	const isDocOrDev = file.startsWith("docs/") || file.startsWith("dev/") || file.startsWith("documents/dev/");
	const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

	function visit(node: ts.Node) {
		if (
			!inUi &&
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const spec = node.moduleSpecifier.text;
			if (spec === "@base-ui/react" || spec.startsWith("@base-ui/react/")) {
				result.baseUiImportsOutsideUi.push(`${file}:${lineOf(node)}: ${spec}`);
			}
		}
		if (!inUi && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
			const arg = node.arguments[0];
			if (arg && ts.isStringLiteral(arg) && (arg.text === "@base-ui/react" || arg.text.startsWith("@base-ui/react/"))) {
				result.baseUiImportsOutsideUi.push(`${file}:${lineOf(node)}: import(${JSON.stringify(arg.text)})`);
			}
		}

		if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
			const tag = node.tagName.getText(sf);
			if (tag === "ToastProvider" || tag === "AppToastProvider" || tag === "ToastPrimitive.Provider") {
				(inUi ? result.toastMountsInUi : result.toastMountsOutsideUi).push(`${file}:${lineOf(node)}: <${tag}>`);
			}
			if (!inUi) {
				if (tag === "select") result.rawSelectOutsideUi.push(`${file}:${lineOf(node)}: <select>`);
				else if (tag === "button") result.bypassCounts.rawButton += 1;
				else if (tag === "input") result.bypassCounts.rawInput += 1;
				else if (tag === "textarea") result.bypassCounts.rawTextarea += 1;
			}
		}

		// Refuse hand-written radio/checkbox/radiogroup roles outside radio-group.tsx and checkbox.tsx, and
		// refuse dynamic `role={...}` outside components/ui/ unless it resolves only to string literals of other
		// roles. JSX spreads (`{...props}`) are not seen by this pass.
		if (!inSelectionPrimitive && ts.isJsxAttribute(node) && node.name.getText(sf) === "role" && node.initializer) {
			if (ts.isStringLiteral(node.initializer)) {
				if (SELECTION_ROLES.has(node.initializer.text)) {
					result.handRolledSelectionRoles.push(`${file}:${lineOf(node)}: role=${JSON.stringify(node.initializer.text)}`);
				}
			} else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
				const staticValues = resolveStaticRoleValues(node.initializer.expression);
				if (staticValues === null) {
					if (!inUi) {
						result.handRolledSelectionRoles.push(`${file}:${lineOf(node)}: dynamic role={${node.initializer.expression.getText(sf)}}`);
					} else {
						for (const roleVal of collectEmbeddedRoleLiterals(node.initializer.expression)) {
							result.handRolledSelectionRoles.push(`${file}:${lineOf(node)}: role=${JSON.stringify(roleVal)}`);
						}
					}
				} else {
					for (const roleVal of staticValues) {
						if (SELECTION_ROLES.has(roleVal)) {
							result.handRolledSelectionRoles.push(`${file}:${lineOf(node)}: role=${JSON.stringify(roleVal)}`);
						}
					}
				}
			}
		}

		if (!inUi && ts.isJsxAttribute(node) && node.name.getText(sf) === "role" && node.initializer) {
			let val: string | undefined;
			if (ts.isStringLiteral(node.initializer)) val = node.initializer.text;
			else if (ts.isJsxExpression(node.initializer) && node.initializer.expression && ts.isStringLiteral(node.initializer.expression)) {
				val = node.initializer.expression.text;
			}
			if (val === "tablist") result.bypassCounts.customRoleTablist += 1;
			else if (val === "dialog") result.bypassCounts.customRoleDialog += 1;
			else if (val === "switch") result.bypassCounts.customRoleSwitch += 1;
			const attributes = node.parent;
			const element =
				attributes && (ts.isJsxOpeningElement(attributes.parent) || ts.isJsxSelfClosingElement(attributes.parent))
					? attributes.parent
					: undefined;
			const tag = element ? element.tagName.getText(sf) : "";
			if ((tag === "div" || tag === "span") && val === "button") result.bypassCounts.customRoleButton += 1;
			else if ((tag === "div" || tag === "span") && val === "tooltip") result.bypassCounts.customRoleTooltip += 1;
		}

		if (!isDocOrDev) {
			if (ts.isJsxText(node) && BACKTICK_INLINE_RE.test(node.text)) {
				result.backtickCopy.push(`${file}:${lineOf(node)}: JSX ${JSON.stringify(node.text.trim())}`);
			} else if (ts.isStringLiteral(node) && BACKTICK_INLINE_RE.test(node.text) && !/^`+$/.test(node.text.trim())) {
				result.backtickCopy.push(`${file}:${lineOf(node)}: ${JSON.stringify(node.text)}`);
			}
		}

		ts.forEachChild(node, visit);
	}

	ts.forEachChild(sf, visit);
	return result;
}

let cachedAstAudit: AstAuditResult | undefined;

function auditWebAppAst(): AstAuditResult {
	if (!cachedAstAudit) {
		const merged: AstAuditResult = {
			baseUiImportsOutsideUi: [],
			toastMountsOutsideUi: [],
			toastMountsInUi: [],
			rawSelectOutsideUi: [],
			handRolledSelectionRoles: [],
			backtickCopy: [],
			bypassCounts: {
				rawButton: 0,
				rawInput: 0,
				rawTextarea: 0,
				customRoleTablist: 0,
				customRoleDialog: 0,
				customRoleSwitch: 0,
				customRoleButton: 0,
				customRoleTooltip: 0,
			},
		};
		for (const { file, source } of webAppSources()) {
			if (!/\.(?:tsx?)$/.test(file)) continue;
			const part = auditTsxSource(file, source);
			merged.baseUiImportsOutsideUi.push(...part.baseUiImportsOutsideUi);
			merged.toastMountsOutsideUi.push(...part.toastMountsOutsideUi);
			merged.toastMountsInUi.push(...part.toastMountsInUi);
			merged.rawSelectOutsideUi.push(...part.rawSelectOutsideUi);
			merged.handRolledSelectionRoles.push(...part.handRolledSelectionRoles);
			merged.backtickCopy.push(...part.backtickCopy);
			for (const key of Object.keys(merged.bypassCounts) as BypassCategory[]) {
				merged.bypassCounts[key] += part.bypassCounts[key];
			}
		}
		cachedAstAudit = merged;
	}
	return cachedAstAudit;
}

describe("Pika Design System ratchet gate (`docs/specs/DESIGN_SYSTEM.md`)", { timeout: 30_000 }, () => {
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

		for (const radiusRule of ["--radius-xs: 4px;", "--radius-sm: 6px;", "--radius-md: 12px;", "--radius-lg: 12px;"]) {
			expect(stylesCss, `Missing proportional radius token \`${radiusRule}\` in styles.css`).toContain(radiusRule);
		}
	});

	it("forbids off-scale micro font sizes in redesigned core workspace chrome & inspector files", () => {
		const violations: FontScaleViolation[] = [];
		for (const relPath of [...GUARDED_WORKSPACE_FILES, ...DOCUMENT_FILES]) {
			const fullPath = path.join(repoRoot, relPath);
			const source = readFileSync(fullPath, "utf8");
			violations.push(...findOffScaleFontSizes(relPath, source));
		}

		expect(
			violations,
			`Off-scale micro font sizes violate the integer type scale (12 / 13 / 16 / 20 / 24px):\n${violations
				.map((v) => `  ${v.file}:${v.line} -> ${v.token}`)
				.join("\n")}`,
		).toEqual([]);
	});

	/**
	 * A file that is not in the baseline may have nothing outside the scales; a listed one no more than its number.
	 * After lowering a number, or merging a branch that brings files from before the scales, write the file again with
	 * `PIKA_WRITE_DESIGN_BASELINE=1 pnpm run test:gates`. That only lowers the numbers of listed files and adds files
	 * that are not listed; a rise in a listed file still fails and has to be fixed in the source.
	 */
	it("adds no size outside the closed scales", () => {
		const measured = measureWebApp();
		if (process.env.PIKA_WRITE_DESIGN_BASELINE === "1") {
			const listed = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, ScaleCounts>;
			const lines = Object.entries(nextBaseline(listed, measured)).map(
				([file, counts]) => `\t${JSON.stringify(file)}: ${JSON.stringify(counts)}`,
			);
			writeFileSync(baselinePath, `{\n${lines.join(",\n")}\n}\n`);
		}
		const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, ScaleCounts>;
		const grown = Object.entries(measured).flatMap(([file, counts]) =>
			(Object.entries(counts) as [ScaleRule, number][])
				.filter(([rule, count]) => count > (baseline[file]?.[rule] ?? 0))
				.map(([rule, count]) => `  apps/web/src/${file}: ${rule} ${count}, allowed ${baseline[file]?.[rule] ?? 0}`),
		);
		expect(grown, `Sizes outside the closed scales (see the tokens in styles.css and uiIcon in icons.tsx):\n${grown.join("\n")}`).toEqual(
			[],
		);
	});

	it("draws no bar outside the heights but the tab strip of a split", () => {
		const sources = webAppSources();
		expect(sources.flatMap(({ file, source }) => findBarHeights(file, source))).toEqual(Object.keys(BAR_HEIGHT_EXCEPTIONS));
		// Its height is for that strip alone: another bar that borrows the constant is a second exception.
		expect(sources.flatMap(({ file, source }) => (source.match(/\bheight: TAB_STRIP_HEIGHT \}/g) ?? []).map(() => file))).toEqual([
			"nodes/workspace/WorkspaceView.tsx",
		]);
		expect(sources.filter(({ source }) => /\bTAB_STRIP_HEIGHT\b/.test(source)).map(({ file }) => file)).toEqual([
			"nodes/workspace/WorkspaceView.tsx",
			"nodes/workspace/drop-zone.ts",
		]);
	});

	it("turns nothing but the ring of what runs", () => {
		expect(findInWebApp(SPINNER_RE), "Use `WorkingRing` for what runs, and `aria-busy` on a refresh button").toEqual([]);
	});

	it("draws no label in capitals but on the documentation site", () => {
		expect(findInWebApp(UPPERCASE_RE, UPPERCASE_EXCEPTIONS), "Write labels in sentence case").toEqual([]);
	});

	it("draws links to files in blue and web links in ink", () => {
		expect(findInWebApp(LINK_RE), "A file: `text-blue hover:underline`. A web page: `text-ink underline`").toEqual([]);
	});

	it("draws checked boxes in ink, and names no colour that is not a token", () => {
		expect(findInWebApp(COLOUR_RE), "Use `yellow` for amber, and `accent` or `ink` for what is checked").toEqual([]);
	});

	it("spreads no other size of icon than 14 and 16 px", () => {
		expect(findInWebApp(SPREAD_ICON_RE, SPREAD_ICON_EXCEPTIONS), "Use `uiIcon(14)` or `uiIcon(16)`").toEqual([]);
	});

	it("blurs the ground of nothing but the inspector", () => {
		expect(findInWebApp(GLASS_RE, GLASS_EXCEPTIONS), "Use a plain ground, or `.surface-inspector` for the inspector").toEqual([]);
	});

	it("keeps opacity to showing, hiding, disabled, and dragged or outgoing things", () => {
		const stylesCss = readFileSync(stylesCssPath, "utf8");
		expect(stylesCss, "styles.css must define the one disabled opacity token").toContain("--opacity-disabled:");
		expect(stylesCss, "styles.css must define the one dragged/outgoing opacity token").toContain("--opacity-outgoing:");
		expect(
			findInWebApp(OPACITY_RE),
			"Use opacity-0/opacity-100 to show and hide, opacity-disabled for a disabled control, and opacity-outgoing for what is dragged or on its way out",
		).toEqual([]);
	});

	it("uses colour tokens for quieter text and icons, never a part-transparent text colour", () => {
		expect(
			findInWebApp(TEXT_ALPHA_RE),
			"Use text-muted or text-subtle for quieter text and icons, never a text colour with a numeric alpha",
		).toEqual([]);
		expect(findInWebApp(MARK_ALPHA_RE), "Fills and strokes are colours too: no part-transparent fill or stroke").toEqual([]);
	});

	it("allows no fractional opacity in CSS, inline styles, or SVG attributes outside keyframes", () => {
		const sources = webAppSources();
		const violations = [
			...sources.filter(({ file }) => file.endsWith(".css")).flatMap(({ file, source }) => findCssOpacityViolations(file, source)),
			...sources
				.filter(({ file }) => /\.tsx?$/.test(file))
				.flatMap(({ file, source }) => findTsxOpacityViolations(file, source)),
		];
		expect(
			violations,
			`Opacity is only 0, 1, var(--opacity-disabled), or var(--opacity-outgoing) outside @keyframes:
${violations.join("\n")}`,
		).toEqual([]);
	});

	it("enforces zero direct @base-ui/react imports outside apps/web/src/components/ui/", () => {
		const { baseUiImportsOutsideUi } = auditWebAppAst();
		expect(
			baseUiImportsOutsideUi,
			`Wrap Base UI primitives inside apps/web/src/components/ui/ instead of importing @base-ui/react directly:\n${baseUiImportsOutsideUi.join("\n")}`,
		).toEqual([]);
	});

	it("forbids retired legacy UI shims, ui-shadcn/, .ui-button CSS overrides, and --ws-* alias vars", () => {
		for (const retiredPath of [
			"apps/web/src/components/ui.tsx",
			"apps/web/src/components/ui-shadcn",
			"apps/web/src/documents/Switch.tsx",
			"apps/web/src/nodes/workspace/settingsPrimitives.tsx",
		]) {
			expect(existsSync(path.join(repoRoot, retiredPath)), `${retiredPath} is retired and must not be recreated`).toBe(false);
		}
		const uiButtonHits = webAppSources()
			.filter(({ file }) => file.endsWith(".css"))
			.flatMap(({ file, lines }) => lines.flatMap((line, i) => (line.includes(".ui-button") ? [`${file}:${i + 1}: ${line.trim()}`] : [])));
		expect(uiButtonHits, "`.ui-button` CSS overrides are retired; size buttons via `components/ui/button.tsx`").toEqual([]);

		const workspaceCss = readFileSync(workspaceCssPath, "utf8");
		expect(workspaceCss, "Do not reintroduce redundant `--ws-*` color alias variables in workspace.css").not.toMatch(/--ws-[a-z0-9-]+\s*:/);
	});

	it("enforces a single root ToastProvider mount across apps/web/src/", () => {
		const { toastMountsOutsideUi, toastMountsInUi } = auditWebAppAst();
		expect(
			toastMountsOutsideUi.length,
			`Mount at most ONE root <AppToastProvider> in App.tsx (found: ${toastMountsOutsideUi.join(", ")})`,
		).toBeLessThanOrEqual(1);
		expect(
			toastMountsInUi.length,
			`Define <ToastProvider> once inside components/ui/toast.tsx (found: ${toastMountsInUi.join(", ")})`,
		).toBeLessThanOrEqual(1);
	});

	it("forbids raw <select> elements outside apps/web/src/components/ui/", () => {
		const { rawSelectOutsideUi } = auditWebAppAst();
		expect(rawSelectOutsideUi, `Use components/ui/select.tsx instead of raw <select> elements:\n${rawSelectOutsideUi.join("\n")}`).toEqual(
			[],
		);
	});

	it("forbids hand-rolled radio, checkbox, and radiogroup roles outside radio-group.tsx and checkbox.tsx", () => {
		const { handRolledSelectionRoles } = auditWebAppAst();
		expect(
			handRolledSelectionRoles,
			`Use components/ui/radio-group.tsx or components/ui/checkbox.tsx instead of hand-written radio/checkbox/radiogroup roles:\n${handRolledSelectionRoles.join("\n")}`,
		).toEqual([]);
	});

	it("forbids literal Markdown backtick identifiers in user-facing UI copy outside docs/ and dev/", () => {
		const { backtickCopy } = auditWebAppAst();
		expect(
			backtickCopy,
			`Remove raw Markdown backticks from user-facing UI copy (use plain words or <code className="code-chip">):\n${backtickCopy.join("\n")}`,
		).toEqual([]);
	});

	it("enforces strictly non-increasing per-category component bypass ratchets outside components/ui/", () => {
		const { bypassCounts } = auditWebAppAst();
		const regressions = (Object.keys(COMPONENT_BYPASS_CEILINGS) as BypassCategory[])
			.filter((category) => bypassCounts[category] > COMPONENT_BYPASS_CEILINGS[category])
			.map(
				(category) =>
					`  ${category}: ${bypassCounts[category]} (ceiling ${COMPONENT_BYPASS_CEILINGS[category]}) — use apps/web/src/components/ui/ instead`,
			);
		expect(
			regressions,
			`UI component bypass debt grew above its frozen Wave A ceiling (never raise ceilings; migrate to components/ui/):\n${regressions.join("\n")}`,
		).toEqual([]);
	});

	it("bans any import or reference to the retired PlainField component and any ws-ghost class outside components/ui/", () => {
		const offenders: string[] = [];
		for (const { file, source } of webAppSources()) {
			if (file.startsWith("components/ui/")) continue;
			if (/\bPlainField\b|\bPlainInput\b|\bPlainTextarea\b/.test(source) || source.includes("ws-ghost")) offenders.push(file);
		}
		expect(
			offenders,
			`Retired PlainField and ws-ghost are banned; use components/ui/ primitives instead:\n${offenders.join("\n")}`,
		).toEqual([]);
	});

	it("never accepts a rise in a listed file or blesses an unlisted file when the baseline is written", () => {
		expect(
			nextBaseline(
				{
					"mixed.tsx": { text: 5, icon: 2, height: 1 },
					"clean.tsx": { text: 1 },
					"deleted.tsx": { text: 4 },
				},
				{
					"mixed.tsx": { text: 3, icon: 4, radius: 2 },
					"new.tsx": { text: 7, tracking: 1 },
				},
			),
		).toEqual({
			// text fell, icon rose and keeps its old number, height reached zero, radius is a new rule and stays forbidden,
			// and brand-new unlisted `new.tsx` is NEVER blessed into the baseline.
			"mixed.tsx": { text: 3, icon: 2 },
		});
	});

	it("validates AST anti-bypass matchers catch real violations without false positives", () => {
		const bad = auditTsxSource(
			"pages/Sample.tsx",
			[
				'import { Dialog } from "@base-ui/react/dialog";',
				"export function Sample() {",
				'  const note = "Configured in (`pika.sandbox`)";',
				"  const tmpl = `Template ${note} stays valid`;",
				'  const key = "Ctrl+Shift+`";',
				'  const fence = "```";',
				'  const sel = document.querySelector("[role=\\"dialog\\"]");',
				"  return (",
				'    <div role="dialog">',
				'      <div role="tablist" />',
				'      <div role="switch" />',
				'      <span role="button" />',
				'      <div role="tooltip" />',
				'      <div role="radiogroup" />',
				'      <span role={x ? "radio" : "checkbox"} />',
				'      <span role={kind === "radio" ? "menuitemradio" : "menuitemcheckbox"} />',
				'      <span role={isErr ? "alert" : undefined} />',
				"      <span role={roleVar} />",
				'      <span role={cond ? roleVar : "status"} />',
				"      <p>Stored in `config.json`</p>",
				"      <select><option>a</option></select>",
				'      <button type="button">{tmpl}{key}{fence}{String(sel)}</button>',
				"      <input /><textarea />",
				"      <ToastProvider />",
				"    </div>",
				"  );",
				"}",
			].join("\n"),
		);
		expect(bad.baseUiImportsOutsideUi).toHaveLength(1);
		expect(bad.toastMountsOutsideUi).toHaveLength(1);
		expect(bad.rawSelectOutsideUi).toHaveLength(1);
		expect(bad.handRolledSelectionRoles).toEqual([
			'pages/Sample.tsx:14: role="radiogroup"',
			'pages/Sample.tsx:15: role="radio"',
			'pages/Sample.tsx:15: role="checkbox"',
			"pages/Sample.tsx:18: dynamic role={roleVar}",
			'pages/Sample.tsx:19: dynamic role={cond ? roleVar : "status"}',
		]);
		expect(
			auditTsxSource("components/ui/option-row.tsx", 'export const x = <div role={a ? "radio" : "checkbox"} />;').handRolledSelectionRoles,
		).toHaveLength(2);
		expect(auditTsxSource("components/ui/custom.tsx", "export const x = <div role={roleVar} />;").handRolledSelectionRoles).toEqual([]);
		expect(
			auditTsxSource("components/ui/radio-group.tsx", 'export const x = <div role="radiogroup"><span role="radio" /></div>;')
				.handRolledSelectionRoles,
		).toEqual([]);
		expect(auditTsxSource("components/ui/checkbox.tsx", 'export const x = <span role="checkbox" />;').handRolledSelectionRoles).toEqual([]);
		expect(bad.backtickCopy).toHaveLength(2);
		expect(bad.bypassCounts).toEqual({
			rawButton: 1,
			rawInput: 1,
			rawTextarea: 1,
			customRoleTablist: 1,
			customRoleDialog: 1,
			customRoleSwitch: 1,
			customRoleButton: 1,
			customRoleTooltip: 1,
		});
	});

	it("validates gate matchers catch real violations cleanly", () => {
		expect('<Loader2 className="shrink-0 animate-spin" />'.match(SPINNER_RE)).toHaveLength(1);
		expect(
			'className="text-meta uppercase" sm:uppercase text-transform: uppercase; isUppercase toUpperCase()'.match(UPPERCASE_RE),
		).toHaveLength(3);
		for (const link of ["text-blue/80 underline", "underline p-1 text-blue", "text-ink hover:text-blue", "underline decoration-blue/40"])
			expect(link.match(LINK_RE), link).toHaveLength(1);
		for (const link of ["text-blue underline-offset-2 hover:underline", "text-ink underline decoration-muted"])
			expect(link.match(LINK_RE), link).toBeNull();
		expect(
			"{ ...ICON, size: 11.5 } { size: 10, x: 1 } { size: 14 } { size: 16, x: 1 } { ...uiIcon(14) }".match(SPREAD_ICON_RE),
		).toHaveLength(2);
		expect("bg-page/95 backdrop-blur-xs".match(GLASS_RE)).toHaveLength(1);
		expect('text-amber accent-blue checked ? "border-blue bg-page" : "" text-yellow accent-accent'.match(COLOUR_RE)).toHaveLength(3);
		expect(
			countOffScale(
				'<Check size={13} /> <Mark author={a} size={14} /> className="text-[11px] text-[13px] text-[18px] text-[20px] text-sm leading-[18px] font-bold text-ink h-8 h-7 h-[26px] h-[320px] rounded-[6px] rounded-[8px] rounded-full tracking-[-0.01em]" /> <text fontSize="11" fontSize={10} fontSize="12" fontSize={16} />',
			),
		).toEqual({ text: 3, lineHeight: 1, weight: 1, fontSize: 2, icon: 1, height: 2, radius: 1, tracking: 1 });
		expect(
			countOffScale(
				"a { font-size: 12.5px; line-height: 24px; font-weight: 700; border-radius: 10px; letter-spacing: -0.006em; } b { font-size: 24px; line-height: 26px; font-weight: 600; border-radius: 9999px; letter-spacing: 0; } c { font-weight: bold; }",
			),
		).toEqual({
			text: 1,
			lineHeight: 1,
			weight: 2,
			radius: 1,
			tracking: 1,
		});
		expect(
			findBarHeights(
				"a.tsx",
				'const TOP_BAR_HEIGHT = 36; const ROW_HEIGHT = 30; const LIST_NOTICE_HEIGHT = 36; const BAR_HEIGHT = 44; <div style={{ width: 9, height: 36 }} /> <div style={{ height: 360 }} /> <div style={{ minHeight: "40px" }} />',
			),
		).toHaveLength(3);
		expect(
			findBarHeights("a.css", "a { height: 36px; } b { min-height: 32px; } c { line-height: 32px; height: 44px; max-height: 36px; }"),
		).toHaveLength(2);
		expect(
			findShadowRingViolations(
				"sample.css",
				"--shadow-popover: 0 12px 24px rgb(0 0 0 / 0.2), 0 0 0 1px rgb(0 0 0 / 0.1);\n--ws-composer-shadow: 0 0 0 1px rgb(0 0 0 / 0.15);",
			),
		).toHaveLength(2);
		expect(findShadowRingViolations("sample.css", "--shadow-popover: 0 12px 32px -8px rgb(28 27 25 / 0.14);")).toEqual([]);
		expect(
			findOffScaleFontSizes("sample.tsx", 'className="text-[9px] text-[10.5px] text-[11.5px] text-[12.5px] text-[12px]"').map(
				(v) => v.token,
			),
		).toEqual(["text-[9px]", "text-[10.5px]", "text-[11.5px]", "text-[12.5px]"]);
		for (const allowed of ["opacity-0", "opacity-100", "opacity-disabled", "opacity-outgoing", "disabled:opacity-disabled"])
			expect(allowed.match(OPACITY_RE), allowed).toBeNull();
		for (const bad of ["opacity-45", "disabled:opacity-60", "opacity-[0.5]", "opacity-0.5", "opacity-(--x)"])
			expect(bad.match(OPACITY_RE), bad).toHaveLength(1);
		for (const bad of [
			"text-ink/80",
			"text-muted/60",
			"group-hover/file:text-blue/80",
			"text-ink/40",
			"text-ink/[.5]",
			"text-[color:var(--ink)]/50",
		])
			expect(bad.match(TEXT_ALPHA_RE), bad).toHaveLength(1);
		for (const allowed of ["text-ink", "text-muted", "text-subtle", "disabled:text-faint", "bg-ink/45", "text-ink/0", "text-ink/100"])
			expect(allowed.match(TEXT_ALPHA_RE), allowed).toBeNull();
		for (const bad of ["fill-muted/60", "fill-(--slide-select)/25", "stroke-ink/60"])
			expect(bad.match(MARK_ALPHA_RE), bad).toHaveLength(1);
		for (const allowed of ["fill-white", "fill-(--slide-select-soft)", "fill-ink/100", "stroke-(--diagram-select)"])
			expect(allowed.match(MARK_ALPHA_RE), allowed).toBeNull();
		expect(findCssOpacityViolations("a.css", "a { opacity: 0; } b { opacity: 1 !important; } c { opacity: var(--opacity-disabled); }")).toEqual([]);
		expect(findCssOpacityViolations("a.css", "@keyframes k { 50% { opacity: 0.45; } } a { opacity: 0.6; }")).toHaveLength(1);
		expect(
			findTsxOpacityViolations("a.tsx", '<div style={{ opacity: 0 }} /><i opacity="0.3" /><b style={{ opacity: "var(--opacity-outgoing)" }} />'),
		).toHaveLength(1);
		expect(findTsxOpacityViolations("a.tsx", "node.style.opacity = visible ? \"1\" : \"0\";")).toEqual([]);
		expect(findTsxOpacityViolations("a.tsx", "const o = { opacity: 0.5 };")).toHaveLength(1);
	});
});
