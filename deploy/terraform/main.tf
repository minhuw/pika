locals {
  r2_bucket_location     = var.r2_bucket_location == null ? null : (trimspace(var.r2_bucket_location) == "" ? null : lower(trimspace(var.r2_bucket_location)))
  custom_domain          = var.custom_domain == null ? "" : trimspace(var.custom_domain)
  zone_id                = var.zone_id == null ? "" : trimspace(var.zone_id)
  effective_workers_dev  = var.workers_dev != null ? var.workers_dev : !var.enable_custom_domain
  cloudflare_turn_key_id = var.cloudflare_turn_key_id == null ? "" : trimspace(var.cloudflare_turn_key_id)
}

resource "cloudflare_r2_bucket" "objects" {
  account_id = var.account_id
  name       = var.r2_bucket_name
  location   = local.r2_bucket_location

  lifecycle {
    ignore_changes = [location]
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

resource "cloudflare_workers_custom_domain" "pika" {
  count = var.enable_custom_domain ? 1 : 0

  account_id = var.account_id
  zone_id    = local.zone_id
  hostname   = local.custom_domain
  service    = var.worker_name

  lifecycle {
    precondition {
      condition     = local.custom_domain != ""
      error_message = "custom_domain must be set to a non-empty hostname when enable_custom_domain is true."
    }

    precondition {
      condition     = can(regex("^[0-9a-fA-F]{32}$", local.zone_id))
      error_message = "zone_id must be a valid 32-character hexadecimal Cloudflare Zone ID when enable_custom_domain is true."
    }
  }
}
