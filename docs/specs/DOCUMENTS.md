# Pika Documents Specification

This page specifies the **`Document`** resource defined in [DOMAIN.md](./DOMAIN.md). UI layout and card grammar live in [DESIGN_SYSTEM.md](./DESIGN_SYSTEM.md); client-side unsent write durability lives in [outbox/contract.md](./outbox/contract.md).

**In one sentence:** `Document` unifies product mental model, review UX, and permission actions (`doc:read`, `doc:comment`, `doc:propose`, `doc:edit`) across **two explicit storage backings (`backing: "cloud" | "local"`)** without ever conflating Yjs `DocumentDO` persistence with local filesystem/Git persistence.

## 1. Two Backings, Strictly Separated

| Backing | Canonical URN | Authoritative Store | Live Transport | Supported Scope |
| --- | --- | --- | --- | --- |
| **`cloud`** | `doc:cloud:<id>` | `workers/pika-docs` (`DocumentDO` SQLite + R2 `DOCUMENT_ASSETS`, indexed by `LibraryDO`) | `DocumentDO` WebSocket (`{"t":"ping"}`/`{"t":"pong"}` auto-response; `15 min` `MAX_SOCKET_AGE_MS` auth re-check) | All 7 cloud modes (`text`, `table`, `slides`, `diagram`, `typst`, `latex`, `web`) |
| **`local`** | `doc:local:<nodeId>:<path>` | Physical `Node` filesystem & Git checkout (`packages/pika-node/src/local-review.ts`, `review-worktree.ts`, `review-folder.ts`) | E2E `NodeSocket` (`files` / review RPCs) + OS `fs.watch` on file/dir & `.git/HEAD` | UTF-8 repository text files (`<= 512 KiB`, no NUL) and multi-file review folders |

**Hard boundary invariant:** Never synchronize a local Git file into a Yjs `DocumentDO`, and never treat a `DocumentDO` as a Git checkout. On `local` documents, client-side `Y.Doc` buffers in `apps/web/src/documents/files/` are strictly ephemeral view state over `EditorStore` tabs, never a persistence layer.

## 2. Modes & Type Modules

Cloud modes are registered once in `workers/pika-docs/src/served.ts` (`DOCUMENT_TYPES` in `packages/documents/src/types.ts`). Unknown future types are listed by `LibraryDO` and tolerated cleanly by older clients (listed, cannot be opened).

| Mode | Package(s) | Cloud Storage Model | Preview / Auxiliary Engine |
| --- | --- | --- | --- |
| `text` | `@pika/docs-text` | Yjs document (`DocumentDO` `records`/`blobs`/`log`) | Rich text + `@pika/docs-text/merge` diff/hunks |
| `table` | `@pika/docs-table`, `@pika/docs-script` | `DocumentDO` SQLite tables (`TableAuthority`: `table`/`board` views, chunked CSV import/export) + Yjs `text` pages per row (`PAGE_MODULE`) | Client grid/board |
| `slides` | `@pika/docs-slides`, `@pika/docs-canvas` | Yjs canvas deck + R2 `DOCUMENT_ASSETS` | `workers/pika-raster` (`WorkerEntrypoint` RPC PNG render, `<= 1 MiB`) |
| `diagram` | `@pika/docs-diagram`, `@pika/docs-canvas` | Yjs multi-page diagram + R2 `DOCUMENT_ASSETS` | `workers/pika-raster` (`WorkerEntrypoint` RPC PNG render, `<= 1 MiB`) |
| `typst` | `@pika/docs-source`, `crates/typst-wasm` | Yjs source + R2 assets | Client WASM Typst compiler |
| `latex` | `@pika/docs-source`, `packages/pika-node/src/latex/` | Yjs source (or local checkout folder) | Confined pinned Tectonic on connected `pika-node` (§6) |
| `web` | `@pika/docs-source` | Yjs HTML/web source | Sandboxed preview |

## 3. Where Each Fact Lives, and Nowhere Else

| Fact | Its only authoritative place | Notes |
| --- | --- | --- |
| Cloud content (Yjs modes), comments, proposals, versions, command receipts | `DocumentDO` SQLite (`records`, `1 MiB`-chunked `blobs`, `log` in `workers/pika-docs/src/sql-storage.ts`) | Single-writer per `(uid, docId)`; idempotent owner commands keyed by client `entryId` |
| Cloud `table` rows, schema, views, CSV import staging | `DocumentDO` SQLite (`TableAuthority` in `workers/pika-docs/src/table-host.ts`) | Per-row rich pages stored as Yjs `text` docs in the same `DocumentDO` |
| Cloud binary assets & rendered outputs | R2 `DOCUMENT_ASSETS` under `assetPrefix(uid, id)` | Retryable ordered purge (`DocumentDO.purge` deletes SQLite first, then iterates R2 pages); active `DocumentDO` alarms run fail-closed mark-and-sweep of unreferenced 64-hex asset objects past `UNREFERENCED_ASSET_GRACE_MS` (`24 h`), never touching `<prefix>output` (`workers/pika-docs/src/asset-gc.ts`) |
| Owner document catalog, create reservation, Trash/GC, & live socket index | `LibraryDO` (`documents(state: creating \| ready \| trashing \| trashed \| restoring \| deleting, trashed_at, transition_at)`, `live` table in `workers/pika-docs/src/library-do.ts`) | 30-day soft-delete Trash window (`DOCUMENT_TRASH_RETENTION_MS`); alarm auto-purges expired `trashed` (`>= 30 d`), interrupted `deleting`, and abandoned `creating` (`> 60 min`) rows |
| Document folder (path such as `Research/Graphs`; `""` = root) | `LibraryDO` (`documents.folder`, a column of its own) | Never in the stored `summary`, because `DocumentDO` does not know it; only list, Trash list, and restore add `DocumentSummary.folder` (absent at the root) |
| Index of links, tags, & past titles of Cloud documents | `LibraryDO` (`document_links`, `document_tags`, `document_past_titles` in `workers/pika-docs/src/link-index.ts`) | Links and tags are derived by `DocumentDO` from live `text` content and replaced as a whole; past titles (last 20 per document) are recorded by `LibraryDO` when a title changes (§4) |
| Agent slide/diagram PNG snapshots | Ephemeral output of `workers/pika-raster` (`env.PIKA_RASTER.picture(...)`) | Private `WorkerEntrypoint` Service Binding; zero HMAC; `200..2048 px`, `<= 1 MiB` PNG |
| Local file/folder content & Git history | Owner's Git checkout on `pika-node` | Never mutates owner's Git index, stash, or branch |
| Isolated local Review copies & branch/inode receipts | `<git-common-dir>/pika/review/<uuid>/tree` + `$PIKA_NODE_HOME/file-review.json` (`0.11.0`: `pika/worktrees/review/<id>` + `node.sqlite`) | Tree identity verified by `ino:birthtimeNs`; Git hooks and smudge/clean filters disabled |
| Unsent owner edits, comment drafts, & local file remarks | Browser `@pika/outbox` (`doc:<id>` for cloud, `file:["<node>","<path>"]` for local; `apps/web/src/documents/fileRemarks.ts`) | Web Locks + IndexedDB + `localStorage` copy; invisible to agents/bots until sent |
| LaTeX toolchain, package cache, & build directories | `pika-node` `$PIKA_NODE_HOME/tools/tectonic` & `$PIKA_NODE_HOME/latex` | Pinned Tectonic `0.17.0` + sealed bundle; keeps last 20 documents / 12 outputs |

## 4. Lifecycle, Auth, & Write Modes (`Direct` vs. `Review`)

### Cloud Lifecycle & Auth (`workers/pika-docs`)

- **Idempotent create, 30-day Trash soft-delete, & retryable ordered purge:** Creation reserves `(uid, request) -> docId` in `LibraryDO` (`state = 'creating'`), initializes `DocumentDO.init`, then publishes `summary` (`state = 'ready'`). Owner-only Trash & purge routes:
  - `DELETE /documents/:id` (default soft delete): fences `ready -> trashing` (persisted + retry alarm armed BEFORE the cross-DO RPC) then `trashing -> trashed` with `trashed_at`, marks `DocumentDO` trashed (closing live sockets with `4404` and blocking reads/writes/agents with `410 deleted` while keeping SQLite and R2 intact), hides the document from active `GET /documents`, and arms `LibraryDO.alarm()` for `trashed_at + DOCUMENT_TRASH_RETENTION_MS` (`30 d`). Delayed `LibraryDO.update()` never resurrects a `trashed`, `trashing`, `restoring`, or `deleting` row.
  - `GET /documents?trashed=1` and `GET /documents/trash`: owner-only paginated Trash listing (`trashedAt`, `purgeAt = trashedAt + DOCUMENT_TRASH_RETENTION_MS`, optional `query`/`cursor`/`limit`).
  - `POST /documents/:id/restore`: fences `trashed -> restoring` (persisted + retry alarm armed BEFORE the cross-DO RPC; `restoring` rows are excluded from expiry purge), clears `trashed` state in `DocumentDO`, and returns the document to `ready` (`200 DocumentSummary`, idempotent if already active). `LibraryDO.alarm()` reconciles interrupted `trashing`/`restoring` transitions idempotently, so a lost RPC reply can never leave the catalog pointing at a purged or still-trashed document.
  - `DELETE /documents/:id?permanent=1` and `POST /documents/:id/purge` (`409 conflict` on active docs unless already in Trash; `POST /purge` also accepts an optional JSON `{ expectedTrashedAt }` and answers `409 conflict` when the row's `COALESCE(trashed_at, changed_at)` no longer matches, guarding a stale confirmation dialog): executes a **retryable ordered purge** — `LibraryDO` marks `state = 'deleting'` immediately, `DocumentDO.purge` deletes SQLite first (stopping all reads/writes) and then iterates R2 `DOCUMENT_ASSETS` pages, and `LibraryDO` removes its catalog row; `LibraryDO.alarm()` transitions expired `trashed` (`>= 30 d`) rows to `'deleting'` and retries any interrupted purge.
- **Periodic active-document R2 asset mark-and-sweep (`workers/pika-docs/src/asset-gc.ts`):** `DocumentDO.alarm()` periodically scans active (non-trashed) documents and reclaims unreferenced R2 `DOCUMENT_ASSETS` objects strictly older than `UNREFERENCED_ASSET_GRACE_MS` (`24 h`), removing SQLite `records(kind='asset')` rows first and then deleting the R2 keys. The synchronous scanner walks live Yjs roots, all non-asset `records`, all `blobs` (including decoded `base`, `version:*`, `page-past:*`, and grouped `page:<rowId>`/`page:<rowId>:<n>` Yjs states), chunked `log` history, and all `tbl_*` tables (preserving live content, version history, proposals, comments, revert log, table cells, and non-asset keys such as `<prefix>output`), skips concurrent uploads, and **fails closed** (zero deletions) on any scan, Yjs decode, or R2 metadata error.
- **Auth & revocation:** Private `Edge → Docs` and `Conv → Docs` (`conv-wrangler.toml.tftpl:38`, `Conv/documents.ts:105–122`) Service Binding calls trust reconstructed outbound identity headers (`X-Pika-Docs-Scope`, `X-Pika-Docs-Actor`, `X-Pika-Docs-Max-Effect`, `X-Pika-Docs-Expected-Agent-Writes` — `Edge` builds fresh allowlisted outbound headers after route-specific authentication rather than stripping globally at ingress, `Conv → Docs` obtains concrete Rust decisions from `PikaDO` before argument-dependent Bot doc mutations or routes them through `PikaDO`, and CI/deploy gates forbid `workers_dev = true` / `preview_urls = true` public routes on `workers/pika-docs`). During `Docs → Conv → Edge` mixed-version rollout, new `Docs` continues accepting legacy scope-only requests for literal **`owner`**, **`node:<id>`**, and **`conversation:<id>`** scopes (`crates/pika-backend/src/docs_auth.rs:17–20`, `workers/pika-docs/src/auth.ts:50–54`) lacking `X-Pika-Docs-Actor`/`X-Pika-Docs-Max-Effect` (so `0.10.0` Edge's local Agents and Cloud Conversations retain document tools until `0.11.0` Edge deploys), and MUST NEVER grant Bot access when those headers are absent. Outbound `Docs → Edge` calls to public-target `pika-edge` reuse `main`'s existing `Conv → Edge` HMAC (`crates/pika-backend/src/cloud_auth.rs:120–145`, [`DOMAIN.md`](./DOMAIN.md) §6). Owner sign-out invokes `DELETE /u/:uid/connections` -> `LibraryDO.disconnectAll(uid)`, closing open document WebSockets with `4408` (`CLOSE_CHECK_AGAIN`); each `DocumentDO` also sweeps sockets every `15 min` (`MAX_SOCKET_AGE_MS`).
- **Agent tool contract:** Agent endpoints (`AGENT_ACTIONS = read | script | edit | comments | reply | assets | output` plus `GET picture` and `GET links`, `CONTENT_JSON_BYTES = 12 MiB`) derive deterministic idempotency keys from `(sessionId, requestId)`. Script replies execute inside the same atomic `step` transaction as the edit — a refused reply rolls back the entire edit.

### Document Folders, Links, & Graph (`LibraryDO`)

- **Document folder:** A path that files a Cloud document in the owner's library (`normalizeFolder`: case-sensitive, `<= 8` levels, `<= 200` characters). It is not the physical `Folder` (non-Git local root) of [DOMAIN.md](./DOMAIN.md) §2 and grants no permission. It exists only while a `ready` document is in it. Renaming one takes along the folders below it and documents in Trash.
- **Stored form of a link:** `[Title](doc:cloud:<id>#<heading>)` once resolved, `[[Title#Heading|Alias]]` until then (`packages/docs-text/src/wikilink.ts`). `LibraryDO` never rewrites content; an editor replaces `[[Title]]` when the owner follows it or picks a document.
- **Derivation:** `DocumentDO` extracts links and tags from the live Markdown of `text` documents only (never from proposals or comments; `<= 2,000` links and `<= 200` tags per document) and sends them with the coalesced catalog push about `1 s` after an edit, if their hash changed. It counts them as told only after `LibraryDO` confirms that hash; a failed or refused push is repeated after `60 s`.
- **Resolution when asked:** A link by title leads to the one `ready` document with that title (`normalizeTitle`: case and amount of white space do not count), or else to the one that had it before. With several candidates it stays unresolved with `ambiguous: true`. Renaming, trashing, and restoring therefore rewrite no link rows.
- **Lifecycle:** Rows stay while a document is in Trash, and every answer covers `ready` documents only. Restore sends the links again; purge deletes the rows in the same transaction as the catalog row. A link by id to a document that is not `ready` has `resolved: false` and keeps `targetDocId`.
- **Backfill:** `LibraryDO.alarm()` asks `text` documents from before the index for their links, 10 every `2 s`; one that does not answer is asked again after `10 min`, doubled up to `24 h`. `graph` reports `backfillPending: true` until all `ready` documents are indexed.
- **Bounds:** `graph` and `links` are bounded in bytes and rows, documents changed last first, and set `truncated: true` when something is left out; every edge still has both of its ends in the answer. Links and tags beyond the per-document limits are never indexed and do not set it. `folders` and `resolve` have no bound but the `5,000` documents per owner.

| Route (owner: below `/api/v1/documents`) | Answer |
| --- | --- |
| `GET /?folder=&tag=` | Document list, filtered; a folder includes those below it, and an empty `folder` is the root alone |
| `GET /folders` | `{ folders }`: paths with the number of documents right in each |
| `POST /folders/rename` `{ from, to }` | `{ updated }`, without documents in Trash; an empty `to` moves the content to the root |
| `PATCH /:id/folder` `{ folder }` | `{ id, folder }` |
| `GET /resolve?title=` | `{ matches }`: every document the title can mean, `matchedBy: "title"` before `"past_title"` |
| `GET /:id/links?depth=1\|2` | Outgoing links, backlinks with snippets, and tags; `neighbors` only with `depth` |
| `GET /graph` | Nodes, edges, unresolved targets, folders, and tags of the library |
| Agent: `GET /api/node/agent/documents/:id/links?depth=1\|2` | As for the owner, `depth` 1 by default (tool `document_links`) |

`document_links` runs under the existing `doc:read`, without a permission of its own, and its snippets quote other documents of the owner. Being a `GET`, it is open to a Bot without a document effect (`Reader`): `workers/pika-docs` accepts a missing `X-Pika-Docs-Max-Effect` from a Bot only for `GET` in agent scope. Agents have no route for folders, `resolve`, or `graph`.

### `Direct` vs. `Review`

Every document supports `agentWrites: "direct" | "review"` (`supportsReview` covers all 7 cloud modes; local review covers Git-backed files and folders):

1. **`Direct` (`agentWrites = "direct"`):** Agent edits apply immediately to the live document (cloud) or real file (local) with zero right-margin `Keep / Revert` review cards and no amber pending-change approval pill in the bar. In an open cloud document, live Direct edits surface a calm, undoable notice (`change.revert` / `change.undoRevert`) and remain undoable or restorable in `History` (`RecentDecisions` and versions). Right-margin review/approval cards belong strictly to `Review` mode proposals (`Accept` / `Reject`) and comments.
2. **`Review` (`agentWrites = "review"`):** Nothing enters the live document or owner's file until the owner accepts it (`proposal.accept` / `proposal.reject` / `proposal.reopen`; `Proposed` previews merged proposals read-only):
   - **Cloud (`DocumentDO`):** Agent edits and scripts materialize as `Proposal` records (`state: "open" | "settled" | "withdrawn"`). Agent reads overlay the agent's own open proposals so follow-up edits compose cleanly.
   - **Local (`LocalReview`):** `packages/pika-node/src/local-review.ts` routes agent writes into an isolated detached Git worktree (`review-worktree.ts`). Tree paths and deletion receipts are never accepted from requests or checkouts; every Git invocation disables repo hooks (`NO_HOOKS`, `withoutNamedHooks`) and smudge/clean filters (`GIT_LFS_SKIP_SMUDGE=1`). Acceptance merges hunks via `@pika/docs-text/merge` and fails closed if the checkout/branch changed (`!continuedCheckout`), a file was deleted/renamed (blocking dangling-symlink recreation), or the copy's `ino:birthtimeNs` identity drifted.
3. **Server-attested `Actor` & atomic effect enforcement (`0.11.0`):** `workers/pika-docs` derives `Actor` (`human:owner` or `bot:<botId>`) strictly from private Service Binding identity headers built by `Edge`/`Conv` (`X-Pika-Docs-Scope`, `X-Pika-Docs-Actor`), never trusting caller JSON body fields. For Node-originated tool calls, `pika-node` injects authenticated turn-specific **`(pairingId, sessionId, controllerGen, issuingAdmissionId, botEpoch)`** attribution and `PikaDO`/Edge resolves the exact controller, issuing turn, and scoped effect BEFORE forwarding to `DocumentDO`. Every Bot `document_edit` / `document_script` carries `{ maxPermittedEffect: "propose" | "edit", expectedAgentWrites }` enforced atomically inside `DocumentDO` after async script preparation (`409 mode_mismatch` / `403 forbidden` on mode drift).

## 5. Draft Privacy & Comment Delivery Invariant

- **Owner drafts are invisible to agents and bots until explicitly sent.**
  - In `DocumentDO` (`packages/documents/src/authority-base.ts`), `agentComments` and `scriptComments` filter owner `ThreadMessage`s strictly to those carrying a `batchId`. Unbatched owner messages are never returned to any agent or bot.
  - On local files, remarks live exclusively in browser `@pika/outbox` under `file:["<node>","<path>"]` (`apps/web/src/documents/fileRemarks.ts`) and never appear in `doc:...` listings or agent context until bundled into an explicit prompt.
- **Exact-message `batch.quickSend` (`0.11.0`):** Legacy `batch.create({ batchId, threadIds, to })` sweeps every unbatched owner message in `threadIds`. For single-comment quick-send / `@bot` mentions, `0.11.0` requires atomic **`batch.quickSend({ batchId, to, items: Array<{ threadId, messageId, messageUid, revision }>, note? })`**, where `messageUid` is an authority-issued non-repeating message creation identity that survives `CommentThread` deletion/recreation (with one-time backfill of deterministic legacy UIDs for existing messages) and `revision` is a monotone integer bumped on every message edit. `DocumentDO` computes `commandDigest` **inside authority** over `(docId, to, sorted(items), note)`, checks existing `batchId` duplicates **before** consumed-draft validation (`409 batch_conflict` on digest mismatch), and batches **only** those exact `(threadId, messageId, messageUid, revision)` messages (`409 revision_conflict` on drift or delete/recreate), ensuring unrelated or concurrent private drafts are never disclosed.
- **Target-separated durable announcement (`0.11.0`):** Delivery paths are split strictly by recipient target:
  - **Cloud targets (`to.conversationId` / `to.botId`):** `DocumentDO` stores the frozen canonical announcement with the batch, pre-arms its recovery alarm, commits `batch_deliveries` in the **same** SQLite transaction as `batch.create` / `batch.quickSend`, and delivers via the Unified Internal Admission Contract using the hashed 43-char occurrence key **`occurrenceId = sha256_b64url(docId + "\0" + batchId).slice(0, 43)`**. Before the first send, `DocumentDO` calls `POST /__internal/doc-batch-recipient` (find or create the conversation, wait until active; it admits nothing and may repeat after a lost reply), writes the returned id on `batch_delivery.recipient`, and every attempt sends to exactly that id (`to.conversationId`), archived or not. A conversation that is deleted, released or sealed ends the delivery as `failed` with one `doc_mention` Needs-you item and no second recipient; transient errors retry as before. A repeated occurrence with a changed envelope that answers `409 digest_mismatch` proves a receipt exists and counts as delivered; `discardedStaleEpoch` (a `200` or mapped `409 stale_bot_epoch`) is not delivered and ends visibly. Pre-upgrade tried rows without a stored recipient reuse exactly one existing active conversation older than the batch (archived included) or fail without creating one; never-tried rows are treated as new. During a Worker deployment a missing recipient route (`404 not_found`) waits and retries, never falling back to the old admit-only path. Only an explicit `{ admitted: true, submissionId }` receipt (or the digest-mismatch receipt proof) marks `batch.delivery = "announced"` — reads, client ACKs, and generic conflicts never settle cloud delivery.
  - **Node targets (local `Agent` on `pika-node`):** Remain strictly on the existing Relay delivery path (`packages/documents/src/http.ts:146–165`, routing by `to.sessionId` with optional `to.agentId` at `packages/documents/src/types.ts:15–21`), resolving composite `(nodeId, agentId)` to the Agent's current live `sessionId` at send time and never sharing cloud delivery settlement state.

## 6. LaTeX Compilation on `pika-node`

- LaTeX never compiles inside Cloudflare Workers. `packages/pika-node/src/latex/` (`service.ts`, `toolchain.ts`, `confine.ts`, `folder.ts`) compiles both cloud `latex` documents and local checkout folders using pinned **Tectonic `0.17.0`** and a pinned sealed `tlextras-2022.0r0` bundle under `$PIKA_NODE_HOME/tools/tectonic` (never the host's system TeX).
- The engine executes confined with **no network** (`SEALED_BUNDLE_URL`); when a missing package is requested, the daemon halts the engine, fetches verified package files itself, and restarts cleanly.
- Hard resource & path caps: `MAX_ENGINES = 2`, `120 s` CPU / `100 MiB` output file / `2048 MiB` RAM per run, `15 min` total including fetches (`MAX_FETCHES = 300`), and `assertAllowedNodePath` enforcement (`$PIKA_NODE_HOME` / `~/.pi/agent` denied) on `latex.compileFolder`.

## 7. Shared Contract vs. Non-Shared Invariants

- **Shared across `cloud` and `local`:**
  - Domain noun (`Document`), IAM permission actions (`doc:read`, `doc:comment`, `doc:propose`, `doc:edit`), and `Direct` / `Review` semantics.
  - UI grammar ([DESIGN_SYSTEM.md](./DESIGN_SYSTEM.md)): one right-hand column of cards strictly for open comments and `Review` proposals (`Accept` / `Reject`; dashed = proposed, amber = open comment), `History` for versions, settled decisions, and recent undoable Direct edits, and shared mode viewers (`MODE_LOADERS`). In LaTeX/source `Split` view, comments and proposals anchor to `SourceEditor`'s built-in 48 px right-edge line strip (`notesHost`, opening cards over the preview with `noteSide: "right"` on hover/click/active), using the wide 260 px margin column only in `source` or `preview` views.
  - Pure libraries: `@pika/docs-text/merge`, `@pika/docs-source`, and `@pika/outbox` window locks/claim semantics.
- **Strictly non-shared:**
  - Storage & authority (`DocumentDO` + R2 vs. local filesystem/Git worktrees).
  - Real-time transport (`DocumentDO` WebSocket vs. E2E `NodeSocket` + OS file watchers).
  - Anchor persistence (Yjs relative positions vs. quote-based re-anchoring on file reload via `followPlaces`).
  - Deployment boundary: `workers/pika-docs` and `workers/pika-raster` are Cloudflare-only; standalone `crates/pika-server` serves local `pika-node` review only (no Cloud Documents proxy).

## 8. Planned `0.11.0` Cleanups

1. **Consolidate local review state:** Move `$PIKA_NODE_HOME/file-review.json` into `$PIKA_NODE_HOME/node.sqlite` and relocate review worktrees under `<git-common-dir>/pika/worktrees/review/<id>` behind one shared `isManagedWorktree` predicate.
2. **Extract a thin shared `DocumentFrame` / `ReviewColumn` shell:** Share bar, notice, and review-column orchestration between `apps/web/src/documents/OpenDocument.tsx` and `OpenFile.tsx` while keeping storage adapters strictly separate.
3. **One diff engine:** Retire the bespoke Myers diff in `apps/web/src/nodes/workspace/reviewComments.ts` in favor of `@pika/docs-text/merge`.
