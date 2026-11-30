import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "..");
const webDist = resolve(appRoot, "../web/dist");
const outRenderer = resolve(appRoot, "out/renderer");

if (!existsSync(resolve(webDist, "index.html"))) {
	console.error(`Missing built web renderer at ${webDist}. Run 'cd apps/web && npm run build' first.`);
	process.exit(1);
}

rmSync(outRenderer, { recursive: true, force: true });
mkdirSync(outRenderer, { recursive: true });
cpSync(webDist, outRenderer, { recursive: true });
console.log(`Copied ${webDist} -> ${outRenderer}`);
