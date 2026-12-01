# Installation

Pika ships as a standalone workspace containing the shared core and backend crates (`crates/pika-core`, `crates/pika-backend`), Cloudflare Worker (`workers/pika-edge`), thin native standalone server (`crates/pika-server`), wire protocol (`packages/protocol`), local daemon (`packages/pika-node`), headless agent modules (`packages/agent-modules`), web UI (`apps/web`), and desktop app (`apps/desktop`). You need Node.js **22.19.0 or newer**, **pnpm 10 or newer**, and stable Rust **1.89 or newer**. [Herder](../packages/agent-modules/herder/README.md) additionally needs Git **2.38 or newer** and a repository with at least one commit.

## Clone and install dependencies

```bash
git clone https://github.com/minhuw/pika.git
cd pika
pnpm install --frozen-lockfile
```

The root `pnpm install` installs all JS/TS packages (`packages/*`, `apps/*`, `e2e`) from the single workspace lockfile; see [Development](development.md) for full build and verification commands.

## Agent module notes

- [Subagents](../packages/agent-modules/subagents/README.md), [Autoresearch](../packages/agent-modules/autoresearch/README.md), and [FFF](../packages/agent-modules/fff/README.md) are bundled under `packages/agent-modules/` and loaded via `packages/agent-modules/manifest.ts`.
- Avoid loading external copies of `npm:@tintinweb/pi-subagents`, `npm:pi-autoresearch`, or `npm:@ff-labs/pi-fff` in the same Pi runtime profile.

## Connect optional services

The prompt templates and individual agents are available once installed. [Magpie](../packages/agent-modules/magpie-provider/README.md) needs a running gateway and `/login magpie`. [pika](../packages/agent-modules/pika/README.md) uploads sessions to your own [pika server](../crates/pika-server/README.md).

Scripted Subagents workflows are disabled by default and require explicit opt-in. See [Configuration](configuration.md) for these settings and the [overview](../README.md) for the full repository layout.
