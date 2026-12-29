variable "account_id" {
  description = "Cloudflare Account ID (32-character hex string) that owns the R2 buckets, Queues, and Worker."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-fA-F]{32}$", var.account_id))
    error_message = "account_id must be a 32-character hexadecimal Cloudflare Account ID."
  }
}

variable "worker_name" {
  description = "Cloudflare Worker script name written to wrangler.toml and referenced by optional custom domain attachment."
  type        = string
  default     = "pika"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.worker_name))
    error_message = "worker_name must be 1-63 lowercase letters, digits, or hyphens and cannot start or end with a hyphen."
  }
}

variable "compatibility_date" {
  description = "Cloudflare Workers runtime compatibility_date written to wrangler.toml."
  type        = string
  default     = "2025-09-06"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}$", var.compatibility_date))
    error_message = "compatibility_date must be formatted as YYYY-MM-DD."
  }
}

variable "r2_bucket_name" {
  description = "Primary Cloudflare R2 bucket name bound as PIKA_OBJECTS."
  type        = string
  default     = "pika-objects"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.r2_bucket_name))
    error_message = "r2_bucket_name must be 3-63 lowercase letters, digits, or hyphens and start/end with an alphanumeric character."
  }
}

variable "r2_bucket_location" {
  description = "Optional Cloudflare R2 location hint (wnam, enam, weur, eeur, apac, oc). Leave null or empty for automatic placement."
  type        = string
  default     = null
  nullable    = true

  validation {
    condition     = var.r2_bucket_location == null ? true : (trimspace(var.r2_bucket_location) == "" ? true : contains(["wnam", "enam", "weur", "eeur", "apac", "oc"], lower(trimspace(var.r2_bucket_location))))
    error_message = "r2_bucket_location must be null, empty, or one of: wnam, enam, weur, eeur, apac, oc."
  }
}

variable "create_preview_bucket" {
  description = "Whether to provision a separate R2 preview bucket for wrangler dev (preview_bucket_name)."
  type        = bool
  default     = true
  nullable    = false
}

variable "r2_preview_bucket_name" {
  description = "Preview Cloudflare R2 bucket name used when create_preview_bucket is true."
  type        = string
  default     = "pika-objects-preview"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.r2_preview_bucket_name))
    error_message = "r2_preview_bucket_name must be 3-63 lowercase letters, digits, or hyphens and start/end with an alphanumeric character."
  }
}

variable "queue_name" {
  description = "Primary Cloudflare Queue name bound as PIKA_JOBS (producer and consumer)."
  type        = string
  default     = "pika-jobs"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.queue_name))
    error_message = "queue_name must be 1-63 lowercase letters, digits, or hyphens and cannot start or end with a hyphen."
  }
}

variable "dlq_name" {
  description = "Dead-letter Cloudflare Queue name for failed PIKA_JOBS messages."
  type        = string
  default     = "pika-jobs-dlq"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.dlq_name))
    error_message = "dlq_name must be 1-63 lowercase letters, digits, or hyphens and cannot start or end with a hyphen."
  }
}

variable "queue_max_batch_size" {
  description = "Maximum number of messages delivered per PIKA_JOBS queue consumer batch."
  type        = number
  default     = 1
  nullable    = false

  validation {
    condition     = var.queue_max_batch_size >= 1 && var.queue_max_batch_size <= 100 && floor(var.queue_max_batch_size) == var.queue_max_batch_size
    error_message = "queue_max_batch_size must be an integer between 1 and 100."
  }
}

variable "queue_max_retries" {
  description = "Maximum delivery retries before routing a failed PIKA_JOBS message to the dead-letter queue."
  type        = number
  default     = 3
  nullable    = false

  validation {
    condition     = var.queue_max_retries >= 0 && var.queue_max_retries <= 100 && floor(var.queue_max_retries) == var.queue_max_retries
    error_message = "queue_max_retries must be an integer between 0 and 100."
  }
}

variable "worker_cpu_ms" {
  description = "Cloudflare Worker CPU time limit in milliseconds ([limits] cpu_ms)."
  type        = number
  default     = 300000
  nullable    = false

  validation {
    condition     = var.worker_cpu_ms >= 10 && var.worker_cpu_ms <= 300000 && floor(var.worker_cpu_ms) == var.worker_cpu_ms
    error_message = "worker_cpu_ms must be an integer between 10 and 300000."
  }
}

variable "custom_domain" {
  description = "Optional hostname for the Workers Custom Domain (e.g. pika.example.com). Setting a non-empty value automatically attaches cloudflare_workers_custom_domain (requires zone_id and an existing Worker script from an initial wrangler deploy). Leave null or empty for *.workers.dev."
  type        = string
  default     = null
  nullable    = true

  validation {
    condition     = var.custom_domain == null ? true : (trimspace(var.custom_domain) == "" ? true : can(regex("^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$", trimspace(var.custom_domain))))
    error_message = "custom_domain must be a valid DNS hostname without scheme or path (e.g. pika.example.com)."
  }
}

variable "zone_id" {
  description = "Cloudflare Zone ID containing custom_domain. Required when custom_domain is set."
  type        = string
  default     = null
  nullable    = true

  validation {
    condition     = var.zone_id == null ? true : (trimspace(var.zone_id) == "" ? true : can(regex("^[0-9a-fA-F]{32}$", trimspace(var.zone_id))))
    error_message = "zone_id must be a 32-character hexadecimal Cloudflare Zone ID."
  }
}

variable "workers_dev" {
  description = "Controls workers_dev in wrangler.toml. When null (default), resolves to custom_domain == \"\" (true for *.workers.dev, false once custom_domain is set)."
  type        = bool
  default     = null
  nullable    = true
}

variable "pika_base_path" {
  description = "PIKA_BASE_PATH Worker var (URL mount prefix, e.g. \"/\" or \"/pika\")."
  type        = string
  default     = "/"
  nullable    = false

  validation {
    condition     = startswith(var.pika_base_path, "/")
    error_message = "pika_base_path must start with \"/\"."
  }
}

variable "pika_single_user" {
  description = "PIKA_SINGLE_USER Worker var (default user ID for single-user routing)."
  type        = string
  default     = "default"
  nullable    = false

  validation {
    condition     = trimspace(var.pika_single_user) != ""
    error_message = "pika_single_user must be non-empty."
  }
}

variable "pika_auth_mode" {
  description = "PIKA_AUTH_MODE Worker var (\"password\", \"proxy\", or \"none\"). Defaults to \"password\" so deployments fail closed until PIKA_AUTH_PASSWORD_HASH or PIKA_AUTH_PASSWORD is set via wrangler secret put."
  type        = string
  default     = "password"
  nullable    = false

  validation {
    condition     = contains(["password", "proxy", "none"], var.pika_auth_mode)
    error_message = "pika_auth_mode must be one of: password, proxy, none."
  }
}

variable "pika_cookie_secure" {
  description = "PIKA_COOKIE_SECURE Worker var (\"auto\", \"always\", or \"never\")."
  type        = string
  default     = "auto"
  nullable    = false

  validation {
    condition     = contains(["auto", "always", "never"], var.pika_cookie_secure)
    error_message = "pika_cookie_secure must be one of: auto, always, never."
  }
}

variable "pika_nodes_enabled" {
  description = "PIKA_NODES_ENABLED Worker var (enable encrypted pika-node workspace channels)."
  type        = bool
  default     = true
  nullable    = false
}

variable "pika_nodes_insecure" {
  description = "PIKA_NODES_INSECURE Worker var (allow insecure node transport; keep false in production)."
  type        = bool
  default     = false
  nullable    = false
}

variable "pika_relay_enabled" {
  description = "PIKA_RELAY_ENABLED Worker var (enable two-device relay)."
  type        = bool
  default     = true
  nullable    = false
}

variable "pika_agent_enabled" {
  description = "PIKA_AGENT_ENABLED Worker var (enable managed agent RPC endpoints)."
  type        = bool
  default     = true
  nullable    = false
}

variable "pika_public_enabled" {
  description = "PIKA_PUBLIC_ENABLED Worker var (enable public shared trajectory routes)."
  type        = bool
  default     = true
  nullable    = false
}

variable "cloudflare_turn_key_id" {
  description = "Optional Cloudflare Realtime TURN Key ID rendered into PIKA_TURN_KEY_ID in wrangler.toml (RFC-005 §3.2). Provide PIKA_TURN_API_TOKEN via Wrangler secret."
  type        = string
  default     = null
  nullable    = true

  validation {
    condition     = var.cloudflare_turn_key_id == null ? true : (trimspace(var.cloudflare_turn_key_id) == "" ? true : can(regex("^[A-Za-z0-9_-]{8,128}$", trimspace(var.cloudflare_turn_key_id))))
    error_message = "cloudflare_turn_key_id must be null, empty, or an 8-128 character alphanumeric/hyphen/underscore TURN Key ID."
  }
}

variable "enable_tail_worker" {
  description = "Attach the non-recursive pika-tail Worker consumer (tail_consumers) to pika-edge and render workers/pika-tail/wrangler.toml (RFC-006 §3.1.3). Set PIKA_TAIL_INGEST_SECRET on both workers via Wrangler secret."
  type        = bool
  default     = false
  nullable    = false
}

variable "tail_worker_name" {
  description = "Cloudflare Tail Worker script name referenced in tail_consumers when enable_tail_worker is true."
  type        = string
  default     = "pika-tail"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.tail_worker_name))
    error_message = "tail_worker_name must be 1-63 lowercase letters, digits, or hyphens and cannot start or end with a hyphen."
  }
}

variable "enable_cloud_conv" {
  description = "Provision dedicated PIKA_CLOUD_JOBS queue + DLQ, attach PIKA_CONV Service Binding and 15-minute Cron Trigger to pika-edge, and render workers/pika-conv/wrangler.toml (RFC-010 §4.2.1, §4.2.6)."
  type        = bool
  default     = false
  nullable    = false
}

variable "conv_worker_name" {
  description = "Cloudflare Cloud Conversations Worker script name (workers/pika-conv) referenced in the PIKA_CONV Service Binding when enable_cloud_conv is true."
  type        = string
  default     = "pika-conv"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.conv_worker_name))
    error_message = "conv_worker_name must be 1-63 lowercase letters, digits, or hyphens and cannot start or end with a hyphen."
  }
}

variable "conv_compatibility_date" {
  description = "Cloudflare Workers runtime compatibility_date written to workers/pika-conv/wrangler.toml."
  type        = string
  default     = "2026-10-01"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}$", var.conv_compatibility_date))
    error_message = "conv_compatibility_date must be formatted as YYYY-MM-DD."
  }
}

variable "conv_max_db_bytes" {
  description = "Hard ConversationDO SQLite storage admission cutoff in bytes (PIKA_CONV_MAX_DB_BYTES; default 768 MiB = 805306368)."
  type        = number
  default     = 805306368
  nullable    = false

  validation {
    condition     = var.conv_max_db_bytes >= 1048576 && var.conv_max_db_bytes <= 10000000000 && floor(var.conv_max_db_bytes) == var.conv_max_db_bytes
    error_message = "conv_max_db_bytes must be an integer between 1048576 (1 MiB) and 10000000000 (10 GB)."
  }
}

variable "cloud_queue_name" {
  description = "Dedicated Cloudflare Queue name bound as PIKA_CLOUD_JOBS for CloudMaintenance repairs and DO purges (separate from PIKA_JOBS)."
  type        = string
  default     = "pika-cloud-jobs"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.cloud_queue_name))
    error_message = "cloud_queue_name must be 1-63 lowercase letters, digits, or hyphens and cannot start or end with a hyphen."
  }
}

variable "cloud_dlq_name" {
  description = "Dead-letter Cloudflare Queue name for failed PIKA_CLOUD_JOBS messages."
  type        = string
  default     = "pika-cloud-jobs-dlq"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.cloud_dlq_name))
    error_message = "cloud_dlq_name must be 1-63 lowercase letters, digits, or hyphens and cannot start or end with a hyphen."
  }
}

variable "pika_cloud_emergency_drain" {
  description = "PIKA_CLOUD_EMERGENCY_DRAIN Worker var (consolidated emergency drain & execution pause knob when enable_cloud_conv = true, RFC-016 §7.2)."
  type        = bool
  default     = false
  nullable    = false

  validation {
    condition     = !var.pika_cloud_emergency_drain || var.enable_cloud_conv
    error_message = "pika_cloud_emergency_drain = true requires enable_cloud_conv = true."
  }
}

variable "pika_cloud_conv_drain_mode" {
  description = "Deprecated v0.10.0 compatibility input folded fail-closed into PIKA_CLOUD_EMERGENCY_DRAIN (RFC-016 §7.2); migrate to pika_cloud_emergency_drain."
  type        = bool
  default     = false
  nullable    = false

  validation {
    condition     = !var.pika_cloud_conv_drain_mode || var.enable_cloud_conv
    error_message = "pika_cloud_conv_drain_mode = true requires enable_cloud_conv = true."
  }
}

variable "pika_cloud_conv_pause_exec" {
  description = "Deprecated v0.10.0 compatibility input folded fail-closed into PIKA_CLOUD_EMERGENCY_DRAIN (RFC-016 §7.2); migrate to pika_cloud_emergency_drain."
  type        = bool
  default     = false
  nullable    = false

  validation {
    condition     = !var.pika_cloud_conv_pause_exec || var.enable_cloud_conv
    error_message = "pika_cloud_conv_pause_exec = true requires enable_cloud_conv = true."
  }
}

variable "pika_cloud_conv_insecure" {
  description = "PIKA_CLOUD_CONV_INSECURE Worker var (allow Cloud Conversations under AuthMode::None; keep false in production)."
  type        = bool
  default     = false
  nullable    = false

  validation {
    condition     = !var.pika_cloud_conv_insecure || var.enable_cloud_conv
    error_message = "pika_cloud_conv_insecure = true requires enable_cloud_conv = true."
  }
}

variable "enable_documents" {
  description = "Provision the private documents R2 bucket, render workers/pika-docs/wrangler.toml, and attach the PIKA_DOCS Service Binding to pika-edge (with PIKA_DOCS_ENABLED) and, when enable_cloud_conv is true, to pika-conv. Set PIKA_DOCS_SECRET on these Workers via Wrangler secret."
  type        = bool
  default     = false
  nullable    = false
}

variable "docs_worker_name" {
  description = "Cloudflare documents Worker script name (workers/pika-docs) referenced in the PIKA_DOCS Service Bindings when enable_documents is true."
  type        = string
  default     = "pika-docs"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.docs_worker_name))
    error_message = "docs_worker_name must be 1-63 lowercase letters, digits, or hyphens and cannot start or end with a hyphen."
  }
}

variable "docs_compatibility_date" {
  description = "Cloudflare Workers runtime compatibility_date written to workers/pika-docs/wrangler.toml."
  type        = string
  default     = "2026-10-01"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}$", var.docs_compatibility_date))
    error_message = "docs_compatibility_date must be formatted as YYYY-MM-DD."
  }
}

variable "documents_bucket_name" {
  description = "Private Cloudflare R2 bucket name for images and other files of documents, bound as DOCUMENT_ASSETS when enable_documents is true."
  type        = string
  default     = "pika-documents"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.documents_bucket_name))
    error_message = "documents_bucket_name must be 3-63 lowercase letters, digits, or hyphens and start/end with an alphanumeric character."
  }
}
