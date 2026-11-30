# Development

Use Node.js **22.19.0 or newer**. Development dependencies target the **Pi 1.6.0 SDK**; the agent modules retain runtime support for **Pi 1.3.0 or newer**. Run agent-module commands from the repository root:

```bash
npm ci
npm test
npm run typecheck
```

## Verify the changed behavior

Run the affected module's suite and the type checker first. For a Benchmark change:

```bash
npm run test:benchmark
npm run typecheck
```

Run the full agent-module suite before handing off changes that cross module boundaries. [AGENTS.md](../AGENTS.md#verification-commands) lists scoped checks; each module README under `packages/agent-modules/` explains its coverage. The default suite is offline.

Choose checks that exercise the behavior you changed. Loading a prompt and checking its expansion does not establish that a live model follows it; label those kinds of evidence separately. The [Code review guide](guides/code-review.md) explains cleanup, bug review, verification, and commit preparation.

## Server, Worker, Node daemon, Web UI, and Desktop toolchains

The root `npm test` covers the agent modules under `packages/agent-modules/`, not the Rust crates, Node daemon, React web UI, or Electron desktop shell. Use stable Rust **1.89 or newer**, locked Cargo dependencies, and a shared target directory for Rust workspace work:

```bash
CARGO_TARGET_DIR="$HOME/.cache/pika-target" cargo test --locked --workspace
```

Build and test the web UI from a full repository checkout:

```bash
cd apps/web
npm ci
npm test
npm run build
```

The web build reads repository Markdown, so copying only `apps/web` is insufficient. It writes `apps/web/dist`. Back at the repository root, build the release binary after the web build:

```bash
CARGO_TARGET_DIR="$HOME/.cache/pika-target" cargo build --release --locked --workspace
```

Release builds embed `apps/web/dist` in the `pika` binary. Debug builds and Rust tests can run without it and serve a placeholder when no UI build exists. For the local API, Vite server, and end-to-end checks, follow [pika development](../crates/pika-server/README.md#development).

## Keep documentation with code

Update the owning module's README when changing its commands, defaults, or behavior. Update these guides when the recommended workflow across modules changes. The site publishes an explicit list of sources: the root README, the 27 agent module READMEs, the pika server README, and these six installation, configuration, development, and workflow guides. Other Markdown is not published automatically.

Use one H1 per page and repository-relative Markdown links. Those links work on GitHub; the docs build rewrites links between published pages for the site. Link to canonical reference pages instead of copying their complete command tables. To publish a new page, add it to `apps/web/docs/sources.ts`.

Run the web build after content changes and inspect the public `/docs` pages through pika (or `/pika/docs` when the base path is `/pika`). Documentation ships in the same `apps/web/dist` and binary as the rest of pika; there is no separate documentation server or database. Container builds need the repository root as their context:

```bash
docker build -f Dockerfile -t pika .
```

See [pika's Docker instructions](../crates/pika-server/README.md#docker) for runtime configuration.
