/**
 * Writes the notices that the web app serves for the Typst compiler and its fonts, in `apps/web/public/licenses/`.
 * Run it after building `crates/typst-wasm` or changing a font, where `cargo` and that crate's sources are:
 *   node licenses.mjs
 * It asks cargo which crates go into the binary, and copies the licence files that the crates carry.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";

const here = import.meta.dirname;
const repository = path.join(here, "../../../../../../..");
const crate = path.join(repository, "crates/typst-wasm");
const output = path.join(repository, "apps/web/public/licenses");
const RULE = "=".repeat(80);

const cargo = (...args) => execFileSync("cargo", [...args, "--offline", "--locked"], { cwd: crate, encoding: "utf8", maxBuffer: 1 << 28 });
const target = "wasm32-unknown-unknown";
// Procedural macros and build scripts run while compiling and are not in the binary.
const tree = cargo("tree", "--target", target, "--edges", "normal,no-proc-macro", "--prefix", "none", "--no-dedupe", "--format", "{p}");
const used = new Set(
	tree
		.split("\n")
		.filter(Boolean)
		.map((line) => /^(\S+) v(\S+)/.exec(line).slice(1).join(" ")),
);
const crates = JSON.parse(cargo("metadata", "--format-version", "1", "--filter-platform", target))
	.packages.filter(({ name, version, source }) => source && used.has(`${name} ${version}`))
	.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
if (crates.length !== used.size - 1) throw new Error(`cargo names ${used.size - 1} crates but describes ${crates.length}`);

/** Every different text once, in the order of first use; `users` says who refers to it. */
const texts = new Map();
function numberOf(text, user) {
	const clean = text
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+$/gm, "")
		.replace(/^\n+|\n+$/g, "");
	// Copies that differ only in how their lines are broken are the same text.
	const key = clean.replace(/\s+/g, " ");
	if (!texts.has(key)) texts.set(key, { text: clean, number: texts.size + 1, users: [] });
	const entry = texts.get(key);
	entry.users.push(user);
	return entry.number;
}

/** Licence files at any depth, except those of files that are only for tests or tools. */
function licenceFiles(directory) {
	return readdirSync(directory, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile() && /licen[sc]e|copying|notice|copyright/i.test(entry.name) && /^[^.]*$|\.(txt|md)$/i.test(entry.name))
		.map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
		.filter((file) => !/^(tests|scripts|examples|benches|\.)/.test(file))
		.sort();
}

/** The licences of the syntax definitions in two-face: a bincode dump of (kind, text, path) for syntaxes, then themes. */
function syntaxLicences(directory) {
	const data = inflateSync(readFileSync(path.join(directory, "generated/acknowledgements_full.bin")));
	let at = 0;
	const length = () => Number(data.readBigUInt64LE((at += 8) - 8));
	const string = () => {
		const size = length();
		return data.toString("utf8", at, (at += size));
	};
	const list = () =>
		Array.from({ length: length() }, () => {
			at += 4;
			const text = string();
			return { text, file: string() };
		});
	const found = [...list(), ...list()];
	if (at !== data.length || found.length === 0) throw new Error("two-face stores its acknowledgements in another way now");
	return found;
}

const directoryOf = (item) => path.dirname(item.manifest_path);
const apache = readFileSync(path.join(directoryOf(crates.find(({ name }) => name === "typst-assets")), "LICENSE"), "utf8");
if (!/Apache License\s+Version 2\.0/.test(apache)) throw new Error("The licence of typst-assets is not Apache-2.0 any more");
const typstNotice = readFileSync(path.join(here, "typst-NOTICE"), "utf8");

const entries = crates.map((item) => {
	const { name, version, license, repository: home } = item;
	const id = `${name} ${version}`;
	const directory = directoryOf(item);
	const files = licenceFiles(directory);
	const parts = files.map((file) => `[${numberOf(readFileSync(path.join(directory, file), "utf8"), id)}] ${file}`);
	const own = files.some((file) => !file.includes("/") && !/notice/i.test(file));
	if (!own) {
		// These carry no licence file. Apache-2.0 needs its text only, and 0BSD needs nothing.
		if (/Apache-2\.0/.test(license))
			parts.unshift(`[${numberOf(apache, id)}] Apache-2.0, of the licences declared; the crate has no licence file`);
		else if (/0BSD/.test(license)) parts.unshift("0BSD, of the licences declared, asks for no notice; the crate has no licence file");
		else throw new Error(`${id} (${license}) has no licence file; decide what to ship for it`);
	}
	if (name === "typst") parts.push(`[${numberOf(typstNotice, id)}] NOTICE of the Typst repository`);
	if (name === "two-face")
		for (const { text, file } of syntaxLicences(directory)) parts.push(`[${numberOf(text, `${id}, ${file}`)}] ${file}`);
	return [
		`${name} ${version}`,
		`  Licence: ${license ?? "see its licence file"}`,
		...(home ? [`  Source: ${home}`] : []),
		...parts.map((part) => `  ${part}`),
	].join("\n");
});
entries.push(
	[
		"The Rust standard library",
		"  Licence: MIT OR Apache-2.0",
		"  Source: https://github.com/rust-lang/rust",
		`  [${numberOf(apache, "The Rust standard library")}] Apache-2.0, of the licences declared`,
	].join("\n"),
);

const compiler = `The Typst compiler that Pika runs in the browser (typst.wasm) contains the ${crates.length} Rust crates below.
Each is listed with its version, the licence it declares, and the numbers of its licence texts, which follow the list.
Where a crate offers a choice of licences, all the texts it carries are here.

${entries.join("\n\n")}

${[...texts.values()].map(({ text, number, users }) => `${RULE}\n[${number}] ${[...new Set(users)].join("; ")}\n${RULE}\n\n${text}\n`).join("\n")}`;

mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, "typst-compiler.txt"), compiler);
writeFileSync(path.join(output, "typst-fonts.txt"), readFileSync(path.join(here, "fonts/NOTICE")));
console.log(`${crates.length} crates, ${texts.size} texts, ${Buffer.byteLength(compiler)} bytes`);
