import { ArrowBigUp, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronUp, Command, CornerDownLeft, Delete, Option } from "lucide-react";
import { IS_MAC } from "../nodes/keys";
import { cn } from "./ui";

export type KeycapToken = "cmd" | "opt" | "ctrl" | "shift" | "enter" | "left" | "right" | "up" | "down" | "backspace" | (string & {});

export type KeycapTone = "subtle" | "solid" | "ghost" | "inverted" | "plain";
export type KeycapSize = "sm" | "xs";

const MAC_PREFIX_MAP: Record<string, KeycapToken> = {
	"⌘": "cmd",
	"⌥": "opt",
	"⌃": "ctrl",
	"⇧": "shift",
};

const SYMBOL_MAP: Record<string, KeycapToken> = {
	"⌘": "cmd",
	"⌥": "opt",
	"⌃": "ctrl",
	"⇧": "shift",
	"↵": "enter",
	"⏎": "enter",
	"←": "left",
	"→": "right",
	"↑": "up",
	"↓": "down",
	"⌫": "backspace",
};

function normalizeToken(raw: string): KeycapToken {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	if (trimmed in SYMBOL_MAP) return SYMBOL_MAP[trimmed]!;
	switch (trimmed.toLowerCase()) {
		case "cmd":
		case "command":
		case "meta":
			return "cmd";
		case "opt":
		case "option":
		case "alt":
			return "opt";
		case "ctrl":
		case "control":
			return "ctrl";
		case "shift":
			return "shift";
		case "enter":
		case "return":
			return "enter";
		case "left":
		case "arrowleft":
			return "left";
		case "right":
		case "arrowright":
			return "right";
		case "up":
		case "arrowup":
			return "up";
		case "down":
		case "arrowdown":
			return "down";
		case "backspace":
			return "backspace";
		default:
			return trimmed;
	}
}

/**
 * Parses a human-formatted shortcut chord (e.g. `"⌥⌘N"`, `"⌘⇧M"`, `"Ctrl+Shift+Down"`,
 * `"⌘-click"`, `"↑ ↓"`, `"Esc"`, `"/"`) into normalized `<Keycap>` tokens.
 */
export function parseShortcutChord(raw: string): KeycapToken[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];

	// Normalize common cross-platform labels like `⌘/Ctrl+Enter` or `Cmd/Ctrl + scroll`.
	const collapsedMod = trimmed.replace(/(?:⌘|Cmd)\s*\/\s*Ctrl/gi, "cmd");

	// Split pointer combos such as `⌘-click` or `Ctrl-click`.
	const pointerMatch = /^(.+?)-(click|drag|scroll)$/i.exec(collapsedMod);
	if (pointerMatch) {
		return [...parseShortcutChord(pointerMatch[1]!), pointerMatch[2]!.toLowerCase()];
	}

	// Split explicit `+`-joined chords (`Ctrl+Shift+M`, `Shift + scroll`, `Ctrl++`).
	if (collapsedMod.length > 1 && /\+/.test(collapsedMod)) {
		const trailingPlus = collapsedMod.endsWith("++");
		const base = trailingPlus ? collapsedMod.slice(0, -1) : collapsedMod;
		const parts = base.split(/\s*\+\s*/).filter(Boolean);
		if (parts.length > 1 || trailingPlus) {
			const out = parts.flatMap((part) => parseShortcutChord(part));
			if (trailingPlus) out.push("+");
			return out;
		}
	}

	// Split space-separated key pairs such as `↑ ↓`, `← →`, `[ ]`.
	if (/\s+/.test(collapsedMod)) {
		return collapsedMod
			.split(/\s+/)
			.filter(Boolean)
			.flatMap((part) => parseShortcutChord(part));
	}

	// Peel contiguous macOS modifier glyphs (`⌥⇧⌘1`, `⌥⌘N`, `⌃⌘\\`, `⌘↵`).
	const chars = [...collapsedMod];
	if (chars.length > 1 && chars[0]! in MAC_PREFIX_MAP) {
		const tokens: KeycapToken[] = [];
		let idx = 0;
		while (idx < chars.length && chars[idx]! in MAC_PREFIX_MAP) {
			tokens.push(MAC_PREFIX_MAP[chars[idx]!]!);
			idx += 1;
		}
		const rest = chars.slice(idx).join("");
		if (rest) tokens.push(normalizeToken(rest));
		return tokens;
	}

	const normalized = normalizeToken(collapsedMod);
	return normalized ? [normalized] : [];
}

function renderKeyGlyph(token: KeycapToken, mac: boolean, glyphSize: number) {
	const props = {
		size: glyphSize,
		strokeWidth: 1.55,
		absoluteStrokeWidth: true,
		"aria-hidden": true as const,
	};
	switch (token) {
		case "cmd":
			return mac ? (
				<>
					<Command {...props} />
					<span className="sr-only">⌘</span>
				</>
			) : (
				<span>Ctrl</span>
			);
		case "opt":
			return mac ? (
				<>
					<Option {...props} />
					<span className="sr-only">⌥</span>
				</>
			) : (
				<span>Alt</span>
			);
		case "ctrl":
			return mac ? (
				<>
					<ChevronUp {...props} />
					<span className="sr-only">⌃</span>
				</>
			) : (
				<span>Ctrl</span>
			);
		case "shift":
			return mac ? (
				<>
					<ArrowBigUp {...props} />
					<span className="sr-only">⇧</span>
				</>
			) : (
				<span>Shift</span>
			);
		case "enter":
			return (
				<>
					<CornerDownLeft {...props} />
					<span className="sr-only">↵</span>
				</>
			);
		case "left":
			return (
				<>
					<ArrowLeft {...props} />
					<span className="sr-only">←</span>
				</>
			);
		case "right":
			return (
				<>
					<ArrowRight {...props} />
					<span className="sr-only">→</span>
				</>
			);
		case "up":
			return (
				<>
					<ArrowUp {...props} />
					<span className="sr-only">↑</span>
				</>
			);
		case "down":
			return (
				<>
					<ArrowDown {...props} />
					<span className="sr-only">↓</span>
				</>
			);
		case "backspace":
			return (
				<>
					<Delete {...props} />
					<span className="sr-only">⌫</span>
				</>
			);
		default:
			return <span>{token}</span>;
	}
}

function isWordToken(token: KeycapToken, mac: boolean): boolean {
	if (token === "cmd" || token === "opt" || token === "ctrl" || token === "shift") return !mac;
	if (token === "enter" || token === "left" || token === "right" || token === "up" || token === "down" || token === "backspace") {
		return false;
	}
	return token.length > 1;
}

export interface KeycapProps {
	token: KeycapToken;
	tone?: KeycapTone;
	size?: KeycapSize;
	active?: boolean;
	elevated?: boolean;
	mac?: boolean;
	as?: "kbd" | "span";
	className?: string;
}

/**
 * Compact Graphite flat micro-keycap.
 *
 * Uses crisp Lucide vector glyphs for macOS modifier/navigation/return keys (`⌘`, `⌥`, `⌃`, `⇧`, `↩`)
 * and `font-sans` tabular numerals so shortcut hints never fall back to mismatched system symbol fonts.
 */
export function Keycap({
	token,
	tone = "subtle",
	size = "sm",
	active = false,
	elevated = false,
	mac = IS_MAC,
	as = "kbd",
	className,
}: KeycapProps) {
	const wide = isWordToken(token, mac);
	const glyphSize = size === "xs" ? 9.5 : 10;
	const Tag = as;

	return (
		<Tag
			data-keycap={token}
			className={cn(
				"inline-flex shrink-0 select-none items-center justify-center font-sans text-meta font-medium leading-none transition-colors tnum",
				tone === "plain"
					? "h-4 min-w-[12px] text-current"
					: cn("rounded-xs", size === "xs" ? (wide ? "h-4 px-1" : "h-4 min-w-4 px-[3px]") : wide ? "h-5 px-1.5" : "h-5 min-w-[18px] px-1"),
				tone === "solid" && "bg-page/15 text-page",
				tone === "inverted" && "bg-tip-ink/15 text-tip-ink",
				tone === "ghost" && "border border-line/80 bg-page/75 text-muted",
				tone === "subtle" &&
					cn(
						active
							? "border border-blue/35 bg-blue/10 text-blue"
							: elevated
								? "border border-line-strong bg-soft text-ink"
								: "border border-line bg-sidebar/80 text-subtle",
						"group-data-disabled/opt:border-line group-data-disabled/opt:bg-sidebar/80 group-data-disabled/opt:text-faint",
					),
				className,
			)}
		>
			{renderKeyGlyph(token, mac, glyphSize)}
		</Tag>
	);
}

export interface KeycapGroupProps {
	keys: readonly KeycapToken[];
	tone?: KeycapTone;
	size?: KeycapSize;
	active?: boolean;
	elevated?: boolean;
	mac?: boolean;
	as?: "kbd" | "span";
	decorative?: boolean;
	title?: string;
	className?: string;
	keycapClassName?: string;
}

export function KeycapGroup({
	keys,
	tone = "subtle",
	size = "sm",
	active = false,
	elevated = false,
	mac = IS_MAC,
	as = "kbd",
	decorative = true,
	title,
	className,
	keycapClassName,
}: KeycapGroupProps) {
	return (
		<span
			className={cn(
				"inline-flex shrink-0 items-center",
				tone === "plain" ? "gap-[2px]" : size === "xs" ? "gap-[2px]" : "gap-[3px]",
				className,
			)}
			title={title}
			aria-hidden={decorative ? "true" : undefined}
		>
			{keys.map((token, idx) => (
				<Keycap
					key={`${token}-${idx}`}
					token={token}
					tone={tone}
					size={size}
					active={active}
					elevated={elevated}
					mac={mac}
					as={as}
					className={keycapClassName}
				/>
			))}
		</span>
	);
}

export interface ShortcutKeysProps extends Omit<KeycapGroupProps, "keys"> {
	chord: string;
}

function inferMacFromChord(chord: string): boolean {
	const hasMacGlyph = /[⌘⌥⌃⇧]/.test(chord);
	const hasPcWord = /\b(?:Ctrl|Alt|Win)\b/i.test(chord);
	if (hasMacGlyph && !hasPcWord) return true;
	if (hasPcWord && !hasMacGlyph) return false;
	return IS_MAC;
}

export function ShortcutKeys({ chord, mac, ...rest }: ShortcutKeysProps) {
	const keys = parseShortcutChord(chord);
	if (keys.length === 0) return null;
	return <KeycapGroup keys={keys} mac={mac ?? inferMacFromChord(chord)} {...rest} />;
}
