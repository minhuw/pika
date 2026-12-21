/**
 * Serializing a headless `libghostty-vt` screen into a standard VT `Snapshot.data` that reproduces it, modes included.
 *
 * Uses `ghostty_formatter_terminal_new` with `EMIT = VT`, `UNWRAP = false`, `TRIM = false`, and `EXTRAS = 0xffe`
 * (`GHOSTTY_FORMATTER_EXTRAS_ALL & ~PALETTE`, omitting the 256-color palette dump so viewer themes win). This
 * restores modified modes (1049, 1, 4, 6, 7, 12, 25, 45, 66, 1000–1004, 1006, 1016, 2004, 2027), cell content and
 * styles, graphemes, OSC 8 hyperlinks, DECSTBM/DECSLRM scroll regions, cursor position (with origin-mode offset
 * and pending wrap), active SGR/charsets, and Kitty keyboard flags (`CSI = flags ; 1 u`).
 *
 * Upstream `formatter.zig` omits DECSCUSR cursor shape (`CSI Ps SP q`), so `restoreSuffix` reads
 * `vt.renderState.cursor` (`visualStyle` + `blinking`) and appends the minimal DECSCUSR sequence when non-default.
 */
import { CursorVisualStyle, GhosttyResult, PointTag } from "@gkoreli/ghostty-vt-js";
import { LIMITS, producerJsonBudgetForFrame, utf8Length, type TerminalInfo } from "@pika/protocol/protocol";
import { GHOSTTY_ABI, type GhosttyHeadless, readWasmCString, withWasmMemory } from "./ghostty.ts";

const utf8Decoder = new TextDecoder("utf-8");

interface TypeManifestEntry {
	size?: number;
	fields?: Record<string, { offset?: number }>;
}

interface TypeManifest {
	types?: Record<string, TypeManifestEntry>;
}

let internalsVerified = false;

/** Verifies once per process that the loaded `ghostty-vt.wasm` ABI matches our formatter and struct layouts. */
export function checkInternals(screen: GhosttyHeadless): void {
	if (internalsVerified) return;
	const ex = screen.exports;
	const requiredFns = [
		"ghostty_formatter_terminal_new",
		"ghostty_formatter_set",
		"ghostty_formatter_format_alloc",
		"ghostty_formatter_free",
		"ghostty_terminal_grid_ref",
		"ghostty_terminal_set",
		"ghostty_terminal_get",
		"ghostty_free",
		"ghostty_wasm_alloc",
		"ghostty_wasm_free",
		"ghostty_wasm_alloc_opaque",
		"ghostty_wasm_take_opaque",
		"ghostty_wasm_free_opaque",
		"ghostty_type_json",
	] as const;
	for (const name of requiredFns) {
		if (typeof ex[name] !== "function") {
			throw new Error(`unexpected ghostty-vt.wasm exports: missing ${name}`);
		}
	}
	if (!(ex.__indirect_function_table instanceof WebAssembly.Table)) {
		throw new Error("unexpected ghostty-vt.wasm exports: missing __indirect_function_table");
	}
	const manifestPtr = ex.ghostty_type_json();
	const manifest = JSON.parse(readWasmCString(ex.memory, manifestPtr)) as TypeManifest;
	const types = manifest.types;
	if (!types) throw new Error("unexpected ghostty_type_json() manifest: missing types");

	const assertLayout = (name: string, expectedSize: number, expectedOffsets: Record<string, number>) => {
		const entry = types[name];
		if (!entry || entry.size !== expectedSize) {
			throw new Error(`unexpected ${name} size: expected ${expectedSize}, got ${entry?.size ?? "missing"}`);
		}
		for (const [field, offset] of Object.entries(expectedOffsets)) {
			const actual = entry.fields?.[field]?.offset;
			if (actual !== offset) {
				throw new Error(`unexpected ${name}.${field} offset: expected ${offset}, got ${actual ?? "missing"}`);
			}
		}
	};

	const { point, pointCoordinate, gridRef, selection, sizeReportSize, modeConfig } = GHOSTTY_ABI.structs;
	assertLayout("GhosttyPoint", point.size, { tag: point.tagOffset, value: point.valueOffset });
	assertLayout("GhosttyPointCoordinate", pointCoordinate.size, { x: pointCoordinate.xOffset, y: pointCoordinate.yOffset });
	assertLayout("GhosttyGridRef", gridRef.size, {});
	assertLayout("GhosttySelection", selection.size, {
		start: selection.startOffset,
		end: selection.endOffset,
		rectangle: selection.rectangleOffset,
	});
	assertLayout("GhosttySizeReportSize", sizeReportSize.size, {
		rows: sizeReportSize.rowsOffset,
		columns: sizeReportSize.columnsOffset,
		cell_width: sizeReportSize.cellWidthOffset,
		cell_height: sizeReportSize.cellHeightOffset,
	});
	assertLayout("GhosttyTerminalModeConfig", modeConfig.size, { mode: modeConfig.modeOffset, value: modeConfig.valueOffset });
	internalsVerified = true;
}

const CURSOR_STYLE_BASE: Record<CursorVisualStyle, number> = {
	[CursorVisualStyle.BLOCK]: 1,
	[CursorVisualStyle.BLOCK_HOLLOW]: 1,
	[CursorVisualStyle.UNDERLINE]: 3,
	[CursorVisualStyle.BAR]: 5,
};

/** Appends minimal DECSCUSR (`CSI Ps SP q`) cursor shape when non-default (omitted by `libghostty-vt`'s formatter). */
export function restoreSuffix(screen: GhosttyHeadless): string {
	screen.vt.update();
	const { visualStyle, blinking } = screen.vt.renderState.cursor;
	if (visualStyle === CursorVisualStyle.BLOCK && !blinking) return "";
	const base = CURSOR_STYLE_BASE[visualStyle] ?? 1;
	return `\x1b[${base + (blinking ? 0 : 1)} q`;
}

/**
 * Formats the active screen as VT escape sequences using `ghostty_formatter_terminal_new`.
 * On the primary screen, `scrollback` caps how many scrollback rows above the viewport are included.
 */
export function formatScreenVt(screen: GhosttyHeadless, scrollback?: number): string {
	const ex = screen.exports;
	const handle = screen.vt.handle;
	const slot = ex.ghostty_wasm_alloc_opaque();
	if (slot === 0) throw new Error("ghostty_wasm_alloc_opaque: out of memory");
	let formatter = 0;
	try {
		const rc = ex.ghostty_formatter_terminal_new(0, slot, handle);
		if (rc !== GhosttyResult.SUCCESS) throw new Error(`ghostty_formatter_terminal_new failed (${rc})`);
		formatter = ex.ghostty_wasm_take_opaque(slot);
	} finally {
		ex.ghostty_wasm_free_opaque(slot);
	}

	try {
		const { EMIT, UNWRAP, TRIM, SELECTION, EXTRAS } = GHOSTTY_ABI.formatterOption;
		const setU32 = (option: number, value: number) => {
			withWasmMemory(ex, 4, (ptr) => {
				new DataView(ex.memory.buffer).setUint32(ptr, value >>> 0, true);
				const rc = ex.ghostty_formatter_set(formatter, option, ptr);
				if (rc !== GhosttyResult.SUCCESS) throw new Error(`ghostty_formatter_set(${option}) failed (${rc})`);
			});
		};
		const setU8 = (option: number, value: number) => {
			withWasmMemory(ex, 1, (ptr) => {
				new DataView(ex.memory.buffer).setUint8(ptr, value);
				const rc = ex.ghostty_formatter_set(formatter, option, ptr);
				if (rc !== GhosttyResult.SUCCESS) throw new Error(`ghostty_formatter_set(${option}) failed (${rc})`);
			});
		};

		setU32(EMIT, GHOSTTY_ABI.formatterFormat.VT);
		setU8(UNWRAP, 0);
		setU8(TRIM, 0);
		setU32(EXTRAS, GHOSTTY_ABI.formatterExtrasVt);

		if (scrollback !== undefined && !screen.isAlternateScreen()) {
			const sbRows = screen.scrollbackRows();
			if (scrollback < sbRows) {
				const startY = Math.max(0, sbRows - scrollback);
				const endX = Math.max(0, screen.cols - 1);
				const endY = sbRows + screen.rows - 1;
				const { point, pointCoordinate, selection } = GHOSTTY_ABI.structs;
				withWasmMemory(ex, selection.size, (selPtr) => {
					const writeGridRef = (x: number, y: number, refPtr: number) =>
						withWasmMemory(ex, point.size, (ptPtr) => {
							const dv = new DataView(ex.memory.buffer);
							dv.setUint32(ptPtr + point.tagOffset, PointTag.SCREEN, true);
							dv.setUint16(ptPtr + point.valueOffset + pointCoordinate.xOffset, x, true);
							dv.setUint32(ptPtr + point.valueOffset + pointCoordinate.yOffset, y, true);
							const rc = ex.ghostty_terminal_grid_ref(handle, ptPtr, refPtr);
							if (rc !== GhosttyResult.SUCCESS) {
								throw new Error(`ghostty_terminal_grid_ref(${x},${y}) failed (${rc})`);
							}
						});
					writeGridRef(0, startY, selPtr + selection.startOffset);
					writeGridRef(endX, endY, selPtr + selection.endOffset);
					new DataView(ex.memory.buffer).setUint8(selPtr + selection.rectangleOffset, 0);
					const rc = ex.ghostty_formatter_set(formatter, SELECTION, selPtr);
					if (rc !== GhosttyResult.SUCCESS) throw new Error(`ghostty_formatter_set(SELECTION) failed (${rc})`);
				});
			}
		}

		return withWasmMemory(ex, 8, (out) => {
			const rc = ex.ghostty_formatter_format_alloc(formatter, 0, out, out + 4);
			if (rc !== GhosttyResult.SUCCESS) throw new Error(`ghostty_formatter_format_alloc failed (${rc})`);
			const view = new DataView(ex.memory.buffer);
			const outPtr = view.getUint32(out, true);
			const outLen = view.getUint32(out + 4, true);
			if (outPtr === 0 || outLen === 0) return "";
			let bytes: Uint8Array;
			try {
				bytes = new Uint8Array(ex.memory.buffer, outPtr, outLen).slice();
			} finally {
				ex.ghostty_free(0, outPtr, outLen);
			}
			return utf8Decoder.decode(bytes);
		});
	} finally {
		ex.ghostty_formatter_free(formatter);
	}
}

/** Scrollback depths tried in turn until the snapshot fits its limits. */
const DEPTHS = [1_000, 500, 200, 50, 0];
/** Default room for the enclosing reply + `TerminalInfo` metadata (`title`, `cwd`, `worktreePath`, `argv`). */
export const DEFAULT_SNAPSHOT_ENVELOPE_BYTES = 32 * 1024;

export interface SnapshotLimitOptions {
	/** Maximum serialized inner JSON bytes for the enclosing message (defaults to `producerJsonBudgetForFrame()`, `<= 700 KiB`). */
	maxJsonBytes?: number;
	/** Serialized byte overhead for reply framing and full `TerminalInfo` metadata including `argv` bytes. */
	envelopeBytes?: number;
	/** Optional terminal metadata whose full serialized byte size (including `argv`) is reserved alongside reply framing. */
	terminalInfo?: Partial<TerminalInfo> & { argv: readonly string[] };
}

export function fitsSnapshotLimits(data: string, options: SnapshotLimitOptions = {}): boolean {
	const maxJsonBytes = options.maxJsonBytes ?? producerJsonBudgetForFrame();
	const envelopeBytes =
		options.envelopeBytes ??
		(options.terminalInfo ? utf8Length(JSON.stringify(options.terminalInfo)) + 1_024 : DEFAULT_SNAPSHOT_ENVELOPE_BYTES);
	return utf8Length(data) <= LIMITS.maxSnapshotBytes && utf8Length(JSON.stringify(data)) + envelopeBytes <= maxJsonBytes;
}

/** The screen and as much scrollback as fits 512 KiB and, JSON-escaped with terminal metadata, the producer JSON budget (`<= 700 KiB`). */
export function serializeScreen(screen: GhosttyHeadless, options?: SnapshotLimitOptions): string {
	const suffix = restoreSuffix(screen);
	if (screen.isAlternateScreen()) {
		const data = formatScreenVt(screen) + suffix;
		if (fitsSnapshotLimits(data, options)) return data;
		throw new Error("the visible screen alone is over the snapshot limit");
	}
	const sbRows = screen.scrollbackRows();
	let triedFull = false;
	for (const scrollback of DEPTHS) {
		if (scrollback >= sbRows) {
			if (triedFull) continue;
			triedFull = true;
		}
		const data = formatScreenVt(screen, scrollback) + suffix;
		if (fitsSnapshotLimits(data, options)) return data;
	}
	throw new Error("the visible screen alone is over the snapshot limit");
}
