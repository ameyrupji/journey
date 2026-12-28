output "raw_bucket" { value = aws_s3_bucket.raw.bucket }
output "skeleton_bucket" { value = aws_s3_bucket.skeleton.bucket }
output "app_kms_keys" { value = { for k, v in aws_kms_key.app : k => v.arn } }
output "ingest_stream" { value = aws_kinesis_stream.ingest.name }
output "ingest_alb_dns" { value = aws_lb.ingest.dns_name }
output "ingest_ecr_repo" { value = aws_ecr_repository.ingest.repository_url }
output "ingest_app_keys" {
  value     = { for a in var.app_names : a => random_password.app_key[a].result }
  sensitive = true
}
# Each backend's key for GET /v1/appconfig (its own configuration): put it in that backend's environment, never in a browser.
output "backend_service_keys" {
  value     = local.secrets_service_keys
  sensitive = true
}
output "query_alb_dns" { value = try(aws_lb.query[0].dns_name, null) }
output "indexer_ecr_repo" { value = try(aws_ecr_repository.indexer_query["indexer"].repository_url, null) }
output "query_ecr_repo" { value = try(aws_ecr_repository.indexer_query["query-api"].repository_url, null) }
output "clickhouse_addr" { value = local.clickhouse_addr }
output "edge_domain" { value = try(aws_cloudfront_distribution.edge[0].domain_name, null) }
output "edge_distribution_id" { value = try(aws_cloudfront_distribution.edge[0].id, null) }
output "ui_bucket" { value = try(aws_s3_bucket.ui[0].bucket, null) }
output "dr_buckets" {
  value = var.enable_dr ? { raw = aws_s3_bucket.raw_dr[0].bucket, skeleton = aws_s3_bucket.skeleton_dr[0].bucket } : null
}
