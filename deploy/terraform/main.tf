locals {
  r2_bucket_location              = var.r2_bucket_location == null ? null : (trimspace(var.r2_bucket_location) == "" ? null : lower(trimspace(var.r2_bucket_location)))
  custom_domain                   = var.custom_domain == null ? "" : trimspace(var.custom_domain)
  has_custom_domain               = local.custom_domain != ""
  zone_id                         = var.zone_id == null ? "" : trimspace(var.zone_id)
  effective_workers_dev           = var.workers_dev != null ? var.workers_dev : !local.has_custom_domain
  cloudflare_turn_key_id          = var.cloudflare_turn_key_id == null ? "" : trimspace(var.cloudflare_turn_key_id)
  effective_cloud_emergency_drain = var.pika_cloud_emergency_drain || var.pika_cloud_conv_drain_mode || var.pika_cloud_conv_pause_exec
}

resource "cloudflare_r2_bucket" "objects" {
  account_id = var.account_id
  name       = var.r2_bucket_name
  location   = local.r2_bucket_location

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [location]

    precondition {
      condition     = var.enable_cloud_conv || !(local.effective_cloud_emergency_drain || var.pika_cloud_conv_insecure)
      error_message = "pika_cloud_emergency_drain (or legacy pika_cloud_conv_drain_mode / pika_cloud_conv_pause_exec) or pika_cloud_conv_insecure set to true requires enable_cloud_conv = true."
    }
  }
}

resource "cloudflare_r2_bucket_lifecycle" "objects" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.objects.name

  rules = [
    {
      id      = "abort-incomplete-multipart-24h"
      enabled = true
      conditions = {
        prefix = ""
      }
      abort_multipart_uploads_transition = {
        condition = {
          max_age = 86400
          type    = "Age"
        }
      }
    }
  ]
}

resource "cloudflare_r2_bucket" "objects_preview" {
  count = var.create_preview_bucket ? 1 : 0

  account_id = var.account_id
  name       = var.r2_preview_bucket_name
  location   = local.r2_bucket_location

  lifecycle {
    ignore_changes = [location]

    precondition {
      condition     = var.r2_preview_bucket_name != var.r2_bucket_name
      error_message = "r2_preview_bucket_name must differ from r2_bucket_name when create_preview_bucket is true."
    }
  }
}

resource "cloudflare_r2_bucket_lifecycle" "objects_preview" {
  count = var.create_preview_bucket ? 1 : 0

  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.objects_preview[0].name

  rules = [
    {
      id      = "abort-incomplete-multipart-24h"
      enabled = true
      conditions = {
        prefix = ""
      }
      abort_multipart_uploads_transition = {
        condition = {
          max_age = 86400
          type    = "Age"
        }
      }
    }
  ]
}

resource "cloudflare_queue" "jobs" {
  account_id = var.account_id
  queue_name = var.queue_name
}

resource "cloudflare_queue" "jobs_dlq" {
  account_id = var.account_id
  queue_name = var.dlq_name

  lifecycle {
    precondition {
      condition     = var.dlq_name != var.queue_name
      error_message = "dlq_name must differ from queue_name."
    }
  }
}

resource "cloudflare_queue" "cloud_jobs" {
  count = var.enable_cloud_conv ? 1 : 0

  account_id = var.account_id
  queue_name = var.cloud_queue_name

  lifecycle {
    precondition {
      condition     = var.cloud_queue_name != var.queue_name && var.cloud_queue_name != var.dlq_name
      error_message = "cloud_queue_name must differ from queue_name and dlq_name."
    }

    precondition {
      condition     = var.conv_worker_name != var.worker_name && (!var.enable_tail_worker || var.conv_worker_name != var.tail_worker_name)
      error_message = "conv_worker_name must differ from worker_name and tail_worker_name."
    }
  }
}

resource "cloudflare_queue" "cloud_jobs_dlq" {
  count = var.enable_cloud_conv ? 1 : 0

  account_id = var.account_id
  queue_name = var.cloud_dlq_name

  lifecycle {
    precondition {
      condition     = var.cloud_dlq_name != var.cloud_queue_name && var.cloud_dlq_name != var.queue_name && var.cloud_dlq_name != var.dlq_name
      error_message = "cloud_dlq_name must differ from cloud_queue_name, queue_name, and dlq_name."
    }
  }
}

resource "cloudflare_r2_bucket" "documents" {
  count = var.enable_documents ? 1 : 0

  account_id = var.account_id
  name       = var.documents_bucket_name
  location   = local.r2_bucket_location

  lifecycle {
    ignore_changes = [location]

    precondition {
      condition     = var.documents_bucket_name != var.r2_bucket_name && (!var.create_preview_bucket || var.documents_bucket_name != var.r2_preview_bucket_name)
      error_message = "documents_bucket_name must differ from r2_bucket_name and r2_preview_bucket_name."
    }

    precondition {
      condition     = var.docs_worker_name != var.worker_name && (!var.enable_tail_worker || var.docs_worker_name != var.tail_worker_name) && (!var.enable_cloud_conv || var.docs_worker_name != var.conv_worker_name)
      error_message = "docs_worker_name must differ from worker_name, tail_worker_name, and conv_worker_name."
    }
  }
}

resource "cloudflare_workers_custom_domain" "pika" {
  count = local.has_custom_domain ? 1 : 0

  account_id = var.account_id
  zone_id    = local.zone_id
  hostname   = local.custom_domain
  service    = var.worker_name

  lifecycle {
    precondition {
      condition     = can(regex("^[0-9a-fA-F]{32}$", local.zone_id))
      error_message = "zone_id must be a valid 32-character hexadecimal Cloudflare Zone ID when custom_domain is set."
    }
  }
}
