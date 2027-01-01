/**
 * The fonts the Nodes terminal and editor draw with. System monospace fonts back up Google Sans Code. The bundled Symbols Nerd
 * Font Mono (`styles.css`, Private Use Area only) fills in the icons pi's footer and other TUIs print, which no
 * system font has. Its `unicode-range` keeps it off every other character, so it never replaces text.
 */
export const SYMBOLS_FONT = "Symbols Nerd Font Mono";
export const CODE_FONT = "Google Sans Code";
const MONO_FONTS = `"${CODE_FONT}", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas`;
export const MONO_FONT_FAMILY = `${MONO_FONTS}, "${SYMBOLS_FONT}", monospace`;

/** An icon in the symbols font's range (md-source-branch, pi's branch icon): a face loads only for text it covers. */
const SYMBOL_SAMPLE = "\u{F062C}";

/** How long a terminal waits for its fonts before it opens anyway. */
export const FONT_WAIT_MS = 2_000;

/** The parts of `document.fonts` used here. */
export interface FontSet {
	load(font: string, text?: string): Promise<unknown>;
	check(font: string, text?: string): boolean;
}

export const documentFonts = (): FontSet | undefined =>
	typeof document !== "undefined" && "fonts" in document ? document.fonts : undefined;

/** Start once the first frame's fonts are ready, or proceed with fallbacks after a failure or timeout. */
export function waitForTerminalFonts(fonts: FontSet | undefined, fontSize: number, ready: () => void, waitMs = FONT_WAIT_MS): () => void {
	if (!fonts) {
		ready();
		return () => {};
	}
	let disposed = false;
	let opened = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const open = () => {
		if (disposed || opened) return;
		opened = true;
		clearTimeout(timer);
		ready();
	};
	const symbols = `${fontSize}px "${SYMBOLS_FONT}"`;
	if (fonts.check(symbols, SYMBOL_SAMPLE)) open();
	else {
		timer = setTimeout(open, waitMs);
		Promise.all([fonts.load(`${fontSize}px ${MONO_FONTS}`), fonts.load(symbols, SYMBOL_SAMPLE)]).then(open, (error: unknown) => {
			// The terminal still works, with blank or tofu icons, as before the font was bundled.
			console.warn("pika: the terminal's fonts failed to load", error);
			open();
		});
	}
	return () => {
		disposed = true;
		clearTimeout(timer);
	};
}
