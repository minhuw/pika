# Installation

## Install Pika Desktop (macOS Apple Silicon)

Signed and notarized builds are available via Homebrew or [GitHub Releases](https://github.com/minhuw/pika/releases/latest):

```bash
brew install --cask minhuw/pika/pika
```

To upgrade later:

```bash
brew upgrade --cask pika
```

## Install `pika-node` (Linux x64/arm64 & macOS arm64)

```bash
curl -fsSL https://github.com/minhuw/pika/releases/download/node-stable/install.sh | bash
pika-node join https://<your-pika-host>
```

## Build from source

Pika ships as a standalone workspace containing the shared core and backend crates (`crates/pika-core`, `crates/pika-backend`), Cloudflare Worker (`workers/pika-edge`), thin native standalone server (`crates/pika-server`), wire protocol (`packages/protocol`), local daemon (`packages/pika-node`), headless agent modules (`packages/agent-modules`), web UI (`apps/web`), and desktop app (`apps/desktop`). You need Node.js **22.19.0 or newer**, **pnpm 10 or newer**, and stable Rust **1.89 or newer**. The opt-in [Herder](../packages/agent-modules/orchestration/README.md) module (`optionalModules: ["herder"]`) additionally needs Git **2.38 or newer** and a repository with at least one commit.

## Clone and install dependencies

```bash
git clone https://github.com/minhuw/pika.git
cd pika
pnpm install --frozen-lockfile
```

The root `pnpm install` installs all JS/TS packages (`packages/*`, `apps/*`, `e2e`) from the single workspace lockfile; see [Development](development.md) for full build and verification commands.

## Agent module notes

- [Orchestration](../packages/agent-modules/orchestration/README.md) and [FFF](../packages/agent-modules/fff/README.md) are bundled under `packages/agent-modules/` and loaded via `packages/agent-modules/manifest.ts`; `Herder`, `Foreman Arena`, and `council` are opt-in modules enabled through `optionalModules`.
- Avoid loading external copies of `npm:@tintinweb/pi-subagents` or `npm:@ff-labs/pi-fff` in the same Pi runtime profile.

## Connect optional services

The prompt templates and individual agents are available once installed. [Magpie](../packages/agent-modules/magpie-provider/README.md) needs a running gateway and `/login magpie`. [pika](../packages/agent-modules/pika/README.md) uploads sessions to your own [pika server](../crates/pika-server/README.md).

Scripted Subagents workflows are disabled by default and require explicit opt-in. See [Configuration](configuration.md) for these settings and the [overview](../README.md) for the full repository layout.
