import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname } from "node:path";

export const fileFs = {
	openSync: fs.openSync, writeSync: fs.writeSync, fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, renameSync: fs.renameSync,
};

export const siblingPath = (path: string, suffix: string) => `${path}.${process.pid}.${randomBytes(4).toString("hex")}.${suffix}`;

export function writeAtomic(path: string, data: string | Uint8Array): void {
	const temp = siblingPath(path, "tmp");
	try {
		writeFileSynced(temp, data, "wx");
		fileFs.renameSync(temp, path);
	} catch (error) {
		fs.rmSync(temp, { force: true });
		throw error;
	}
	syncDir(dirname(path));
}

export function writeSynced(path: string, data: string | Uint8Array, flag = "w"): void {
	writeFileSynced(path, data, flag);
	syncDir(dirname(path));
}

export function writeFileSynced(path: string, data: string | Uint8Array, flag = "w"): void {
	const fd = fileFs.openSync(path, flag, 0o644);
	try {
		const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
		for (let offset = 0; offset < bytes.length; ) offset += fileFs.writeSync(fd, bytes, offset, bytes.length - offset);
		fileFs.fsyncSync(fd);
	} finally { fileFs.closeSync(fd); }
}

export function syncDir(path: string): void {
	let fd: number;
	try { fd = fileFs.openSync(path, "r"); } catch { return; }
	try { fileFs.fsyncSync(fd); } catch (error) {
		if (!["EINVAL", "EPERM", "EISDIR", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
	} finally { fileFs.closeSync(fd); }
}
