/**
 * Writes `coverage.ts` from the character maps of the bundled fonts. Run it after changing a font:
 *   node write-coverage.mjs            write the table
 *   node write-coverage.mjs --check    fail if the table is not that of the fonts (a unit test does this)
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const directory = path.join(import.meta.dirname, "fonts");
const output = path.join(import.meta.dirname, "coverage.ts");

/** The code points a font has a glyph for. */
function charactersOf(name) {
	const file = readFileSync(path.join(directory, name));
	const font = name.endsWith(".gz") ? gunzipSync(file) : file;
	const table = Array.from({ length: font.readUInt16BE(4) }, (_, index) => 12 + 16 * index).find(
		(at) => font.toString("latin1", at, at + 4) === "cmap",
	);
	const cmap = font.readUInt32BE(table + 8);
	const maps = Array.from({ length: font.readUInt16BE(cmap + 2) }, (_, index) => cmap + font.readUInt32BE(cmap + 4 + 8 * index + 4));
	const found = new Set();
	const long = maps.find((at) => font.readUInt16BE(at) === 12);
	if (long !== undefined) {
		for (let group = 0; group < font.readUInt32BE(long + 12); group++) {
			const at = long + 16 + 12 * group;
			const [first, last, glyph] = [font.readUInt32BE(at), font.readUInt32BE(at + 4), font.readUInt32BE(at + 8)];
			for (let code = first; code <= last; code++) if (glyph + code - first !== 0) found.add(code);
		}
		return found;
	}
	const short = maps.find((at) => font.readUInt16BE(at) === 4);
	if (short === undefined) throw new Error(`${name} has no Unicode character map this script can read`);
	const size = font.readUInt16BE(short + 6);
	for (let segment = 0; segment < size; segment += 2) {
		const last = font.readUInt16BE(short + 14 + segment);
		const first = font.readUInt16BE(short + 16 + size + segment);
		const delta = font.readUInt16BE(short + 16 + 2 * size + segment);
		const rangeAt = short + 16 + 3 * size + segment;
		const range = font.readUInt16BE(rangeAt);
		for (let code = first; code <= last && code < 0xffff; code++) {
			const glyph = range === 0 ? code : font.readUInt16BE(rangeAt + range + 2 * (code - first));
			if (glyph !== 0 && ((glyph + delta) & 0xffff) !== 0) found.add(code);
		}
	}
	return found;
}

/** Ranges as pairs of base-36 numbers: the distance from the end of the range before, and the length less one. */
function encode(codes) {
	const words = [];
	let end = 0;
	const sorted = [...codes].sort((a, b) => a - b);
	for (let index = 0; index < sorted.length; index++) {
		const first = sorted[index];
		while (sorted[index + 1] === sorted[index] + 1) index++;
		words.push((first - end).toString(36), (sorted[index] - first).toString(36));
		end = sorted[index];
	}
	return words.join(" ");
}

const fonts = new Map(readdirSync(directory).flatMap((name) => (name === "NOTICE" ? [] : [[name, charactersOf(name)]])));
const all = new Set([...fonts.values()].flatMap((codes) => [...codes]));
const rare = fonts.get("NotoSerifSCRare-Regular.ttf.gz");
const others = new Set([...fonts].flatMap(([name, codes]) => (name.startsWith("NotoSerifSCRare") ? [] : [...codes])));
const isHan = (code) => /\p{Unified_Ideograph}/u.test(String.fromCodePoint(code));
const text = `/** Written by \`write-coverage.mjs\` from the bundled fonts; do not edit. See there for the encoding. */

/** Every character that some bundled font has. */
export const COVERED =
	"${encode(all)}";

/** Those that only the font of rare characters has, without the Chinese characters themselves. */
export const RARE =
	"${encode([...rare].filter((code) => !others.has(code) && !isHan(code)))}";
`;

if (!process.argv.includes("--check")) writeFileSync(output, text);
else if (readFileSync(output, "utf8") !== text) {
	console.error("coverage.ts does not match the bundled fonts. Run: node write-coverage.mjs");
	process.exit(1);
}
