/**
 * Synchronous headless `libghostty-vt` WASM host for `pika-node`.
 *
 * Compiles `@gkoreli/ghostty-vt-js/wasm` (`ghostty-vt.wasm`, zero WASM imports) synchronously once per process
 * relative to `import.meta.url` (never `process.cwd()`), then instantiates one isolated `WebAssembly.Instance`
 * per terminal so linear memory is released when a terminal is disposed.
 *
 * Installs `WRITE_PTY`, `TITLE_CHANGED`, and `SIZE` effect callbacks into the instance's
 * `__indirect_function_table` via tiny cached synthetic re-export modules (works on Node >= 22 without
 * `WebAssembly.Function`). Replies and title notifications are buffered during `vt_write`/`resize` and flushed
 * immediately after the WASM call returns to uphold `terminal.h`'s no-reentrancy rule.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Ghostty, GhosttyResult, type VtTerminal } from "@gkoreli/ghostty-vt-js";

export type GhosttyExports = Ghostty["exports"];
export type GraphemeWidthMethod = "unicode" | "legacy";

/**
 * Verified `libghostty-vt 1.1.0` (`@gkoreli/ghostty-vt-js@1.11.1`) wasm32 C-ABI constants and struct layouts.
 * Validated at runtime against `ghostty_type_json()` by `checkInternals` in `snapshot.ts`.
 */
export const GHOSTTY_ABI = {
	terminalOption: {
		WRITE_PTY: 2,
		TITLE_CHANGED: 6,
		SIZE: 7,
		MODE_DEFAULT: 34,
		MODE: 35,
	},
	terminalData: {
		CURSOR_PENDING_WRAP: 5,
		KITTY_KEYBOARD_FLAGS: 8,
	},
	formatterFormat: {
		PLAIN: 0,
		VT: 1,
		HTML: 2,
	},
	formatterOption: {
		EMIT: 1,
		UNWRAP: 2,
		TRIM: 3,
		SELECTION: 4,
		EXTRAS: 5,
	},
	/** `GHOSTTY_FORMATTER_EXTRAS_ALL (0xfff) & ~GHOSTTY_FORMATTER_EXTRA_PALETTE (1)`: all state except palette dump. */
	formatterExtrasVt: 0xffe,
	structs: {
		point: { size: 24, tagOffset: 0, valueOffset: 8 },
		pointCoordinate: { size: 8, xOffset: 0, yOffset: 4 },
		gridRef: { size: 8 },
		selection: { size: 20, startOffset: 0, endOffset: 8, rectangleOffset: 16 },
		sizeReportSize: { size: 12, rowsOffset: 0, columnsOffset: 2, cellWidthOffset: 4, cellHeightOffset: 8 },
		modeConfig: { size: 4, modeOffset: 0, valueOffset: 2 },
	},
} as const;

const require = createRequire(import.meta.url);
const WASM_PATH = require.resolve("@gkoreli/ghostty-vt-js/wasm");
const WASM_I32 = 0x7f;

let compiledWasmModule: WebAssembly.Module | undefined;

/** Compiles `ghostty-vt.wasm` synchronously once per process, resolved relative to `import.meta.url`. */
export function getGhosttyWasmModule(): WebAssembly.Module {
	return (compiledWasmModule ??= new WebAssembly.Module(readFileSync(WASM_PATH)));
}

function encodeUleb128(n: number): number[] {
	const out: number[] = [];
	let value = n;
	do {
		let byte = value & 0x7f;
		value >>>= 7;
		if (value !== 0) byte |= 0x80;
		out.push(byte);
	} while (value !== 0);
	return out;
}

function encodeWasmSection(id: number, body: number[]): number[] {
	return [id, ...encodeUleb128(body.length), ...body];
}

const syntheticModuleCache = new Map<string, WebAssembly.Module>();

type WasmCallback = ((...args: number[]) => number) | ((...args: number[]) => void);

/**
 * Wraps a JS callback as a typed WebAssembly exported function suitable for insertion into
 * `__indirect_function_table` without requiring `WebAssembly.Function`.
 */
function wrapAsWasmFunction(
	jsFn: WasmCallback,
	params: readonly number[],
	results: readonly number[] = [],
): WebAssembly.ExportValue {
	const key = `${params.join(",")}=>${results.join(",")}`;
	let mod = syntheticModuleCache.get(key);
	if (!mod) {
		const typeSection = encodeWasmSection(1, [
			0x01, // 1 type entry
			0x60, // func type
			...encodeUleb128(params.length),
			...params,
			...encodeUleb128(results.length),
			...results,
		]);
		// import "e" "f" (func, type index 0)
		const importSection = encodeWasmSection(2, [0x01, 0x01, 0x65, 0x01, 0x66, 0x00, 0x00]);
		// export "f" = func index 0
		const exportSection = encodeWasmSection(7, [0x01, 0x01, 0x66, 0x00, 0x00]);
		mod = new WebAssembly.Module(
			new Uint8Array([
				0x00, 0x61, 0x73, 0x6d, // "\0asm"
				0x01, 0x00, 0x00, 0x00, // version 1
				...typeSection,
				...importSection,
				...exportSection,
			]),
		);
		syntheticModuleCache.set(key, mod);
	}
	const instance = new WebAssembly.Instance(mod, { e: { f: jsFn } });
	return instance.exports.f!;
}

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8Lossy = new TextDecoder("utf-8");

function decodePtyBytes(bytes: Uint8Array): string {
	try {
		return utf8Fatal.decode(bytes);
	} catch {
		let out = "";
		for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
		return out;
	}
}

/** Allocates `size` zeroed bytes in WASM linear memory, invokes `fn(ptr)`, and always frees them. */
export function withWasmMemory<T>(exports: GhosttyExports, size: number, fn: (ptr: number) => T): T {
	if (size === 0) return fn(0);
	const ptr = exports.ghostty_wasm_alloc(size);
	if (ptr === 0) throw new Error(`ghostty_wasm_alloc(${size}): out of memory`);
	new Uint8Array(exports.memory.buffer, ptr, size).fill(0);
	try {
		return fn(ptr);
	} finally {
		exports.ghostty_wasm_free(ptr, size);
	}
}

/** Reads a NUL-terminated UTF-8 string from WASM linear memory. */
export function readWasmCString(memory: WebAssembly.Memory, ptr: number): string {
	const bytes = new Uint8Array(memory.buffer);
	let end = ptr;
	while (bytes[end] !== 0) end++;
	return utf8Lossy.decode(bytes.subarray(ptr, end));
}

export interface GhosttyHeadlessOptions {
	cols: number;
	rows: number;
	scrollback?: number;
	graphemeWidthMethod?: GraphemeWidthMethod;
	onData?: (data: string) => void;
	onTitle?: (title: string) => void;
}

const DEFAULT_SCROLLBACK = 1_000;

/**
 * Isolated per-terminal headless `libghostty-vt` screen with PTY query/effect callbacks.
 */
export class GhosttyHeadless {
	readonly ghostty: Ghostty;
	readonly exports: GhosttyExports;
	readonly vt: VtTerminal;
	#installedCallbacks: { option: number; index: number }[] = [];
	#dataListeners: ((data: string) => void)[] = [];
	#titleListeners: ((title: string) => void)[] = [];
	#pendingReplies: string[] = [];
	#pendingTitles: string[] = [];
	#lastTitle = "";
	#disposed = false;

	constructor(options: GhosttyHeadlessOptions) {
		const instance = new WebAssembly.Instance(getGhosttyWasmModule(), {});
		const exports = instance.exports as unknown as GhosttyExports;
		this.exports = exports;
		this.ghostty = Ghostty.fromInstance({ exports });
		this.vt = this.ghostty.createTerminal({
			cols: options.cols,
			rows: options.rows,
			maxScrollback: options.scrollback ?? DEFAULT_SCROLLBACK,
			graphemeWidthMethod: options.graphemeWidthMethod ?? "unicode",
		});
		if (options.onData) this.#dataListeners.push(options.onData);
		if (options.onTitle) this.#titleListeners.push(options.onTitle);
		try {
			this.#installEffects();
		} catch (error) {
			this.#clearEffects();
			this.vt.dispose();
			throw error;
		}
	}

	get cols(): number {
		return this.vt.cols;
	}

	get rows(): number {
		return this.vt.rows;
	}

	get disposed(): boolean {
		return this.#disposed;
	}

	/** Subscribes to query replies produced by the headless terminal (routed back to the PTY). */
	onData(listener: (data: string) => void): void {
		this.#dataListeners.push(listener);
	}

	/** Subscribes to OSC 0/2 window title updates. */
	onTitle(listener: (title: string) => void): void {
		this.#titleListeners.push(listener);
	}

	/**
	 * Feeds VT output synchronously into `libghostty-vt`, invokes optional `onApplied` once parsed, and then
	 * flushes any buffered `WRITE_PTY` replies and title notifications outside `vt_write`.
	 */
	write(data: string, onApplied?: () => void): void {
		if (this.#disposed) return;
		if (data.length > 0) {
			try {
				this.vt.write(data);
			} catch (error) {
				this.#pendingReplies.length = 0;
				this.#pendingTitles.length = 0;
				throw error;
			}
		}
		onApplied?.();
		this.#flushEffects();
	}

	/** Resizes the screen and flushes any buffered in-band size reports (mode 2048). */
	resize(cols: number, rows: number): void {
		if (this.#disposed) return;
		try {
			this.vt.resize(cols, rows);
		} catch (error) {
			this.#pendingReplies.length = 0;
			this.#pendingTitles.length = 0;
			throw error;
		}
		this.#flushEffects();
	}

	/** Sets both a terminal mode's current value and its reset default (`GHOSTTY_TERMINAL_OPT_MODE_DEFAULT`). */
	setModeDefault(mode: number, enabled: boolean): void {
		this.#assertAlive();
		const { size, modeOffset, valueOffset } = GHOSTTY_ABI.structs.modeConfig;
		withWasmMemory(this.exports, size, (ptr) => {
			const view = new DataView(this.exports.memory.buffer);
			view.setUint16(ptr + modeOffset, mode, true);
			view.setUint8(ptr + valueOffset, enabled ? 1 : 0);
			const result = this.exports.ghostty_terminal_set(this.vt.handle, GHOSTTY_ABI.terminalOption.MODE_DEFAULT, ptr);
			if (result !== GhosttyResult.SUCCESS) {
				throw new Error(`ghostty_terminal_set(MODE_DEFAULT=${mode}) failed (${result})`);
			}
		});
	}

	getMode(mode: number, isAnsi = false): boolean {
		this.#assertAlive();
		return this.vt.getMode(mode, isAnsi);
	}

	/** Current Kitty keyboard protocol flags bitmask (`GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS`). */
	getKittyKeyboardFlags(): number {
		this.#assertAlive();
		return withWasmMemory(this.exports, 1, (ptr) => {
			const result = this.exports.ghostty_terminal_get(this.vt.handle, GHOSTTY_ABI.terminalData.KITTY_KEYBOARD_FLAGS, ptr);
			if (result !== GhosttyResult.SUCCESS) {
				throw new Error(`ghostty_terminal_get(KITTY_KEYBOARD_FLAGS) failed (${result})`);
			}
			return new Uint8Array(this.exports.memory.buffer)[ptr]!;
		});
	}

	/** Whether the cursor is in pending-wrap state at the right margin (`GHOSTTY_TERMINAL_DATA_CURSOR_PENDING_WRAP`). */
	isCursorPendingWrap(): boolean {
		this.#assertAlive();
		return withWasmMemory(this.exports, 1, (ptr) => {
			const result = this.exports.ghostty_terminal_get(this.vt.handle, GHOSTTY_ABI.terminalData.CURSOR_PENDING_WRAP, ptr);
			if (result !== GhosttyResult.SUCCESS) {
				throw new Error(`ghostty_terminal_get(CURSOR_PENDING_WRAP) failed (${result})`);
			}
			return new Uint8Array(this.exports.memory.buffer)[ptr] !== 0;
		});
	}

	getTitle(): string {
		this.#assertAlive();
		return this.vt.getTitle();
	}

	isAlternateScreen(): boolean {
		this.#assertAlive();
		return this.vt.isAlternateScreen();
	}

	scrollbackRows(): number {
		this.#assertAlive();
		return this.vt.scrollbackRows();
	}

	/** Clears all registered WASM effect callbacks before freeing the underlying terminal handle. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#pendingReplies.length = 0;
		this.#pendingTitles.length = 0;
		this.#clearEffects();
		this.vt.dispose();
	}

	#installEffects(): void {
		const { WRITE_PTY, TITLE_CHANGED, SIZE } = GHOSTTY_ABI.terminalOption;
		const { rowsOffset, columnsOffset, cellWidthOffset, cellHeightOffset } = GHOSTTY_ABI.structs.sizeReportSize;

		this.#installCallback(
			WRITE_PTY,
			(_term, _userdata, dataPtr, len) => {
				if (len <= 0) return;
				const copy = new Uint8Array(this.exports.memory.buffer, dataPtr, len).slice();
				this.#pendingReplies.push(decodePtyBytes(copy));
			},
			[WASM_I32, WASM_I32, WASM_I32, WASM_I32],
		);

		this.#installCallback(
			TITLE_CHANGED,
			() => {
				const title = this.vt.getTitle();
				if (title !== this.#lastTitle) {
					this.#lastTitle = title;
					this.#pendingTitles.push(title);
				}
			},
			[WASM_I32, WASM_I32],
		);

		this.#installCallback(
			SIZE,
			(_term, _userdata, outSizePtr) => {
				const view = new DataView(this.exports.memory.buffer);
				view.setUint16(outSizePtr + rowsOffset, this.vt.rows, true);
				view.setUint16(outSizePtr + columnsOffset, this.vt.cols, true);
				view.setUint32(outSizePtr + cellWidthOffset, 0, true);
				view.setUint32(outSizePtr + cellHeightOffset, 0, true);
				return 1;
			},
			[WASM_I32, WASM_I32, WASM_I32],
			[WASM_I32],
		);
	}

	#installCallback(
		option: number,
		jsFn: WasmCallback,
		params: readonly number[],
		results: readonly number[] = [],
	): void {
		const table = this.exports.__indirect_function_table;
		const wrapped = wrapAsWasmFunction(jsFn, params, results);
		const index = table.grow(1);
		table.set(index, wrapped);
		this.#installedCallbacks.push({ option, index });
		const result = this.exports.ghostty_terminal_set(this.vt.handle, option, index);
		if (result !== GhosttyResult.SUCCESS) {
			throw new Error(`ghostty_terminal_set(option=${option}) failed (${result})`);
		}
	}

	#clearEffects(): void {
		const table = this.exports.__indirect_function_table;
		for (const { option, index } of this.#installedCallbacks) {
			this.exports.ghostty_terminal_set(this.vt.handle, option, 0);
			table.set(index, null);
		}
		this.#installedCallbacks.length = 0;
	}

	#flushEffects(): void {
		while (!this.#disposed && (this.#pendingReplies.length > 0 || this.#pendingTitles.length > 0)) {
			const replies = this.#pendingReplies.splice(0);
			for (const reply of replies) {
				if (this.#disposed) return;
				for (const listener of this.#dataListeners) listener(reply);
			}
			const titles = this.#pendingTitles.splice(0);
			for (const title of titles) {
				if (this.#disposed) return;
				for (const listener of this.#titleListeners) listener(title);
			}
		}
	}

	#assertAlive(): void {
		if (this.#disposed) throw new Error("GhosttyHeadless has been disposed");
	}
}
