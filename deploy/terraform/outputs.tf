output "wrangler_toml" {
  description = "Rendered workers/pika-edge/wrangler.toml content synced by scripts/deploy-edge.sh."

  value = templatefile("${path.module}/templates/wrangler.toml.tftpl", {
    worker_name                = var.worker_name
    compatibility_date         = var.compatibility_date
    workers_dev                = local.effective_workers_dev
    r2_bucket_name             = cloudflare_r2_bucket.objects.name
    r2_preview_bucket_name     = var.create_preview_bucket ? cloudflare_r2_bucket.objects_preview[0].name : null
    queue_name                 = cloudflare_queue.jobs.queue_name
    dlq_name                   = cloudflare_queue.jobs_dlq.queue_name
    queue_max_batch_size       = var.queue_max_batch_size
    queue_max_retries          = var.queue_max_retries
    worker_cpu_ms              = var.worker_cpu_ms
    pika_base_path             = var.pika_base_path
    pika_single_user           = var.pika_single_user
    pika_auth_mode             = var.pika_auth_mode
    pika_cookie_secure         = var.pika_cookie_secure
    pika_nodes_enabled         = var.pika_nodes_enabled
    pika_nodes_insecure        = var.pika_nodes_insecure
    pika_relay_enabled         = var.pika_relay_enabled
    pika_agent_enabled         = var.pika_agent_enabled
    pika_public_enabled        = var.pika_public_enabled
    cloudflare_turn_key_id     = local.cloudflare_turn_key_id
    enable_tail_worker         = var.enable_tail_worker
    tail_worker_name           = var.tail_worker_name
    enable_cloud_conv          = var.enable_cloud_conv
    conv_worker_name           = var.conv_worker_name
    cloud_queue_name           = var.enable_cloud_conv ? cloudflare_queue.cloud_jobs[0].queue_name : null
    cloud_dlq_name             = var.enable_cloud_conv ? cloudflare_queue.cloud_jobs_dlq[0].queue_name : null
    pika_cloud_emergency_drain = local.effective_cloud_emergency_drain
    pika_cloud_conv_insecure   = var.pika_cloud_conv_insecure
    enable_documents           = var.enable_documents
    docs_worker_name           = var.docs_worker_name
  })
}

output "tail_wrangler_toml" {
  description = "Rendered workers/pika-tail/wrangler.toml content synced by scripts/deploy-edge.sh when enable_tail_worker is true."

  value = var.enable_tail_worker ? templatefile("${path.module}/templates/tail-wrangler.toml.tftpl", {
    tail_worker_name   = var.tail_worker_name
    worker_name        = var.worker_name
    compatibility_date = var.compatibility_date
    pika_single_user   = var.pika_single_user
  }) : ""
}

output "conv_wrangler_toml" {
  description = "Rendered workers/pika-conv/wrangler.toml content synced by scripts/deploy-edge.sh when enable_cloud_conv is true."

  value = var.enable_cloud_conv ? templatefile("${path.module}/templates/conv-wrangler.toml.tftpl", {
    conv_worker_name        = var.conv_worker_name
    worker_name             = var.worker_name
    conv_compatibility_date = var.conv_compatibility_date
    pika_base_path          = var.pika_base_path
    conv_max_db_bytes       = var.conv_max_db_bytes
    r2_bucket_name          = cloudflare_r2_bucket.objects.name
    enable_tail_worker      = var.enable_tail_worker
    tail_worker_name        = var.tail_worker_name
    enable_documents        = var.enable_documents
    docs_worker_name        = var.docs_worker_name
  }) : ""
}

output "docs_wrangler_toml" {
  description = "Rendered workers/pika-docs/wrangler.toml content synced by scripts/deploy-edge.sh when enable_documents is true."

  value = var.enable_documents ? templatefile("${path.module}/templates/docs-wrangler.toml.tftpl", {
    docs_worker_name        = var.docs_worker_name
    docs_compatibility_date = var.docs_compatibility_date
    documents_bucket_name   = cloudflare_r2_bucket.documents[0].name
    worker_name             = var.worker_name
    pika_base_path          = var.pika_base_path
  }) : ""
}

output "enable_documents" {
  description = "Whether the workers/pika-docs documents Worker and its R2 bucket are enabled."
  value       = var.enable_documents
}

output "docs_worker_name" {
  description = "Cloudflare documents Worker script name."
  value       = var.docs_worker_name
}

output "documents_bucket_name" {
  description = "Provisioned documents R2 bucket name bound as DOCUMENT_ASSETS, or null when enable_documents is false."
  value       = var.enable_documents ? cloudflare_r2_bucket.documents[0].name : null
}

output "enable_cloud_conv" {
  description = "Whether the workers/pika-conv Cloud Conversations Worker and PIKA_CLOUD_JOBS queue are enabled."
  value       = var.enable_cloud_conv
}

output "conv_worker_name" {
  description = "Cloudflare Cloud Conversations Worker script name."
  value       = var.conv_worker_name
}

output "cloud_queue_id" {
  description = "Cloudflare Queue ID for PIKA_CLOUD_JOBS, or null when enable_cloud_conv is false."
  value       = var.enable_cloud_conv ? cloudflare_queue.cloud_jobs[0].queue_id : null
}

output "cloud_queue_name" {
  description = "Cloudflare Queue name for PIKA_CLOUD_JOBS, or null when enable_cloud_conv is false."
  value       = var.enable_cloud_conv ? cloudflare_queue.cloud_jobs[0].queue_name : null
}

output "cloud_dlq_id" {
  description = "Cloudflare Dead-Letter Queue ID for PIKA_CLOUD_JOBS, or null when enable_cloud_conv is false."
  value       = var.enable_cloud_conv ? cloudflare_queue.cloud_jobs_dlq[0].queue_id : null
}

output "cloud_dlq_name" {
  description = "Cloudflare Dead-Letter Queue name for PIKA_CLOUD_JOBS, or null when enable_cloud_conv is false."
  value       = var.enable_cloud_conv ? cloudflare_queue.cloud_jobs_dlq[0].queue_name : null
}

output "enable_tail_worker" {
  description = "Whether the pika-tail consumer Worker is enabled."
  value       = var.enable_tail_worker
}

output "tail_worker_name" {
  description = "Cloudflare Tail Worker script name."
  value       = var.tail_worker_name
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
  description = "Attached Workers Custom Domain hostname, or null when custom_domain is unset."
  value       = local.has_custom_domain ? cloudflare_workers_custom_domain.pika[0].hostname : null
}

output "custom_domain_id" {
  description = "Attached Workers Custom Domain ID, or null when custom_domain is unset."
  value       = local.has_custom_domain ? cloudflare_workers_custom_domain.pika[0].id : null
}

output "workers_dev" {
  description = "Effective workers_dev boolean rendered into wrangler.toml."
  value       = local.effective_workers_dev
}
