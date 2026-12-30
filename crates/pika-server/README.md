# pika server

`pika` is a Rust server for the Pi sessions captured across your machines. It accepts uploads from the [pika extension](../../packages/agent-modules/pika/README.md), preserves each session line verbatim in SQLite, and stores large content and request blocks once in a compressed blob store.

The embedded web UI lets you filter and search sessions, inspect transcripts and captured model requests, and follow turns, model calls, and tool calls on a zoomable timeline. Session views include per-tool rendering, inline subagents, and time to first token. The session list can show children as a tree; a separate agent tree shows the whole family with timing and costs. Herder run views show orchestrated work. A read API exposes the recorded data, and [Relay](#relay) connects running Pi sessions across your machines.

pika is designed for a single owner (either self-hosted behind a reverse proxy terminating TLS, or deployed to Cloudflare via `workers/pika-edge`). In v2, every non-cookie credential is either an owner client token (`pko_`) or a unified physical node credential (`pkn_`), typically obtained by redeeming an owner-minted Join Ticket (`pkt_`) with `pika-node join` or via `pika node create`. Protect the owner UI with pika's password login and server-side sessions, or an authenticating reverse proxy. The default password mode refuses to start without a password; `PIKA_AUTH=none` disables viewer authentication for local development.

## Documentation

The public `/docs` pages bring together the [collection overview](../../README.md), extension references, and [installation](../../docs/installation.md), [configuration](../../docs/configuration.md), [development](../../docs/development.md), and workflow guides. They require no pika login and use the UI's base path: with `PIKA_BASE_PATH=/pika`, open `/pika/docs`.

The web build compiles an explicit whitelist of repository Markdown into `apps/web/dist`. Release binaries embed this content alongside the session viewer; the documentation needs no separate runtime server or database. Build from a full repository checkout so the root README, agent module READMEs, and guides are available. When using proxy authentication, leave the docs routes and shared assets public as described under [Reverse proxy](#reverse-proxy).

## Build

Requirements: stable Rust 1.89 or newer (the locked dependencies need it), Node 22.19.0 or newer with `pnpm` 10 or newer for the web UI, and a full checkout of this repository. SQLite and zstd are compiled in; there are no system library dependencies. Start from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm run build:web                    # writes apps/web/dist
cargo build --release --locked --bin pika  # embeds apps/web/dist
./target/release/pika --help
```

Build the web UI first: release builds embed `apps/web/dist` at compile time. Without it the binary still builds and runs, but serves a placeholder page instead of the UI. Debug builds read `apps/web/dist` from disk at run time, so `cargo run` picks up a fresh `pnpm run build:web` without recompiling.

## CLI

```text
pika [--data-dir DIR] [--user UID] <command>

pika serve [--bind ADDR] [--base-path PATH] [--auth password|proxy|none] [--password-file FILE]
           [--password PASSWORD] [--cookie-secure auto|always|never] [--trust-proxy] [--max-body SIZE]
           [--relay] [--visitor-analytics off|auto|direct|proxy|cloudflare] [--prices SOURCE]
           [--nodes] [--nodes-insecure] [--public-url URL]
pika password set
pika password clear
pika node create <name> [--no-read-access]
pika node list
pika node revoke <node>
pika node rename <node> <name>
pika node read-access <node> on|off
pika node document-access <node> on|off
pika reindex
pika export <sessionId>
pika delete session <sessionId> [--yes]
pika delete project <projectKey> [--yes]
```

| Command | What it does |
| --- | --- |
| `serve` | Serves ingest, Relay, Workspace/node routing, the read API, telemetry, and the web UI. Stops cleanly on Ctrl-C or SIGTERM. In `password` mode (the default) it exits with status 2 when no password is configured. |
| `password set` | Stores a new UI password (at least 12 characters) as `pbkdf2_sha256$<iterations>$<salt>$<hash>` (100,000 iterations, random 16-byte salt) and signs every browser out. Reads it twice without echo from the terminal, or once from stdin. The only other supported format is `sha256$<hex of SHA-256>`, the in-memory form of a password from `--password-file` or `--password`; any other stored value rejects every login. |
| `password clear` | Removes the stored password and signs every browser out. |
| `node create <name>` | Creates a [node](#nodes) named `<name>` and prints its unified `pkn_…` credential once on stdout; stderr says `created node <id> (<name>)`. Only the credential's SHA-256 is stored. A name is 1–64 characters without control characters; names need not be unique. Pass `--no-read-access` to ensure agent read access is disabled (`read_access` defaults to `off` for newly joined nodes; see [Agent read access](#agent-read-access)). |
| `node list` | Lists nodes, tab-separated: id, name, creation time, last seen (`never`), last host (`-`), `read` when agent read access is enabled (`-`), and the first 32 hex characters of the node key's fingerprint in groups of 4 (`-` before its first connection), and `documents` when its agents may use documents (`-`), sorted by name. |
| `node revoke <node>` | Deletes a node and its `pkn_` credential and prints `revoked <id>`. A running server closes its `/api/node/ws` socket with `4401` within 2 seconds, and blocks `/api/node/ingest/*`, `/api/node/agent/*`, and `/api/node/sync/*` at once. |
| `node rename <node> <name>` | Renames a node and prints `renamed <id> to <name>`. |
| `node read-access <node> on\|off` | Turns agent read access (`/api/node/agent/*`) on or off for a node and prints `read access on for <name> (<id>)` or `read access off for <name> (<id>)`. |
| `node document-access <node> on\|off` | Lets the agents of a node read and edit documents, or not, and prints `document access on for <name> (<id>)` or `document access off for <name> (<id>)`. Off for every node until turned on, and independent of `read-access`. Documents themselves exist only on the Cloudflare deployment. |
| `reindex` | Rebuilds every derived table (sessions, entries, turns, model and tool calls, links, Herder runs, search index) from the stored verbatim lines. |
| `export <sessionId>` | Writes a session's JSONL to stdout, byte-identical to the original file. |
| `delete session <sessionId>` | Deletes a session and every session it started (subagents and Herder steps), for good; see [Deleting and hiding](#deleting-and-hiding). Says what it will delete and asks `Delete? [y/N]` on a terminal; `--yes` (`-y`) skips the question. Without a terminal and without `--yes` it refuses. Prints the counts afterwards. |
| `delete project <projectKey>` | Deletes every session of a canonical `projectKey` (`repo:<url>` or `local:<nodeId>:<hash>`), the sessions they started, and the project's Herder runs, and unpublishes it, asking as `delete session` does. |

`<node>` is a node id, or a name that exactly one node has; when several share it, the command fails and lists their ids, so use one of those.

Every command opens the data directory and creates it if needed. Use the same `--data-dir` or `PIKA_DATA_DIR` as the server when running administrative commands. `password`, `node`, `reindex`, `export`, and `delete` can run while the server is running; a new stored password, revoked credentials, and deletions apply at once.

| Flag | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `--data-dir` | `PIKA_DATA_DIR` | `./pika-data` | Directory holding `users/<uid>.sqlite` and `objects/`. Accepted by every command. |
| `--bind` | `PIKA_BIND` | `127.0.0.1:7171` | Listen address of `serve`. |
| `--base-path` | `PIKA_BASE_PATH` | `/` | Path prefix for every route, such as `/pika`. `pika/`, `/pika/`, and `/pika` are equivalent. |
| `--auth` | `PIKA_AUTH` | `password` | Who authenticates viewers of the UI and read API: `password` (pika's login), `proxy` (the reverse proxy; see [Reverse proxy](#reverse-proxy)), or `none` (nobody; for local development). `proxy` and `none` log a warning at startup. |
| `--password-file` | `PIKA_PASSWORD_FILE` | none | Reads the password from this file, without one trailing newline. Wins over `--password` and the stored password; suits Docker secrets. |
| `--password` | `PIKA_PASSWORD` | none | The password. Wins over the stored one. Empty means unset. |
| `--cookie-secure` | `PIKA_COOKIE_SECURE` | `auto` | When the session cookie is `Secure`: `auto` when a trusted proxy reports HTTPS, `always`, or `never`. |
| `--trust-proxy` | `PIKA_TRUST_PROXY` | off | Takes the client address from the rightmost `X-Forwarded-For` entry and HTTPS from `X-Forwarded-Proto`. Turn it on behind a reverse proxy, and only then: without a proxy, clients could pick their own address. `--trust-proxy` takes no value; in `PIKA_TRUST_PROXY`, `1`, `true`, `yes`, or `on` turn it on, `0`, `false`, `no`, `off`, or empty leave it off, and any other value stops `serve` with an error. |
| `--visitor-analytics` | `PIKA_VISITOR_ANALYTICS` | `auto` | Count public page views and select the address source automatically. Set `off` to disable collection. See [Visitor origins](#visitor-origins). |
| `--max-body` | `PIKA_MAX_BODY` | `32MiB` | Largest ingest body, both as sent and after gzip decompression. Accepts bytes or `K`/`KiB`, `M`/`MiB`, `G`/`GiB` (all binary). |
| `--relay` | `PIKA_RELAY` | `on` | Relay between Pi sessions (see [Relay](#relay)). `--relay` is a boolean flag with no value; to disable relay, set `PIKA_RELAY=off` (in `PIKA_RELAY`, `1`, `true`, `yes`, `on`, or empty turn it on, `0`, `false`, `no`, or `off` turn it off, and any other value stops `serve` with an error). When off, every relay route answers 404 `{ "error": "relay_disabled" }`. |
| `--nodes` | `PIKA_NODES` | off | Terminals, files, and pane status on your machines through `pika-node` daemons (see [Nodes](#nodes)). A boolean flag like `--trust-proxy`. When off, every node route answers 404 `{ "error": "nodes_disabled" }`. |
| `--nodes-insecure` | `PIKA_NODES_INSECURE` | off | With `--auth none`, allows the browser's node socket, which then needs no login. Without it, that socket answers 404 in `none` mode. |
| `--public-url` | `PIKA_PUBLIC_URL` | none | The URL browsers open pika at, such as `https://pika.example.com/pika/`. The browser's node socket accepts its origin besides the origin the request itself names (`Host`, and HTTPS from a trusted proxy). |
| `--prices` | `PIKA_PRICES` | `https://models.dev/api.json` | Where pika finds prices for Magpie calls that recorded no cost (see [Usage statistics](#usage-statistics-and-performance)): a models.dev-format catalog URL or file, fetched daily and kept in `prices.json` in the data directory. `off` counts recorded costs only; empty means the default. |
| — | `PIKA_TURN_KEY_ID` / `PIKA_TURN_API_TOKEN` | none | Cloudflare Realtime TURN credentials for `POST /api/v1/rtc/ice-servers` (preferred when both are set). |
| — | `PIKA_TURN_URLS` / `PIKA_TURN_SECRET` | none | Optional self-hosted `coturn` comma-separated TURN URLs and HMAC-SHA1 shared secret for `POST /api/v1/rtc/ice-servers` when Cloudflare TURN is unset. |
| — | `PIKA_TAIL_INGEST_SECRET` | none | Shared secret authenticating `POST /__internal/tail-ingest` (`X-Pika-Tail-Secret`) from `workers/pika-tail`. |
| — | `PIKA_VAULT_KEY` | `<data-dir>/vault.key` | Master key that encrypts stored provider and webhook secrets. When set, `vault.key` is neither read nor created. Secrets stored under another key cannot be decrypted, so to move an existing server to this variable, set it to the content of `vault.key`. |
| — | `PIKA_TELEMETRY_NET_USD` | off | Set to `1` after reconciling one live Cloudflare billing cycle to enable Net USD cards in `GET /api/v1/telemetry`. |

Flags win over environment variables. `PIKA_DEBUG=1` turns on debug logging. In `password` mode the password comes from `--password-file`, else `--password`, else `pika password set`; the server logs when a configured password overrides a stored one. Prefer `pika password set` or a password file over `--password` and `PIKA_PASSWORD`, which other users can see in the process list or the container's configuration.

### Routes

Every route is under the base path:

- `GET api/health` returns `{ "ok": true, "version", "basePath", "features", "revision" }`, without authentication. `features` lists `"inline_timing_v1"`, `"model_catalog"`, `"bots"`, and `"agent_reads"`, plus `"relay"` when relay is on, `"agent"` when agent reads are on, `"nodes"` when nodes are on, and `"public"` when public routes are on; Cloudflare deployments also add `"cloud_conversations"` whenever `PIKA_CONV` is bound, `"cloud_bots"` when available, and `"documents"` when documents are enabled. `revision` is the commit the server was built from, which the published images record and a plain `cargo build` leaves out (set `PIKA_REVISION` to record one).
- `GET api/node/ws` (single unified multiplexed WebSocket, transport v2 client-initiated ping, `Authorization: Bearer <pkn_ credential>`) carries E2E channel routing, Relay, agent/workspace sync, and daemon-owned Swarm Board updates (see [Nodes](#nodes) and [Relay](#relay)).
- `POST api/node/join` redeems a short-lived `pkt_` join ticket with a P-256 possession signature (no prior bearer token required; returns `{ nodeId, name, credential: "pkn_…", adminClient? }`).
- `POST api/node/ingest/batch` (`<= 8 MiB` raw body cap) and `PUT api/node/ingest/stage-line` (`> 8 MiB` up to `32 MiB` single line) take uploads from nodes with `Authorization: Bearer <pkn_ credential>`.
- `api/node/sync/*` syncs the unified tenant provider snapshot (`GET api/node/sync/providers` and `POST api/node/sync/providers/ack`) for nodes with `Authorization: Bearer <pkn_ credential>`. The legacy Bot v1 sync routes (`sync/bots/*`) are retired in `0.11.0` and return `410 bot_v1_retired`.
- `api/node/agent/*` is the read and memory API for pi agents on nodes with `read_access` enabled, with `Authorization: Bearer <pkn_ credential>` and credentials scrubbed (see [Agent read access](#agent-read-access)).
- `auth/client/authorize` and `POST auth/clients/token` implement Desktop Loopback + PKCE owner-token (`pko_`) authorization.
- `api/v1/*` is the owner read and management API (`cookie` or `Bearer pko_`): sessions, search, statistics, `GET api/v1/telemetry?days=7|30|90`, `POST api/v1/rtc/ice-servers` (`30/h`), cookie-only login/sessions (`auth/sessions`, `auth/clients`), node CRUD (`GET/POST/PATCH/DELETE api/v1/nodes`) and `POST api/v1/nodes/join-tickets` (owner cookie or `Bearer pko_`; `Bearer pkn_` returns `403`), the relay dashboard (`relay/sessions`, `relay/messages`, `relay/events`), the browser's node socket (`node/connect`), bots (`bots/*`), unified `Needs you` attention (`attention`, `attention/ack`, `attention/:id/resolve`), logical Projects and their repos (`projects`, `projects/:id`, `projects/:id/repos`, `projects/deletion`, `projects/adopt-candidates`, `projects/adopt-local`), unified provider settings (`settings/providers`, `settings/cloud-mcp`), workspaces (`workspaces/*`), and legacy-compatible project routes (`workspace/project-keys`, `workspace/projects`). Owner `/api/v1/*` responses carry `X-Pika-Req-Id` and `Server-Timing`.
- `POST /__internal/tail-ingest` ingests batched CPU-ms and fatal-outcome summaries from `workers/pika-tail` (`X-Pika-Tail-Secret`).
- `api/public/*` provides anonymous read access to published projects only (see [Publishing projects](#publishing-projects)), anonymous usage aggregates that any site may query (see [Usage API for other sites](#usage-api-for-other-sites)), and HMAC-signed bot webhooks (`POST api/public/webhooks/:hookId`). `Server-Timing` is stripped on `/public/*` and `/api/public/*`.
- `docs` and `docs/*` serve the public documentation without a pika login.
- Every other path serves the UI. The server injects `<meta name="pika-base">` into `index.html`, so one build works under any base path.

The protocol and the read API are specified in [`docs/specs/SPEC.md`](../../docs/specs/SPEC.md).

### First run

1. Set a password for the UI, on the machine that keeps the data, and start the server:

   ```bash
   PIKA_DATA_DIR=/srv/pika pika password set     # asks twice, at least 12 characters
   PIKA_DATA_DIR=/srv/pika pika serve --nodes --relay
   ```

   Instead of `password set`, you can point `PIKA_PASSWORD_FILE` at a file holding the password (a Docker secret, for example; see [Docker](#docker)). If your reverse proxy authenticates every request, start with `PIKA_AUTH=proxy` and no password (see [Reverse proxy](#reverse-proxy)). Without any of these, `pika serve` refuses to start and says so.

2. Add each machine as a node:
   - **Recommended (Join Ticket):** open **Settings → Nodes → Add Node** in Pika Desktop or Web, generate a one-time `pkt_<secret>.<adminSpkiSha256>` Join Ticket (`POST /api/v1/nodes/join-tickets`, valid 10 minutes), and run on the machine:

     ```bash
     curl -fsSL https://github.com/minhuw/pika/releases/download/node-stable/install.sh | bash
     pika-node join https://homelab.example/pika   # reads ticket from stdin, never argv
     pika-node service install                     # installs launchd / systemd --user / schtasks service
     ```

   - **CLI bootstrap:** create a node credential directly on the server and paste the `pkn_…` secret into `pika-node server` on stdin:

     ```bash
     PIKA_DATA_DIR=/srv/pika pika node create "Ana's laptop"
     ```

     Then on the node: `pika-node server https://homelab.example/pika` and `pika-node start`. To allow agents on that node to read historical trajectories and memory (`/api/node/agent/*`), enable **Agents can read** in the UI or run `pika node read-access "Ana's laptop" on`.

### Logins, sessions, and nodes

- **Sessions & owner tokens:** logging in creates a server-side session lasting 30 days (`pika_session` cookie, HttpOnly, `SameSite=Lax`, scoped to the base path; only SHA-256 stored). Native clients (`apps/desktop`) obtain `pko_` owner tokens via Loopback + PKCE consent. Changing the password (`pika password set` or changing `PIKA_PASSWORD`/`PIKA_PASSWORD_FILE`) signs every browser out.
- **`Secure` cookies:** with the default `--cookie-secure auto`, the cookie is `Secure` when a trusted proxy (`PIKA_TRUST_PROXY=1`) reports `X-Forwarded-Proto: https`. Set `PIKA_COOKIE_SECURE=always` if the proxy does not send that header; `never` is for plain-HTTP setups.
- **Rate limits:** after 5 failed logins from one client address in 15 minutes, that address gets `429 Too Many Requests` with `Retry-After` until the oldest failure is 15 minutes old; a successful login clears its count. After 100 failed logins in an hour from all addresses together, every login is refused until the hour frees up. Join tickets allow at most 16 active unexpired tickets (10 min TTL each), and `POST /api/v1/rtc/ice-servers` is limited to 30 mints/hour. An IPv6 client counts by its /64. Behind a reverse proxy, set `PIKA_TRUST_PROXY=1`, or every client shares the proxy's address and its limits.
- **If logins are blocked:** because of the global limit, anyone who can reach the login page can block new logins for up to an hour by sending wrong passwords from many addresses. Browsers that are already logged in keep working, and nodes keep uploading. To get back in, use a browser that is still logged in, or restart pika (`docker restart pika`, or stop and start `pika serve`), which clears every limit. Then block the offending addresses at the reverse proxy, or put an authenticating proxy in front with `PIKA_AUTH=proxy` if it keeps happening.
- **Nodes:** each physical machine has one `nodes` row with an immutable UUID `id`, an editable `name` (up to 64 characters), a single SHA-256-hashed `pkn_` credential, `read_access` (default `0` / off until granted by the owner), and `public_key` (P-256 SPKI). Deleting a node (`DELETE /api/v1/nodes/:id` or `pika node revoke`) atomically closes its `/api/node/ws` socket with `4401` within 2 seconds and immediately blocks `/api/node/ingest/*`, `/api/node/agent/*`, and `/api/node/sync/*`.

### Usage statistics and performance

The **Statistics** tab at `<url>/statistics` shows total tokens, model requests, trajectories, recorded cost, and active days for 7, 30, or 90 days, or all time. The interactive chart switches between tokens, requests, and cost. By default, token bars stack by type (output, input, cache write, and cache read, darkest to lightest) and request and cost bars are black; **By model** splits each bar among the ten models with the most tokens and **By project** among the six projects with the most, with the rest together and unnamed usage hatched. Each model has a colour of its own, a variant of its maker's colour (Anthropic, OpenAI, Google, DeepSeek, Kimi, xAI, Qwen, MiniMax, Mistral, Z AI; shades of black for other makers): a maker's models take its variants in the order you first used them, so a model keeps its colour in every range. Projects are in shades of black. Either split also switches the breakdown table below to the same grouping, whose rows carry the matching swatches. The split is kept in the URL (`by=model` or `by=project`). Bars can be selected with the pointer or arrow keys; when split, the legend gives the selected bar's value per layer, and hovering or focusing a bar opens a card beside it that lists its layers, top first, with each one's value and share of the bar. Days use UTC; subagent usage counts once, and compaction and summary usage is included. Requests count recorded assistant calls, including failed calls. Costs are the estimates uploaded by Pi, not provider invoices. A Magpie call that used tokens but recorded no cost, because the Magpie provider had no price for its model, is priced by pika from [models.dev](https://models.dev) at list prices, read as the Magpie provider reads them and matched by bare model name; other providers' zero costs, such as a plan's or a local model's, stay zero; the cost figure then reads **Cost**, says how much of it is estimated, and its tooltip counts calls whose model has no known price. Nonzero recorded costs are never changed. Records without any known timestamp cannot be placed on a day and are omitted from dated totals.

**These anonymous aggregates are public**, at `<url>/public/statistics`, and include unpublished and hidden trajectories by default, even when no projects are published. **Exclude unpublished trajectories** restricts them to published, visible sessions. The project breakdown shows published project names and one **Unpublished & hidden** bucket for all remaining activity. The owner view names every project; the model breakdown shows bare model names across all included usage. Private project names, session identifiers, paths, prompts, and trajectory contents remain private. The checkbox sits under the chart; it and the range are kept in the URL.

The breakdown, by project unless the chart is split by model, is searchable, sortable, and paginated. Compare token shares, requests, recorded cost, cache-read share, failures and aborts, mean TTFT, and output tok/s; select a row for its exact input/output/cache counts, outcomes, timing coverage, and per-request averages. Compaction and other usage without a recorded model stay in a separate row rather than being assigned to the current model. The figures above the chart add cache-read share and the completion percentage of known outcomes; measured performance is per row in the breakdown. Completion includes tool-use and length-limited responses; unknown outcomes are excluded. Cache share measures recorded prompt tokens, not the percentage of requests that hit a cache. Statistics timing uses captured request timing and recorded call start and end timestamps; the output rate spans whole calls, as in sessions.

Session summaries and wide model-call ledgers also show **Performance**: request-to-first-token time (TTFT, including thinking output) and output tokens per second. Session TTFT is the mean of measured calls; throughput is total output divided by the calls' total time from sending the request to the last token, excluding tool execution and idle time between calls. The time after the first token is not used: many responses arrive in one burst once the model has finished, and hidden reasoning counts in output tokens without streaming, so it read as thousands of tokens per second. Throughput therefore includes the time to first token and reads lower than pure decoding speed. Failed/aborted calls are excluded from throughput, and calls without first-token timing show no TTFT.

### Usage API for other sites

Another website can read the same anonymous aggregates directly from pika, from its server or from visitors' browsers: `GET <url>/api/public/usage` needs no login and allows any origin. It returns tokens, requests, and cost for each day, week, or month, optionally split by model or project.

```sh
curl '<url>/api/public/usage?days=30&by=model'                          # daily, per model, last 30 days
curl '<url>/api/public/usage?from=2026-01-01&interval=month'             # monthly since January
curl '<url>/api/public/usage?days=all&interval=total&by=project'         # all-time totals per project
```

```js
const usage = await (await fetch("https://pika.example.com/api/public/usage?days=7&by=model")).json();
for (const day of usage.periods) console.log(day.start, day.tokens, day.groups.map((m) => `${m.name}: ${m.tokens}`));
```

| Parameter | Values | Default |
| --- | --- | --- |
| `days` | `1`–`3660`, or `all` | `30` |
| `from`, `to` | `YYYY-MM-DD`, inclusive UTC days, instead of `days`; `to` stops at today | `to` is today, `from` 29 days before `to` |
| `interval` | `day`, `week` (Monday to Sunday), `month`, or `total` | `day` |
| `by` | `model` or `project` | no split |
| `excludeUnpublished` | `true` counts published, visible trajectories only | `false` |

The response has `from`, `to`, `interval`, `by`, `excludeUnpublished`, a `total`, and `periods`: every interval of the range in order, with no gaps, each with its inclusive `start` and `end` day. Usage figures are `requests`, `tokens` (all four kinds together), `input`, `output`, `cacheRead`, `cacheWrite`, and `cost` (recorded USD). With `by`, the response has range-wide `groups` and each period has its own `groups` that had usage, each with a `name` and the same figures, most tokens first. A model `name` of `null` is usage without a recorded model, such as compactions and summaries. A project `name` of `null` is everything outside published projects, as on the public Statistics page: private project names never appear. `<url>/api/public/statistics` is readable from other origins too. An invalid parameter returns 400 with a JSON error.

### Publishing projects

Open **Settings → Published projects** and publish the projects you want to share. Every project starts private. Publishing includes all existing and future trajectories with that project name, across machines and directories. A session's project is its git repository's name, the main checkout's folder, so sessions in subdirectories, linked worktrees, Herder steps, and Subagents worktree children of a published repository are published with it; outside git it is the working directory's basename. Session pages also link to the repository's web page when its remote has one, on public pages too.

The public gallery is at `<url>/public`, a project's gallery at `<url>/public?project=<name>`, and an individual trajectory at `<url>/public/s/<sessionId>`. Visitors need no login and can search published trajectories (`<url>/public/search`), replay them, inspect model and tool records, and read transcripts. Publishing exposes the session's prompts, responses, thinking, tool inputs and outputs, images, raw entries, and metadata, with credentials scrubbed (see [Redaction](#redaction)). Captured provider request payloads remain private, and the public UI has no relay or management controls.

With pika's built-in password, visitors who aren't signed in find the gallery on their own: the server's address opens it once any project is published, a link to a published trajectory (`<url>/s/<sessionId>`) opens its public page, and the login page links to it. Everything else still asks for the password. **Sign in** in the public pages' top band opens the same page in your own view. Signed in, **View as guest** in the top band opens the page you're on as a visitor sees it, and **Exit guest view** brings you back.

**Unpublish** removes access on subsequent requests, including direct image and raw-entry links. Public API responses disable caching; copies already saved by visitors cannot be recalled. Settings survive server restarts and `pika reindex`.

### Deleting and hiding

- **Hide from public:** a session's page has **Hide from public**, which keeps the session, and every session it started, away from visitors even though its project is published: the public gallery, search, trees, and child counts leave them out, and their public links answer 404 as an unpublished session's do. Sessions the hidden one starts later are hidden too. You still see them everywhere, marked **Hidden from public**; a session hidden with the one that started it says so and links there, where **Show in public** reverses it. A project whose sessions are all hidden leaves the gallery. Settings counts the hidden sessions of each project. Hiding survives restarts and `pika reindex`.
- **Delete a session:** **Delete…** on a session's page deletes the session and every session it started, after a confirmation that says how many go. A child's deletion keeps its parent, unless their links form a cycle: then every session on the cycle goes. Everything recorded for them goes: their lines, derived rows, search entries, captured requests, and the stored blocks nothing else uses. Blocks other sessions share stay.
- **Delete a project:** **Delete project…** in **Settings → Published projects** deletes every session of the project, the sessions they started (also those filed under another project), and the project's Herder runs with their goals, plans, and step sessions, after you type the project's name. The project is also unpublished, so a later project of the same name starts private.
- **For good:** deletion cannot be undone; restore a [backup](#backup) to get data back. A Pi that is still running a deleted session keeps working, and pika accepts and discards what it uploads, so the session does not come back, not even after `pika reindex`. Sessions it starts afterwards (subagents and children still waiting in an upload queue) are deleted as they arrive, as are new steps of a deleted project's Herder runs, so they never show up, not even in public as sessions without a parent. `pika delete session` and `pika delete project` do the same from the command line.

#### Redaction

The server scrubs credentials from everything the public pages and `api/public/` return: titles, prompts, replies, tool summaries, entries, raw lines, and trace texts. A credential becomes `[REDACTED:<KIND>]`, where the kind is `PRIVATE_KEY`, `API_KEY`, `TOKEN`, `PASSWORD`, or `SECRET`, and the whole string value of a field in session content named for a secret (`password`, `api_key`, `token`, `authorization`, `cookie`, `key`, …) becomes `[REDACTED]`. Short or word values under exactly `key`, such as `"key": "value"` or `"key": "settings"`, stay unchanged. Nothing is kept that could put a value back. It covers:

- PEM private keys;
- provider and service API keys by their prefixes: OpenAI and Anthropic `sk-…`, GitHub and GitLab tokens, Google `AIza…`, Slack `xox…`, Stripe live keys, AWS access key ids, Hugging Face, Groq, xAI, npm, PyPI, DigitalOcean, and SendGrid keys;
- JSON Web Tokens and the credential of an `Authorization: Bearer` or `Basic` header;
- the password in a URL's `user:password@`;
- values assigned to a secret-named field, as `.env` files, configs, and logs write them (`DB_PASSWORD=…`, `"api_key": "…"`), and passwords, keys, and tokens named in Chinese, Japanese, or Korean.

A credential of at least eight characters found once in a response is also replaced wherever else it appears in that response, so a key read from `.env` and later echoed in prose is scrubbed in both places.

The rules are ported from [magpie](https://github.com/yetone/magpie) (MIT License, Copyright (c) 2026 yetone). They are rule-based: they can miss a secret with no recognisable form, such as a bare password in a sentence, and occasionally redact something harmless. Personal data such as emails and phone numbers, and text inside images, are not redacted; images are served unchanged. Non-image `data:` URLs are scrubbed as text. Review a project before you publish it.

The owner's view under `api/v1/`, the stored lines, entries, and blobs, and what devices upload are unchanged. The one exception is search: its index holds scrubbed text, so search, the owner's included, cannot find a credential by its value (one that only newer rules know can be found in text indexed before them, until `pika reindex`), and its snippets and session titles show the markers instead.

With proxy authentication, leave `/public`, `/public/*`, `/api/public/*`, and `/assets/*` open (including your base path), while keeping `/api/v1/*` and owner pages authenticated. The [deployment examples](../../deploy/) include these rules. With pika's built-in password, no proxy changes are needed.

### Visitor origins

Visitor analytics is enabled by default and counts public gallery and trajectory views reported by the web UI. Set `PIKA_VISITOR_ANALYTICS=off` (or `--visitor-analytics off`) to disable collection. Without `--trust-proxy`, pika uses the socket address and ignores forwarding headers. With `PIKA_TRUST_PROXY=1`, it uses the rightmost `X-Forwarded-For` address, falling back to the socket address. It also uses `CF-IPCountry` when a single valid `CF-Connecting-IP` matches that forwarded address; otherwise the country is unknown. IPv4 and IPv6 addresses are supported. Views from Tailscale addresses (`100.64.0.0/10` and `fd7a:115c:a1e0::/48`, also Headscale's defaults) are your own tailnet and are ignored; loopback and LAN addresses still count, since without `--trust-proxy` they are usually a local proxy's. A proxy that reaches pika over Tailscale therefore needs `--trust-proxy`, or no view counts.

Behind Cloudflare Tunnel, enable Cloudflare's IP Geolocation setting so it sends the country header. If another proxy adds an address after the visitor's in `X-Forwarded-For`, configure that controlled proxy to forward the validated visitor IP as the rightmost address, or use the explicit `cloudflare` mode. Matching headers alone cannot prove a request came through Cloudflare: a generic proxy must remove or replace client-supplied `CF-Connecting-IP` and `CF-IPCountry` as well as forwarding headers. **The origin must be reachable only through the controlled proxy/tunnel** when trusting them; otherwise visitors can forge them. Existing authentication and login rate limiting continue to use their existing client-address rules.

Existing `direct`, `proxy`, and `cloudflare` values remain available as explicit overrides. `direct` always uses the socket address. `proxy` uses the rightmost `X-Forwarded-For`; `cloudflare` uses `CF-Connecting-IP` and `CF-IPCountry` directly. Both forwarded overrides require `--trust-proxy`.

Visit **Settings → Visitor origins** to see results. A browser must load the public page and allow its view request; crawlers, ad blockers, and owner guest mode may prevent counting. Cloudflare country is an estimate of the network location, which a VPN can change.

The new database schema is version 9. An older pika binary cannot open the upgraded database; keep a backup before upgrading if you may need to roll back.

The owner API reports the latest 30 UTC dates, including today. Daily visitors are estimates based on distinct IP addresses per UTC day, summed across days; they are not unique people over the whole period. Shared addresses, changing addresses, missing addresses, blocked requests, and rate limiting affect the estimate. Views without an address still count. To bound storage, at most 20,000 rows are recorded per day, including unidentified visitors. When the limit is reached, new groups contribute views to an unknown-country bucket without a project or visitor estimate; existing groups retain their detail. No GeoIP database is used; country is unknown unless Cloudflare's country header is accepted in automatic or explicit Cloudflare mode. Counts include only explicitly reported public views, not assets, polling, ingest, or other server traffic.

The database stores a keyed digest, view totals, country and published project, never the raw address or User-Agent in analytics. A random 32-byte key is kept for the current UTC day to preserve deduplication across restarts, then deleted on rotation. Rows older than the 30-date window are deleted at startup, on analytics activity, and roughly once a minute while serving; when stopped, cleanup resumes at startup. SQLite WAL files, filesystem snapshots and backups may retain deleted bytes or old keys beyond this logical retention, so protect and expire them separately. During a day, someone with database access to the current key can test guesses against its digests; counts and country/project associations also reveal aggregate activity. Historical digests remain linkable across groups within the same day but use a different key each day. Disabling collection leaves existing retained history until normal cleanup.

### Relay

Relay lets a running Pi session send a text message to any other running Pi session on any machine connected to this server, and the UI's **Active sessions** page lists every online session and lets you message one. Each `pika-node` daemon opens a single unified multiplexed `/api/node/ws` WebSocket using its `pkn_` credential (carrying Relay alongside E2E channels, agent/workspace sync, and Swarm Board updates; supporting up to `512` catalog sessions per node in `<= 64 KiB` `session.upsert` batches, waking hibernated sessions on both 1:1 messages and room `@mentions`, with persistent ACK-after-persist dedupe). The protocol is specified in [`docs/specs/RELAY.md`](../../docs/specs/RELAY.md).

- **Open by default:** relay is on unless you start the server with `PIKA_RELAY=off`. Any node `pkn_` credential may connect, so **a node credential lets that node see and message every online session**. Revoke a node (`DELETE /api/v1/nodes/:id` or `pika node revoke`) to cut it off; its `/api/node/ws` socket closes with `4401` within 2 seconds.
- **Messages:** up to 32 KiB of text each, queued until the target session accepts them or 5 minutes pass. Online presence lives in memory; chatrooms (members, representatives, and the last 200 messages per room), the last 500 relay events, and unexpired queued messages are persisted in SQLite across restarts and spared by `pika reindex`. Session transcripts, which pika already stores, are the permanent record. Messages carry an informational hop count, with no hop-based chain limit. Each sending session may send 60 messages a minute and each node 300 a minute across its sessions; the server keeps at most 100 queued messages per target and 10,000 in total.
- **Turning it off:** set `PIKA_RELAY=off` in the environment and restart the server (`--relay` is a value-less flag and cannot take `off`). Health then omits `"relay"` from `features`, so nodes stay offline from relay and the UI hides the page.
- **Behind a proxy:** `/api/node/` must stay open to nodes and needs WebSocket upgrades (see [Reverse proxy](#reverse-proxy)).

`PIKA_RELAY_TTL_SECS` and `PIKA_RELAY_HEARTBEAT_SECS` shorten the message lifetime and the heartbeat. They exist for tests and the end-to-end script only; do not set them in production.

### Agent read access

pi agents can search and read your past trajectories, from every machine and project, to recall how something was done before, earlier decisions, and past errors and their fixes. They authenticate with the node's unified `pkn_` credential (injected over IPC by `pika-node` into headless `agent-host` workers). For least privilege, newly joined nodes start with `read_access` **off** (`0`) until granted by the owner on the Nodes/Devices page (`PATCH /api/v1/nodes/:id` `{ "readAccess": true }`) or via `pika node read-access <node> on`.

Agents read under `api/node/agent/`: the session list, sessions, their trees, turns, entries, and traces, search, Herder runs, and memory, unpublished and hidden trajectories included. Every text is scrubbed of credentials as on the public pages (see [Redaction](#redaction)), and images come without their bytes. A node whose read access is off gets 403 `{ "error": "read_access_denied" }`; a missing or revoked `pkn_` credential gets 401. These routes always take `pkn_` credentials, whatever `PIKA_AUTH` says, so an authenticating proxy must leave `/api/node/` open (see [Reverse proxy](#reverse-proxy)). The API is specified in [`docs/specs/SPEC.md`](../../docs/specs/SPEC.md#agent-read-api).

### Nodes

Nodes let you run headless `AgentSession` SDK workers, inspect `BrowserTab` / `DesktopTab` streams, and use auxiliary `ShellTab` terminals and files on your machines from the UI's **Workspace** (`/workspace`), which fills the browser window like a desktop app. Each machine runs an OS-supervised `pika-node` daemon (see [`packages/pika-node`](../../packages/pika-node/)), plus the on-demand pure-Rust `crates/pika-rtc-helper` `str0m` sidecar when WebRTC (`pika-term/1` or opt-in `DesktopTab`) is active. The server authenticates daemons and your browser/desktop client, tracks which nodes are online, and forwards E2E-encrypted channel frames. The protocol, allowlist model, and threat model are in [`docs/specs/NODE.md`](../../docs/specs/NODE.md).

- **Off by default:** start the server with `PIKA_NODES=on`. Health then lists `"nodes"`, the band shows the Workspace tab, and every UI response carries a strict `Content-Security-Policy`.
- **Unified `pkn_` credentials:** `pika-node join <url>` (using an owner-minted `pkt_` ticket from `POST /api/v1/nodes/join-tickets`, redeemed at `POST /api/node/join`) or `pika node create <name>` provisions one unified `pkn_…` credential per physical machine, used across `/api/node/ws`, `/api/node/ingest/*`, `/api/node/agent/*` (when `read_access == 1`), and `/api/node/sync/*`. `pika node revoke` or `DELETE /api/v1/nodes/:id` cuts off all routes and closes `/api/node/ws` with `4401` within 2 seconds.
- **The browser:** its node socket needs your login session (or `Bearer pko_` in Electron) and an `Origin` equal to pika's own. Behind a TLS proxy, run with `PIKA_TRUST_PROXY=1` or set `PIKA_PUBLIC_URL`, so that pika knows its HTTPS origin. Signing out closes the socket.
- **Limits:** 32 online nodes, 64 open channels per node, 16 per browser tab, 30 channel opens a minute per tab, and 4 tabs per login session.
- **Behind a proxy:** `/api/node/` must stay open to daemons and needs WebSocket upgrades (see [Reverse proxy](#reverse-proxy)). The browser's socket is under `api/v1/` and stays behind the proxy's login.
- **Projects:** daemons report checkouts (clones and their worktrees), never projects. The server stores logical `Project`s (`api/v1/projects`, `projects` table) linked `M:N` to physical repository/folder keys (`project_repos`: canonical `repo:<normalized-url>` or `local:<nodeId>:<sha256_16(canonicalRootPath)>`; legacy `Deck` keys are forbidden). One repo/folder may link to multiple Projects, and project names, collapsed states, and publication flags (`api/v1/settings/publishing`) are shared across browsers; `pika reindex` leaves them alone. `POST api/v1/workspace/project-keys` remains as a compatibility resolver producing only canonical keys.

### Upgrading to `0.4.0` (clean-slate baseline)

- **Clean-slate baseline:** `v0.4.0` (`BUILD_NUMBER = 4`, SQLite `settings.schema_version = 1` / `PRAGMA user_version = 1`) moves structured HTTP error fields into canonical `ApiError.details`, enforces strict raw-query validation on JSON API routes, and removes `TerminalInfo.unread` / `pane.unread` / `pane.seen`, while preserving all existing R2/local object data and SQLite databases untouched. Upgrade Server, Web, Desktop, and `pika-node` together to `0.4.0+`; see [`COMPATIBILITY.md`](../../COMPATIBILITY.md) and [`docs/rfcs/RFC-009.md`](../../docs/rfcs/RFC-009.md) §7.
- **Two-token auth & node enrollment:** Unified `nodes` (`pkn_`) and `owner_tokens` (`pko_`) power all node, ingest, relay, and desktop connections. Enroll machines with `pika-node join <url>` (using a Join Ticket from **Settings → Nodes**) or `pika node create <name>`.
- **Telemetry & bounded memory:** Zero-timer `telemetry_hourly` and `telemetry_anomalies` tables, `GET /api/v1/telemetry?days=7|30|90`, `PUT /api/node/ingest/stage-line` (`<= 32 MiB`) alongside `8 MiB` `/api/node/ingest/batch`, `POST /api/v1/rtc/ice-servers`, and optional `workers/pika-tail` (`POST /__internal/tail-ingest`).

### Upgrading from 0.18

- **Memory budgets, archival tier, and full-text search:** the `user` scope and each `project` scope now enforce their own independent 8 KiB / 200-line pinned index limits, so one full project no longer blocks saving user-wide notes. Notes gain a `tier` (`pinned` or `archival`, up to 500 archival notes per scope); archival notes stay out of `<memory>` and its budget while remaining searchable through `GET /api/agent/v1/memory/search` (FTS5 with `pika_cjk` and substring fallback). `GET /api/agent/v1/memory?view=index` fetches only the pinned index and archival counts at session start, and the Memory page shows per-scope budget bars and tier filters. Update the Pi extension alongside the server for tier support and full-text `memory_read({ query })`.
- The database schema includes secondary indexes, `tier` columns, and `memory_notes_fts` without requiring a full reindex. Older binaries cannot open the upgraded database; keep a [backup](#backup) if you may need to roll back.
- Redaction rules add `pkn_` node credentials. Search scrubs the titles and snippets of every answer with the current rules; text indexed earlier is not rewritten, so a query can still match a credential in it until you run `pika reindex`.
- Search adds relevance sorting and cursor pagination in the web UI, and Workspace adds setup-terminal panes, restart for exited terminals, and Unicode grapheme width alignment with `pika-node`.

### Upgrading from 0.17

- **Workspace** (originally introduced as Deck) adds remote terminals and files through `pika-node`, a checkout/worktree UI, and per-project names and collapsed states shared across browsers. Nodes remain off by default; set `PIKA_NODES=on` to enable them (see [Nodes](#nodes)).
- The Workspace projects table is `workspace_projects` (renamed from `deck_projects` in `v0.3.0`). Older binaries cannot open a newer database; keep a [backup](#backup) if you may need to roll back.
- Relay no longer limits message chains by hop count. Remove `--relay-max-hops` from launch commands; `PIKA_RELAY_MAX_HOPS` no longer has an effect. The existing rate limits remain: 60 messages per sending session and 300 per device per minute.

### Upgrading from 0.8.1

- pika prices Magpie calls that used tokens but recorded no cost, because the Magpie provider had no price for the model, from the models.dev catalog (see [Usage statistics](#usage-statistics-and-performance)). The database upgrades to schema version 12 when the server opens it, without a reindex; older binaries cannot open it, so keep a [backup](#backup). The server now fetches `https://models.dev/api.json` once a day; set `PIKA_PRICES=off` to keep recorded costs only, or point it at a mirror or file.

### Upgrading from 0.8.0

- Output rates are measured over whole model calls, from the request to the last token, and read much lower than before: 0.8.0 measured only the time after the first token, which made responses delivered in one burst, and hidden reasoning, read as thousands of tokens per second. Existing data shows the corrected rates at once; the database is unchanged and needs no rebuild. Update the Pi extensions too for the same fix in the statusline footer.

### Upgrading from 0.7

- Usage statistics upgrade the database to schema version 11 and automatically rebuild derived data from stored trajectories before the server starts listening. This backfills historical usage, including compactions and summaries. Large archives may take time to reindex; an interrupted rebuild retries on the next start. Source lines and publication settings are preserved. Older binaries cannot open the upgraded database, so keep a [backup](#backup) if rollback may be needed. The new statistics are public: the Statistics tab, `GET /api/public/v1/statistics`, and `GET /api/public/v1/usage` show anonymous aggregates of all activity, including unpublished and hidden trajectories without their project names, to anyone who can reach pika, and other sites may read them; see [Usage API for other sites](#usage-api-for-other-sites).
- Sessions and projects can be deleted and sessions hidden from the public view (see [Deleting and hiding](#deleting-and-hiding)). The database upgrades to schema version 10 when the server opens it, without a reindex: it adds the tables of deleted streams and hidden sessions and three indexes, which take a moment to build on a large database. Older binaries cannot open it, so keep a [backup](#backup). No extension update is needed: current extensions treat a deleted session's acknowledgement like any other.
- pika names models by their bare name everywhere: the part of Pi's model id after the last `/`, without an `@` suffix, so `codex/gpt-6.1-sol`, `auto/gpt-6.1-sol`, and `gpt-6.1-sol@1m` are all `gpt-6.1-sol`, and the Model filter has one option per model. Older `?model=` links that name a route still work. The provider is no longer shown in the UI or returned by the read API; the stored lines, raw entries, exports, and captured request payloads keep the ids and provider as Pi wrote them. The first start rewrites the model names of existing sessions once, in one transaction, without a reindex.
- From 0.7.0, also: update the Pi extensions alongside the server to receive models.dev pricing estimates. The Magpie provider matches model names and caches public prices for 24 hours; pika stores the per-call costs uploaded by Pi. Upgrading the server alone does not change client pricing or recalculate historical costs. The database first upgrades to schema version 9, which a 0.7.0 binary cannot open.

### Upgrading from 0.6

- Search finds words inside Chinese, Japanese, and Korean text, which is written without spaces and so was found only where punctuation happened to set a word apart. The web UI's search groups results by session, with each session's match count, and matches the word being typed as a prefix.
- The database migrates to schema version 7 when the server opens it, which rebuilds the full-text index (without a full reindex), so the server starts listening only after the rebuild: on the 20%-scale benchmark dataset (half a million entries) it took 84 seconds, and a year of data from five machines takes several minutes. The database grows by about an eighth, and its WAL grows by about a third of the database's size until the next checkpoint, so leave free disk space of about half the database's size. The migration is one-way: a 0.6 binary refuses the migrated database (`database schema version 7 is newer than this pika (6)`), so to go back to 0.6, restore a [backup](#backup) taken before upgrading.
- The index uses pika's own tokenizer, so other SQLite tools, such as the `sqlite3` shell, can read every table except `search_fts`, which they reject with `no such tokenizer: pika_cjk`. Backups with `.backup` are unaffected.
- Public pages and public search now scrub credentials (see [Redaction](#redaction)). Redaction itself adds no schema migration.
- After the schema upgrade finishes, the server starts listening while it rewrites existing search text in the background, a few hundred documents per transaction; a restart resumes where it stopped. Health and owner reads remain available during this rewrite. Until it is done, public search returns no results, and the owner's search may still find text not yet rewritten. The log says when the rewrite starts and finishes.
- Afterwards the owner's search can no longer find a credential by its value.
- If you downgrade to an older binary that can open the database and later upgrade again, run `pika reindex` to scrub any text it indexed in between.

### Upgrading from 0.5

- The web UI is redesigned: the navigation moves from the sidebar to a band across the top, and the session page's timeline labels its rows, shows where each turn starts and ends, and zooms (⌘/Ctrl + scroll). Routes, links, and the API are unchanged.
- The database migrates to schema version 6 when the server opens it, without a reindex, to keep each captured request's timing. The migration is one-way: a 0.5 binary refuses the migrated database (`database schema version 6 is newer than this pika (5)`), so to go back to 0.5, restore a [backup](#backup) taken before upgrading.
- Time to first token needs the new pika extension, which records when each request was sent, when the response headers arrived, and when the first token streamed. Sessions uploaded earlier, or by older extensions, show no timing; everything else works as before.

### Upgrading from 0.3

- Existing devices keep their names as their ids, so their history, filters, and relay ownership are unchanged. Names are now separate, editable labels: rename a device on the Devices page or with `pika token rename`. Devices known only from their uploads (their token is gone) get a row too, so a pairing can continue them.
- The database migrates when the server opens it, without a reindex. The migration is one-way: a 0.3 binary refuses the migrated database (`database schema version 5 is newer than this pika (4)`), so to go back to 0.3, restore a [backup](#backup) taken before upgrading.
- Older pika extensions still pair and upload as before. Their pairing requests carry neither a device key nor the current token, so pika does not recognize them: to keep a re-paired machine's history together, choose its device under "Continue an existing device instead" on the approval card. Names with spaces or other characters outside `[A-Za-z0-9._-]` need the new extension, since older ones check names themselves.
- Pairing approval no longer has a **replace** option: continuing an existing device takes its place, and its old token stops working when the device collects the new one.

### Upgrading from 0.2

- [Relay](#relay) is new and on by default: every device token can now also message every online Pi session. Set `PIKA_RELAY=off` to keep 0.2's behavior.
- Behind nginx, add the `api/relay/` location from the [`deploy/`](../../deploy/) examples, which passes WebSocket upgrades. If the proxy authenticates, also leave `/api/relay/` open.

### Upgrading from 0.1

- A password is now required unless `PIKA_AUTH` says otherwise. A 0.1 server that ran without `PIKA_PASSWORD` stops at startup with exit status 2: run `pika password set`, set `PIKA_PASSWORD_FILE` or `PIKA_PASSWORD`, or set `PIKA_AUTH=proxy` if the reverse proxy authenticates (`PIKA_AUTH=none` keeps the server open).
- Logins moved to server-side sessions, and the old `pika_auth` cookie is no longer accepted: everyone logs in again once.
- Existing device tokens keep working; `pika token list` shows them as made by `cli`. The database migrates when the server opens it, without a reindex.
- Behind a reverse proxy, set `PIKA_TRUST_PROXY=1` and forward `X-Forwarded-For` and `X-Forwarded-Proto` (see [Reverse proxy](#reverse-proxy)); if the proxy authenticates, also leave `/api/pair/` open.

## Data

```text
<data-dir>/
├── users/
│   └── default.sqlite   Per-user SQLite in WAL mode (with -wal and -shm while open)
├── objects/             Content-addressed compressed segments, blobs, and search index files
└── vault.key            Master key for stored secrets, mode 0600 (absent when PIKA_VAULT_KEY is set)
```

`users/<uid>.sqlite` holds the per-user catalog, active tail chunks, derived projections, auth state, node credentials (`nodes`), owner tokens (`owner_tokens`), join tickets (`join_tickets`), telemetry rollups/anomalies, relay state, and memory notes. `objects/` holds compressed immutable segments, request blocks, oversized lines, and search index splits. Objects are immutable; deleting sessions or projects tombstones and garbage-collects unreferenced objects.

`vault.key` decrypts the provider and webhook secrets stored in the databases. `pika serve` creates it when it does not exist and never changes it afterwards. If the file is empty or unreadable, or a new one cannot be saved, the server refuses to start and names the file. If it is missing, the server starts with a new key, and the secrets stored under the old one cannot be decrypted: put the old file back, or enter those secrets again. With `PIKA_VAULT_KEY` set, the server uses that value and ignores the file.

### Backup

For an online backup, pause session and project deletions until all commands finish. Back up each user SQLite database first, then copy `objects/` and `vault.key`:

```bash
sqlite3 /srv/pika/users/default.sqlite ".backup '/backups/pika/users/default.sqlite'"
rsync -a /srv/pika/objects/ /backups/pika/objects/
install -m 600 /srv/pika/vault.key /backups/pika/vault.key
```

Copy in that order: while deletions are paused, an object copy taken after the database snapshot includes every object that snapshot references. A concurrent deletion could remove one before it is copied. For a backup without that coordination, stop the server and avoid CLI deletions until the copy finishes. Do not copy `users/<uid>.sqlite` with `cp` while the server runs; use `.backup` or stop the server first. The Docker image has no `sqlite3`, so with Docker either bind-mount the data directory and run the commands on the host, or stop the container and copy the volume.

The backup must include `vault.key`, or the value of `PIKA_VAULT_KEY` if you set it: without the key, the stored provider and webhook secrets are lost. Keep it as confidential as the database, because it decrypts those secrets.

### Restore

1. Stop the server.
2. Put the backed-up `users/`, `objects/`, and `vault.key` into the data directory, and delete any `-wal` and `-shm` files left by the old database. Keep `vault.key` at mode 0600 and readable by the server's user.
3. Start the server, with the same `PIKA_VAULT_KEY` as before if you set one. Without the old key, it cannot decrypt the restored provider and webhook secrets.

Devices that uploaded after the backup get a gap answer and resend from the server's length, as long as the session or journal file still exists on the device and pika still tracks it (an open stream, or one that is resumed later). Model requests already removed from a device's spool are not resent.

### Reindex

```bash
pika reindex
```

`pika reindex` rebuilds every derived table from the verbatim lines in one transaction; the read API returns the same output before and after. It indexes search text scrubbed under the current rules, so it also rescrubs documents an older pika indexed. The server also reindexes on its own when it starts after a schema upgrade. Uploads wait while `reindex` holds the write lock and fail after 10 s, and devices retry them, so on a large database stop the server first or expect a short pause in ingest.

## Docker

### Prebuilt image

The [`Release`](../../.github/workflows/release.yml) workflow publishes a multi-arch image (`linux/amd64` and `linux/arm64`, each built natively and smoke-tested) to `ghcr.io/minhuw/pika-server`:

| Tag | Source |
| --- | --- |
| `latest`, `0.1.0`, `0.1` | an official `v0.1.0` release (`mode: release` on `main`) |
| `sha-<commit>` | that release commit |

Prefer a pinned version tag in production.

To release, bump the lockstep version across the repo, push to `main` and wait for `CI` to pass, then dispatch `.github/workflows/release.yml` (`mode: dry-run` to verify without publishing, or `mode: release` to publish and tag `vX.Y.Z`).

Published from this public repository, the package is public, so servers pull it without logging in. A fork or a private copy of the repository may publish it as private; then make it public under the package's **Package settings → Change visibility**, or log in on the server with `docker login ghcr.io` and a token that has `read:packages`.

### Running it

Set the password once in the volume, then start the server behind your proxy:

```bash
docker run --rm -it -v pika-data:/data ghcr.io/minhuw/pika-server:latest password set

docker run -d --name pika --restart unless-stopped \
  -p 127.0.0.1:7171:7171 \
  -v pika-data:/data \
  -e PIKA_BASE_PATH=/pika \
  -e PIKA_TRUST_PROXY=1 \
  ghcr.io/minhuw/pika-server:latest

docker exec pika pika node list
```

Instead of `password set`, mount the password as a file, such as a Docker or Compose secret, and point `PIKA_PASSWORD_FILE` at it (`-v /srv/secrets/pika-password:/run/secrets/pika_password:ro -e PIKA_PASSWORD_FILE=/run/secrets/pika_password`; the file must be readable by uid 10001). [`deploy/compose.yaml`](../../deploy/compose.yaml) does this with a Compose secret. With `-e PIKA_AUTH=proxy` the proxy authenticates instead. Without a password or `PIKA_AUTH`, the container exits at once and `docker logs pika` says why.

To upgrade, `docker pull` the tag and recreate the container with the same volume; the server migrates the database when it opens it. Coming from 0.1, read [Upgrading from 0.1](#upgrading-from-01) first.

The bottom right corner of the UI shows the version and commit the server runs, such as `pika 0.4.0 (a1b2c3d)`; `docker exec pika pika --version` and `curl …/api/health` say the same. `edge` keeps the version of the last release, so compare the commit with the latest one on `main` to tell whether it is up to date.

### Building it yourself

The [`Dockerfile`](../../Dockerfile) builds the web UI and documentation on `node:22-bookworm-slim` with `pnpm`, builds the binary on `rust:1-bookworm` with `cargo build --release --locked --bin pika` (embedding `apps/web/dist`), and runs it on `debian:bookworm-slim` as the non-root user `pika` (uid 10001). Use the **repository root** as the build context so the web build can read the documentation sources:

```bash
docker build -t pika .
```

[`Dockerfile.dockerignore`](../../Dockerfile.dockerignore) excludes dependency directories, build output, local data, credentials, and non-server workspace packages (filtering `packages/agent-modules/` down to `package.json` and `*/README.md`) from this context. Workspace `pnpm` dependencies are installed before source and Markdown are copied, so content changes reuse the dependency layer. To record a revision in `/api/health` and `--version`, pass `--build-arg PIKA_REVISION="$(git rev-parse HEAD)"` to the build command.

Then use `pika` in place of `ghcr.io/minhuw/pika-server:latest` in the commands here.

### Configuration

The image sets `PIKA_BIND=0.0.0.0:7171`, `PIKA_DATA_DIR=/data`, and `PIKA_BASE_PATH=/`, declares `/data` as a volume, and exposes 7171. Its entrypoint is `pika` and its default command is `serve`, so `docker run … ghcr.io/minhuw/pika-server:latest node list` runs any other command against the same volume. Pass `PIKA_AUTH`, `PIKA_PASSWORD_FILE`, `PIKA_TRUST_PROXY`, `PIKA_COOKIE_SECURE`, `PIKA_MAX_BODY`, `PIKA_RELAY`, `PIKA_NODES`, `PIKA_PUBLIC_URL`, `PIKA_PRICES`, `PIKA_VISITOR_ANALYTICS`, `PIKA_TURN_KEY_ID`, `PIKA_TURN_API_TOKEN`, `PIKA_TURN_URLS`, `PIKA_TURN_SECRET`, `PIKA_TAIL_INGEST_SECRET`, `PIKA_TELEMETRY_NET_USD`, or `PIKA_BASE_PATH` with `-e`. The image keeps the default `PIKA_TRUST_PROXY` (off); turn it on when the published port is reachable only by your proxy, as with `-p 127.0.0.1:7171:7171`.

The `HEALTHCHECK` requests `http://127.0.0.1:<port from PIKA_BIND><PIKA_BASE_PATH>/api/health` with `curl` every 30 s, normalizing the base path as the server does (`pika`, `pika/`, and `/pika/` all mean `/pika`). It reads only the environment, so set the base path and bind address with `-e PIKA_BASE_PATH` and `-e PIKA_BIND`, not as `serve --base-path` or `--bind` arguments: with a flag the server moves but the health check does not, and the container stays unhealthy. `docker ps` shows the result, and you can check it by hand:

```bash
curl -fsS http://127.0.0.1:7171/pika/api/health
```

To keep the data in a host directory instead of a named volume, make it writable by uid 10001:

```bash
sudo install -d -o 10001 -g 10001 /srv/pika
docker run --rm -it -v /srv/pika:/data ghcr.io/minhuw/pika-server:latest password set
docker run -d --name pika -p 127.0.0.1:7171:7171 -v /srv/pika:/data -e PIKA_BASE_PATH=/pika -e PIKA_TRUST_PROXY=1 \
  ghcr.io/minhuw/pika-server:latest
```

[`deploy/compose.yaml`](../../deploy/compose.yaml) is the same setup for Docker Compose.

## Reverse proxy

pika speaks plain HTTP and expects a reverse proxy in front of it for TLS. The examples in [`deploy/`](../../deploy/) are complete configurations; replace the host names and certificate paths.

| File | Serves pika at | Run the server with |
| --- | --- | --- |
| [`deploy/Caddyfile.subdomain`](../../deploy/Caddyfile.subdomain) | `https://pika.example.com/` | default base path `/` |
| [`deploy/Caddyfile.path`](../../deploy/Caddyfile.path) | `https://homelab.example/pika/` | `--base-path /pika` |
| [`deploy/nginx-subdomain.conf`](../../deploy/nginx-subdomain.conf) | `https://pika.example.com/` | default base path `/` |
| [`deploy/nginx-path.conf`](../../deploy/nginx-path.conf) | `https://homelab.example/pika/` | `--base-path /pika` |

Every example:

- forwards the path unchanged. pika strips its base path itself, so do not use Caddy's `handle_path` or an nginx `proxy_pass` with a URI part;
- allows request bodies of at least the server's `--max-body` (32 MiB by default) with `request_body max_size` or `client_max_body_size`; raise both together;
- allows slow uploads: devices send gzip batches of up to 8 MiB uncompressed and give up on a batch after 30 s, then retry;
- forwards `X-Forwarded-For` and `X-Forwarded-Proto`, so that with `PIKA_TRUST_PROXY=1` pika sees each client's address (for the login and pairing limits and the session list) and marks cookies `Secure` over HTTPS. Caddy sends both headers by default; nginx needs the two `proxy_set_header` lines;
- passes WebSocket upgrades on `api/node/` (for unified node link & [Relay](#relay)) and, with [Nodes](#nodes) on, on `api/v1/node/` in the same way. Caddy does this as is. nginx needs a `location` for it with `proxy_http_version 1.1` and the `Upgrade` and `Connection` headers; because a `location` with its own `proxy_set_header` inherits none from the enclosing block, that location repeats `Host`, `X-Forwarded-For`, and `X-Forwarded-Proto`. The default 120 s read timeout is enough, since the client sends a heartbeat every 20 s;
- with a path prefix, redirects `/pika` to `/pika/`, because the UI loads its assets by relative URL.

Run pika behind a proxy with `PIKA_TRUST_PROXY=1`, and keep its port reachable only by the proxy (the examples bind it to `127.0.0.1`): when trusted, `X-Forwarded-For` decides the client address, and a client that reaches pika directly could set it.

A path-prefix site in nginx, for example:

```nginx
location = /pika { return 301 /pika/; }
location /pika/ {
    client_max_body_size 32m;
    client_body_timeout 120s;
    proxy_pass http://127.0.0.1:7171;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_send_timeout 120s;
    proxy_read_timeout 120s;
}
location /pika/api/node/ {
    proxy_pass http://127.0.0.1:7171;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

and in Caddy:

```caddy
homelab.example {
	redir /pika /pika/
	handle /pika/* {
		request_body {
			max_size 32MiB
		}
		reverse_proxy 127.0.0.1:7171
	}
}
```

The proxy can handle viewer authentication with basic auth, forward auth through Authelia or Authentik, or restricted access through a VPN. Start pika with `PIKA_AUTH=proxy` and exempt these paths from the proxy's login, including your base path (for example `/pika/api/node/`):

- `api/node/*`: nodes authenticate with their unified `Authorization: Bearer pkn_…` credentials (and `POST api/node/join` redeems a short-lived `pkt_` ticket with a P-256 signature without a browser cookie; `POST api/v1/nodes/join-tickets` remains behind owner cookie authentication!).
- `auth/clients/token`: Desktop exchanges a single-use PKCE authorization code + verifier without a browser cookie (`auth/client/authorize` remains behind proxy login).
- `api/health`: monitoring needs no login.
- `public`, `public/*`, `api/public/*`, `docs`, `docs/*`, and `assets/*`: the public gallery, anonymous usage API, bot webhooks (HMAC-signed), documentation, and their assets.

**Keep everything else, including the owner UI and `api/v1/`, behind the proxy's login.** With `PIKA_AUTH=proxy`, pika does not authenticate viewers itself. The examples include commented-out basic-auth settings with these exclusions. Set each device's `url` to the `https://` address: pika does not follow redirects, so uploads fail if the proxy redirects its configured `http://` URL.

## Development

```bash
PIKA_PRICES=off cargo test --locked --workspace  # no web build needed; the UI routes serve the placeholder
```

Both the root workspace and `workers/pika-edge` share the repository `target/` directory via `.cargo/config.toml` (override with `CARGO_TARGET_DIR` if needed).

The web UI is React 19, Vite 8, TypeScript, and Tailwind v4 in [`apps/web/`](../../apps/web/). Keep the full repository checkout: its Vite build reads the whitelisted Markdown sources outside `apps/web/` as well. Run the API and web dev server in separate terminals from the repository root:

```bash
PIKA_AUTH=none cargo run --locked --bin pika -- serve  # API on 127.0.0.1:7171, base path /, no login
```

```bash
pnpm install --frozen-lockfile
pnpm run dev:web                                       # Vite dev server; proxies /api to 127.0.0.1:7171
```

From the repository root, run the web checks and production build:

```bash
pnpm run test:web                     # Vitest + jsdom
pnpm run build:web                    # type-check, then write apps/web/dist including docs
```

The dev server proxies `/api` to the server at `127.0.0.1:7171`, so run that server with the default base path `/`.

End-to-end and performance checks run from the repository root:

```bash
bash scripts/e2e.sh     # real server, pi with the extension, and the UI in local Chrome
bash scripts/perf.sh    # one year of generated data from five machines; latency targets (PIKA_AUTH=none)
```

Neither calls a live provider or downloads a browser; the UI checks use a locally installed Chrome.

`e2e.sh` installs workspace dependencies via `pnpm`, builds the web UI, release binary, `pika-node`, and `apps/desktop`, checks that the binary refuses to start without a password (status 2), serves it under `/pika` with a password, and runs [`e2e/driver.ts`](../../e2e/driver.ts) and the `apps/desktop` Playwright E2E suite against a mock OpenAI-compatible provider. It verifies node enrollment (`POST /api/v1/nodes/join-tickets` + `POST /api/node/join`), trajectory ingest (including `PUT /api/node/ingest/stage-line` and byte-identical export), captured request blocks, child-session links, unified `/api/node/ws` Relay, `GET /api/v1/telemetry`, `POST /api/v1/rtc/ice-servers`, node revocation (`4401` on `/api/node/ws`), session sign-out, login rate-limiting (`429`), and Workspace/UI checks in light and dark themes. `PIKA_CHROME` selects the browser binary, `PIKA_E2E_SKIP_BUILD=1` reuses earlier installs and builds, and `PIKA_E2E_KEEP=1` keeps the temporary workspace and server data.

The ingest protocol, request blocks, link entries, child-session hook, read API, and configuration are specified in [`docs/specs/SPEC.md`](../../docs/specs/SPEC.md).
