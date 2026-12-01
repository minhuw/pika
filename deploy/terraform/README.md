# Cloudflare Edge Infrastructure (Terraform + Wrangler)

This directory provisions Pika's persistent Cloudflare infrastructure using an **Option A** split:

- **Terraform** (`deploy/terraform/`, Terraform `>= 1.10`, `cloudflare/cloudflare` `~> 5.0`) manages persistent resources:
  - R2 object bucket (`pika-objects`) and optional preview bucket (`pika-objects-preview`)
  - Cloudflare Queues (`pika-jobs` and dead-letter queue `pika-jobs-dlq`)
  - Optional Workers Custom Domain (`cloudflare_workers_custom_domain`, disabled by default until after the first deploy)
  - Single-source-of-truth `wrangler_toml` output rendered from `templates/wrangler.toml.tftpl` (no `local_file` resource)
- **Wrangler** (`scripts/deploy-edge.sh`) syncs `workers/pika-edge/wrangler.toml` from Terraform remote state, builds `apps/web/dist`, and deploys the Rust WASM Worker, static assets (`ASSETS`), and SQLite Durable Object (`PikaDO`) migration.

## Prerequisites

1. **Cloudflare account & plans**
   - **Workers Paid** plan (required for SQLite Durable Objects, Queues, and `[limits] cpu_ms = 300000`).
   - **Cloudflare R2** enabled on the account.
2. **Local tools**
   - Terraform `>= 1.10` (or OpenTofu)
   - `wrangler` (`pnpm add -g wrangler` or `npm install -g wrangler`)
   - Node `>= 22.19`, `pnpm >= 10`
   - Rust `>= 1.92`, `rustup target add wasm32-unknown-unknown`, and `cargo install worker-build`
3. **Scoped Cloudflare API Token (`CLOUDFLARE_API_TOKEN`)**
   - Create a custom API token with only these permissions:
     - `Account > Workers R2 Storage > Edit`
     - `Account > Queues > Edit`
     - `Account > Workers Scripts > Edit`
     - `Account > Account Settings > Read`
   - If using `enable_custom_domain = true`, also grant zone-scoped permissions for your target zone:
     - `Zone > Workers Routes > Edit`
     - `Zone > DNS > Edit`
     - `Zone > SSL and Certificates > Edit`
4. **R2 S3 API Token (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`) for Terraform state**
   - In Cloudflare Dashboard → **R2** → **Manage R2 API Tokens**, create an **Object Read & Write** token scoped exclusively to the Terraform state bucket (`pika-tfstate`).

## 1. Create the Terraform State R2 Bucket (One-Time)

Remote state uses Terraform `>= 1.10`'s native S3 backend lockfile (`use_lockfile = true`) directly on Cloudflare R2—no separate bootstrap Terraform stack or DynamoDB table is needed. Create the state bucket once:

```bash
wrangler r2 bucket create pika-tfstate
```

## 2. Configure Backend and Variables

Copy the example files (both targets are gitignored) and fill in your Cloudflare Account ID:

```bash
cp deploy/terraform/backend.hcl.example deploy/terraform/backend.hcl
cp deploy/terraform/terraform.tfvars.example deploy/terraform/terraform.tfvars
```

Keep `enable_custom_domain = false` for the initial bootstrap so Terraform does not try to attach a custom domain before the Worker script exists.

## 3. Initial Provisioning (`terraform apply`)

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

`scripts/deploy-edge.sh` atomically writes `workers/pika-edge/wrangler.toml` from `terraform output -raw wrangler_toml`, runs `pnpm run build:web`, and runs `wrangler deploy` in `workers/pika-edge`.

Useful flags:

- `--sync-only` — write `workers/pika-edge/wrangler.toml` without building or deploying
- `--skip-web-build` — reuse an existing `apps/web/dist` build
- `--dry-run` — verify Terraform output and print planned actions without modifying files or deploying
- `--tf-bin <bin>` — override Terraform/OpenTofu binary (auto-detects `terraform`, then `tofu`)
- `--tf-dir <dir>` — override Terraform directory (default `deploy/terraform`)

## 5. Set Built-In Password Auth Secret

`wrangler.toml` defaults to `PIKA_AUTH_MODE = "password"` so new deployments **fail closed** (`401` / `503 password_not_configured`) until you set a password secret via Wrangler. Never store passwords or hashes in Terraform state or git.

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

Once the first deploy succeeds and the Worker script exists in Cloudflare, enable the custom domain in `deploy/terraform/terraform.tfvars`:

```hcl
enable_custom_domain = true
custom_domain        = "pika.example.com"
zone_id              = "<32-char-cloudflare-zone-id>"
# Optional: set workers_dev = true to keep *.workers.dev active during cutover
# (when omitted/null, workers_dev automatically switches to false).
```

Apply Terraform to attach `cloudflare_workers_custom_domain`, then re-sync and redeploy so `workers_dev` is updated:

```bash
terraform -chdir=deploy/terraform apply
./scripts/deploy-edge.sh
```

Because `routes` is intentionally omitted from `wrangler.toml`, Terraform remains the sole owner of the custom domain and subsequent `wrangler deploy` runs will not conflict with it.

## CI / GitHub Actions

See `.github/workflows/deploy-cloudflare.yml` for automated PR validation (`fmt`, `validate`, guarded `plan`) and manual `workflow_dispatch` (`plan`, `apply`, `deploy`, `apply-and-deploy`).
