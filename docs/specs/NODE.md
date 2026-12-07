# pika nodes v1 / v2 transport (shared contract)

pika nodes let the owner run headless `AgentSession` SDK workers (`agent-host`), inspect `BrowserTab` / `DesktopTab` streams, manage provider auth (`models.*`), edit files, manage git checkouts, and use auxiliary PTY `ShellTab` terminals (`term.*`) on their physical machines from the pika web/desktop Workspace. Each machine runs an OS-supervised `pika-node` daemon. The daemon owns the `agent-host` pool, PTYs, file access, checkouts, and optional on-demand `pika-rtc-helper` WebRTC sidecar. The pika server only routes traffic: it keeps no terminal or inner agent RPC state, and it cannot read or inject end-to-end channel traffic.

- **Protocol:** `packages/protocol/` (`@pika/protocol`, zero runtime dependencies): `src/protocol.ts` is the canonical copy of every frame in this document and `src/crypto.ts` implements the end-to-end layer with WebCrypto only.
- **Daemon:** `packages/pika-node/` (TypeScript run by Node ≥ 22.19 directly, no build step), supervised as a user-level OS service; its state lives in `$PIKA_NODE_HOME` (default `~/.pika-node/`, see §8). Re-exports `@pika/protocol` from `src/{protocol,crypto}.ts`.
- **WebRTC sidecar (on demand):** `crates/pika-rtc-helper/` (pure-Rust `str0m` binary, `0 MB` idle), spawned only while WebRTC sessions (`pika-term/1` or opt-in `DesktopTab`) are open.
- **Server:** `crates/pika-backend/src/{ws_hub,nodes_v2}.rs` (shared by `workers/pika-edge` and `crates/pika-server`). Authenticates nodes (`pkn_`) and owner clients (`cookie` / `pko_`), tracks presence, and forwards opaque channel frames.
- **Web & Desktop:** `apps/web/` (Workspace with `AgentRail`, `AgentThreadView`, `ShellTab`, `BrowserTab`, `DesktopTab`, Monaco) and `apps/desktop/` (hardened Electron shell with local `clients.json` `admin` bootstrap). Both import `@pika/protocol` directly.
- **Bridge:** a pi extension that runs inside auxiliary PTY panes the daemon spawns. It reports pane status and asks the UI to open files or diffs over a local unix socket.

Layers, outside in:

1. **Node ↔ server**, a WebSocket per node (`Bearer pkn_`), supporting `?v=2` client-initiated ping (`TransportVersion = 2`).
2. **Client ↔ server**, a WebSocket per client tab/window (owner `cookie` or `Bearer pko_`), supporting `?v=2` client-initiated ping.
3. **Channels:** the server pairs one client with one node in a *channel* and forwards its frames verbatim. Each channel carries one **end-to-end session** (`PROTOCOL_VERSION = 1`): a signed ECDH handshake, then AES-256-GCM records (Plane 1).
4. **Inner messages:** `agent.*`, `models.*`, `browser.*`, `rtc.*`, `clients.*`, `node.*`, `term.*`, `files`, `checkouts`, and pane status, as JSON inside the records.
5. **Parallel WebRTC plane (Plane 2, on demand, RFC-005):** `RTCPeerConnection` (DTLS-SRTP + SCTP DataChannels `pika-term/1`, `pika-browser/1`, `desktop-input/1`, H.264 `MediaStreamTrack`), strictly bound to Plane 1 authorization (`0 s` revocation fence) and single-fingerprint DTLS pinning.
6. **Bridge socket:** NDJSON between the bridge and its daemon on the same machine.
7. **ssh fallback:** `ssh <node> pika-node attach` speaks the inner messages over stdio without the server.

## Security model (option B)

- **Client identity:** a P-256 ECDSA key pair per browser profile. WebCrypto generates it with `extractable: false`, and the UI stores the `CryptoKey` objects in IndexedDB. Its **fingerprint** is the lowercase hex SHA-256 of the public key's SPKI DER (64 characters).
- **Node identity:** a P-256 ECDSA key pair per node in `~/.pika-node/identity.json` (mode 0600; the private key is a JWK). Its fingerprint is computed the same way.
- **Allowlist:** a node accepts a channel only from a client key listed in `~/.pika-node/clients.json` (see "Enrolment"). The daemon rechecks the file's mtime, size, and inode every second and reloads it when they change. Removing a key closes that key's open channels within 1 s with `client_removed`. A file that does not parse denies every client until it is fixed.
- **Pinning:** the browser pins each node's public key by node id. It pins only after the user has confirmed the node fingerprint (see "Enrolment"). A later handshake signed by any other key fails with `node_key_changed`, and the client sends nothing on that channel. **A client never sends an inner message to a node it has not pinned.**
- **What the server sees:** node ids, channel ids, presence, frame sizes and timing, the handshake's public keys and signatures, and the record ciphertext. It never sees terminal input or output, file contents, paths, or pane status.
- **What a compromised server can do:** drop, delay, or reorder traffic, which closes the channel; list nodes and when they are online; and refuse service.
- **Limit of option B, stated plainly:** the UI's JavaScript comes from the pika server. An actively compromised server can serve modified JavaScript. While the owner has that page open, the modified code can use the stored non-extractable private key without exporting it, open channels, and type into every node that allowlists that browser. Option B protects against a leaked database or backup, a passive observer, and a server that is broken into but does not change the UI. It does not protect against an attacker who controls the server while the owner uses it. Option A (a client the server does not serve) closes that gap and needs no change to the protocol. Until then, keep nodes whose compromise would matter (shared servers) off the allowlist of any browser, and reach them only with `ssh <node> pika-node attach`.

### Server hardening & unified `pkn_` credentials (v2)

- **Unified `pkn_` node credentials:** A node credential is `pkn_` followed by 43 base64url characters (32 random bytes). The server stores only its SHA-256 in `nodes(id, name, token_hash, read_access, public_key, legacy_device_ids_json, created_at, last_seen_at, last_host)` (`read_access` defaults to `0` until granted by the owner). In v2, `pkn_` is the sole per-machine credential: it authenticates `/api/node/v1/connect`, `/api/ingest/v1/*`, `/api/agent/v1/*` (only when `read_access == 1`, else `403`), and `/api/relay/v2/connect`. It is **never** accepted on owner `/api/v1/*` routes (including `/api/v1/rtc/ice-servers`, `/api/v1/telemetry`, and `/api/v1/nodes/*`).
- **Getting a credential & zero-trust `admin` binding:**
  - **Join Ticket (`pika-node join <PIKA_URL>`):** An interactive browser owner session mints a short-lived `pkt_<43_chars>` ticket via `POST /api/v1/nodes/join-tickets` (cookie-only; `Bearer pko_` returns `403` unconditionally; `10 min` TTL, max `16` active). An `admin` client appends `.<sha256_hex(adminSpki)>` locally. `pika-node join <PIKA_URL>` reads the full ticket from prompt/stdin (never `argv`), signs `SHA-256("pika-node/1 join" || pktSecret || nodeSpki)` with `identity.json`, redeems it via `POST /api/v1/nodes/join` (`60 s` idempotent retry for identical `(pktSecret, nodeSpki)`), and writes `adminClient` to `clients.json` (`role: "admin"`) **if and only if `sha256_hex(adminClient.spki) === expectedAdminHash`**.
  - **Desktop local bootstrap:** During `apps/desktop`'s browser-approved PKCE flow, a single-use `localJoinTicket` enrolls the local node while Electron writes its own P-256 `admin` key directly into local `$PIKA_NODE_HOME/clients.json` (`0600`) without trusting hub-supplied `adminClient` payloads.
  - **CLI fallback:** `pika node create <name>` prints `pkn_…` once on stdout; on the node, `pika-node server <url>` reads it from stdin into `config.json`. `pika node list`, `revoke`, `rename`, `read-access`, and `adopt-device` manage nodes from the CLI. Revoking (`DELETE /api/v1/nodes/:id` or `pika node revoke`) deletes the node row and closes both `NodeSocket` and `/api/relay/v2/connect` with `4401` within `2 s`.
- **Client socket:** Needs a valid owner session cookie (or `Bearer pko_` from `apps/desktop`) checked before the upgrade, and an `Origin` header equal to the accepted origin (when cookie-authenticated), else `403 { error: "forbidden_origin" }`. Two origins are accepted: `PIKA_PUBLIC_URL`'s, and the server's own as the request reached it. In `PIKA_AUTH=none` the route answers `404 nodes_disabled` unless `PIKA_NODES_INSECURE=1` is set.
- **Feature switch:** `PIKA_NODES` = `off` (default) | `on`. When off, every node route answers `404 { error: "nodes_disabled" }` before authentication, and health does not list `"nodes"`.
- **Content Security Policy:** With nodes on, every UI response carries a strict `Content-Security-Policy` blocking arbitrary inline scripts while permitting bundled assets and WebRTC media (`apps/desktop` uses `app://pika` + hardened `@electron/fuses`). Monaco and xterm are bundled, never loaded from a CDN.
- **Limits:** 64 open channels per node, 16 per browser socket, 30 channel opens per minute per browser socket, 32 online nodes per server, and (in password mode) 4 browser sockets per owner session, the 5th closed with `4429`. Every refused channel open answers `refused` with `too_many_channels`, whichever limit it hit.

## Constants

| Name | Value |
| --- | --- |
| Server heartbeat (`ping`) interval, both sockets | 20 s |
| Socket considered dead after no frame for | 45 s (both sides) |
| Node `hello` must arrive within | 10 s of the upgrade |
| Handshake must finish within | 10 s of `open` (node side) |
| Max WebSocket text frame (routing JSON, incl. ciphertext) | 2 MiB |
| Max record plaintext (one inner message, UTF-8 JSON) | 1 MiB |
| Server outgoing buffer per socket | 16 MiB, else closed with 1008 |
| Records per direction per channel | 2³² (then `rekey_required`: reopen the channel) |
| Terminal output chunk | ≤ 64 KiB, flushed at least every 16 ms |
| Terminal input frame | ≤ 64 KiB |
| Snapshot (serialized screen + scrollback) | ≤ 512 KiB; headless scrollback 1000 rows, oldest rows dropped to fit (full history is the raw log) |
| Per-client output backlog per terminal | 1 MiB, then resync with a fresh snapshot |
| `fs.read` | ≤ 512 KiB of file content |
| `fs.readDir` | ≤ 5,000 entries |
| `fs.list` | ≤ 50,000 paths (20,000 without `limit`), ≤ 768 KiB of them |
| `git.status` | ≤ 5,000 entries, ≤ 768 KiB of them |
| Checkouts per node / worktrees per checkout | 512 / 256 listed, the snapshot within one record |
| Upload | ≤ 256 MiB total; chunks ≤ 512 KiB |
| Watches per channel | 64 |
| Pending enrolments per node | 16, each expiring after 10 min |
| Bridge socket line | ≤ 1 MiB |
| Resident `agent-host` workers (`maxHostWorkers`) | 32 (FIFO `busy_queued` above 32 or under RAM pressure) |
| Catalog agents per node (`maxCatalogAgents`) | 512 |
| Idle `agent-host` hibernation timeout (`IDLE_HIBERNATE_MS`) | 15 min (`AgentSessionRuntime.dispose()` → 0 idle workers) |
| Agent delta coalescing interval | 33 ms (flushed synchronously before lifecycle barriers) |
| Oversized `SessionEntry` stub threshold / `agent.entry_read` chunk | > 256 KiB stubbed / ≤ 512 KiB per read chunk |
| `BrowserTab` CDP screencast frame cap (`maxBrowserFrameBytes`) | ≤ 256 KiB (≤ 12 fps Plane 1, 2-frame credit, 1,500 ms ack timeout) |
| `node.diagnostics` log tail cap (`maxDiagnosticsLogBytes`) | ≤ 64 KiB / ≤ 100 lines (`admin`-only, secret-redacted) |

## Conventions (every layer)

- **Frames:** JSON text frames, one object each, with a string `type` (`t` inside `body`). Fields this document does not list are ignored. A peer ignores frame types it does not know, except an inner *request* that carries an `id`: the node answers it with `unsupported`, so the client does not wait.
- **Ids:** request ids (`id`) are 1–64 characters of `[A-Za-z0-9._:-]` chosen by the sender, unique among its open requests. Node, channel, terminal, watch, and upload ids are 1–64 characters of `[A-Za-z0-9_-]`.
- **Times:** Unix milliseconds as integers.
- **Bytes:** base64url without padding (RFC 4648 §5).
- **Paths:** absolute POSIX paths of at most 4,096 bytes without NUL. The daemon resolves `~` nowhere; the client asks `welcome.home` for it.
- **Untrusted text:** every string from the server or a node is rendered as text. Before display, terminal titles, file names, labels, and pane status strings are stripped of ESC sequences and C0/C1 controls, like relay's `sanitize`.

## 1. Node ↔ server

`GET {base}/api/node/v1/connect` (or `?v=2` for outer transport v2) with `Authorization: Bearer <pkn_ credential>`, checked before the upgrade: `401 { error: "unauthorized" }` otherwise. A proxy that authenticates must leave `/api/node/` open, like `/api/relay/`. The nginx location needs the same WebSocket headers as relay's.

**Outer WS `?v=2` client-initiated ping (RFC-006):** Connecting with `?v=2` negotiates outer `transportVersion: 2` (reported in `welcome.transportVersion`; inner E2E `PROTOCOL_VERSION` remains `1`). Under `transportVersion: 2`, the node sends literal `{"type":"ping"}` every `20 s` (`ClientPing`), matched by Cloudflare Durable Object `setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'))` so idle sockets generate **`0` DO wakes**. Server-initiated timestamped `{"type":"ping","at":...}` continues for v1 sockets without `?v=2`.

Node → server:
- `hello`, exactly once, first: `{ type: "hello", host, version, protocolVersions: number[], publicKey }`. `host` is cut to 255 characters; `version` is the daemon's version; `publicKey` is the node's SPKI (base64url). The server stores `publicKey` for display and changes it only on `hello`. It is not trusted: clients verify the node key in the handshake.
- `frame`: `{ type: "frame", channel, body }` for an open channel.
- `close`: `{ type: "close", channel, code, reason? }` ends a channel; `code` is a channel close code (§7).
- `ping`: literal `{"type":"ping"}` every `20 s` when `?v=2` is negotiated (`transportVersion: 2`).
- `pong`: `{ type: "pong" }` in answer to server `ping` (`transportVersion: 1`); any frame counts as liveness.

Server → node:
- `welcome`: `{ type: "welcome", node, nodeName, serverVersion, limits: { heartbeatSeconds, maxFrameBytes, maxChannels }, transportVersion?: 1 | 2 }`. `node` is the node's id (fixed at creation, a UUID); the node uses it in handshakes.
- `open`: `{ type: "open", channel, client: { session, userAgent?, ip? } }`. A client asks for a channel. `session` is the first 12 hex characters of the owner session's id hash. `client` is informational only and comes from the server.
- `frame`, `close`: as above, for the other direction.
- `ping` (`transportVersion: 1`): `{ type: "ping", at }` every heartbeat (`at` in Unix milliseconds).
- `pong` (`transportVersion: 2`): literal `{"type":"pong"}` auto-response to `{"type":"ping"}`.

**Ownership of a node id:** one socket per node. A second `hello` for the same node closes the older socket with 4410; its channels close with `node_offline`.

**Routing:** the server forwards `body` verbatim, without parsing it, after checking that it is a JSON object and that the frame stays within 2 MiB. It forwards frames of one channel in order. When either socket of a channel closes, the server sends the other side `close` with `node_offline` or `client_gone`.

## 2. Client ↔ server

`GET {base}/api/v1/node/connect` (or `?v=2` for outer transport v2) with the owner session cookie (and same-origin `Origin`) or `Bearer pko_` (Electron desktop client). There is no hello: right after the upgrade the server sends `welcome` (including `transportVersion?: 1 | 2`), then `nodes`. When `?v=2` is negotiated, the client sends literal `{"type":"ping"}` every `20 s` and receives literal `{"type":"pong"}` via DO auto-response (`0` idle DO wakes), while inner E2E channels continue using `PROTOCOL_VERSION = 1`.

Server → client:
- `welcome`: `{ type: "welcome", serverVersion, limits: { heartbeatSeconds, maxFrameBytes, maxChannels }, transportVersion?: 1 | 2 }`.
- `nodes`: `{ type: "nodes", items: NodeInfo[] }`, the full list. It is sent on connect and again after every change (latest wins). `NodeInfo = { id, name, host?, online, version?, publicKey?, connectedAt?, lastSeenAt? }`. It covers every node with a credential, sorted by name case-insensitively, then by id.
- `opened`: `{ type: "opened", ref, channel, node }` answers `open`.
- `refused`: `{ type: "refused", ref, code }`, where `code` is `unknown_node`, `node_offline`, or `too_many_channels`.
- `frame`, `close`, `ping` (v1), `pong` (v2): as in §1.

Client → server:
- `open`: `{ type: "open", ref, node }`, where `ref` is the client's correlation id (a request id). The server assigns `channel`, a 128-bit random base64url id, and sends the node `open`.
- `frame`, `close`, `ping` (v2 literal `{"type":"ping"}`), `pong` (v1): as in §1.

The browser socket never carries anything but these frames. In particular it has no route that types into a node, and the node accepts only channel records that decrypt.

## 3. End-to-end channel

Inside a channel, `body` is one of:

| `t` | Direction | Fields |
| --- | --- | --- |
| `hs1` | client → node | `v: 1`, `clientKey` (SPKI), `eph` (raw uncompressed P-256 point, 65 bytes), `label?` (≤ 64 characters, e.g. "Firefox on mbp") |
| `hs2` | node → client | `v: 1`, `nodeKey` (SPKI), `eph`, `sig` (ECDSA P-256/SHA-256, IEEE P1363, 64 bytes) |
| `hs3` | client → node | `sig` |
| `hs_error` | node → client | `code`, `fingerprint?` (the client's, for `client_not_allowed`) |
| `rec` | both | `n` (record number, integer ≥ 0), `ct` (ciphertext and 16-byte tag) |

**Handshake** (all three messages must arrive within 10 s of `open`):

1. The client generates an ephemeral ECDH P-256 key and sends `hs1`.
2. The node checks `v`. If the version is unsupported, it sends `hs_error` `unsupported_version` and closes. Otherwise it generates its own ephemeral key and computes the transcript hash
   `th = SHA-256(lp("pika-node/1 handshake") ‖ lp(channel) ‖ lp(node) ‖ lp(clientKey) ‖ lp(clientEph) ‖ lp(label or "") ‖ lp(nodeKey) ‖ lp(nodeEph))`,
   where `lp(x)` is a 4-byte big-endian length followed by the bytes (strings as UTF-8). It then sends `hs2` with `sig = Sign(nodePriv, "pika-node/1 node-sig" ‖ th)`.
3. The client verifies `sig` against `nodeKey`, then compares `nodeKey`'s fingerprint with its pin for `node`. With no pin, it continues only to enrol (see below). It sends `hs3` with `sig = Sign(clientPriv, "pika-node/1 client-sig" ‖ th)`.
4. The node verifies the signature against `clientKey` and then checks the allowlist. A client that is not allowed gets `hs_error` `client_not_allowed` with its fingerprint, is recorded as a pending enrolment, and the channel closes with `client_not_allowed`. A bad signature closes with `handshake_failed`.
5. Both sides derive `shared = ECDH(eph, peerEph)` (256 bits). From it they derive `kc2n = HKDF-SHA-256(shared, salt = th, info = "pika-node/1 c2n")` and `kn2c` (with info `"pika-node/1 n2c"`), each an AES-256-GCM key. The node's first record is the inner `welcome`, which also confirms the keys.

`channel` and `node` are the server-assigned ids, so a transcript cannot be replayed into another channel or node. Both signatures cover both identities and both ephemeral keys.

**Records:** `rec.ct = AES-256-GCM(key_dir, iv, plaintext, aad)`.
- `iv` is 4 zero bytes followed by `n` as an 8-byte big-endian integer.
- `aad` is UTF-8 `"pika-node/1 rec|" + channel`.
- The plaintext is one inner message as UTF-8 JSON (≤ 1 MiB).
- Each direction counts `n` from 0 in steps of 1.

The receiver requires `n` to equal the next expected number. A smaller `n` is `replay`, a larger one `out_of_order`, and a tag that does not verify is `decrypt_failed`. Each closes the channel. The server forwards a channel's frames in order, so an honest path never produces these. Both sides drop all key material when the channel closes. A channel is never resumed: reconnecting means a new channel and a new handshake.

### Enrolment (adding a client key to a node)

1. The UI opens a channel to a node it has not pinned. If the client is not allowed yet, the node answers `client_not_allowed` and stores `{ fingerprint, publicKey, label, at }` in `~/.pika-node/pending.json` (at most 16 entries, the oldest replaced first; each expires after 10 min).
2. The UI shows both fingerprints and the command to run: `pika-node clients add <first 32 hex characters of the client fingerprint>`.
3. On the node, `pika-node clients add <prefix>` (prefix ≥ 20 hex characters) moves the one pending entry that matches into `clients.json`. It refuses when no entry matches or more than one does. It prints the client label, the full client fingerprint, and the node fingerprint.
4. The user confirms in the UI that the node fingerprint printed by the command matches the one shown. Only then does the UI pin the node key and open a new channel.
5. If the handshake succeeds without a pin (the key was allowed earlier, for example through another browser profile with the same key, or after the browser lost its pins), the UI still requires step 4 before it sends any inner message.

Other commands: `pika-node clients` (or `clients list`) lists allowed and pending keys, `pika-node clients remove <prefix>` revokes a key, and `pika-node identity` (alias `fingerprint`) prints the node fingerprint. See §8 for the rest. Fingerprints are displayed as 8 groups of 4 hex characters (the first 32), and compared in full by code.

`clients.json` is `{ version: 1, clients: [{ fingerprint, publicKey, label, addedAt, role?: "admin" | "member" }] }`, mode `0600`. A pending entry is created only after a valid `hs3` signature, so the server cannot add keys whose private half it does not hold. Even so, a compromised server can plant its own key as a pending entry. It cannot make the user's command match that entry without a 2⁸⁰ prefix collision.

### Privilege matrix (`role: "admin" | "member"`)

Each allowlisted entry in `clients.json` carries `role: "admin" | "member"` (omitted defaults to `"member"`). Under option B, browser clients are always `"member"`; `"admin"` is reserved for locally anchored clients (`apps/desktop` writing `$PIKA_NODE_HOME/clients.json` locally) or remote join clients verified by SHA-256 hash inside `pkt_<secret>.<sha256_hex(adminSpki)>`. The daemon reports the negotiated `role` in `welcome.role` and enforces `role === "admin"` (answering error code `forbidden` to `"member"` clients) on:

| Request / Operation | `"member"` | `"admin"` |
| --- | --- | --- |
| `term.*`, `fs.*`, `git.status`, `checkouts.list`, `checkout.add/hide/unhide/update`, `worktree.*`, `clients.list` | Allowed | Allowed |
| `agent.list/spawn/prewarm/attach/entries/entry_read/detach/command/set_service_tier/respond/archive/resume/stop/stopTask/models` | Allowed | Allowed |
| `browser.*`, `rtc.open` (`terminal`/`browser`/`desktop` view-only), `rtc.close` | Allowed | Allowed |
| `node.diagnostics({ includeLogs: false })` | Allowed (metrics only) | Allowed |
| `clients.allow`, `clients.remove` | `forbidden` | Allowed |
| `models.*` (`status`, `login_start`, `login_respond`, `login_cancel`, `logout`, `sync_magpie`) | `forbidden` | Allowed |
| `checkout.clone`, `checkout.create` | `forbidden` | Allowed |
| `agent.delete` | `forbidden` | Allowed |
| `node.upgrade` | `forbidden` | Allowed |
| `node.diagnostics({ includeLogs: true })` (redacted `<= 64 KiB` log tails) | `forbidden` | Allowed |
| `DesktopTab` `rtc.control({ mode: "interactive" })` & `rtc.clipboard` | `forbidden` | Allowed (requires `desktop: "control"`) |

## 4. Inner messages (client ↔ node)

Requests are `{ type, id, ...params }`. The node answers each with exactly one `reply`: `{ type: "reply", id, result }` or `{ type: "reply", id, error: { code, message } }`. Events have no `id`. Messages without an `id` (`term.input`, `term.resize`, `pane.seen`, `pane.unread`, `browser.ack`, `browser.input`, `rtc.offer`, `rtc.answer`, `rtc.ice`) get no reply; when one fails, the node sends an `error` event `{ type: "error", code, message, terminalId? }`.

**`welcome`** (node → client, first record): `{ type: "welcome", node, name, host, home, version, protocolVersion, role?: "admin" | "member", capabilities: string[], limits: { maxRecordBytes, maxSnapshotBytes, maxReadBytes, maxUploadBytes, maxUploadChunkBytes } }`. The full capability set (`CAPABILITIES`) is: `terminal`, `files`, `status`, `checkouts`, `term.rename`, `pane.unread`, `term.restart`, `agent`, `models`, `browser`, `rtc`, `diagnostics`, `upgrade`, `conversation`, `agent.telemetry`, `agent.service_tier`, `agent.fast_spawn`, `agent.prewarm`, and `agent.atomic_config`. A client uses optional requests, notices, and fields only when the daemon lists the corresponding capability (an older daemon answers unknown requests with `unsupported` and strips unknown optional fields on known requests).

### Terminals

`TerminalInfo = { terminalId, title, cwd, cols, rows, pid, createdAt, argv: string[], exited?: { code: number | null, signal: string | null }, status?: PaneView, label?, checkoutId?, worktreePath?, role? }`. `checkoutId` and `worktreePath` place the terminal in a checkout and one of its worktrees (see "Checkouts"). `role` says why the daemon started the terminal: `"setup"` for a `worktree.create` setup script; absent for every terminal a client asked for (`term.create` takes no role). It is 1–32 characters, and clients treat a value they do not know as absent, so a later daemon may add roles. Every channel sees it, in `term.list`, `term.created`, and the replies; Workspace keeps a setup terminal's pane open after it exits (`DESIGN.workspace.md`).

| Request | Params | Result |
| --- | --- | --- |
| `term.create` | `cols` (1–1000), `rows` (1–500), `cwd?`, `argv?: string[]` (default: the user's login shell), `env?: Record<string, string>` (≤ 64 entries; see "Spawning") | `{ terminal: TerminalInfo }` |
| `term.list` | — | `{ terminals: TerminalInfo[] }`, newest first |
| `term.attach` | `terminalId` | `{ terminal, snapshot: Snapshot, writerEpoch?: number }` |
| `term.detach` | `terminalId` | `{}` |
| `term.kill` | `terminalId`, `signal?` (`SIGTERM` default, `SIGHUP`, `SIGINT`, `SIGKILL`) | `{}` |
| `term.cwd` | `terminalId` | `{ cwd }` |
| `term.rename` | `terminalId`, `label: string \| null` (1–120 characters, one line) | `{ terminal: TerminalInfo }` |
| `term.restart` | `terminalId` (an exited terminal) | `{ terminal: TerminalInfo }` |

`term.cwd` answers the working directory of the terminal's shell (the PTY's process) now, which a `cd` changes, while `TerminalInfo.cwd` stays where it started. Shells do not report a `cd` (only some send OSC 7, and not under `TERM_PROGRAM=pika-node`), so the web UI asks when it resolves a relative path printed in the terminal. The daemon reads `/proc/<pid>/cwd` on Linux and `lsof` on macOS, and answers the starting cwd when neither tells; an exited terminal answers `exited`. A daemon without it answers `unsupported`.

`term.rename` sets the name a user gives a terminal, shared by every client: `TerminalInfo.label`, which clients show before the session name, the title, and the program. The daemon trims it; `null` or blank text clears it. It lasts as long as the terminal, and `term.renamed` tells every channel. An exited terminal can be renamed.

`term.restart` starts an exited terminal again as a new one: the same requested `argv` (or the login shell) and `env`, its start `cwd`, its size, `role`, and `label`, created as by `term.create` with the asker as size owner (so a setup script reruns with its `PIKA_WORKTREE_*` variables, which clients never see). The reply carries the new terminal; then `term.created` goes out as usual, and after it the old terminal is removed as by `term.kill`, with `term.removed { terminalId, replacedBy }` naming the new one, so a client can show the new terminal where the old one was. A live terminal answers `busy`, an unknown one `not_found`; a start that fails (its cwd is gone: `not_found`; `limit`) leaves the old terminal listed. The old one does not count toward the terminal limit. A daemon without it answers `unsupported`.

Without a reply: `term.input { terminalId, data, writerEpoch?, inSeq? }` (UTF-8 text, ≤ 64 KiB) writes to the PTY (when `writerEpoch` and `inSeq` are supplied, the daemon deduplicates replays across Plane 2 ↔ Plane 1 switchover and replies with `term.input_ack { terminalId, writerEpoch, upToInSeq }`). `term.resize { terminalId, cols, rows, claim? }` resizes it (see "Resize").

Events:
- `term.created { terminal: TerminalInfo }`: to every channel, the creator's included (after its reply), when a terminal is created.
- `term.removed { terminalId, replacedBy? }`: to every channel when `term.kill` removes an exited terminal, or `term.restart` replaces it (`replacedBy`, the new terminal's id, sent after its `term.created`). With these two, a client keeps its terminal list from one `term.list` without polling.
- `term.output { terminalId, seq, data }`: to clients attached to the terminal. `seq` counts the terminal's output chunks from 1 and never repeats while the daemon runs.
- `term.snapshot { terminalId, snapshot }`: replaces the client's screen (see backpressure).
- `term.resized { terminalId, cols, rows, owned }`: to all attached clients after any resize, including their own; `owned` is true only on the size owner's channel.
- `term.title { terminalId, title }`: to every channel (lists show titles).
- `term.renamed { terminalId, label: string | null }`: to every channel after `term.rename` changed the name.
- `term.placed { terminalId, checkoutId: string | null, worktreePath: string | null }`: to every channel when the terminal's checkout or worktree changes (see "Checkouts").
- `term.exit { terminalId, code, signal }`: to every channel. An exited terminal stays in `term.list` with `exited` until `term.kill` removes it, so its last screen can still be attached.

`Snapshot = { data, cols, rows, outputSequence }`. `data` is the headless screen serialized as VT sequences (xterm's serialize addon: scrollback, screen, cursor, modes). Writing it to a fresh terminal of `cols` × `rows` reproduces the screen. `outputSequence` is the `seq` of the last chunk included.

**Attach:** the daemon keeps two counters per terminal: `seqIn`, the last chunk read from the PTY (it stamps `term.output`), and `seqApplied`, the last chunk the headless terminal has finished parsing (advanced in `write(data, callback)`; never the private `writeSync`). On attach the daemon starts streaming to the client at once, then serializes the headless screen when `seqApplied` catches up with the `seqIn` it saw at attach and reports that as `outputSequence`. The client buffers `term.output` that arrives before the snapshot, applies the snapshot, then plays the buffer from `seq = outputSequence + 1`. A gap in `seq` makes the client re-attach. The client resets its terminal, writes `data`, and drops any `term.output` whose `seq ≤ outputSequence`. After a disconnect, a client reattaches the same way on its new channel. Attaching twice on one channel answers a fresh snapshot. The v1 daemon queues the stream behind the `term.attach` reply (it sends no `term.output` with `seq ≤ outputSequence` and none before the reply), but clients must still buffer as above.

**Spawning:** the daemon's own environment is not trusted. It may have started from a non-login ssh command or a service manager with a stripped `PATH`, so a terminal never inherits it whole. The daemon starts each PTY from a clean login environment instead:
- **Variables:** `HOME`, `USER`, `LOGNAME`, `SHELL` (from the passwd entry), `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, `LANG` (the daemon's, else `C.UTF-8`), `TERM=xterm-256color`, `COLORTERM=truecolor`, `TERM_PROGRAM=pika-node`, `PI_PROGRAM_STATUS=1`, `PIKA_NODE_SOCKET`, and `PIKA_NODE_PANE_ID`.
- **Command:** the user's shell as a login shell (`-l`), which builds the real `PATH` from the profile. A requested `argv` runs through it as `[shell, "-l", "-c", 'exec "$@"', "pika-node", ...argv]`. fish has no `"$@"`, so a fish login shell gets `[shell, "-l", "-c", "exec $argv[2..]", "pika-node", ...argv]`; any other shell that is not POSIX (not `sh`, `bash`, `zsh`, `ksh`, `mksh`, `dash`, `ash`, `yash`) runs the argv through `/bin/sh -l` instead. `TerminalInfo.argv` is the requested argv, or `[shell, "-l"]`. The initial `cwd` is the requested one or the home directory: `not_found` when it does not exist, `not_a_directory` when it is a file. At most 128 terminals (live or exited) per daemon, else `limit`.
- **Requested `env`:** applied last, except that it may not set `PIKA_NODE_*`, `PI_PROGRAM_STATUS`, or any name starting with `ORCA_` or `__`.
- **Profile guards:** `__ETC_PROFILE_NIX_SOURCED` and every other `__*` variable never reach the PTY. Inherited with a stripped `PATH`, such a guard makes `nix-daemon.sh` return early, and pi then fails with `env: node: not found`.

**Terminal queries:** exactly one emulator answers a PTY's queries: the daemon's headless one. Pi's startup negotiation (DA1, keyboard protocol flags, cursor position) waits for answers, and a query answered twice leaves stray bytes in pi's input.
- **Daemon:** the headless terminal's `onData` (its replies, never user input) is written to the PTY.
- **Clients:** they must not answer. The web terminal registers parser handlers that swallow every query xterm.js would answer: CSI `c`, `>c`, `=c` (DA1/2/3), `n` and `?n` (DSR, cursor position), `$p` and `?$p` (DECRQM), `?u` (keyboard flags), `>q` (XTVERSION), CSI `t` window reports, DCS `$q` (DECRQSS), DCS `+q` (XTGETTCAP; xterm.js 6 does not answer it, but only the headless terminal may), and OSC 4/10/11/12 when their payload is `?`. These handlers must not swallow the sequences that set the same state.
- **Why the daemon answers:** it always exists, also while no client is attached, and pi often starts that way. It holds the PTY's true size and modes, while a client may render at another size. It is also exactly one, however many clients attach. If clients answered, a pane with no client would hang pi's startup, and a pane with two would get duplicates.
- **One version:** the daemon and the web UI use the same `@xterm/*` version and the same reply-affecting options (`windowOptions` off), so the modes that pi sets through the output stay the same on both sides.
- **Character widths:** both sides load `@xterm/addon-unicode-graphemes` 0.4.0 and set `unicode.activeVersion = "15-graphemes"` before anything is written (`packages/pika-node/src/widths.ts`, `apps/web/src/nodes/widths.ts`). xterm 6's default Unicode 6 table gives most emoji one cell, while pi-tui counts them as two, so pi's right-aligned footer would end a column early. The grapheme provider agrees with pi on emoji (🐝 U+1F41D, ⚡, ✅, 🟢), VS16 and keycap sequences, skin tones, ZWJ sequences, flag pairs, CJK, and Private Use Area icons. It still differs from pi on emoji newer than its table (Unicode 14–16, e.g. 🫠 U+1FAE0: one cell, pi two), a lone regional indicator (one, pi two), and some Indic clusters and default-ignorable characters such as U+200B. The widths decide where cells land, and the cursor position the daemon reports, so a client with other widths would draw a different screen from the same snapshot and output; both sides pin the same addon version, and `apps/web/tests/node-widths.test.tsx` checks that the web's pins equal the daemon's.
- **Mouse input:** SGR mouse encoding (1006) works at any size. The legacy X10/default encoding, whose reports are bytes rather than UTF-8 text, is not supported beyond column or row 95 in v1 (`term.input` carries UTF-8 text only).
- **Snapshots:** a snapshot must restore every mode that changes what keys send: bracketed paste, application cursor and keypad, mouse tracking and encoding, and keyboard protocol flags. The daemon appends the sequence for any of these that the serialize addon leaves out. Measured with `@xterm/headless` 6.0.0 and `@xterm/addon-serialize` 0.14.0 (`packages/pika-node/tests/units.test.ts` fails if a new version changes this): the addon restores the alternate buffer, the cursor position, DECSET 1, 66, 2004, 4, 6, 45, 1004, 7, and the mouse protocol (9, 1000, 1002, 1003). It omits the mouse encoding (1006, 1016), cursor visibility (25), the scroll region (DECSTBM), and the cursor style (DECSCUSR), which the daemon appends, followed by a cursor position when it set a scroll region. xterm.js 6.0 has no kitty keyboard protocol (it leaves `CSI ? u` unanswered, so pi falls back to legacy keys), so there are no keyboard flags to restore. Snapshots restore emoji, ZWJ sequences, and CJK cell for cell, and a sequence a snapshot cut in two joins as on the live screen. Both sides pin exactly these versions.

**Resize, one size owner:** each terminal has at most one size-owner channel. A `term.resize` with `claim: true` makes its channel the owner and applies; one without `claim` applies only from the owner, or when there is none (it then claims). Clients send `claim: true` on keyboard input while not owner and on an explicit "Fit here"; a passive viewport change never claims. Keyboard input means typing or pasting: the focus reports (DECSET 1004) and mouse reports a terminal sends by itself do not claim, or merely focusing a second window, or attaching to a pane whose snapshot restores 1004, would take the size from the window the user types in. The channel that created a terminal starts as its owner. The owner's channel closing clears the owner. A `term.resize` that does not apply answers only its sender with `term.resized` (the current size, `owned: false`). A `term.resize` with `claim: true` always answers with `term.resized`, also when the size does not change. After every applied resize the daemon sends `term.resized` to every attached client; a non-owner sets its terminal to exactly those `cols` × `rows` (letterboxed or scaled, never fitted) and offers "Fit here", so two clients cannot fight. (Orca does the same: owner claimed by typing or a desktop claim, `remote-desktop-terminal-floor.ts:155-162`.)

**Backpressure:** the daemon queues output per (channel, terminal). When the queue passes 1 MiB, or the server socket's own send buffer passes 4 MiB, the daemon stops sending `term.output` for that terminal to that channel and discards the queue. Once the backlog drains below 256 KiB, it sends `term.snapshot` with a fresh `outputSequence` and resumes. A slow client never slows the PTY or other clients: the PTY is never paused (Orca pauses it, which lets one slow consumer stall everyone).

### Checkouts

A node reports **checkouts**, never projects. A checkout is one copy of a repository on the node (its git common dir) with its worktrees, or a plain folder. The **project** is derived above the node: the pika server computes a key from each checkout's `repository` (or its `project` name and the node id), so clones of one remote on several nodes, or twice on one node, fall under one project (`SPEC.md`, "Workspace"). Nothing about projects is stored on a node.

**How the web client builds the rail (Projects view):**
1. **Node**, from the server's `nodes` frame.
2. **Project:** the node's checkouts grouped by key. The client sends `POST {base}/api/v1/workspace/project-keys` (legacy alias `api/v1/deck/project-keys`) one item per checkout (`{ repository, project: checkout.project, node }`) and groups by the answered key; a checkout whose key is `null` is a project of its own (keyed by node and checkout `id`). The heading is the server's name for the key (`GET {base}/api/v1/workspace/projects`) when set, else the first checkout's `name` (by the list order); collapsed state comes from the server too.
3. **Checkout:** one block per checkout of the project. Its `path` (home as `~`) is shown only when the node has two or more checkouts of the same key; otherwise the project heading stands for it.
4. **Worktree cards:** `checkout.worktrees` in order, the main worktree first, `branch` (else the short `head`, marked detached) as the card's meta line. A `folder` checkout has one card for its own `path`.
5. **Agent rows:** each terminal under the card whose `(checkoutId, worktreePath)` it carries; a terminal with neither goes under the node's "Other" card.
6. **Split layouts** are keyed by `node + checkoutId + worktreePath` and kept in the browser.

The inbox view (Needs you, Failed, Done, Working, Quiet) is unchanged; its row meta uses the project heading and the worktree's branch.

```
Checkout         = { id, kind: "git" | "folder", path, commonDir?, repository?, project, name, named?: true,
                     source: "configured" | "discovered" | "terminal", settings: CheckoutSettings, worktrees: Worktree[], truncated?: true }
Worktree         = { path, branch?, head?, isMain, prunable, locked, detached }
CheckoutSettings = { worktreeLocation?, worktreeBase?, setupScript? }
```

- **`id`:** the lowercase hex SHA-256 of the UTF-8 real path of the git common dir (`git`), or of the folder's real path (`folder`), cut to its first 32 characters. It is stable for as long as that directory stays where it is, and unique only on its node: clients scope it by node id.
- **`kind`, `path`, `commonDir`:** a `git` checkout's `path` is its main worktree (the common dir's parent for a `.git` dir), or, for a bare repository, the repository directory itself; `commonDir` is the common dir's real path. A `folder` checkout is a directory in no git work tree; it has no `commonDir`, no `repository`, and `worktrees: []`. All paths are real paths.
- **`repository`:** the web URL that identifies the repository, by exactly the rules of `resolveRepository` in `packages/agent-modules/pika/repository.ts` (which the daemon may copy, citing it; it is Pi-free): the main checkout's `.pi/pika/project.json` `remote` names the remote (`null` pins it to none), else `origin`, else the only remote, after `insteadOf` rewriting, normalized to `https://host/path` (`normalizeRemoteUrl`). Absent when none applies. A fork has its own URL, so it is its own project.
- **`project`:** the repository's name as pika memory and sessions know it: `project.json`'s `project`, else the main checkout's folder name (`projectFromCommonDir`: a bare repository's directory without one trailing `.git`), or a `folder` checkout's base name. It never changes with a node rename, so the project key stays put. It may be an invalid project name for an odd folder (then its key is `null`).
- **`name`:** what the node calls the checkout: the name `checkout.update` gave it (then `named: true`), else `project`.
- **`source`:** why it is listed, the first that applies: `configured` (added with `checkout.add`), `discovered` (a directory holding `.git` one level below one of `config.json`'s `roots`), `terminal` (a live terminal's cwd is inside it).
- **`settings`:** see below; `{}` when none are set.
- **`worktrees`:** `git worktree list --porcelain -z` in git's order, so the main worktree comes first; a bare repository lists no main entry. `branch` is the short branch name (without `refs/heads/`), absent when detached; `head` the commit id, absent for an unborn branch; `prunable` and `locked` as git reports them (their reasons are not passed); `detached` when `HEAD` is detached. At most 256 per checkout, then `truncated: true` on the checkout.

**Dedupe:** every path the daemon considers folds into the checkout of its git common dir's real path: a configured path, a repository under a root, a terminal's cwd (through its toplevel), a symlinked path, and every linked worktree. A linked worktree is never a checkout of its own; it is a `Worktree` of its main checkout. Two clones of one remote are two checkouts (two common dirs) with one `repository`. A folder checkout inside a git work tree cannot exist (adding it adds the repository's checkout); a git checkout inside a folder checkout is its own checkout. A checkout whose `id` is in `hiddenCheckouts` is left out of every list and event; its terminals carry no `checkoutId`.

**`CheckoutSettings`**, per checkout, kept in `config.json` by `id`:
- `worktreeLocation`: an absolute directory new worktrees go in. Default: the main checkout's parent directory.
- `worktreeBase`: the ref new worktrees start from (1–255 characters, one line). Default `HEAD` of the main worktree.
- `setupScript`: a shell command (1–4,096 characters; it may span lines, but has no other control characters) run in each new worktree, in a terminal the user can watch (see `worktree.create`).

| Request | Params | Result |
| --- | --- | --- |
| `checkouts.list` | — | `{ checkouts: Checkout[], truncated: boolean }` |
| `checkout.add` | `path` (a directory) | `{ checkout: Checkout }` |
| `checkout.clone` (`admin`) | `url`, `targetPath`, `branch?` | `{ checkout: Checkout }` |
| `checkout.create` (`admin`) | `targetPath`, `name?`, `initGit?: boolean` | `{ checkout: Checkout }` |
| `checkout.hide` | `checkoutId` | `{}` |
| `checkout.unhide` | `checkoutId` | `{ checkout: Checkout }` |
| `checkout.update` | `checkoutId`, `name?: string \| null` (1–120 characters, one line), `settings?: CheckoutSettings` | `{ checkout: Checkout }` |
| `worktree.create` | `checkoutId`, `name` (the branch, 1–255 characters, one line), `base?` (1–255), `cols?`, `rows?` | `{ checkout: Checkout, worktree: Worktree, setupTerminal?: TerminalInfo }` |
| `worktree.remove` | `checkoutId`, `path`, `deleteBranch?: boolean` (default false), `force?: boolean` (default false) | `{ checkout: Checkout, branch?: { name, deleted: boolean, message? } }` |

- **List:** sorted by `name` case-insensitively, then `path`. At most 512 checkouts; if the encoded reply would still pass the record limit, the daemon drops checkouts from the end until it fits. `truncated` says either happened. It is the node's, so every browser shows the same checkouts.
- **Add:** the real path of a directory (`not_found`, `not_a_directory`; paths resolving inside `$PIKA_NODE_HOME` or `~/.pi/agent` are denied). In a git work tree it adds that repository's checkout (a path inside a linked worktree adds its main checkout) and records the main worktree's path; otherwise it records the folder. Its `id` leaves `hiddenCheckouts`. Adding a listed checkout records it (its `source` becomes `configured`) and changes nothing else.
- **Clone (`checkout.clone`, `admin`-only):** clones a remote repository into `targetPath` (which must not resolve inside `$PIKA_NODE_HOME` or `~/.pi/agent`). Rejects adversarial URLs containing embedded `userinfo` (`user:pass@`), leading `-`, `ext::`, or `file://` (`invalid`), and runs `git clone` with hardened environment `GIT_ALLOW_PROTOCOL=https:ssh`, `GIT_TERMINAL_PROMPT=0`, and `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`.
- **Create (`checkout.create`, `admin`-only):** initializes a new project folder at `targetPath` (optionally running `git init` when `initGit: true` and applying `name`), refusing sensitive paths (`$PIKA_NODE_HOME`, `~/.pi/agent`).
- **Hide:** the checkout leaves the list ("Remove from Workspace"): its `id` joins `hiddenCheckouts`; `checkouts` is left alone, so `checkout.unhide` undoes it exactly. Nothing on disk changes. A `checkoutId` that is neither listed nor hidden answers `not_found`. (Requests name a checkout `checkoutId`, since `id` is the request's.)
- **Unhide:** the id leaves `hiddenCheckouts`; it answers the checkout, or `not_found` when the id was not hidden or the checkout is no longer found (its directory is gone, or nothing lists it).
- **Update:** only a listed checkout (`not_found`). `name` sets the name every browser shows, trimmed; `null`, blank text, or `project` itself clears it. `settings`, when given, replaces the checkout's settings whole (`{}` clears them); `worktreeLocation` must be an existing directory (`not_found`, `not_a_directory`) and is stored as its real path. A `folder` checkout takes no settings (`invalid`).
- **Worktree create:** Orca's flow, for a `git` checkout with a main worktree (`invalid` for a folder or bare checkout; `not_found` for an unknown `checkoutId`).
  - **Branch:** `name` is the branch, used as typed, with no prefix. The daemon checks it with `git check-ref-format --branch` and refuses one that starts with `-` (`invalid`), and an existing branch (`exists`).
  - **Path:** `<settings.worktreeLocation ?? parent of the main worktree>/<repo>-<slug>`, where `<repo>` is the main worktree's folder name and `<slug>` is `name` with each run of characters other than letters, digits, `.`, `_`, `-` turned into one `-`, and leading and trailing `.` and `-` dropped (Orca's `sanitizeWorktreeName`, `src/main/ipc/worktree-logic.ts`; Orca's layout for SSH hosts, `computeRemoteWorktreePath`). An empty slug is `invalid`; an existing path is `exists`.
  - **Base:** `base ?? settings.worktreeBase ?? "HEAD"`, resolved in the main worktree; one that is no commit, or starts with `-`, answers `not_found` or `invalid`.
  - **Run:** `git worktree add -b <name> <path> <base>` in the main worktree; git's own failure answers `io` with its message. `worktree` is the new entry as listed afterwards.
  - **Setup script:** when `settings.setupScript` is set, the daemon then starts a terminal in the new worktree, as `term.create` would with `argv: ["sh", "-c", setupScript]` (through the login shell, see "Spawning"), size `cols` × `rows` (default 80 × 24), and env `PIKA_WORKTREE_PATH` (the new worktree), `PIKA_CHECKOUT_PATH` (the main worktree), and `PIKA_WORKTREE_BRANCH`. Its `role` is `"setup"`. It answers it as `setupTerminal` and sends `term.created` as usual; `term.restart` runs the script again. The script's exit code shows as that terminal's `exited`; it never fails the request. A terminal limit (`limit`) leaves the worktree created and answers without `setupTerminal`.
- **Worktree remove:** `path` must be one of the checkout's linked worktrees (`not_found`), never its main worktree (`invalid`).
  - **Busy:** while a live terminal's `worktreePath` is `path`, the daemon refuses with `busy` (the message counts the terminals). With `force`, it first sends each of them SIGHUP and waits up to 5 s for them to exit (else `busy`). Exited terminals do not count.
  - **Run:** `git worktree remove <path>` from the main worktree, never with git's `--force`, so git refuses a worktree with modified or untracked files, or a locked one; that refusal answers `conflict` with git's message. A `prunable` entry (its directory is gone) is cleared with `git worktree prune` instead.
  - **Branch:** with `deleteBranch` and a worktree on a branch, the daemon then runs `git branch -d <branch>` (never `-D`), and answers `branch: { name, deleted }`; git's refusal (an unmerged branch) gives `deleted: false` and its `message`, and does not fail the removal. Without `deleteBranch` the branch stays, and `branch` is absent.
- **Events:** `checkouts.changed { checkouts: Checkout[], truncated }` is a full snapshot (latest wins), the same as `checkouts.list` answers. The daemon sends it to every channel whenever the list changes, after the asker's reply for its own edits: `config.json` edits, a terminal created, exited, or moved into another checkout, and changes it notices by watching each listed git checkout's `<commonDir>/worktrees/` directory, `<commonDir>/HEAD`, each linked worktree's `HEAD` (in `<commonDir>/worktrees/<name>/`), `<commonDir>/config` (remotes), and the main worktree's `.pi/pika/project.json`, debounced to 300 ms. Roots are scanned again on `checkouts.list` and every 60 s. It sends nothing when the new snapshot equals the last one sent.
- **Terminals:** `TerminalInfo.checkoutId` is the listed checkout that holds the terminal's cwd, the innermost by path when several do, and `worktreePath` the path of the innermost of its worktrees that holds the cwd, or the checkout's own `path` for a `folder` checkout (a bare repository's own directory is no worktree, so it places no terminal). The cwd is the shell's live cwd as last seen (polled with the foreground process, every 2 s, and on `term.cwd`), else the start cwd. Both are absent when no listed checkout holds it, and both stay as they were when the terminal exits, until that checkout leaves the list (hidden or gone), which clears them. A change of either sends `term.placed { terminalId, checkoutId: string | null, worktreePath: string | null }` to every channel.
- **`config.json`:** `{ version: 1, server?: { url, credential }, roots?: string[] (default [home]), checkouts?: string[], hiddenCheckouts?: string[], checkoutNames?: Record<string, string>, checkoutSettings?: Record<string, CheckoutSettings> }` (mode 0600). `checkouts` holds the paths `checkout.add` recorded (real paths); `hiddenCheckouts`, `checkoutNames`, and `checkoutSettings` are keyed by checkout `id`. The daemon makes edits one after another. `server.url` is the pika server's base URL (`http(s)://…`, the daemon connects to its `ws(s)` form); `credential` is the `pkn_` node credential. Without `server` the daemon serves only `pika-node attach` and checks the file again every 5 s. A daemon that cannot parse `config.json` fails loudly (requests that need it answer `io`). The spike's `projects`, `hiddenProjects`, and `projectNames` keys are ignored (the feature was never released).

### Files

Paths are absolute. **Credential & daemon state path deny (RFC-004):** before executing any `fs.*`, `git.*`, or `checkout.*` operation, the daemon resolves symlinks via `realpath` (walking up to the nearest existing ancestor for new paths) and **unconditionally denies** any path inside `$PIKA_NODE_HOME`—except `$PIKA_NODE_HOME/uploads/`—or inside `~/.pi/agent` (answering `forbidden` / `permission_denied`). Outside those protected directories, the daemon follows symlinks without restricting access to `roots`. `Stat = { size, mtimeMs, hash? }`, where `hash` is the lowercase hex SHA-256 of the content.

| Request | Params | Result |
| --- | --- | --- |
| `fs.readDir` | `path` | `{ entries: [{ name, kind: "file" \| "dir" \| "symlink" \| "other", size, mtimeMs }], truncated }`, sorted by name |
| `fs.read` | `path` | `{ encoding: "utf8" \| "base64", data, stat: Stat }` (with `hash`) |
| `fs.write` | `path`, `encoding`, `data`, `expected: { hash } \| { mtimeMs, size } \| { absent: true }`, `mode?` (for new files) | `{ stat: Stat }` |
| `fs.watch` | `path` (file or directory, not recursive) | `{ watch }` |
| `fs.unwatch` | `watch` | `{}` |
| `fs.gitShow` | `path`, `ref: "HEAD" \| "index"` | `{ encoding: "utf8" \| "base64", data }` |
| `fs.list` | `root` (a directory), `limit?` (1–50,000) | `{ paths: string[], truncated, source: "git" \| "walk" }` |
| `git.status` | `root` (a directory in a work tree) | `{ top, branch?, entries: GitStatusEntry[], truncated }` |
| `fs.uploadStart` | `name` (a base name), `size`, `dir?` | `{ upload, path }` |
| `fs.uploadChunk` | `upload`, `offset`, `data` (base64url) | `{ received }` |
| `fs.uploadFinish` | `upload`, `hash` | `{ path, stat }` |
| `fs.uploadCancel` | `upload` | `{}` |

- **Read:** `utf8` when the content is valid UTF-8 without NUL, else `base64` (base64url without padding, as everywhere; the name is kept short). A file over 512 KiB, or a reply over the record limit, answers `too_large`.
- **Write if unchanged:** `fs.write` checks `expected` against the file right before writing. `{ hash }` compares content, `{ mtimeMs, size }` compares stat, and `{ absent: true }` requires that no file exists. A mismatch answers `conflict` and writes nothing; the error carries `current: Stat` (absent when the file is gone). The daemon writes to a temporary file in the same directory, keeps an existing file's mode, and renames it over the target.
- **Watch:** `fs.changed { watch, path, kind: "change" | "rename" | "gone" }`, coalesced to at most one event per watch per 100 ms. `gone` ends the watch. Closing the channel ends its watches. A file watch follows its path, not its inode: when a rename replaces the file (as `fs.write` and most editors save), the daemon watches the new file, so the watch keeps reporting after a save.
- **Git content:** `fs.gitShow` answers the file's content at `HEAD` or in the index (staged), for diffs: `pane.diff` with `staged: false` compares the index with the working file, and with `staged: true` compares `HEAD` with the index. The daemon resolves `path` with `realpath` (a deleted file through its parent directory), finds that real path's repository with `git rev-parse --show-toplevel`, and reads `git cat-file blob <ref>:<path inside it>`, so a symlink is read in the repository its target lives in. A path in no work tree, or absent from `ref` (a new or untracked file), answers `not_found`; content over 512 KiB answers `too_large`. Encoding is chosen as for `fs.read`. A daemon without it answers `unsupported`.
- **Listing:** `fs.list` answers the files under `root` for a fuzzy finder (the web UI's quick open), as paths relative to `root` with `/` separators. When `root` is in a git work tree, they are `git ls-files --cached --others --exclude-standard` (tracked and untracked files, never ignored ones), sorted; otherwise a breadth-first walk, each directory sorted by name, that lists files and symlinks, does not follow symlinked directories, and skips directories named `.git` and `node_modules`. The list stops at `limit` paths (20,000 by default), at 768 KiB of path bytes, or for a walk after 10,000 directories or 5 s, and then says `truncated`. `root` must be a directory (`not_found`, `not_a_directory`). A daemon without it answers `unsupported`.
- **Git status:** `git.status` answers the status of the work tree holding `root` (any directory inside it), for the web UI's Changes list: `top` is the tree's top level (a real path), `branch` the branch checked out (absent when `HEAD` is detached), and `entries` one per changed path, `GitStatusEntry = { path, x, y, from?, conflict?, submodule?, indexHash? }`. `path` and `from` are relative to `top` with `/` separators; `x` is the index's status against `HEAD` and `y` the working tree's against the index, each one of `.` (unchanged) `M T A D R C U`, and `?` for both in an untracked file. `from` is a rename's or copy's source; `conflict` marks an unmerged path; `indexHash` is the index's object id, so a client polling the status sees a file staged again. The daemon runs `git --no-optional-locks status --porcelain=v2 -z --branch --untracked-files=all` in `top` (never taking `index.lock`, so polling does not get in the way of the user's own git; ignored files are not listed), keeps git's order (tracked changes, then untracked files), and stops at 5,000 entries or 768 KiB of them with `truncated`. A `root` in no work tree answers `not_found`; a file answers `not_a_directory`. A daemon without it answers `unsupported`.
- **Upload:** chunks arrive in order (`offset` must equal `received`). The file is written as `<dir or ~/.pika-node/uploads/YYYY-MM-DD>/<name>`; on a name clash, ` (2)`, ` (3)`, … go before the extension. `path` in `uploadStart` is the final path, so the UI can paste it into a pi prompt at once. `uploadFinish` verifies the SHA-256 and renames the partial file into place; a mismatch answers `conflict` and deletes it. An upload idle for 60 s, or whose channel closes, is deleted.

### Pane status

A pane status has two sources, and the daemon merges them. It keeps the latest merged view per terminal and sends it level-triggered (latest wins): as `TerminalInfo.status` in `term.list`, `term.create`, and `term.attach` replies, and as `pane.status { terminalId, status: PaneView | null }` to every channel on every change. `null` means the terminal has neither source, or has exited.

1. **Program status (primary; needs no extension).** pi writes OSC 7501 to its terminal when `PI_PROGRAM_STATUS=1`, which the daemon always sets. The format is `ESC ] 7501 ; state=<idle|working|blocked|done|error|clear>:app=<app>[:kind=<question|permission|auth>][:msg=<base64>] ST`.
   - **Parsing:** the headless emulator's `parser.registerOscHandler(7501, …)` passes the payload to `parseProgramStatus` (`protocol.ts`). A payload it rejects is ignored, as is the startup query `7501;?`. The daemon does not answer that query, because the variable already enables the reports.
   - **Coverage:** it covers pi's idle, working, and done states and every dialog, built-in or extension (`blocked`), except plain `showSelector` menus (`/model`, `/settings`).
   - **Clearing:** `clear` drops the program status. So does a change of the PTY's foreground process (node-pty `process`, polled every 2 s) away from the one that was in front when the status arrived, so a crashed pi leaves no stale `working`.
2. **Bridge status (`BridgeStatus`, §5).** Only the bridge knows background activities (Subagents, Herder), the session (id, name, cwd, file) and the model. Clients label a pane by its session name, else its terminal title, else `argv[0]`. The bridge sends no title of its own, and a `title` from an older bridge is ignored. It also reports `waiting` while an extension's `ctx.ui` dialog opened from a command or event handler is open (`ui_prompt_*`). pi's built-in dialogs and extension shortcut handlers emit no `ui_prompt_*`; OSC 7501 covers those.

```
ProgramStatus = { state: "idle" | "working" | "blocked" | "done" | "error", app, kind?: "question" | "permission" | "auth", message?, at }
BridgeStatus  = { state: "idle" | "busy" | "waiting", activities: Activity[], activityCount, session?: { id, name?, cwd, file? }, model?, updatedAt }
Activity      = { source, id, label, kind?: "agent" | "workflow" | "step", state?: "running" | "waiting", startedAt?, model?, progress?: { completed, total } }
PaneView      = { state: "idle" | "busy" | "waiting", program?: ProgramStatus, bridge?: BridgeStatus, bridgeConnected: boolean, unread: boolean }
```

`message` is the decoded `msg`, sanitized and cut to 240 characters. `program` and `bridge` are passed through so the UI can show the dialog kind, the activities, and the session. `PaneView.state` is computed by `mergeState` (`protocol.ts`), in this order:

1. **Root state:** from the program status when there is one: `blocked` → `waiting`, `working` → `busy`, and `idle`, `done`, or `error` → `idle`. Without a program status, the bridge's `state` gives it; without either source, the root is `idle`. While a program status exists, the bridge's `state` counts only for `waiting`.
2. `waiting` if the root is `waiting`, the bridge's `state` is `waiting`, or any activity is `waiting`. Blocked overrides busy.
3. Else `busy` if the root is `busy` or `activityCount > 0`. Background activities keep a pane busy after pi's own turn is done.
4. Else `idle`.

- `bridgeConnected` is false after the bridge's socket closes. The last `bridge` stays until the terminal exits, for its session, but a closed bridge no longer counts in the merged `state` (pi may have been killed while busy). Clients likewise show its session, marked as disconnected, but not its activities or model, which ended with that pi.
- **Unread** is the daemon's "done" flag: it becomes true when the merged state goes from `busy` or `waiting` to `idle`. `pane.seen { terminalId }` from any client clears it, and the daemon sends the new `pane.status` to every channel. A program status of `error` also sets it. `pane.unread { terminalId }` sets it by hand (the user's "Mark as Unread"), on a live terminal (`exited` otherwise); a pane with neither source then has a view, `{ state: "idle", bridgeConnected: false, unread: true }`, until `pane.seen` clears the mark.
- Activities follow the Orca bridge's activity protocol (sources and ids 1–64 / 1–160 characters, labels ≤ 240, at most 128 activities per pane).

### Requests from the bridge

`pane.open { terminalId, path, line?, column? }` and `pane.diff { terminalId, path, staged }` go to every channel. The daemon has already checked `path` (see §5); the UI opens the file in Monaco, or the diff against the index or `HEAD`, and may ignore them when no window is focused.

### Agents (`agent.*`, RFC-004 headless `agent-host` SDK)

Each hydrated root-session lineage (`rootSessionId` + its in-process `subagents`/`council` children) runs in **1 dedicated `agent-host` Node child process** (`execArgv: ["--max-old-space-size=1536"]`, `agentDir = $PIKA_NODE_HOME/agent`, spool `$PIKA_NODE_HOME/pika/`, `{ url, token: pkn_ }` injected over IPC into `Symbol.for("pi-pika.host-config")` so `bash`/MCP child processes do not inherit ambient `PIKA_TOKEN` env vars, `process.chdir.disabled = true`, explicitly registering `mcp`, `codemode`, and `tool_search` plus `packages/agent-modules/` with `pika` last). All workers share one daemon-owned `fff` IPC sidecar (`src/fff-host.ts`) pooled per canonical `cwd`.

- **Capacity, hibernation, & RAM guard:** up to **`MAX_HOST_WORKERS = 32`** resident workers (`MAX_CATALOG_AGENTS = 512` catalog sessions in `$PIKA_NODE_HOME/agents.json`). Above `32`—or whenever `os.freemem() < max(2 GiB, 0.10 * os.totalmem())`—the daemon evicts the oldest warm-idle (`15 min`) unpinned worker first or queues hydration FIFO (`busy_queued`). After `15 min` idle (`isIdle`, `pendingRequests.size === 0`, no active `selfdrive`/`goal` or one-shot `processes` job), `agent-host` runs `await AgentSessionRuntime.dispose()` (flushing `pika` uploads and closing `agent-browser` cleanly) and exits (`0` idle workers; `processes` `kind: "service"` stays alive across hibernation).
- **Delta-only `33 ms` coalescing:** `agent-host` emits delta-only `message_update` and `bash_execution_update` events coalesced over `33 ms`, **synchronously flushing buffered deltas before `message_end`, `entry_appended`, `turn_end`, `extension_ui_request`, or `host_exit`**.

| Request | Params | Result |
| --- | --- | --- |
| `agent.list` | `includeArchived?: boolean` | `{ agents: AgentInfo[], truncated?: boolean }` |
| `agent.spawn` | `cwd`, `name?`, `provider?`, `model?`, `thinking?`, `serviceTier?`, `clientNonce?`, `autoAttach?`, `selfdrive?`, `initialPrompt?: { message, images? }`, `deferHydration?` | `{ agent: AgentInfo, clientNonce?, attached?, promptAccepted?, availableCommands? }` |
| `agent.prewarm` | `agentId` | `{ status: "already_warm" \| "hydrating" \| "skipped_headroom" \| "skipped_state", agentId }` |
| `conversation.spawn` | `name?`, `provider?`, `model?`, `thinking?`, `serviceTier?`, `conversationTools?: ConversationTools`, `clientNonce?`, `autoAttach?`, `initialPrompt?: { message, images? }`, `deferHydration?` | `{ agent: AgentInfo, clientNonce?, attached?, promptAccepted?, availableCommands? }` |
| `conversation.updateTools` | `agentId`, `conversationTools: ConversationTools` | `{ agent: AgentInfo }` |
| `agent.attach` | `agentId`, `afterEntryId?`, `limit?` (default `200`, max `1,000`) | `{ generation, sessionId, leafId, entries: AgentAttachEntry[], hasMoreBefore, resync, inflight?, runState, pendingRequests, agent?, availableCommands? }` |
| `agent.entries` | `agentId`, `beforeEntryId`, `limit` | `{ generation, sessionId, entries: AgentAttachEntry[], hasMoreBefore }` |
| `agent.entry_read` | `agentId`, `entryId`, `offset`, `length` (`<= 512 KiB`) | `{ entryId, offset, byteLength, data, encoding?, eof }` |
| `agent.detach` | `agentId` | `{}` |
| `agent.command` | `agentId`, `command: AgentCommand` | `{ response: { command, data? } }` |
| `agent.set_service_tier` | `agentId`, `serviceTier: "standard" \| "fast" \| "flex"` | `{ agent: AgentInfo }` |
| `agent.respond` | `agentId`, `requestId`, `response: AgentUIResponse` | `{ agent: AgentInfo }` |
| `agent.archive` | `agentId`, `archived: boolean`, `pinned?: boolean` | `{ agent: AgentInfo }` |
| `agent.resume` | `sessionId` | `{ agent: AgentInfo }` |
| `agent.delete` (`admin`) | `sessionId` | `{ sessionId, deleted: boolean, deletedFiles?: number }` |
| `agent.stop` | `agentId`, `signal?: "SIGTERM" \| "SIGKILL"` | `{}` |
| `agent.stopTask` | `agentId`, `target: StopTaskTarget` (`{ kind: "subagent", subagentId } \| { kind: "herder_launch" \| "herder_run", runId } \| { kind: "council", councilId }`) | `{ stopped: boolean, scope: StopTaskTarget["kind"], abortedIds?: string[] }` |

- **RFC-008 Canonical Domain Metadata & Capabilities:**
  - Nodes advertising `"conversation"` in `welcome.capabilities` support `conversation.spawn` and `conversation.updateTools` (repo-less general AI **Conversations** running in `$PIKA_NODE_HOME/conversations/` with `AGENT_CONVERSATION_MODULES` and zero repo/git/worktree/Relay exposure). Clients gate `+ New Conversation` strictly on `"conversation"` capability and never silently fall back to `agent.spawn`.
  - `AgentInfo` carries optional canonical fields: `kind?: "agent" | "conversation"`, `workspaceId?: string`, `projectKey?: string` (`repo:<url>` or `local:<nodeId>:<hash>`), `projectName?: string`, `projectRoot?: string`, `conversationTools?: { browser, mcp, memory, web }` (default `{ browser: false, mcp: false, memory: true, web: false }`), and `activeDescendants?: number`. Invariant: `kind === "conversation"` carries `conversationTools` and NEVER carries `workspaceId` / `projectKey` / `projectName` / `projectRoot`; coding Agents NEVER carry `conversationTools`.
  - `agent.stopTask` cancels nested descendant executions strictly at runtime-supported boundaries: `subagent` cancels the target subagent and its entire nested subtree; `herder_launch` / `herder_run` cancel Herder at the launch/run level (never individual steps); `council` cancels an active deliberation at the council level (never individual advisors).
- **Additive Zero-Latency Capabilities (`PROTOCOL_VERSION = 1`):**
  - **`"agent.fast_spawn"`:** Optional `clientNonce` (`safeId`), `autoAttach`, `selfdrive` (`agent.spawn` only), `initialPrompt` (`{ message, images? }`, same size/count limits as `AgentCommand.prompt`), and `deferHydration` collapse new-thread startup into 1 RTT. When `autoAttach` and `deferHydration` are true, the daemon validates cwd/limits, persists the catalog (`agents.json` / `conversations.json` `version: 1` unchanged), attaches the requesting peer immediately, skips redundant `agent.created` self-echo when `clientNonce` is supplied (while broadcasting `agent.created` with `clientNonce` to other peers), launches async hydration (queueing FIFO if the pool is full and delivering `initialSelfdrive` / `initialPrompt` inside `agent-host` right after `bindSession()` + `ready`), and returns `{ agent, clientNonce?, attached: true, promptAccepted: Boolean(initialPrompt) }`. Any async hydration or initial-prompt failure emits `extension_error` + `host_exit` (`lostRun: true`) + `agent.status` (`runState: "interrupted"`) to attached peers. Older clients omitting `deferHydration` retain blocking spawn semantics.
  - **`"agent.prewarm"`:** Best-effort silent wake for hibernated sessions (`agent.prewarm({ agentId })` → `{ status: "already_warm" | "hydrating" | "skipped_headroom" | "skipped_state", agentId }`). Never evicts live workers, never enters the FIFO hydration queue, and never throws `busy_queued`. Requires all three headroom checks (`activeSlots < max(1, maxHostWorkers - min(4, floor(maxHostWorkers / 4)))`, `free >= max(3 GiB, floor(0.20 * total))`, and `hydratingCount < 2`). Prewarmed workers start with a 2-minute initial idle timeout (`120,000 ms`, promoted permanently to `IDLE_HIBERNATE_MS = 15 min` on the first `agent.command`), join the same hydration promise on mid-wake `agent.command` (zero duplicate fork), and revert silently to `runState: "hibernated"` (without `host_exit` / `"interrupted"`) if they fail boot or exit before any real command arrives.
  - **`"agent.atomic_config"`:** Optional `thinking?: AgentThinkingLevel` on `AgentCommand.set_model` (alongside `serviceTier?`) updates model, thinking level, and service tier in one atomic RPC across both live workers and hibernated sessions (without hydrating hibernated workers).
  - **Non-blocking maintenance & approval persistence:** `conversation.updateTools` (under normal RAM headroom) and `agent.archive` persist catalog state, broadcast `agent.status`, and reply immediately while serializing background worker IPC/recycle/eviction (awaited by subsequent `agent.command` / `agent.resume` calls so prompts never observe stale tools). Resolving any UI request (`agent.respond`) appends a Pi SDK custom JSONL entry `type: "custom", customType: "pika.approval_resolution"` (`{ v: 1, requestId, method, title, path?, tool?, outcome: { tone, decisionLabel, summary?, note? }, resolvedAt }`), excluded from LLM prompt context while persisting chronologically across reloads and hibernation.
- **`AgentCommand` (11 commands):** `prompt` (`message`, `images?`, `streamingBehavior?`), `steer`, `follow_up`, `abort`, `set_model` (`provider`, `modelId`, `thinking?`, `serviceTier?`), `set_thinking_level` (`off|minimal|low|medium|high|xhigh|max`), `set_service_tier` (`standard|fast|flex`), `compact` (`customInstructions?`), `new_session` (`parentSession?`), `fork` (`entryId`), and `navigate_tree` (`targetId`, `summarize?`, `customInstructions?`, `replaceInstructions?`, `label?`).
- **Oversized entries (`> 256 KiB`):** `agent.attach` and `agent.entries` return `{ id, type, parentId, oversized: true, byteLength, preview }` stubs for any entry exceeding `256 KiB`; clients stream the full payload in `<= 512 KiB` chunks via `agent.entry_read` (fitting safely inside `crypto.ts`'s `1 MiB` record cap).
- **Crash isolation (`host_exit`):** On unexpected worker exit (`SIGKILL`/OOM/fatal error), the daemon emits `agent.event { agentId, event: { type: "host_exit", agentId, code, signal, lostRun } }`, invalidates all `pendingRequests`, sets `runState: "interrupted"`, and **never auto-replays tool side effects**; on the next user prompt/Continue, reopening the `.jsonl` appends a synthetic interrupted `toolResult` for any unmatched trailing `toolCall`.
- **Header-verified `agent.resume` & owner-first `agent.delete`:** `agent.resume({ sessionId })` resolves `sessionId` strictly from the node's local index (never client-supplied paths) and verifies the `.jsonl` exists with header `id === sessionId` (returning `origin_unavailable` if missing). `agent.archive({ archived: true })` unloads the worker and suppresses Relay room wakeups unless `pinned: true`. `agent.delete` (`admin`-only) runs after owner `DELETE /api/v1/sessions/:id` on the hub (and drains `pending_node_deletes` on reconnect), killing lineage workers/services, purging `$PIKA_NODE_HOME/pika/` cursors, and recursively unlinking root + child `.jsonl` files.
- **Events:** `agent.created` (`{ agent, clientNonce? }`), `agent.status` (`{ agent, availableCommands? }`), `agent.removed`, and `agent.event` (`message_update`, `bash_execution_update`, `host_exit`, `subagents_telemetry`, `herder_run`, `council_state`, `processes_state`, `extension_ui_request` for `select`/`confirm`/`input`/`editor`/`diff_review`/`findings_picker`/`herder_review`).

### Models & Providers (`models.*`, `admin`-only, RFC-004)

Bridges cancelable `ModelRuntime.login(providerId, authType, AuthInteraction)` into `0600` `$PIKA_NODE_HOME/agent/auth.json` (synchronized across `agent-host` workers via `proper-lockfile`):

| Request | Params | Result |
| --- | --- | --- |
| `models.status` | — | `{ providers: ModelProviderStatus[] }` |
| `models.login_start` | `providerId`, `authType: "api_key" \| "oauth"` | `{ loginId, providerId, authType }` |
| `models.login_respond` | `loginId`, `promptId`, `value?`, `cancelled?: true` | `{}` |
| `models.login_cancel` | `loginId` | `{}` |
| `models.logout` | `providerId` | `{}` |
| `models.sync_magpie` | `providerId?`, `apiKey`, `baseUrl?`, `env?` | `{ providerId, synced: boolean }` |

- **Events:** `models.login_event` (`info`, `auth_url`, `device_code`, `progress`, `complete`, `error`, `cancelled`), `models.login_prompt` (`text`, `secret`, `select`, `manual_code`, with `60 s` prompt timeout), and `models.login_prompt_cancel`.
- **Secret direction:** `models.sync_magpie` accepts only freshly entered credentials from the initiating `admin` client; the daemon never reads stored secrets back out of `auth.json`.

### Node operations (`clients.*`, `node.upgrade`, `node.diagnostics`)

| Request | Params | Result |
| --- | --- | --- |
| `clients.list` | — | `{ clients: ClientKey[], pending: PendingClient[] }` |
| `clients.allow` (`admin`) | `fingerprint`, `role?: "admin" \| "member"`, `label?` | `{ client: ClientKey }` |
| `clients.remove` (`admin`) | `fingerprint` | `{ removed?: boolean }` |
| `node.upgrade` (`admin`) | `version?`, `force?: boolean`, `drainTimeoutSec?` (default `300`) | `{ status: "upgrading" \| "up_to_date" \| "drained" \| "aborted", currentVersion, targetVersion?, buildNumber?, activeRuns?, message? }` |
| `node.diagnostics` | `includeLogs?: boolean` (`admin`-only when `true`) | `NodeDiagnosticsResult` |

- **Bounded monotonic `node.upgrade`:** fetches release manifests strictly from an independent release origin (default GitHub Releases `DEFAULT_RELEASE_URL`; **strictly rejects any origin matching `PIKA_URL`**), verifies an embedded Ed25519 publisher signature + artifact SHA-256 + **strictly increasing `buildNumber`** (downgrade protection), drains active runs up to `drainTimeoutSec` (default `300 s`, aborting cleanly unless `force: true`), and atomically flips the runtime symlink.
- **Scrubbed `node.diagnostics` (RFC-006):** returns OS/arch, Node/daemon versions, uptime, daemon RSS, `$PIKA_NODE_HOME` + checkout `statfs` `disks[]` (`lowSpace: true` below `10%` free), per-session `workers[]` (`rootSessionId`, `pid`, `rssBytes`, `heapUsedBytes`, `runState`, `uptimeMs`), `activeProcessesCount`, `rttMs`, `iceCandidateType`, `rtcP2pBytes`, `rtcTurnBytes`, `rawSdkDeltas`, and `coalescedWsFrames`. When `includeLogs: true` (`role === "admin"` required; `"member"` receives `forbidden`), includes `daemon.log` + worker `stderr` redacted of secrets (`pkn_`, `pko_`, `pkt_`, `Bearer`, API keys) and capped at **`<= 64 KiB` / `<= 100` lines**.

### Zero-display CDP `BrowserTab` (`browser.*` & `Human Browser Lease`, RFC-005)

Attaches strictly to the `127.0.0.1` loopback CDP target (`pi-<sessionId>`) of an `agentId` registered in `$PIKA_NODE_HOME/agents.json` (unowned sessions are rejected):

- **Requests:** `browser.attach({ agentId, maxWidth?, maxHeight?, quality? })`, `browser.detach({ agentId })`, `browser.control({ agentId, mode: "view_only" | "interactive", pauseRun?: boolean })`.
- **Notices:** `browser.ack({ agentId, frameSeq })`, `browser.input({ agentId, event: BrowserInputEvent })` (only when caller holds the active `Human Browser Lease`).
- **Events:** `browser.frame` (`<= 256 KiB` JPEG/PNG/WebP, `<= 12 fps` over Plane 1 `NodeSocket` or opportunistic `pika-browser/1` DataChannel; each viewer gets a `2`-frame credit window and `1,500 ms` ack timeout so one stalled viewer never blocks others; `Page.stopScreencast` runs when the last viewer detaches) and `browser.lease_state`.
- **Full-surface `Human Browser Lease`:** Opens `view_only` by default. `browser.control({ mode: "interactive" })` writes `$PIKA_NODE_HOME/run/leases/browser-<sessionId>.json` (`5 min` idle expiry), broadcasts over IPC to live and newly spawned workers (`Symbol.for("pi-pika.browser-human-lease")`), drains any in-flight `agent_browser` call up to `3 s`, and pauses **every** `agent_browser` observation and mutation (`screenshot`, `snapshot`, `get`, `eval`, `click`, `fill`, `type`, `open`) until handed back so passwords and 2FA codes never enter transcripts.

### WebRTC Plane 2 (`rtc.*`, `pika-term/1`, `DesktopTab`, & `Human Input Lease`, RFC-005)

`RTCPeerConnection` opens on demand as a parallel secondary transport (`DTLS-SRTP` + `SCTP` DataChannels + H.264 `MediaStreamTrack`), leaving Plane 1 (`crypto.ts`) as the authoritative control/signaling channel:

- **Requests:** `rtc.open({ iceServers?, targets: RtcTarget[], desktopMode? })` → `{ rtcId, generation, permittedTargets, desktopCapability? }`; `rtc.close({ rtcId, reason? })`; `rtc.control({ rtcId, mode, pauseRun?, displayId? })`; `rtc.clipboard({ rtcId, text })` (`admin` + active `Human Input Lease` only).
- **Notices & Events:** `rtc.offer`, `rtc.answer` (`{ rtcId, sdp, dtlsSha256 }`), `rtc.ice` (`{ rtcId, candidate, sdpMid?, sdpMLineIndex? }`), `rtc.close`, `rtc.state` (`opening|connecting|connected|suspended|closed|failed`, `transport: "p2p"|"relay"|"unknown"`, `p2pBytes`, `turnBytes`).
- **`0 s` revocation fence:** Every `rtcId` is bound to `(parentChannelId, clientFingerprint, generation, permittedTargets)` and `lastHubPongAt` (`maxAuthAge = 60 s`). On `clients.remove`, hub `4401`, `now - lastHubPongAt > 60 s`, or Plane 1 channel disconnect, `pika-node` **immediately (`0 s`)** drops `desktop-input/1` & `BrowserTab` input, pauses outbound media and `pika-term/1`, releases active leases, and synthesizes `keyup`/`mouseup` for all held keys/buttons (resuming on transient drop within `<= 30 s` only after same-fingerprint Plane 1 re-auth).
- **Single-fingerprint DTLS pinning:** Both endpoints run `verifySdpSingleFingerprint(sdp, dtlsSha256)` requiring `>= 1` `a=fingerprint:` attribute and ensuring **every** session- and media-level `a=fingerprint:` attribute uses `sha-256` matching `dtlsSha256` carried inside Plane 1 `crypto.ts`.
- **`pika-term/1` (`ShellTab` failover):** Ordered reliable DataChannel reusing `term.attach` (`<= 1,000` rows / `<= 512 KiB` bounded snapshot) with monotonic `writerEpoch` and `(writerEpoch, inSeq)` / `term.input_ack` at-most-once input deduplication across Plane 2 ↔ Plane 1 failover.
- **Opt-in `DesktopTab` & `Human Input Lease`:** Governed by `config.json` `desktop: "off" | "view" | "control"` (default `"off"`; configured via `pika-node config set desktop <off|view|control>` or local desktop Settings). Spawns pure-Rust `str0m` `crates/pika-rtc-helper` on demand (`0 MB` idle; codesigned macOS `.app` preserving TCC grants across symlink upgrades). `rtc.control({ mode: "interactive" })` requires `desktop === "control"` and `role === "admin"`, acquires `$PIKA_NODE_HOME/run/leases/desktop.json` (`3 s` in-flight drain, `5 min` idle expiry), pauses **all** `agent_desktop` observation and mutation (`screenshot`, `snapshot`, and both `headed: true` and `headed: false` input calls), and synthesizes `keyup`/`mouseup` on any stall (`> 2 s`), lease release, or teardown.

## 5. Bridge ↔ daemon (unix socket)

The daemon listens on `~/.pika-node/run/daemon.sock` (directory mode 0700). It spawns each terminal with `PIKA_NODE_SOCKET` (that path) and `PIKA_NODE_PANE_ID` (the terminal's `terminalId`) in the environment. The bridge is active only when both are set. Each line is one JSON object (NDJSON), ≤ 1 MiB; a longer line closes the socket.

Bridge → daemon:
- `hello`, first: `{ type: "hello", role: "bridge", paneId, pid, version, protocolVersion }`. An unknown `paneId` answers `{ type: "reply", id: "hello", error: { code: "not_found" } }` and the daemon closes the socket.
- `status`: `{ type: "status", status: BridgeStatus }`, the complete status, latest wins. Its `state` is the root agent as the extension sees it: `busy` from `agent_start` to `agent_settled` (not `agent_end`: retries, compaction, and queued messages follow it), and `waiting` while a `ui_prompt_*` dialog is open. The bridge sends it on connect and after every change, at most every 100 ms, always ending on the latest. A new bridge connection for the same pane replaces the older one.
- `open`: `{ type: "open", id, path, line?, column? }`.
- `diff`: `{ type: "diff", id, path, staged? }`.

Daemon → bridge: `welcome { type: "welcome", version, protocolVersion }`, and `reply` for `open` and `diff` (`result: { delivered: number }`, the number of channels it went to).

**Containment:** the bridge sends absolute paths, resolving relative ones against its session cwd. The daemon resolves the path with `realpath`; for a `diff` of a deleted file, it resolves the parent directory and appends the base name. The resolved path must lie inside one of `config.json`'s `roots`, else `outside_roots`; `open` also requires a regular file (`not_found`, `is_a_directory`). The resolved path is what the UI receives.

The socket admits only the owning user (the directory's mode). Any process of that user may claim any pane, which grants it no more than that user already has.

## 6. ssh fallback

`ssh <node> pika-node attach` connects stdin and stdout to the daemon socket. It sends `{ "type": "hello", "role": "client", "version", "protocolVersion" }` for the client, then passes NDJSON both ways. After the hello, the daemon speaks §4 exactly as on a channel: `welcome` first, then requests, replies, and events, one JSON object per line, ≤ 1 MiB. There is no handshake and no allowlist: ssh authenticates and encrypts. This works without the pika server and is the only route for nodes no browser may reach.

## 7. Versioning and errors

- **Versions:** the outer routing WebSockets live at `/api/node/v1/connect`, `/api/v1/node/connect`, and `/api/relay/v2/connect` and support `?v=2` (`transportVersion: 2`, client-initiated literal `{"type":"ping"}`). The end-to-end and inner protocol version remains **`PROTOCOL_VERSION = 1`** (`hs1.v`, `welcome.protocolVersion`, and the bridge `hello`). `hello.protocolVersions` lists what the daemon speaks. A client that needs a newer version shows "update pika-node". New fields and frame types may be added within a version; anything incompatible bumps it.
- **Health:** `GET {base}/api/health` lists `"nodes"` in `features` when nodes are on.

**Socket close codes:**

| Code | Meaning |
| --- | --- |
| 1001 | server shutting down, or silent for 45 s |
| 1008 | outgoing buffer full (slow reader) |
| 4400 | bad frame (invalid JSON, missing `hello`, malformed payload on a known routing frame, or binary); unknown notification `type`s are ignored without closing the socket, and frames over 2 MiB close with `1008` |
| 4401 | credential or session revoked |
| 4408 | no `hello` within 10 s (node) |
| 4410 | replaced by a newer socket for the same node |
| 4429 | too many nodes, sockets, or channels |
| 4503 | nodes turned off |

**Channel close codes** (`close.code`, `hs_error.code`): `closed` (normal), `node_offline`, `client_gone`, `unknown_node`, `too_many_channels`, `handshake_timeout`, `handshake_failed`, `unsupported_version`, `client_not_allowed`, `client_removed`, `node_key_changed` (client side), `replay`, `out_of_order`, `decrypt_failed`, `rekey_required`, `too_large`, `protocol_error`.

**Inner error codes:** `invalid` (bad params), `unsupported` (unknown request type), `not_found`, `exists`, `conflict`, `too_large`, `permission_denied`, `forbidden` (insufficient `role` or denied sensitive path), `is_a_directory`, `not_a_directory`, `outside_roots`, `exited` (the terminal has exited), `busy` (live terminals use the worktree), `busy_queued` (`MAX_HOST_WORKERS = 32` or low-RAM queue), `origin_unavailable` (`agent.resume` missing/mismatched local `.jsonl`), `limit` (too many terminals, watches, or uploads), `io` (any other OS error, with its `errno` name in `message`).

## 8. Daemon process, OS service supervision, and files

- **Install:** `scripts/install.sh` in `packages/pika-node/` requires Node ≥ 22.19, runs `pnpm --filter @pika/node... install --frozen-lockfile`, runs a native `node-pty` preflight, and records the real path of `node` in `.node-path`. `bin/pika-node` runs `src/cli.ts` with that path and fails with exit 127 if it is gone.
- **OS service supervision (`pika-node service install [--dry-run]`):** Installs `pika-node` as an independent user-level background service so quitting `apps/desktop` (`⌘Q`) never kills active agent runs:
  - **macOS:** `launchd` LaunchAgent (`~/Library/LaunchAgents/...plist`).
  - **Linux:** `systemd --user` unit (`Restart=always`), checking `loginctl show-user $USER -p Linger` and surfacing `loginctl enable-linger` guidance in Workspace when `Linger=no`.
  - **Windows:** Task Scheduler (`schtasks /SC ONLOGON`).
  - **Container / headless fallback:** reports container foreground mode (`pika-node run`).
- **Commands:** `start` (detached; waits until the socket answers), `stop` (SIGTERM: disposes workers and hangs up PTYs, then exits), `status` (exit 3 when not running), `run` (foreground), `attach` (§6; starts the daemon when none runs), `clients [list|add|remove]`, `identity` / `fingerprint`, `join <url>` (reads `pkt_<secret>.<adminSpkiSha256>` from prompt/stdin, never `argv`), `server <url>` (credential on stdin or `PIKA_NODE_CREDENTIAL`), `server clear`, `service install [--dry-run]`, `upgrade [--force]` (Ed25519 + monotonic `buildNumber` from independent release origin), and `config set desktop <off|view|control>`.
- **Lifetime:** the daemon never exits on its own, with or without terminals or agents; only `stop` (or SIGTERM/SIGINT) ends it. It ignores SIGHUP and logs uncaught exceptions so one bad handler does not kill running sessions.
- **Files:** `$PIKA_NODE_HOME` (default `~/.pika-node/`, mode `0700`) holds `config.json` (including `desktop: "off" | "view" | "control"`, `buildNumber`, `releaseUrl`), `identity.json` (`0600`), `clients.json` (`0600`, with `role: "admin" | "member"`), `pending.json`, `agents.json` (session catalog), `agent/auth.json` (`0600`, `proper-lockfile` guarded), `pika/` (per-stream upload cursors & spool), `daemon.log`, `logs/<terminalId>.log`, `uploads/`, and `run/` (mode `0700`): `daemon.sock`, `daemon.pid`, `state.json`, `relay-dedupe.json` (`0600`), and `leases/{desktop.json, browser-<sessionId>.json}`.
- **Socket bind:** a socket file nobody answers on is stale and is replaced under `run/daemon.sock.lock`, so two daemons starting at once cannot both bind; a daemon that finds another one answering exits.
- **Server link:** connects with `?v=2` client-initiated `{"type":"ping"}`, reconnects with exponential backoff from 1 s to 60 s (straight to 60 s after 4401 or 4410), and treats 45 s without a frame as dead.
