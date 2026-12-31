/**
 * Minimal four-page PDF for the LaTeX showcase view. The showcase harness returns these bytes from
 * `latex.compile` / `latex.read` so the real LaTeX engine and pdf.js render a real multi-page preview.
 * Built by hand with the PDF standard Type 1 fonts; all text is ASCII so offsets are byte offsets.
 */

type Font = "regular" | "bold" | "serif" | "serifBold" | "mono";

const FONT_IDS: Record<Font, { id: number; resource: string }> = {
	regular: { id: 3, resource: "F1" },
	bold: { id: 4, resource: "F2" },
	serif: { id: 5, resource: "F3" },
	serifBold: { id: 6, resource: "F4" },
	mono: { id: 7, resource: "F5" },
};

const escapePdf = (text: string): string => text.replace(/[\\()]/g, "\\$&");

const text = (font: Font, size: number, x: number, y: number, value: string): string =>
	`0.09 0.09 0.1 rg BT /${FONT_IDS[font].resource} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${escapePdf(value)}) Tj ET`;

const rule = (x: number, y: number, width: number, height = 1, gray = 0.82): string =>
	`${gray} ${gray} ${gray} rg ${x} ${y} ${width} ${height} re f`;

const pageContent = (lines: readonly string[]): string => lines.join("\n");

function pageOne(): string {
	const lines: string[] = [
		rule(72, 752, 468, 1.5, 0.18),
		text("bold", 9, 72, 744, "ICML 2026 submission"),
		text("regular", 9, 470, 744, "Pika Labs / Minhu Wang"),
		text("bold", 17, 72, 708, "Pika: Object-Storage-Native Agents with"),
		text("bold", 17, 72, 686, "Incremental Garbage Collection"),
		text("serif", 11, 72, 662, "Minhu Wang and Pika Labs"),
		text("serif", 9.5, 72, 646, "pika-labs.dev / ICML 2026"),
		rule(72, 632, 468, 1, 0.86),
		text("bold", 11, 72, 612, "Abstract"),
		text("serif", 10.5, 72, 592, "We present Pika, an agent workspace whose durable state lives entirely in object storage."),
		text("serif", 10.5, 72, 576, "Long-running sessions create far more intermediate objects than useful history; Pika separates"),
		text("serif", 10.5, 72, 560, "object lifecycles into three classes and sweeps them incrementally. Steady-state storage stays"),
		text("serif", 10.5, 72, 544, "bounded while every conversation, room message and document remains replayable."),
		rule(72, 516, 468, 0.5, 0.88),
		text("bold", 10, 72, 494, "Three contributions"),
		text("serif", 10, 88, 476, "1.  A per-node intent log that makes every sweep pass idempotent and crash-safe."),
		text("serif", 10, 88, 460, "2.  A checksum-verified unlink step guarded by the R2 version bucket."),
		text("serif", 10, 88, 444, "3.  A calm single-axis workspace tested across 11 canonical views and both themes."),
		rule(72, 404, 468, 0.5, 0.88),
		text("bold", 10, 72, 382, "Release benchmark"),
		rule(72, 356, 468, 58, 0.961),
		text("bold", 9, 84, 394, "Workload"),
		text("bold", 9, 246, 394, "Steady-state storage"),
		text("bold", 9, 384, 394, "Write p99"),
		rule(72, 386, 468, 0.5, 0.86),
		text("serif", 9.5, 84, 374, "1.2M trajectory objects (1 year)"),
		text("serif", 9.5, 246, 374, "31% of uncompressed baseline"),
		text("serif", 9.5, 384, 374, "+1.4%"),
		text("serif", 9.5, 84, 358, "Concurrent live agent turn"),
		text("serif", 9.5, 246, 358, "38% of uncompressed baseline"),
		text("serif", 9.5, 384, 358, "+1.8%"),
		text("regular", 8.5, 72, 40, "Pika 0.12.0 - ICML 2026 camera-ready"),
		text("regular", 8.5, 500, 40, "1 / 4"),
	];
	return pageContent(lines);
}

function pageTwo(): string {
	const lines: string[] = [
		text("bold", 14, 72, 738, "1  Introduction"),
		rule(72, 724, 468, 0.5, 0.88),
		text("serif", 10.5, 72, 704, "Long-running agent sessions produce far more intermediate objects than useful history. Existing"),
		text("serif", 10.5, 72, 688, "systems either delete eagerly, losing replayability, or keep everything and pay unbounded storage"),
		text("serif", 10.5, 72, 672, "cost. Pika separates object lifecycles into three classes and sweeps them incrementally."),
		text("serif", 10.5, 72, 648, "A trajectory object is written once and then read by the transcript, search index, and document"),
		text("serif", 10.5, 72, 632, "mirror. Its references are recorded in the same durable transaction, so the sweep never has to"),
		text("serif", 10.5, 72, 616, "guess which objects are still live."),
		text("bold", 11.5, 72, 586, "1.1  Object classes"),
		rule(72, 574, 468, 0.5, 0.88),
		text("serif", 10.5, 72, 554, "Class A holds immutable trajectory chunks. Class B holds derived projections that can be rebuilt"),
		text("serif", 10.5, 72, 538, "at any time. Class C holds soft-deleted room messages and documents whose 30-day retention has"),
		text("serif", 10.5, 72, 522, "expired. Only Class C objects may be unlinked by a sweep."),
		rule(72, 494, 468, 44, 0.961),
		text("mono", 9, 84, 522, "// classes are declared in one place and shared by every backend"),
		text("mono", 9, 84, 502, "type ObjectClass = \"A\" | \"B\" | \"C\";"),
		text("regular", 8.5, 72, 40, "Pika 0.12.0 - ICML 2026 camera-ready"),
		text("regular", 8.5, 500, 40, "2 / 4"),
	];
	return pageContent(lines);
}

function pageThree(): string {
	const lines: string[] = [
		text("bold", 14, 72, 738, "2  Incremental Sweep"),
		rule(72, 724, 468, 0.5, 0.88),
		text("serif", 10.5, 72, 704, "We maintain a per-node intent log. A sweep pass reads the intent log, validates each candidate"),
		text("serif", 10.5, 72, 688, "against live references, and only then unlinks objects from the store. The pass is idempotent:"),
		text("serif", 10.5, 72, 672, "a torn intent is retried on the next tick, and every unlink is preceded by a checksum check"),
		text("serif", 10.5, 72, 656, "against the R2 version bucket."),
		text("bold", 11.5, 72, 628, "2.1  Sweep loop"),
		rule(72, 616, 468, 0.5, 0.88),
		rule(72, 506, 468, 100, 0.961),
		text("mono", 9, 84, 588, "for pass in sweep(intent_log):"),
		text("mono", 9, 84, 570, "    candidates = validate(pass, live_refs)"),
		text("mono", 9, 84, 552, "    for candidate in candidates:"),
		text("mono", 9, 84, 534, "        assert checksum(candidate) == manifest[candidate].hash"),
		text("mono", 9, 84, 516, "        unlink(candidate)   # idempotent: a missing object is a no-op"),
		text("serif", 10.5, 72, 478, "Because the intent log is append-only, a crash between validation and unlink leaves a torn"),
		text("serif", 10.5, 72, 462, "intent that the next pass retries. The sweep never blocks normal writes; concurrent writes"),
		text("serif", 10.5, 72, 446, "only add references, so latency stays within 2% on the one-year corpus."),
		text("regular", 8.5, 72, 40, "Pika 0.12.0 - ICML 2026 camera-ready"),
		text("regular", 8.5, 500, 40, "3 / 4"),
	];
	return pageContent(lines);
}

function pageFour(): string {
	const lines: string[] = [
		text("bold", 14, 72, 738, "3  Results"),
		rule(72, 724, 468, 0.5, 0.88),
		text("serif", 10.5, 72, 704, "On a one-year corpus of 1.2M trajectory objects, incremental sweep keeps steady-state storage"),
		text("serif", 10.5, 72, 688, "at 31% of the uncompressed baseline while adding less than 1.4% latency to normal writes, and"),
		text("serif", 10.5, 72, 672, "under 2% when a sweep runs concurrently with a live agent turn."),
		text("bold", 11.5, 72, 644, "3.1  Steady-state storage"),
		rule(72, 632, 468, 0.5, 0.88),
		rule(72, 570, 468, 42, 0.961),
		text("bold", 9, 84, 600, "System"),
		text("bold", 9, 246, 600, "Storage / baseline"),
		text("bold", 9, 384, 600, "Write p99"),
		rule(72, 598, 468, 0.5, 0.86),
		text("serif", 9.5, 84, 586, "Keep everything"),
		text("serif", 9.5, 246, 586, "100%"),
		text("serif", 9.5, 384, 586, "+0.0%"),
		text("serif", 9.5, 84, 570, "Eager delete"),
		text("serif", 9.5, 246, 570, "24%"),
		text("serif", 9.5, 384, 570, "-0.4%"),
		text("serif", 9.5, 84, 552, "Pika incremental sweep (ours)"),
		text("serif", 9.5, 246, 552, "31%"),
		text("serif", 9.5, 384, 552, "+1.4%"),
		text("bold", 11.5, 72, 512, "References"),
		rule(72, 500, 468, 0.5, 0.88),
		text("serif", 9.5, 72, 482, "[1] Minhu Wang and Pika Labs. Pika: Durable Agent Workspaces. ICML, 2025."),
		text("serif", 9.5, 72, 462, "[2] Cloudflare Research. Durable Objects at Scale. Systems Letters, 2024."),
		text("serif", 9.5, 72, 442, "[3] Pika 0.12.0 Release Spec. Pika Labs technical report, 2026."),
		text("regular", 8.5, 72, 40, "Pika 0.12.0 - ICML 2026 camera-ready"),
		text("regular", 8.5, 500, 40, "4 / 4"),
	];
	return pageContent(lines);
}

/** A four-page ICML-style preview PDF for the LaTeX showcase document. */
export function buildLatexPreviewPdf(): Uint8Array {
	const pages = [pageOne(), pageTwo(), pageThree(), pageFour()];
	const pageIds = pages.map((_, index) => 8 + index * 2);
	const contentIds = pages.map((_, index) => 9 + index * 2);
	const objects: string[] = [];
	objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
	objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
	objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
	objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
	objects[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>";
	objects[6] = "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding >>";
	objects[7] = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>";
	const fonts = `<< /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R /F5 7 0 R >>`;
	pages.forEach((stream, index) => {
		objects[pageIds[index]!] =
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font ${fonts} >> /Contents ${contentIds[index]} 0 R >>`;
		objects[contentIds[index]!] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
	});

	let output = "%PDF-1.4\n";
	const offsets: number[] = [];
	for (let id = 1; id < objects.length; id += 1) {
		offsets[id] = output.length;
		output += `${id} 0 obj\n${objects[id]}\nendobj\n`;
	}
	const xrefAt = output.length;
	output += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
	for (let id = 1; id < objects.length; id += 1) {
		output += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
	}
	output += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
	return Uint8Array.from(output, (char) => char.charCodeAt(0));
}
