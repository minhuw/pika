output "wrangler_toml" {
  description = "Rendered workers/pika-edge/wrangler.toml content synced by scripts/deploy-edge.sh."

  value = templatefile("${path.module}/templates/wrangler.toml.tftpl", {
    worker_name            = var.worker_name
    compatibility_date     = var.compatibility_date
    workers_dev            = local.effective_workers_dev
    r2_bucket_name         = cloudflare_r2_bucket.objects.name
    r2_preview_bucket_name = var.create_preview_bucket ? cloudflare_r2_bucket.objects_preview[0].name : null
    queue_name             = cloudflare_queue.jobs.queue_name
    dlq_name               = cloudflare_queue.jobs_dlq.queue_name
    queue_max_batch_size   = var.queue_max_batch_size
    queue_max_retries      = var.queue_max_retries
    worker_cpu_ms          = var.worker_cpu_ms
    pika_base_path         = var.pika_base_path
    pika_single_user       = var.pika_single_user
    pika_auth_mode         = var.pika_auth_mode
    pika_cookie_secure     = var.pika_cookie_secure
    pika_nodes_enabled     = var.pika_nodes_enabled
    pika_nodes_insecure    = var.pika_nodes_insecure
    pika_relay_enabled     = var.pika_relay_enabled
    pika_agent_enabled     = var.pika_agent_enabled
    pika_public_enabled    = var.pika_public_enabled
  })
}

output "worker_name" {
  description = "Cloudflare Worker script name."
  value       = var.worker_name
}

output "r2_bucket_name" {
  description = "Provisioned primary R2 bucket name bound as PIKA_OBJECTS."
  value       = cloudflare_r2_bucket.objects.name
}

output "r2_preview_bucket_name" {
  description = "Provisioned preview R2 bucket name, or null when create_preview_bucket is false."
  value       = var.create_preview_bucket ? cloudflare_r2_bucket.objects_preview[0].name : null
}

output "queue_id" {
  description = "Cloudflare Queue ID for PIKA_JOBS."
  value       = cloudflare_queue.jobs.queue_id
}

output "queue_name" {
  description = "Cloudflare Queue name for PIKA_JOBS."
  value       = cloudflare_queue.jobs.queue_name
}

output "dlq_id" {
  description = "Cloudflare Dead-Letter Queue ID."
  value       = cloudflare_queue.jobs_dlq.queue_id
}

output "dlq_name" {
  description = "Cloudflare Dead-Letter Queue name."
  value       = cloudflare_queue.jobs_dlq.queue_name
}

output "custom_domain_hostname" {
  description = "Attached Workers Custom Domain hostname, or null when enable_custom_domain is false."
  value       = var.enable_custom_domain ? cloudflare_workers_custom_domain.pika[0].hostname : null
}

output "custom_domain_id" {
  description = "Attached Workers Custom Domain ID, or null when enable_custom_domain is false."
  value       = var.enable_custom_domain ? cloudflare_workers_custom_domain.pika[0].id : null
}

output "workers_dev" {
  description = "Effective workers_dev boolean rendered into wrangler.toml."
  value       = local.effective_workers_dev
}
