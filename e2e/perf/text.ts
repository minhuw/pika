// Text generator matching examples/perf/text.rs plus RFC-003 CJK, cross-script, and pko_ scrub fixtures.

import { Alias, Rng } from "./rng.ts";

export const VOCABULARY = 30_000;
const ZIPF_S = 1.0;

const COMMON =
	"the to and of a in is it that for this on with be as not we you are can if or but from by " +
	"at an have will do so there what when which all use one should then just now also file test code error function " +
	"value type run need check let new make like here get see would more change set return first it's into only add " +
	"call where because time build data line same name case before after other still path config fix update read " +
	"write output input string list version issue work how way result them out update their some could any these " +
	"those back current both each instead without about over default already next does into module branch commit " +
	"server client request response session model tool command script message event state field method class " +
	"struct impl trait crate package import export const async await test tests failing passes fails flaky looks " +
	"seems probably might since while until though however again open close start stop handle handler parse " +
	"parser render query index cache table column row schema migration database token user users page cursor " +
	"limit offset sort filter search match pattern regex buffer stream batch upload download local remote path " +
	"directory folder repo repository worktree diff patch review reviewer worker agent subagent plan goal step " +
	"task verify verified approve approved deliver delivered launch resumed retry attempt timeout latency " +
	"memory allocation thread lock mutex channel queue spool retry backoff network socket header body json yaml " +
	"toml markdown docs readme comment comments warning warnings compile compiler linker binary release debug";

const ONSETS = [
	"b", "c", "d", "f", "g", "h", "j", "k", "l", "m", "n", "p", "r", "s", "t", "v", "w", "z", "br", "ch", "cl", "cr",
	"dr", "fl", "fr", "gl", "gr", "pl", "pr", "sc", "sh", "sk", "sl", "sn", "sp", "st", "str", "th", "tr", "wh",
] as const;

const VOWELS = ["a", "e", "i", "o", "u", "ai", "ea", "ee", "io", "oa", "ou", "y"] as const;
const CODAS = ["", "", "", "n", "r", "s", "t", "l", "m", "nd", "nt", "st", "rk", "ck", "ng", "x"] as const;

export const IDIOMS = [
	"the flaky test",
	"race condition in the scheduler",
	"type mismatch error",
	"cache invalidation bug",
	"off by one error",
	"the build is green",
	"missing trailing newline",
	"permission denied while opening",
	"connection reset by peer",
	"the migration failed",
	"stack overflow in the parser",
	"memory leak in the worker",
	"snapshot tests are outdated",
	"the lockfile changed",
	"unused import warning",
	"deadlock on the session lock",
	"retry with exponential backoff",
	"invalid utf-8 sequence",
	"the cursor skips a row",
	"timeout waiting for the server",
] as const;

export const CJK_PHRASES = [
	"数据库连接",
	"中文测试",
	"カタカナ・テスト",
	"索引合并",
	"日本語検索",
	"한국어검색",
	"性能优化",
] as const;

export const CROSS_SCRIPT_TOKENS = [
	"中文a",
	"test_wid_alpha",
	"test_wid_beta",
	"doc_router_v2",
] as const;

export const SCRUB_MARKER = "scrubsentinel";

/** Deterministic 47-char owner token matching ^pko_[A-Za-z0-9_-]{43}$. */
export function makePkoToken(rng: Rng): string {
	const buf = Buffer.alloc(32);
	for (let i = 0; i < 32; i++) {
		buf[i] = rng.below(256);
	}
	return `pko_${buf.toString("base64url")}`;
}

function capitalize(word: string): string {
	if (word.length === 0) return word;
	return word.charAt(0).toUpperCase() + word.slice(1);
}

export class Vocab {
	readonly words: string[];
	private readonly zipf: Alias;

	constructor() {
		const words: string[] = [];
		const seen = new Set<string>();
		for (const word of COMMON.split(/\s+/)) {
			if (word && !seen.has(word)) {
				seen.add(word);
				words.push(word);
			}
		}
		const rng = new Rng(0x766f_6361_6275_6c61n);
		while (words.length < VOCABULARY) {
			let syllables: number;
			if (words.length < 2_000) syllables = 1 + rng.below(2);
			else if (words.length < 12_000) syllables = 2 + rng.below(2);
			else syllables = 2 + rng.below(3);

			let word = "";
			for (let i = 0; i < syllables; i++) {
				word += rng.pick(ONSETS);
				word += rng.pick(VOWELS);
			}
			word += rng.pick(CODAS);
			if (word.length >= 3 && !seen.has(word)) {
				seen.add(word);
				words.push(word);
			}
		}
		this.words = words;
		this.zipf = Alias.zipf(words.length, ZIPF_S);
	}

	word(rng: Rng): string {
		return this.words[this.zipf.sample(rng)]!;
	}

	prose(rng: Rng, bytes: number): string {
		let out = "";
		while (Buffer.byteLength(out, "utf8") < bytes) {
			if (out.length > 0) {
				out += rng.chance(0.12) ? "\n" : " ";
			}
			const words = 5 + rng.below(16);
			const idiomAt = rng.chance(0.03) ? rng.below(words) : -1;
			for (let i = 0; i < words; i++) {
				if (idiomAt === i) {
					if (i > 0) out += " ";
					out += rng.pick(IDIOMS);
					continue;
				}
				if (i > 0) out += " ";
				if (rng.chance(0.04)) {
					out += "`";
					out += rng.chance(0.5) ? this.ident(rng) : this.path(rng);
					out += "`";
					continue;
				}
				const w = this.word(rng);
				out += i === 0 ? capitalize(w) : w;
			}
			out += rng.pick([".", ".", ".", "?", ":"]);
		}
		return out;
	}

	phrase(rng: Rng, n: number): string {
		const parts: string[] = [];
		for (let i = 0; i < n; i++) parts.push(this.word(rng));
		return parts.join(" ");
	}

	phrasePlus(rng: Rng, n: number, extra: number): string {
		return this.phrase(rng, n + rng.below(extra));
	}

	prosePlus(rng: Rng, bytes: number, extra: number): string {
		return this.prose(rng, bytes + rng.below(extra));
	}

	codePlus(rng: Rng, bytes: number, extra: number): string {
		return this.code(rng, bytes + rng.below(extra));
	}

	ident(rng: Rng): string {
		const parts = 1 + rng.below(3);
		const words: string[] = [];
		for (let i = 0; i < parts; i++) words.push(this.word(rng));
		if (rng.chance(0.3)) {
			return words[0]! + words.slice(1).map(capitalize).join("");
		}
		return words.join("_");
	}

	typeName(rng: Rng): string {
		return capitalize(this.word(rng));
	}

	path(rng: Rng): string {
		const dirs = rng.below(3);
		let out = rng.pick(["src", "src", "lib", "tests", "extensions", "services", "web/src", "docs"]);
		for (let i = 0; i < dirs; i++) {
			out += `/${this.word(rng)}`;
		}
		out += `/${this.ident(rng).toLowerCase()}`;
		out += rng.pick([".rs", ".ts", ".ts", ".tsx", ".md", ".json", ".py", ".go", ".toml"]);
		return out;
	}

	code(rng: Rng, bytes: number): string {
		let out = "";
		let depth = 0;
		while (Buffer.byteLength(out, "utf8") < bytes) {
			const indent = "    ".repeat(depth);
			const kind = rng.below(12);
			let line: string;
			if (kind === 0 && depth < 3) {
				depth += 1;
				line = `${indent}fn ${this.ident(rng).toLowerCase()}(${this.ident(rng).toLowerCase()}: &${this.typeName(rng)}) -> Result<${this.typeName(rng)}> {`;
			} else if (kind === 1 && depth < 3) {
				depth += 1;
				line = `${indent}if ${this.ident(rng)}.${this.ident(rng)}() {`;
			} else if ((kind === 2 || kind === 3) && depth > 0) {
				depth -= 1;
				line = `${"    ".repeat(depth)}}`;
			} else if (kind === 4) {
				line = `${indent}// ${this.phrasePlus(rng, 4, 8)}`;
			} else if (kind === 5) {
				line = `${indent}return Err(anyhow!("${this.phrase(rng, 3)} {}", ${this.ident(rng)}));`;
			} else if (kind === 6) {
				line = `${indent}const ${this.ident(rng).toUpperCase()}: usize = ${rng.below(100_000)};`;
			} else {
				line = `${indent}let ${this.ident(rng).toLowerCase()} = ${this.ident(rng)}.${this.ident(rng).toLowerCase()}(${this.ident(rng)}, ${rng.below(1000)})?;`;
			}
			out += `${line}\n`;
		}
		return out;
	}

	log(rng: Rng, bytes: number, project: string): string {
		let out = "";
		while (Buffer.byteLength(out, "utf8") < bytes) {
			const kind = rng.below(10);
			let line: string;
			if (kind === 0) {
				line = `   Compiling ${this.word(rng)} v0.${rng.below(20)}.${rng.below(10)} (/home/me/code/${project})`;
			} else if (kind === 1 || kind === 2) {
				line = `test ${this.ident(rng).toLowerCase()}::${this.ident(rng).toLowerCase()} ... ${rng.chance(0.93) ? "ok" : "FAILED"}`;
			} else if (kind === 3) {
				line = `error[E0${100 + rng.below(800)}]: ${this.phrasePlus(rng, 4, 6)}`;
			} else if (kind === 4) {
				line = `  --> ${this.path(rng)}:${1 + rng.below(900)}:${1 + rng.below(80)}`;
			} else if (kind === 5) {
				line = `warning: ${this.phrasePlus(rng, 3, 4)} \`${this.ident(rng)}\``;
			} else if (kind === 6) {
				const hh = String(rng.below(24)).padStart(2, "0");
				const mm = String(rng.below(60)).padStart(2, "0");
				const ss = String(rng.below(60)).padStart(2, "0");
				const ms = String(rng.below(1000)).padStart(3, "0");
				line = `${hh}:${mm}:${ss}.${ms} INFO ${this.phrasePlus(rng, 3, 5)} ${this.ident(rng)}=${rng.hex(8)}`;
			} else if (kind === 7) {
				line = `${1 + rng.below(500)} | ${this.code(rng, 40).trimEnd()}`;
			} else {
				line = this.prosePlus(rng, 40, 80);
			}
			out += `${line}\n`;
		}
		return out;
	}

	cjkSnippet(rng: Rng): string {
		const phrase = rng.pick(CJK_PHRASES);
		const cross = rng.pick(CROSS_SCRIPT_TOKENS);
		return `${phrase} ${cross} ${this.prose(rng, 80)}`;
	}

	secretSnippet(rng: Rng, marker = SCRUB_MARKER): { text: string; token: string; marker: string } {
		const token = makePkoToken(rng);
		const neighbor = this.word(rng);
		return {
			text: `${marker} credential token=${token} ${neighbor} ${this.phrase(rng, 4)}`,
			token,
			marker,
		};
	}
}
