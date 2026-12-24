#!/usr/bin/env node
/**
 * Renders the Homebrew Cask definition (`Casks/pika.rb`) for Pika Desktop (macOS arm64).
 *
 * Usage:
 *   node scripts/render-homebrew-cask.mjs --version 0.9.0 --sha256 <64-hex> [--repo minhuw/pika] [--out pika.rb]
 */

import fs from "node:fs";

function fail(message) {
	process.stderr.write(`render-homebrew-cask: ${message}\n`);
	process.exit(1);
}

const args = process.argv.slice(2);
let version = "";
let sha256 = "";
let repo = process.env.GITHUB_REPOSITORY || "minhuw/pika";
let outPath = "";

for (let i = 0; i < args.length; i += 1) {
	const arg = args[i];
	const next = () => {
		if (i + 1 >= args.length) fail(`missing value for ${arg}`);
		i += 1;
		return args[i];
	};
	switch (arg) {
		case "--version":
			version = next().trim();
			break;
		case "--sha256":
			sha256 = next().trim().toLowerCase();
			break;
		case "--repo":
			repo = next().trim();
			break;
		case "--out":
			outPath = next().trim();
			break;
		case "-h":
		case "--help":
			process.stdout.write(
				"Usage: node scripts/render-homebrew-cask.mjs --version <x.y.z> --sha256 <64-hex> [--repo <owner/name>] [--out <path>]\n",
			);
			process.exit(0);
			break;
		default:
			fail(`unknown argument: ${arg}`);
	}
}

if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) {
	fail(`invalid SemVer --version '${version}' (expected X.Y.Z)`);
}
if (!/^[0-9a-f]{64}$/.test(sha256)) {
	fail(`invalid --sha256 '${sha256}' (expected 64 lowercase hex characters)`);
}
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
	fail(`invalid --repo '${repo}' (expected owner/name)`);
}

const cask = `cask "pika" do
  version "${version}"
  sha256 "${sha256}"

  url "https://github.com/${repo}/releases/download/v#{version}/pika-#{version}-arm64.dmg"
  name "Pika"
  desc "Desktop workspace and control plane for Pi coding-agent workflows"
  homepage "https://github.com/${repo}"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: :ventura

  app "pika.app"

  uninstall quit: "dev.pika.desktop"

  zap trash: [
        "~/Library/Application Support/@pika/desktop",
        "~/Library/Application Support/Pika",
        "~/Library/Caches/dev.pika.desktop",
        "~/Library/Caches/dev.pika.desktop.ShipIt",
        "~/Library/HTTPStorages/dev.pika.desktop",
        "~/Library/Preferences/dev.pika.desktop.plist",
        "~/Library/Saved Application State/dev.pika.desktop.savedState",
      ],
      rmdir: "~/Library/Application Support/@pika"
end
`;

if (outPath) {
	fs.writeFileSync(outPath, cask, "utf8");
} else {
	process.stdout.write(cask);
}
