# Cloudflare Edge Infrastructure (Terraform + Wrangler)

This directory provisions Pika's persistent Cloudflare infrastructure using an **Option A** split:

- **Terraform** (`deploy/terraform/`, Terraform `>= 1.10`, `cloudflare/cloudflare` `~> 5.0`) manages persistent resources:
  - R2 object bucket (`pika-objects`) and optional preview bucket (`pika-objects-preview`), each with a 24h incomplete-multipart lifecycle rule (`cloudflare_r2_bucket_lifecycle`, RFC-001 §5.4)
  - Cloudflare Queues (`pika-jobs` and dead-letter queue `pika-jobs-dlq`)
  - Optional Workers Custom Domain (`cloudflare_workers_custom_domain`, disabled by default until after the first deploy)
  - Optional Cloudflare Realtime TURN Key ID (`cloudflare_turn_key_id` → `PIKA_TURN_KEY_ID`, RFC-005 §3.2), optional `pika-tail` consumer (`enable_tail_worker` → `tail_consumers` + `tail_wrangler_toml`, RFC-006 §3.1.3), and optional Cloud Conversations Worker (`enable_cloud_conv` → dedicated `PIKA_CLOUD_JOBS` queue + DLQ, `PIKA_CONV` Service Binding, 15-minute Cron Trigger, and `conv_wrangler_toml`, RFC-010 §4.2.1 & §4.2.6)
  - Single-source-of-truth `wrangler_toml` (plus `tail_wrangler_toml` and `conv_wrangler_toml`) outputs rendered from `templates/` (no `local_file` resource)
- **Wrangler** (`scripts/deploy-edge.sh`) syncs `workers/pika-edge/wrangler.toml` (plus `workers/pika-tail/wrangler.toml` and `workers/pika-conv/wrangler.toml` when enabled) from Terraform remote state, builds `apps/web/dist`, and executes the deterministic deployment DAG (first-time `E₀` bootstrap via Cloudflare REST API probe if missing → `workers/pika-tail` → `workers/pika-conv` → `workers/pika-edge`).
- **Secret rotation** (`scripts/rotate-cloud-conv-secret.sh`) performs resumable 3-phase dual-key HMAC rotation across `workers/pika-edge` and `workers/pika-conv` with an active deploy lock and Edge-aggregated `/__internal/cloud-conv/auth-status` fingerprint verification.
- **Credential layer** (`scripts/with-secrets.sh`, `scripts/tf-edge.sh`, `scripts/deploy-edge.sh`) resolves scoped 1Password `op://...` references from a gitignored repo-root `.env.op` locally while strictly bypassing 1Password in CI.

## Prerequisites

1. **Cloudflare account & plans**
   - **Workers Paid** plan (required for SQLite Durable Objects, Queues, and `[limits] cpu_ms = 300000`).
   - **Cloudflare R2** enabled on the account.
2. **Local tools**
   - Terraform `>= 1.10` (or OpenTofu)
   - `wrangler` (`pnpm add -g wrangler` or `npm install -g wrangler`)
   - Node `>= 22.19`, `pnpm >= 10`
   - Rust `>= 1.92`, `rustup target add wasm32-unknown-unknown`, and `cargo install worker-build`
   - Optional (recommended for local secret loading): 1Password CLI (`op`, e.g. `brew install --cask 1password-cli`) signed in or integrated with the 1Password desktop app
3. **Scoped Cloudflare API Token (`CLOUDFLARE_API_TOKEN`)**
   - Create a custom API token with only these permissions:
     - `Account > Workers R2 Storage > Edit`
     - `Account > Queues > Edit`
     - `Account > Workers Scripts > Edit`
     - `Account > Account Settings > Read`
   - If setting `custom_domain` (`PIKA_CUSTOM_DOMAIN`), also grant zone-scoped permissions for your target zone:
     - `Zone > Workers Routes > Edit`
     - `Zone > DNS > Edit`
     - `Zone > SSL and Certificates > Edit`
4. **R2 S3 API Token (`R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`) for Terraform state & Cloud Conversations ops state**
   - In Cloudflare Dashboard → **R2** → **Manage R2 API Tokens**, create an **Object Read & Write** token scoped to the Terraform state bucket (`pika-tfstate`) — and, if deploying Cloud Conversations (`enable_cloud_conv = true`), either also grant access to `PIKA_CLOUD_DEPLOY_STATE_BUCKET` (default: `r2_bucket_name`, e.g. `pika-objects`), set `PIKA_CLOUD_DEPLOY_STATE_BUCKET=pika-tfstate`, or provide a separate bucket-scoped token via `PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID` / `PIKA_CLOUD_DEPLOY_R2_SECRET_ACCESS_KEY`.
   - `scripts/tf-edge.sh` and `scripts/deploy-edge.sh` automatically map `R2_ACCESS_KEY_ID` → `AWS_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` → `AWS_SECRET_ACCESS_KEY` when the `AWS_*` vars are not already set.

## Local 1Password (`.env.op`) vs CI Environment Variables

Pika uses the **same variable names** across local 1Password and GitHub Actions so local and CI workflows stay aligned 1-for-1:

| Environment | Credential source | How it works |
| --- | --- | --- |
| **Local (1Password)** | Gitignored repo-root `.env.op` (copied from `.env.op.example`) | Stores **only** `op://Pika/...` secret references (zero plaintext secrets). `scripts/tf-edge.sh` and `scripts/deploy-edge.sh` automatically wrap via `scripts/with-secrets.sh --scope cloudflare`, resolving only missing Cloudflare/R2 keys via `op run` without writing secrets to disk. |
| **Local (manual env)** | Shell environment variables + optional `backend.hcl` / `terraform.tfvars` | If `.env.op` does not exist, all matching env vars are already exported, or `--no-op` / `PIKA_NO_OP=1` is set, `op` is never invoked. Existing non-empty shell env vars always take precedence over `.env.op`. |
| **CI (GitHub Actions)** | Repository Secrets & Variables (`.github/workflows/deploy-cloudflare.yml`) | Whenever `CI=true`, `CI=1`, or `GITHUB_ACTIONS=true` is set, `scripts/with-secrets.sh`, `scripts/tf-edge.sh`, and `scripts/deploy-edge.sh` strictly bypass 1Password and never invoke `op`. |

### Setting up `.env.op` locally

```bash
cp .env.op.example .env.op
```

Edit `.env.op` (gitignored) so the Cloudflare section points to your 1Password vault/items (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `TF_STATE_BUCKET`, plus optional `TF_STATE_KEY`, `CLOUDFLARE_ZONE_ID`, `PIKA_CUSTOM_DOMAIN`, `PIKA_AUTH_PASSWORD_HASH` / `PIKA_AUTH_PASSWORD`).

You can verify what `with-secrets.sh` will resolve without invoking `op` or running a command:

```bash
./scripts/with-secrets.sh --scope cloudflare --dry-run -- env
```

## 1. Create the Terraform State R2 Bucket (One-Time)

Remote state uses Terraform `>= 1.10`'s native S3 backend lockfile (`use_lockfile = true`) directly on Cloudflare R2—no separate bootstrap Terraform stack or DynamoDB table is needed. Create the state bucket once:

```bash
./scripts/with-secrets.sh --scope cloudflare -- wrangler r2 bucket create pika-tfstate
# or without 1Password (with CLOUDFLARE_API_TOKEN exported):
wrangler r2 bucket create pika-tfstate
```

## 2. Configure Backend and Variables

- **With `.env.op` (recommended):** No separate `backend.hcl` or `terraform.tfvars` is required for standard deployments. `scripts/tf-edge.sh` maps:
  - `R2_ACCESS_KEY_ID` → `AWS_ACCESS_KEY_ID`
  - `R2_SECRET_ACCESS_KEY` → `AWS_SECRET_ACCESS_KEY`
  - `CLOUDFLARE_ACCOUNT_ID` → `TF_VAR_account_id`
  - `CLOUDFLARE_ZONE_ID` → `TF_VAR_zone_id`
  - `PIKA_CUSTOM_DOMAIN` → `TF_VAR_custom_domain` *(setting it automatically attaches the custom domain; pass `TF_VAR_custom_domain=""` on initial bootstrap if it's already in `.env.op`)*
  - `PIKA_TURN_KEY_ID` → `TF_VAR_cloudflare_turn_key_id`
  - `PIKA_TAIL_INGEST_SECRET` → sets `TF_VAR_enable_tail_worker=true` when non-empty *(the secret value itself is never passed to Terraform or stored in state)*
  - `PIKA_CLOUD_CONV_INFRA_ENABLED` / `PIKA_CLOUD_CONV_{ENABLED,ACCEPT_NEW,PAUSE_EXEC,DRAIN_MODE,INSECURE}` → mapped to `TF_VAR_enable_cloud_conv` and `TF_VAR_pika_cloud_conv_*` consistently with CI (validated against invalid flag combinations in Terraform)

  On `./scripts/tf-edge.sh init`, when `TF_STATE_BUCKET` and `CLOUDFLARE_ACCOUNT_ID` are set (and you do not pass `-backend=false` or `-backend-config`), it automatically passes `-backend-config` for `bucket`, `key` (`${TF_STATE_KEY:-pika/edge/terraform.tfstate}`), and the R2 S3 endpoint.

- **Without `.env.op` (or to customize optional resource names/vars):** Copy the example files (both targets are gitignored) and fill in your Cloudflare Account ID:

```bash
cp deploy/terraform/backend.hcl.example deploy/terraform/backend.hcl
cp deploy/terraform/terraform.tfvars.example deploy/terraform/terraform.tfvars
```

Leave `custom_domain` unset for the initial bootstrap so Terraform does not try to attach a custom domain before the Worker script exists.

## 3. Initial Provisioning (`terraform apply`)

### Option A: Local 1Password wrapper (`scripts/tf-edge.sh`, recommended)

```bash
./scripts/tf-edge.sh init
./scripts/tf-edge.sh plan
./scripts/tf-edge.sh apply
```

If you also keep a local `deploy/terraform/backend.hcl` or `terraform.tfvars`, explicit flags still work seamlessly (e.g. `./scripts/tf-edge.sh init -backend-config=backend.hcl`). Pass `--no-op` to bypass `.env.op`.

### Option B: Manual environment variables (without 1Password)

Export your tokens via environment variables (never commit secrets or put them in `.tfvars` / `backend.hcl`):

```bash
export CLOUDFLARE_API_TOKEN="<scoped-cloudflare-api-token>"
export AWS_ACCESS_KEY_ID="<r2-state-access-key-id>"
export AWS_SECRET_ACCESS_KEY="<r2-state-secret-access-key>"

terraform -chdir=deploy/terraform init -backend-config=backend.hcl
terraform -chdir=deploy/terraform plan
terraform -chdir=deploy/terraform apply
```

## 4. Build and Deploy the Worker (`scripts/deploy-edge.sh`)

```bash
./scripts/deploy-edge.sh
```

`scripts/deploy-edge.sh` automatically loads missing Cloudflare/R2 credentials via `scripts/with-secrets.sh --scope cloudflare` when run locally with `.env.op` (bypassed in CI or with `--no-op`), maps `R2_*` → `AWS_*`, atomically writes `workers/pika-edge/wrangler.toml` from `terraform output -raw wrangler_toml`, runs `pnpm run build:web`, and runs `wrangler deploy` in `workers/pika-edge`.

Useful flags:

- `--sync-only` — write `wrangler.toml` file(s) without building or deploying (when combined with `--sync-cloud-conv-secret` or secret sync under `enable_cloud_conv = true`, still acquires and releases the shared remote R2 ops mutex lock)
- `--skip-web-build` — reuse an existing `apps/web/dist` build
- `--edge-only` — rollback mode: deploy ONLY `workers/pika-edge` with forced `PIKA_CLOUD_CONV_ACCEPT_NEW = "false"` by default (and verify live `cloudMode.acceptNew === false`), leaving `workers/pika-conv` untouched and staying resilient to remote R2 outages (pass `--allow-edge-only-writes` only as an explicit unsafe override)
- `--edge-dir <dir>` — deploy Edge from a pinned checkout/bundle directory; automatically derives web build & dist verification from `<edge-dir>` (`<checkout>/apps/web/dist` or `<edge-dir>/apps/web/dist`) instead of the current repo's `apps/web/dist`
- `--stage1-manifest <json>` — verify pinned Stage 1 artifact manifest JSON (`commitSha`, Edge file SHA-256s, Web dist file SHA-256s, optional `expectedHealthVersion`) before deploying
- `--force-release-ops-lock <leaseId>` (alias `--force-release-deploy-lock <leaseId>`) — operator recovery command: verify exact `leaseId` match on an active remote R2 ops lock and write a conditional `If-Match` released tombstone
- `--local-only` — isolated offline simulation only (forbidden in GitHub Actions CI): opt out of mandatory shared remote R2 state bucket locks and high-water marks
- `--allow-conv-downgrade` — override the `@earendil-works/pi-durable` forward-only guard (permitted ONLY when zero `ConversationDO` instances opened under the newer version; script verifies both `workers/pika-conv/package.json` and installed `node_modules/@earendil-works/pi-durable/package.json`)
- `--state-bucket <bucket>` — shared R2 bucket storing `_pika-ops/cloud-conv/{cloud-conv-ops-lock,pi-durable-highwater,rotation-checkpoint}.json` (plus backward-compat read checks on legacy `deploy-lock.json` / `rotation-lock.json`; default: `$PIKA_CLOUD_DEPLOY_STATE_BUCKET`, else Terraform `r2_bucket_name`; fails closed if missing/unreadable)
- `--conv-version <ver>` — override `PIKA_CONV_VERSION` injected via `--var PIKA_CONV_VERSION:...` (default: `<workers/pika-conv/package.json version>-<short git SHA>`)
- `--verify-url <url>` — explicit live Edge base URL for `/api/health`, signed `auth-status`, and `--check-decommission`
- `--check-decommission` / `--freeze-cloud` / `--global` — audit live tenant freeze (`POST`/`GET /api/v1/cloud/freeze`) and two consecutive full-pagination passes of `GET /api/v1/cloud/conversations?order=id&includeSealed=true`; pass `--global` to enumerate and audit EVERY historical & active tenant via signed `GET /__internal/cloud-conv/tenants` before decommissioning `workers/pika-conv`
- `--sync-auth-secret` — pipe `PIKA_AUTH_PASSWORD_HASH` (preferred) or `PIKA_AUTH_PASSWORD` from env / `.env.op` into `wrangler secret put` via stdin without echoing the secret
- `--sync-cloud-conv-secret` — push `PIKA_CLOUD_CONV_SECRET` and `PIKA_CLOUD_CONV_SEND_KEY` (default `primary`) to both `workers/pika-edge` and `workers/pika-conv`
- `--no-op` — bypass local 1Password secret loading even if `.env.op` exists
- `--dry-run` — verify Terraform output and print planned actions without modifying files or deploying
- `--tf-bin <bin>` — override Terraform/OpenTofu binary (auto-detects `terraform`, then `tofu`)
- `--tf-dir <dir>` — override Terraform directory (default `deploy/terraform`)

## 5. Set Built-In Password Auth Secret

`wrangler.toml` defaults to `PIKA_AUTH_MODE = "password"` so new deployments **fail closed** (`401` / `503 password_not_configured`) until you set a password secret via Wrangler. Never store passwords or hashes in Terraform state or git.

### Option A: Sync from `.env.op` or shell env via `--sync-auth-secret`

Uncomment `PIKA_AUTH_PASSWORD_HASH` (recommended) or `PIKA_AUTH_PASSWORD` in `.env.op` (or export it in your shell), then run:

```bash
./scripts/deploy-edge.sh --sync-auth-secret
# Or rotate the secret without rebuilding/redeploying:
./scripts/deploy-edge.sh --sync-only --sync-auth-secret
```

### Option B: Generate and push PBKDF2-SHA256 hash directly via `wrangler secret put`

Recommended (`PIKA_AUTH_PASSWORD_HASH`, PBKDF2-SHA256 format accepted by `pika-backend`):

```bash
read -rs -p "Pika owner password: " PIKA_PW; echo
PIKA_PW="$PIKA_PW" node -e '
  const c = require("node:crypto");
  const salt = c.randomBytes(16);
  const dk = c.pbkdf2Sync(process.env.PIKA_PW, salt, 100000, 32, "sha256");
  process.stdout.write(`pbkdf2_sha256$100000$${salt.toString("base64url")}$${dk.toString("base64url")}`);
' | (cd workers/pika-edge && wrangler secret put PIKA_AUTH_PASSWORD_HASH)
unset PIKA_PW
```

Alternatively, set a plaintext password fallback:

```bash
cd workers/pika-edge && wrangler secret put PIKA_AUTH_PASSWORD
```

## 6. Optional: Attach a Custom Domain (Second Apply)

Once the first deploy succeeds and the Worker script exists in Cloudflare, enable the custom domain simply by setting `PIKA_CUSTOM_DOMAIN` + `CLOUDFLARE_ZONE_ID` in `.env.op`, or setting them in `deploy/terraform/terraform.tfvars`:

```hcl
custom_domain = "pika.example.com"
zone_id       = "<32-char-cloudflare-zone-id>"
# Optional: set workers_dev = true to keep *.workers.dev active during cutover
# (when omitted/null, workers_dev automatically switches to false).
```

Apply Terraform to attach `cloudflare_workers_custom_domain`, then re-sync and redeploy so `workers_dev` is updated:

```bash
./scripts/tf-edge.sh apply
./scripts/deploy-edge.sh
```

Because `routes` is intentionally omitted from `wrangler.toml`, Terraform remains the sole owner of the custom domain and subsequent `wrangler deploy` runs will not conflict with it.

## Required R2 Bucket Lifecycle Rule (Manual Wrangler Operators)

When provisioning via Terraform (`deploy/terraform/main.tf`), each R2 bucket automatically configures a `cloudflare_r2_bucket_lifecycle` rule (`abort_multipart_uploads_transition`, `max_age = 86400` / 24 hours).

If you create or manage the `PIKA_OBJECTS` R2 bucket manually with Wrangler instead of Terraform, you **MUST** configure the 24-hour abort-incomplete-multipart lifecycle rule on the bucket so any Worker isolate crash in the narrow window between `create_multipart_upload` and `PikaDO` `UploadIdSink` intent persistence is automatically reclaimed (`RFC-009` §6.1 `4A.3`):

```bash
wrangler r2 bucket lifecycle add pika-objects abort-incomplete-multipart \
  --abort-multipart-age 86400
```

## Cloud Conversations Rollout Gate, Shared R2 State, & Lossless Decommissioning

### Pre-Write Stage 1 Capability Gate & Candidate `workerVersion` Re-Verification (`PIKA_CLOUD_CONV_ACCEPT_NEW = "true"`)

Whenever `enable_cloud_conv = true` and the rendered Edge config sets `PIKA_CLOUD_CONV_ACCEPT_NEW = "true"`, `scripts/deploy-edge.sh` enforces a strict independent Stage 1 release gate and candidate re-verification:

1. **Mandatory live URL & secret:** Refuses to deploy (and refuses `--skip-verify`) unless a live verification URL (`--verify-url`, `PIKA_EDGE_URL`, `PIKA_CUSTOM_DOMAIN` / `custom_domain`, or `workers_dev` subdomain) and `PIKA_CLOUD_CONV_SECRET` (or `PIKA_CLOUD_CONV_SECRET_NEXT`) are available.
2. **Independent pre-deploy Stage 1 gate with strict error classification (never self-satisfied in one run):** Probes live `GET /api/health` and signed `GET /__internal/cloud-conv/auth-status` BEFORE mutating live Edge. **ONLY** HTTP `404`, HTTP `503 cloud_conv_disabled`, or `edge.stage1Capable !== true` is treated as "not Stage 1". Transient curl/network failures, other 5xx responses, or HTTP `401` (without `--sync-cloud-conv-secret`) retry with backoff and **abort before mutating live Edge** so a healthy live writer is never silently downgraded to `ACCEPT_NEW = "false"`. When live Edge genuinely is not yet Stage 1 (e.g. `v0.4.1` or fresh `E₀` bootstrap), `scripts/deploy-edge.sh` deploys ONLY the no-write Stage 1 baseline (`PIKA_CLOUD_CONV_ACCEPT_NEW = "false"`), syncs secrets, verifies live `/api/health` (`cloudMode`) + signed `auth-status` (including candidate `conv.workerVersion`), and **exits non-zero** — requiring Stage 1 to be verified/released before enabling `ACCEPT_NEW = "true"` in a subsequent run.
3. **Safe live upgrade ordering & strict `cloudMode` verification:** When Stage 1 WAS already live beforehand, `scripts/deploy-edge.sh` deploys temporary no-write `workers/pika-edge` (`PIKA_CLOUD_CONV_ACCEPT_NEW = "false"`, keeping the existing `PIKA_CONV` binding) **FIRST** and strictly verifies live `/api/health` `cloudMode` (`enabled === true`, `acceptNew === false`, expected `drainMode` and `pauseExec`), **THEN** deploys candidate `workers/pika-conv` with `--var PIKA_CONV_VERSION:<pkg-ver>-<short-sha>` (recording `pendingVersion` first), **THEN** re-verifies `/api/health` + signed `auth-status` asserting `conv.workerVersion == expectedConvVersion`, `proto == 1`, `edge.stage1Capable === true`, and matching `{ edge, conv }` fingerprints, and deploys final `PIKA_CLOUD_CONV_ACCEPT_NEW = "true"` **only after** candidate verification passes 100% (strictly verifying all 4 `cloudMode` booleans on `/api/health` — rejecting missing fields or opposite booleans).
4. **Pinned Stage 1 rollback verification:** Roll back `workers/pika-edge` using a verified Stage 1 checkout and artifact manifest:

```bash
./scripts/deploy-edge.sh --edge-only \
  --edge-dir /path/to/stage1-checkout/workers/pika-edge \
  --stage1-manifest /path/to/stage1-manifest.json \
  --verify-url https://pika.example.com
```

### Shared Remote R2 Atomic Locking, Two-Phase High-Water Mark, & Secret-Rotation State

To keep local operator workstations and ephemeral GitHub Actions runners strictly consistent, `scripts/deploy-edge.sh` and `scripts/rotate-cloud-conv-secret.sh` **require** a usable shared remote R2 state bucket (`PIKA_CLOUD_DEPLOY_STATE_BUCKET` / `--state-bucket`, defaulting automatically to Terraform output `r2_bucket_name` in BOTH scripts, and **failing closed** before the first remote mutation if missing or Terraform lookup fails; `--local-only` is strictly for isolated offline simulation and is refused in GitHub Actions CI). All ops state reads/writes use Cloudflare R2's **S3-compatible endpoint** (`https://<ACCOUNT_ID>.r2.cloudflarestorage.com` via zero-dependency AWS Signature V4 in `scripts/lib/r2-s3-cas.mjs`, reusing `PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID`/`SECRET_ACCESS_KEY`, `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`, or Terraform's `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, with optional `PIKA_CLOUD_DEPLOY_R2_S3_ENDPOINT` override) — NOT Cloudflare's v4 Admin REST API (which silently ignores conditional headers). All writes use canonical quoted HTTP `ETag` headers (`"<hex>"`) with atomic conditional S3 `PutObject` headers (`If-None-Match: *` on first creation, `If-Match: "<etag>"` on `released -> active` re-acquisition, CAS updates, and owner-fenced `active -> released` tombstones — never `DELETE If-Match`, which Cloudflare R2 does not support — failing closed on HTTP `412 PreconditionFailed` or `leaseId` mismatch):

- `_pika-ops/cloud-conv/cloud-conv-ops-lock.json` — **Single shared atomic cross-operation mutex** acquired by BOTH `scripts/deploy-edge.sh` (including `--sync-only --sync-cloud-conv-secret`, E0 bootstrap, and full deploys; `op: "deploy"`) AND `scripts/rotate-cloud-conv-secret.sh` (`op: "rotate"`), eliminating cross-lock TOCTOU races. Active leases record `acquiredAt` and `expiresAt` (45-minute default TTL via `PIKA_CLOUD_OPS_LOCK_TTL_SEC`, default `2700`), and `deploy-edge.sh` re-verifies active lease ID and ETag immediately before every `wrangler deploy`. Because Wrangler has no fencing token, **automatic TTL lock stealing is disabled** for both deploy and rotation locks: if a CI runner crashes mid-deploy and its lease expires, subsequent runs fail closed with the expired lease details so an operator can confirm the old process/CI job has terminated before clearing it explicitly. Legacy `_pika-ops/cloud-conv/deploy-lock.json` and `_pika-ops/cloud-conv/rotation-lock.json` are still checked read-only for backward-compatible migration safety.
- **Manual lock recovery (`--force-release-ops-lock <leaseId>`):** If a deploy or rotation crashed and you need to clear an unexpired lock immediately after confirming no active process is mutating Cloudflare Workers/secrets, inspect the `leaseId` printed in the refusal error (or via `scripts/rotate-cloud-conv-secret.sh --status`) and force-release that exact lease via conditional `If-Match` tombstone:

```bash
./scripts/deploy-edge.sh --force-release-ops-lock <leaseId> --state-bucket <bucket>
# Alias:
./scripts/deploy-edge.sh --force-release-deploy-lock <leaseId> --state-bucket <bucket>
```

- `_pika-ops/cloud-conv/pi-durable-highwater.json` — Two-phase intent-first monotonic `@earendil-works/pi-durable` high-water mark: records `pendingVersion` via conditional `If-None-Match`/`If-Match` BEFORE `wrangler deploy`, confirms `piDurableVersion = max(piDurableVersion, pendingVersion)` + clears `pendingVersion` after deploy succeeds, and blocks any downgrade below `max(piDurableVersion, pendingVersion)` even if a deploy crashes mid-flight (verifying both `workers/pika-conv/package.json` and installed `workers/pika-conv/node_modules/@earendil-works/pi-durable/package.json`). `scripts/deploy-edge.sh` **fails closed** if the state bucket is unreadable; `--edge-only` emergency rollback leaves `workers/pika-conv` untouched and stays resilient to R2 outages.
- `_pika-ops/cloud-conv/rotation-checkpoint.json` — Non-secret phase/step checkpoint updated via `If-Match` and released via conditional `PUT If-Match` tombstone, allowing another machine or fresh CI runner to resume a crashed rotation deterministically via:

```bash
./scripts/rotate-cloud-conv-secret.sh --resume \
  --edge-url https://pika.example.com \
  --telemetry-check-cmd '<command outputting {"primaryKeyRequests":0,"bidirectionalNextOk":true}>'
```

  - **Stale local checkpoint safety:** If Machine A crashed and Machine B finished the rotation (releasing the remote checkpoint), rerunning on Machine A verifies live `{edge, conv}` state (`primaryFp == local.newFp`, `nextFp == null`, `sendKey == "primary"`), cleans up A's stale local files, and exits `0` without replaying `SEND_KEY=next`.
  - **Crash-window resilience:** Recovering from a crash between lock `PUT` (`phase1`, same `newFp`) and checkpoint `PUT`, or between `wrangler secret delete` and checkpoint update (checking live `nextFp === null` and tolerating Cloudflare `10056 Binding not found`), resumes deterministically.
  - **Honest Phase 2 telemetry gate:** Phase 2 requires either verified live telemetry fields in `auth-status` OR `--telemetry-check-cmd` outputting strict JSON (`{"primaryKeyRequests":0,"bidirectionalNextOk":true}`) before advancing to Phase 3a, failing closed otherwise unless explicit `--skip-telemetry-gate` is passed (with a loud warning after manual Cloudflare Logs verification).

> **Live-account R2 S3 conditional-PUT preflight check:** You can verify atomic `412 PreconditionFailed` enforcement directly against any R2 bucket before first production enablement with:
>
> ```bash
> ./scripts/deploy-edge.sh --preflight-r2-cas --state-bucket <bucket>
> # or directly:
> node scripts/lib/r2-s3-cas.mjs preflight --bucket <bucket>
> ```
>
> This creates a temporary key under `_preflight/`, proves both duplicate `If-None-Match: *` and stale `If-Match` return HTTP `412 PreconditionFailed`, proves matching `If-Match` succeeds and updates the ETag, and cleans up the probe key automatically.

### Lossless Sealed Decommissioning Runbook (`workers/pika-conv`)

Never destroy `workers/pika-conv`, `PIKA_CLOUD_JOBS`, or the `ConversationDO` namespace until every active and historical tenant has been frozen, audited, exported, verified, and conditionally deleted:

1. **Enter drain + pause mode:** Set `pika_cloud_conv_accept_new = false`, `pika_cloud_conv_drain_mode = true`, and `pika_cloud_conv_pause_exec = true` in Terraform and deploy via `./scripts/deploy-edge.sh`.
2. **Freeze every tenant & audit counts:** Bump `cloud:freeze_gen` via `POST /api/v1/cloud/freeze` and inspect `GET /api/v1/cloud/freeze` (`freezeGen`, `totalConversations`, `initializingCount`, `activeCount`, `sealedCount`, `deletingCount`, `pendingPurgesCount`) for every historical and active tenant returned by signed `GET /__internal/cloud-conv/tenants`. **Forbid namespace teardown if any historical tenant cannot be audited.**
3. **Wait & enumerate all conversations (including sealed):** Wait until `initializingCount == 0`, dwell `>= 360s` (`max(300, max_delay) + 60s`), and enumerate across **all** cursor pages using `GET /api/v1/cloud/conversations?order=id&includeSealed=true&limit=100` (following `nextCursor` until exhausted across two consecutive stable passes).
4. **Seal, verify export, and conditionally delete each conversation:**
   - `POST /api/v1/cloud/conversations/:id/seal`
   - `GET /api/v1/cloud/conversations/:id/export` — verify `X-Pika-Export-Incomplete` is absent and the downloaded NDJSON SHA-256 matches `X-Pika-Export-Sha256` and `X-Pika-Export-Sealed-Entry-Id`
   - `DELETE /api/v1/cloud/conversations/:id?expectedSealedEntryId=<id>&expectedSealedSha256=<hex>`
5. **Run the automated global multi-tenant decommissioning audit helper** (fetches ALL historical & active tenants via signed `GET /__internal/cloud-conv/tenants` and blocks teardown if ANY tenant is unreachable, unfrozen, or has remaining conversations/pending purges):

```bash
PIKA_OWNER_TOKEN="pko_..." PIKA_CLOUD_CONV_SECRET="..." ./scripts/deploy-edge.sh \
  --check-decommission \
  --global \
  --freeze-cloud \
  --verify-url https://pika.example.com
```

6. Only after **every** historical & active tenant passes with `freezeGen >= 1`, `totalConversations == 0`, `pendingPurgesCount == 0`, and two consecutive empty `?order=id&includeSealed=true` full-pagination passes: set `enable_cloud_conv = false`, apply Terraform (with `confirm_disable_cloud_conv=true` in CI), deploy `pika-edge`, and destroy `workers/pika-conv` + its DO namespace.

## CI / GitHub Actions

See `.github/workflows/deploy-cloudflare.yml` for automated PR validation (`fmt`, `validate`, guarded `plan`) and manual `workflow_dispatch` (`plan`, `apply`, `deploy`, `apply-and-deploy`, with `confirm_disable_cloud_conv` and `sync_cloud_conv_secret` inputs). CI sets `CI=true` / `GITHUB_ACTIONS=true` and injects credentials directly via GitHub Secrets/Variables (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `TF_STATE_BUCKET`, plus optional `TF_STATE_KEY`, `CLOUDFLARE_ZONE_ID`, `PIKA_CUSTOM_DOMAIN`, `PIKA_EDGE_URL`, `PIKA_TURN_KEY_ID`, `PIKA_TURN_API_TOKEN`, `PIKA_TAIL_INGEST_SECRET`, `PIKA_CLOUD_CONV_INFRA_ENABLED`, `PIKA_CLOUD_CONV_ENABLED`, `PIKA_CLOUD_CONV_ACCEPT_NEW`, `PIKA_CLOUD_CONV_PAUSE_EXEC`, `PIKA_CLOUD_CONV_DRAIN_MODE`, `PIKA_CLOUD_CONV_INSECURE`, `PIKA_CLOUD_CONV_SECRET`, `PIKA_CLOUD_CONV_SECRET_NEXT`, `PIKA_CLOUD_DEPLOY_STATE_BUCKET`, `PIKA_CLOUD_DEPLOY_R2_S3_ENDPOINT`, `PIKA_CLOUD_DEPLOY_R2_ACCESS_KEY_ID`, `PIKA_CLOUD_DEPLOY_R2_SECRET_ACCESS_KEY`). Setting `PIKA_TAIL_INGEST_SECRET` automatically enables `pika-tail` (`TF_VAR_enable_tail_worker=true`) without storing the secret in Terraform state, CI guards against accidental disablement of any live Cloud Conversations flag unless `confirm_disable_cloud_conv=true` is passed, and CI passes `--sync-cloud-conv-secret` when `sync_cloud_conv_secret=true`. 1Password is never invoked in CI.
