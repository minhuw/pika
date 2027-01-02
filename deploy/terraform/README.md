# Cloudflare Edge Infrastructure (Terraform + Wrangler)

This directory provisions Pika's persistent Cloudflare infrastructure using an **Option A** split:

- **Terraform** (`deploy/terraform/`, Terraform `>= 1.10`, `cloudflare/cloudflare` `~> 5.0`) manages persistent resources:
  - R2 object bucket (`pika-objects`) and optional preview bucket (`pika-objects-preview`), each with a 24h incomplete-multipart lifecycle rule (`cloudflare_r2_bucket_lifecycle`, RFC-001 §5.4)
  - Cloudflare Queues (`pika-jobs` and dead-letter queue `pika-jobs-dlq`)
  - Optional Workers Custom Domain (`cloudflare_workers_custom_domain`, disabled by default until after the first deploy)
  - Optional Cloudflare Realtime TURN Key ID (`cloudflare_turn_key_id` → `PIKA_TURN_KEY_ID`, RFC-005 §3.2), optional `pika-tail` consumer (`enable_tail_worker` → `tail_consumers` + `tail_wrangler_toml`, RFC-006 §3.1.3), and optional Cloud Conversations Worker (`enable_cloud_conv` → dedicated `PIKA_CLOUD_JOBS` queue + DLQ, `PIKA_CONV` Service Binding, 15-minute Cron Trigger, and `conv_wrangler_toml`, RFC-010 §4.2.1 & §4.2.6)
  - Single-source-of-truth `wrangler_toml` (plus `tail_wrangler_toml`, `conv_wrangler_toml`, and `docs_wrangler_toml`) outputs rendered from `templates/` (no `local_file` resource)
- **Wrangler** (`scripts/deploy-edge.sh`) syncs `workers/pika-edge/wrangler.toml` (plus `workers/pika-tail/wrangler.toml` and `workers/pika-conv/wrangler.toml` when enabled) from Terraform remote state, builds `apps/web/dist`, and executes the deterministic deployment DAG (first-time `E₀` bootstrap via Cloudflare REST API probe if missing → `workers/pika-tail` → `workers/pika-conv` → `workers/pika-edge`).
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
4. **R2 S3 API Token (`R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`) for Terraform state**
   - In Cloudflare Dashboard → **R2** → **Manage R2 API Tokens**, create an **Object Read & Write** token scoped to the Terraform state bucket (`pika-tfstate`).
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
  - `PIKA_CLOUD_CONV_INFRA_ENABLED` / `PIKA_CLOUD_EMERGENCY_DRAIN` / `PIKA_CLOUD_CONV_INSECURE` → mapped to `TF_VAR_enable_cloud_conv`, `TF_VAR_pika_cloud_emergency_drain`, and `TF_VAR_pika_cloud_conv_insecure` consistently with CI (validated against invalid flag combinations in Terraform; Cloud Conversations & Cloud Bots derive availability automatically from the `PIKA_CONV` binding per RFC-016 §7.2)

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

- `--sync-only` — write `wrangler.toml` file(s) without building or deploying
- `--skip-web-build` — reuse an existing `apps/web/dist` build
- `--edge-only` — deploy ONLY `workers/pika-edge`, leaving `workers/pika-conv`, `workers/pika-tail`, `workers/pika-docs`, and `workers/pika-raster` untouched
- `--edge-dir <dir>` — deploy Edge from another checkout/bundle directory; automatically derives web build & dist verification from `<edge-dir>` (`<checkout>/apps/web/dist` or `<edge-dir>/apps/web/dist`) instead of the current repo's `apps/web/dist`
- `--allow-conv-downgrade` — deploy a lower `@earendil-works/pi-durable` than the deployed `workers/pika-conv` has (its variable `PIKA_PI_DURABLE_VERSION`, written by every deployment)
- `--verify-url <url>` — explicit live Edge base URL for `/api/health` verification
- `--sync-auth-secret` — pipe `PIKA_AUTH_PASSWORD_HASH` (preferred) or `PIKA_AUTH_PASSWORD` from env / `.env.op` into `wrangler secret put` via stdin without echoing the secret
- `--sync-cloud-conv-secret` — push `PIKA_CLOUD_CONV_SECRET` to both `workers/pika-edge` and `workers/pika-conv`; required on the first deployment with `enable_cloud_conv = true`
- `--sync-docs-secret` — push `PIKA_DOCS_SECRET` to `workers/pika-docs`, `workers/pika-edge`, and (when enabled) `workers/pika-conv`; required on the first deployment with `enable_documents = true`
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

## Cloud Conversations Operations & Manual Decommissioning

### Rotating `PIKA_CLOUD_CONV_SECRET`

`workers/pika-edge` and `workers/pika-conv` share one secret (`PIKA_CLOUD_CONV_SECRET`). Generate a new value and push it to both Workers back to back (one in-flight turn during the few-second switchover may fail and can be retried):

```bash
export NEW_SECRET="$(openssl rand -hex 32)"
printf '%s' "$NEW_SECRET" | (cd workers/pika-conv && wrangler secret put PIKA_CLOUD_CONV_SECRET)
printf '%s' "$NEW_SECRET" | (cd workers/pika-edge && wrangler secret put PIKA_CLOUD_CONV_SECRET)
unset NEW_SECRET
```

Update the stored secret in `.env.op` and GitHub Actions (`PIKA_CLOUD_CONV_SECRET`).

Finish a rotation that was started with 0.9.1 (`scripts/rotate-cloud-conv-secret.sh`) before you upgrade, or set `PIKA_CLOUD_CONV_SECRET` on both Workers as above: later versions ignore `PIKA_CLOUD_CONV_SECRET_NEXT` and `PIKA_CLOUD_CONV_SEND_KEY`.

### Manual Decommissioning Checklist (`workers/pika-conv`)

Before destroying `workers/pika-conv`, `PIKA_CLOUD_JOBS`, or the `ConversationDO` namespace:

1. **Enter emergency drain mode:** Set `pika_cloud_emergency_drain = true` in Terraform and deploy via `./scripts/deploy-edge.sh`.
2. **Enumerate all conversations (including sealed):** Follow `nextCursor` on `GET /api/v1/cloud/conversations?owner=all&order=id&includeSealed=true&limit=100` until exhausted. Without `owner=all` the list leaves out every Bot conversation.
3. **Seal, export-verify, and conditionally delete each conversation:**
   - `POST /api/v1/cloud/conversations/:id/seal`
   - `GET /api/v1/cloud/conversations/:id/export` — verify `X-Pika-Export-Incomplete` is absent and the downloaded NDJSON SHA-256 matches `X-Pika-Export-Sha256` and `X-Pika-Export-Sealed-Entry-Id`
   - `DELETE /api/v1/cloud/conversations/:id?expectedSealedEntryId=<id>&expectedSealedSha256=<hex>`
   **If seal answers `409 seal_history_too_large`** (more than 1,000 cold history segments): pause the Bot if the chat has one (`POST /api/v1/bots/:id/pause`), leave emergency drain mode (`pika_cloud_emergency_drain = false`, apply with `./scripts/tf-edge.sh apply`, then run `./scripts/deploy-edge.sh` so the running Worker gets the change), then export the chat and verify its SHA-256 as above, and delete it unsealed at once with `DELETE /api/v1/cloud/conversations/:id` (no `expectedSealedEntryId`/`expectedSealedSha256`).
4. **Disable & tear down:** Confirm `GET /api/v1/cloud/conversations?owner=all&order=id&includeSealed=true` returns an empty list, and confirm the objects R2 bucket (`pika-objects`) has no chat-history objects under `u/<uid>/cc/` (the chat list hides pending purges, so an empty list does not prove the prefixes are gone). Then set `enable_cloud_conv = false`, apply Terraform (with `confirm_disable_cloud_conv=true` in CI), deploy `pika-edge`, and delete `workers/pika-conv` + its DO namespace.

## Documents (`enable_documents`)

Off by default. `enable_documents = true` creates the private R2 bucket `documents_bucket_name` (`pika-documents`), renders `workers/pika-docs/wrangler.toml`, binds `PIKA_DOCS` to `pika-edge` with `PIKA_DOCS_ENABLED = "true"`, and binds `PIKA_DOCS` to `pika-conv` when Cloud Conversations are on. `scripts/tf-edge.sh` and CI map `PIKA_DOCS_ENABLED` to `TF_VAR_enable_documents`; CI sets it on every run, so set the repository variable before you run Terraform there.

### First deployment

```bash
pnpm install --frozen-lockfile   # workers/pika-docs is a member of the root workspace
PIKA_DOCS_ENABLED=true ./scripts/tf-edge.sh apply
export PIKA_DOCS_SECRET="$(openssl rand -hex 32)"   # keep it: every Worker that uses documents needs this value
./scripts/deploy-edge.sh --sync-docs-secret
```

If you created the bucket by hand, import it first: `./scripts/tf-edge.sh import 'cloudflare_r2_bucket.documents[0]' '<account_id>/pika-documents/default'`.

The script deploys `pika-raster` (draws slides and diagrams for agents; no state and no secret), then `pika-docs`, then `pika-conv`, then `pika-edge`. If the `pika-docs` Worker does not exist yet and `--sync-docs-secret` is missing, it stops before any deployment. Later deployments need neither the secret nor the flag. In CI, configure the secret `PIKA_DOCS_SECRET` and run the workflow once with `sync_docs_secret = true`. `--edge-only` leaves `pika-docs` and `pika-raster` alone.

### Rotating `PIKA_DOCS_SECRET`

`pika-docs` accepts both `PIKA_DOCS_SECRET` and `PIKA_DOCS_SECRET_NEXT`, so do it in this order, and do not use `--sync-docs-secret`:

1. `cd workers/pika-docs && wrangler secret put PIKA_DOCS_SECRET_NEXT` with the new value.
2. `wrangler secret put PIKA_DOCS_SECRET` with the new value in `workers/pika-edge`, and in `workers/pika-conv` when it is deployed.
3. `wrangler secret put PIKA_DOCS_SECRET` with the new value in `workers/pika-docs`, then `wrangler secret delete PIKA_DOCS_SECRET_NEXT` there.
4. Update the stored secret (`.env.op`, GitHub).

### Turning documents off

`enable_documents = false` removes the bindings on the next deployment, and Terraform deletes the bucket. To keep the files, first run `./scripts/tf-edge.sh state rm 'cloudflare_r2_bucket.documents[0]'` (import the bucket again before you turn documents back on). In CI, `apply` refuses to turn documents off unless `confirm_disable_cloud_conv = true`. The `pika-docs` Worker and its Durable Objects stay until you delete them with Wrangler, which deletes every document. `pika-raster` also stays; delete it after `pika-docs`.

## CI / GitHub Actions

See `.github/workflows/deploy-cloudflare.yml` for automated PR validation (`fmt`, `validate`, guarded `plan`) and manual `workflow_dispatch` (`plan`, `apply`, `deploy`, `apply-and-deploy`, with `confirm_disable_cloud_conv` and `sync_cloud_conv_secret` inputs). CI sets `CI=true` / `GITHUB_ACTIONS=true` and injects credentials directly via GitHub Secrets/Variables (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `TF_STATE_BUCKET`, plus optional `TF_STATE_KEY`, `CLOUDFLARE_ZONE_ID`, `PIKA_CUSTOM_DOMAIN`, `PIKA_EDGE_URL`, `PIKA_TURN_KEY_ID`, `PIKA_TURN_API_TOKEN`, `PIKA_TAIL_INGEST_SECRET`, `PIKA_CLOUD_CONV_INFRA_ENABLED`, `PIKA_CLOUD_EMERGENCY_DRAIN`, `PIKA_CLOUD_CONV_INSECURE`, `PIKA_CLOUD_CONV_SECRET`). Setting `PIKA_TAIL_INGEST_SECRET` automatically enables `pika-tail` (`TF_VAR_enable_tail_worker=true`) without storing the secret in Terraform state, CI guards against accidental disablement of any live Cloud Conversations flag unless `confirm_disable_cloud_conv=true` is passed, and CI passes `--sync-cloud-conv-secret` when `sync_cloud_conv_secret=true`. 1Password is never invoked in CI.
