/** What agents read about the last compilation, within the size a document may store. */
import { DOCUMENT_LIMITS, type DocumentOutputReport } from "@pika/documents";
import type { LatexDiagnostic } from "@pika/protocol";

const MESSAGE_CHARS = 1_000;
const HINT_CHARS = 500;
const HINTS = 5;

export function reportOf(about: Omit<DocumentOutputReport, "problems">, diagnostics: readonly LatexDiagnostic[]): DocumentOutputReport {
	const problems = diagnostics.map(({ severity, message, hints, file, line }) => ({
		severity,
		message: message.slice(0, MESSAGE_CHARS),
		hints: hints.slice(0, HINTS).map((hint) => hint.slice(0, HINT_CHARS)),
		...(file !== undefined && { address: line === undefined ? file : `${file}:${line}` }),
	}));
	const encoder = new TextEncoder();
	// Errors come first, so what is left out is what matters least.
	for (let kept = problems.length; ; kept = Math.floor(kept * 0.8)) {
		const left = problems.length - kept;
		const report: DocumentOutputReport = {
			...about,
			problems:
				left === 0
					? problems
					: [...problems.slice(0, kept), { severity: "warning", message: `${left} more problems are not listed here.`, hints: [] }],
		};
		if (kept === 0 || encoder.encode(JSON.stringify(report)).length <= DOCUMENT_LIMITS.outputReportBytes) return report;
	}
}
