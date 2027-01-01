import { DOCUMENT_LIMITS as LIMITS, DocumentError } from "./types.ts";

const CONTROL = /[\p{Cc}\u2028\u2029]/u;

/**
 * The one spelling of a folder of the library, such as "Research/Graphs". The empty text is the root. Names keep their case, and two
 * that differ in it are two folders. Throws `invalid_request` for what cannot be a folder.
 */
export function normalizeFolder(path: unknown): string {
	const refuse = (why: string) => new DocumentError("invalid_request", `A folder ${why}`);
	if (typeof path !== "string") throw refuse("is a text");
	const trimmed = path.trim();
	if (CONTROL.test(trimmed)) throw refuse("has no control characters");
	if (trimmed.includes("\\")) throw refuse("has no backslashes; `/` separates its levels");
	const names = trimmed
		.normalize("NFC")
		.split("/")
		.map((name) => name.trim())
		.filter((name) => name !== "");
	if (names.some((name) => name === "." || name === "..")) throw refuse("has no level named `.` or `..`");
	if (names.length > LIMITS.folderLevels) throw refuse(`has at most ${LIMITS.folderLevels} levels`);
	const folder = names.join("/");
	if (folder.length > LIMITS.folderChars) throw refuse(`has at most ${LIMITS.folderChars} characters`);
	return folder;
}

/** Two titles that are equal in this form are the same for a link by title: case and the amount of white space do not count. */
export function normalizeTitle(title: string): string {
	return title.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}
