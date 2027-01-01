import { Terminal } from "@gkoreli/ghostty-vt-js";
import { describe, expect, it } from "vitest";
import { AttachStream } from "../src/nodes/attach";
import { ensureGhostty } from "../src/nodes/ghostty";
import { claimsSize, splitInput } from "../src/nodes/input";

const snap = (outputSequence: number, data = "SCREEN") => ({ data, cols: 80, rows: 24, outputSequence });
const writes = (ops: ReturnType<AttachStream["output"]>) => ops.map((op) => (op.op === "write" ? op.data : op.op));

describe("attach and output sequence", () => {
	it.each<[string, (s: AttachStream) => void]>([
		[
			"buffers output until the snapshot, then plays it past outputSequence",
			(s) => {
				expect([s.output(4, "d4"), s.output(5, "d5"), s.output(6, "d6")]).toEqual([[], [], []]);
				expect([writes(s.snapshot(snap(4))), s.attaching, s.applied, writes(s.output(7, "d7"))]).toEqual([
					["reset", "SCREEN", "d5", "d6"],
					false,
					6,
					["d7"],
				]);
			},
		],
		[
			"drops chunks at or below the applied sequence",
			(s) => {
				s.snapshot(snap(10));
				expect([s.output(9, "old"), s.output(10, "old"), writes(s.output(11, "new"))]).toEqual([[], [], ["new"]]);
			},
		],
		[
			"re-attaches on a gap while live, and buffers until the new snapshot",
			(s) => {
				s.snapshot(snap(3));
				expect([writes(s.output(5, "d5")), s.attaching, s.output(6, "d6"), writes(s.snapshot(snap(5, "S2")))]).toEqual([
					["reattach"],
					true,
					[],
					["reset", "S2", "d6"],
				]);
			},
		],
		[
			"re-attaches when the buffer has a gap past the snapshot",
			(s) => {
				s.output(8, "d8");
				expect([writes(s.snapshot(snap(6))), s.attaching]).toEqual([["reset", "SCREEN", "reattach"], true]);
			},
		],
		[
			"takes a term.snapshot resync while live",
			(s) => {
				s.snapshot(snap(1));
				s.output(2, "d2");
				expect([writes(s.snapshot(snap(19, "RESYNC"))), writes(s.output(20, "d20"))]).toEqual([["reset", "RESYNC"], ["d20"]]);
			},
		],
		[
			"resets at the snapshot's size",
			(s) => {
				expect(s.snapshot({ data: "", cols: 132, rows: 50, outputSequence: 0 })[0]).toEqual({ op: "reset", cols: 132, rows: 50 });
			},
		],
		[
			"begin() discards a stale buffer",
			(s) => {
				s.output(2, "stale");
				s.begin();
				expect(writes(s.snapshot(snap(1)))).toEqual(["reset", "SCREEN"]);
			},
		],
	])("%s", (_name, run) => run(new AttachStream()));
});

describe("input frames", () => {
	it("splits input into frames within the byte limit, never inside a character", () => {
		expect([splitInput(""), splitInput("ls\r")]).toEqual([[], ["ls\r"]]);
		const paste = `${"a".repeat(5)}é${"😀".repeat(3)}`,
			chunks = splitInput(paste, 4);
		expect(chunks.join("")).toBe(paste);
		for (const chunk of chunks) expect(new TextEncoder().encode(chunk).length).toBeLessThanOrEqual(4);
		expect(chunks).toContain("😀");
	});
	it("claims the size only for nonempty keyboard input and pastes", () => {
		for (const data of ["a", "ls\r", "\x1b", "\x1b[A", "\x1bOA", "\x1b[I", "\x1b[I typed"]) {
			expect(claimsSize({ data, source: "keyboard" })).toBe(true);
		}
		expect(claimsSize({ data: "\x1b[200~paste\x1b[201~", source: "paste" })).toBe(true);
		expect(claimsSize({ data: "", source: "keyboard" })).toBe(false);
		expect(claimsSize({ data: "", source: "paste" })).toBe(false);
		expect(claimsSize({ data: "\x1b[2;3R", source: "reply" })).toBe(false);
		for (const data of ["\x1b[A", "\x1bOA", "\x1b[<35;10;4M", "\x1b[<0;120;40m", "\x1b[32;10;4M", "\x1b[M#!!"]) {
			expect(claimsSize({ data, source: "mouse" })).toBe(false);
		}
	});
	it("matches the focus reports a real Ghostty terminal sends", async () => {
		const ghostty = await ensureGhostty();
		const host = document.createElement("div"),
			term = new Terminal({ ghostty, cols: 20, rows: 4, renderer: "canvas" }),
			sent: string[] = [];
		document.body.append(host);
		term.open(host);
		const claims: boolean[] = [];
		term.onPtyData((input) => {
			sent.push(input.data);
			claims.push(claimsSize(input));
		});
		await new Promise<void>((resolve) => term.write("\x1b[?1004h", resolve));
		term.textarea!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
		term.textarea!.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
		expect([sent, claims]).toEqual([
			["\x1b[I", "\x1b[O"],
			[false, false],
		]);
		term.dispose();
		host.remove();
	});
});
