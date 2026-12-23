#!/usr/bin/env node
/**
 * Regenerates macOS & cross-platform Desktop app icons from `apps/desktop/build/AppIcon.icon`:
 *  1. `build/Assets.car` — native macOS 26+ Liquid Glass asset catalog (Light / Dark / Clear / Tinted) via `xcrun actool`
 *  2. `build/icon.png`   — 1024x1024 Apple HIG padded squircle PNG (824x824 + subtle drop shadow) for Dev Dock, Linux & Windows
 *  3. `build/icon.icns`  — full multi-resolution Retina `.icns` (16px..1024px) for macOS <= 15 fallback
 *
 * Requires macOS with Xcode 26+ (`actool`, `ictool`, `sips`, `iconutil`) and ImageMagick (`magick`).
 * CI macOS 15 runners consume the committed `build/Assets.car`, `build/icon.icns`, and `build/icon.png` directly.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const buildDir = resolve(here, "../build");
const iconBundle = join(buildDir, "AppIcon.icon");
const assetsCarOut = join(buildDir, "Assets.car");
const iconPngOut = join(buildDir, "icon.png");
const iconIcnsOut = join(buildDir, "icon.icns");

const ICTOOL_CANDIDATES = [
	"/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool",
	"/Applications/Xcode.app/Contents/Developer/usr/bin/ictool",
];

function findIctool() {
	for (const candidate of ICTOOL_CANDIDATES) {
		if (existsSync(candidate)) return candidate;
	}
	throw new Error("Could not find Xcode Icon Composer `ictool`. Install Xcode 26+ on macOS.");
}

function run(cmd, args) {
	execFileSync(cmd, args, { stdio: "inherit" });
}

if (!existsSync(iconBundle)) {
	throw new Error(`Missing icon source bundle: ${iconBundle}`);
}

const ictool = findIctool();
const workDir = mkdtempSync(join(tmpdir(), "pika-icons-"));

try {
	const actoolOut = join(workDir, "actool");
	mkdirSync(actoolOut, { recursive: true });

	// 1. Compile native macOS 26+ Liquid Glass Assets.car (Light + Dark + Clear + Tinted).
	run("xcrun", [
		"actool",
		iconBundle,
		"--compile",
		actoolOut,
		"--output-format",
		"human-readable-text",
		"--notices",
		"--warnings",
		"--output-partial-info-plist",
		join(actoolOut, "assetcatalog_generated_info.plist"),
		"--optimization",
		"space",
		"--app-icon",
		"AppIcon",
		"--include-all-app-icons",
		"--enable-on-demand-resources",
		"NO",
		"--development-region",
		"en",
		"--target-device",
		"mac",
		"--minimum-deployment-target",
		"13.0",
		"--platform",
		"macosx",
	]);
	copyFileSync(join(actoolOut, "Assets.car"), assetsCarOut);

	// 2. Render 1024x1024 Default (Light) macOS squircle from the exact same Icon Composer source.
	const rawSquarePng = join(workDir, "raw-default-1024.png");
	run(ictool, [
		iconBundle,
		"--export-image",
		"--output-file",
		rawSquarePng,
		"--platform",
		"macOS",
		"--rendition",
		"Default",
		"--width",
		"1024",
		"--height",
		"1024",
		"--scale",
		"1",
	]);

	// 3. Apply exact Apple macOS HIG icon grid padding (824x824 centered inside 1024x1024 + soft Dock drop shadow).
	// Keeps dev-mode `app.dock.setIcon(icon.png)` and legacy macOS <= 15 `.icns` identical in size/proportion to native macOS icons.
	run("magick", [
		"-size",
		"1024x1024",
		"xc:none",
		"(",
		rawSquarePng,
		"-resize",
		"824x824",
		"(",
		"+clone",
		"-background",
		"black",
		"-shadow",
		"24x16+0+12",
		")",
		"+swap",
		"-background",
		"none",
		"-layers",
		"merge",
		"+repage",
		")",
		"-gravity",
		"center",
		"-geometry",
		"+0+6",
		"-compose",
		"over",
		"-composite",
		"-strip",
		`PNG32:${iconPngOut}`,
	]);

	// 4. Build full multi-resolution Retina `.icns` (16px..1024px) from `build/icon.png`.
	const iconsetDir = join(workDir, "AppIcon.iconset");
	mkdirSync(iconsetDir, { recursive: true });
	const sizes = [
		[16, "icon_16x16.png"],
		[32, "icon_16x16@2x.png"],
		[32, "icon_32x32.png"],
		[64, "icon_32x32@2x.png"],
		[128, "icon_128x128.png"],
		[256, "icon_128x128@2x.png"],
		[256, "icon_256x256.png"],
		[512, "icon_256x256@2x.png"],
		[512, "icon_512x512.png"],
		[1024, "icon_512x512@2x.png"],
	];
	for (const [px, filename] of sizes) {
		run("sips", ["-z", String(px), String(px), iconPngOut, "--out", join(iconsetDir, filename)]);
	}
	run("iconutil", ["-c", "icns", iconsetDir, "-o", iconIcnsOut]);

	console.log(`Generated:\n  - ${assetsCarOut}\n  - ${iconPngOut}\n  - ${iconIcnsOut}`);
} finally {
	rmSync(workDir, { recursive: true, force: true });
}
