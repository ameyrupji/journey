# Provisioned (not on-demand): cheaper at sustained volume. Autoscale shard count later.
resource "aws_kinesis_stream" "ingest" {
  name             = "journey-${var.environment}-ingest"
  shard_count      = var.ingest_shard_count
  retention_period = 24
  encryption_type  = "KMS"
  kms_key_id       = aws_kms_key.platform.key_id

  stream_mode_details {
    stream_mode = "PROVISIONED"
  }
}
