# Optional passive-region (DR) pieces, active-passive:
#  - replica buckets in the DR region (versioned, KMS-encrypted with DR keys)
#  - S3 cross-region replication from the raw and skeleton buckets
#  - Route 53 failover records (primary healthy -> primary, else secondary), each gated by variables
# KMS: existing keys are single-region (cannot be converted to multi-Region keys), so the DR region gets its OWN keys and
# replication re-encrypts with them. Per-app key separation in the DR region is a follow-up (one DR platform key for now).

resource "aws_kms_key" "dr" {
  count               = var.enable_dr ? 1 : 0
  provider            = aws.dr
  description         = "journey-${var.environment} DR replica key"
  enable_key_rotation = true
}

resource "aws_s3_bucket" "raw_dr" {
  count    = var.enable_dr ? 1 : 0
  provider = aws.dr
  bucket   = "${aws_s3_bucket.raw.bucket}-dr"
}

resource "aws_s3_bucket" "skeleton_dr" {
  count    = var.enable_dr ? 1 : 0
  provider = aws.dr
  bucket   = "${aws_s3_bucket.skeleton.bucket}-dr"
}

resource "aws_s3_bucket_versioning" "raw_dr" {
  count    = var.enable_dr ? 1 : 0
  provider = aws.dr
  bucket   = aws_s3_bucket.raw_dr[0].id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_versioning" "skeleton_dr" {
  count    = var.enable_dr ? 1 : 0
  provider = aws.dr
  bucket   = aws_s3_bucket.skeleton_dr[0].id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_public_access_block" "dr" {
  provider                = aws.dr
  for_each                = var.enable_dr ? { raw = aws_s3_bucket.raw_dr[0].id, skeleton = aws_s3_bucket.skeleton_dr[0].id } : {}
  bucket                  = each.value
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "dr" {
  provider = aws.dr
  for_each = var.enable_dr ? { raw = aws_s3_bucket.raw_dr[0].id, skeleton = aws_s3_bucket.skeleton_dr[0].id } : {}
  bucket   = each.value
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.dr[0].arn
    }
    bucket_key_enabled = true
  }
}

# The replica copy follows the same 1-year replay retention as the primary.
resource "aws_s3_bucket_lifecycle_configuration" "raw_dr" {
  count    = var.enable_dr ? 1 : 0
  provider = aws.dr
  bucket   = aws_s3_bucket.raw_dr[0].id
  rule {
    id     = "replay-retention"
    status = "Enabled"
    filter {}
    expiration {
      days = 365
    }
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }
}

# --- replication role (IAM is global, created in the primary provider) ---
data "aws_iam_policy_document" "dr_assume" {
  count = var.enable_dr ? 1 : 0
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["s3.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "replication" {
  count              = var.enable_dr ? 1 : 0
  name               = "journey-${var.environment}-s3-replication"
  assume_role_policy = data.aws_iam_policy_document.dr_assume[0].json
}

data "aws_iam_policy_document" "replication" {
  count = var.enable_dr ? 1 : 0
  statement {
    actions   = ["s3:GetReplicationConfiguration", "s3:ListBucket"]
    resources = [aws_s3_bucket.raw.arn, aws_s3_bucket.skeleton.arn]
  }
  statement {
    actions   = ["s3:GetObjectVersionForReplication", "s3:GetObjectVersionAcl", "s3:GetObjectVersionTagging"]
    resources = ["${aws_s3_bucket.raw.arn}/*", "${aws_s3_bucket.skeleton.arn}/*"]
  }
  statement {
    actions   = ["s3:ReplicateObject", "s3:ReplicateDelete", "s3:ReplicateTags"]
    resources = ["${aws_s3_bucket.raw_dr[0].arn}/*", "${aws_s3_bucket.skeleton_dr[0].arn}/*"]
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.platform.arn]
  }
  statement {
    actions   = ["kms:Encrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.dr[0].arn]
  }
}

resource "aws_iam_role_policy" "replication" {
  count  = var.enable_dr ? 1 : 0
  name   = "replication"
  role   = aws_iam_role.replication[0].id
  policy = data.aws_iam_policy_document.replication[0].json
}

resource "aws_s3_bucket_replication_configuration" "raw" {
  count  = var.enable_dr ? 1 : 0
  bucket = aws_s3_bucket.raw.bucket
  role   = aws_iam_role.replication[0].arn
  rule {
    id     = "raw-to-dr"
    status = "Enabled"
    filter {}
    delete_marker_replication { status = "Enabled" }
    source_selection_criteria {
      sse_kms_encrypted_objects { status = "Enabled" }
    }
    destination {
      bucket        = aws_s3_bucket.raw_dr[0].arn
      storage_class = "STANDARD_IA"
      encryption_configuration { replica_kms_key_id = aws_kms_key.dr[0].arn }
    }
  }
  depends_on = [aws_s3_bucket_versioning.raw_dr[0]]
}

resource "aws_s3_bucket_replication_configuration" "skeleton" {
  count  = var.enable_dr ? 1 : 0
  bucket = aws_s3_bucket.skeleton.bucket
  role   = aws_iam_role.replication[0].arn
  rule {
    id     = "skeleton-to-dr"
    status = "Enabled"
    filter {}
    delete_marker_replication { status = "Enabled" }
    source_selection_criteria {
      sse_kms_encrypted_objects { status = "Enabled" }
    }
    destination {
      bucket        = aws_s3_bucket.skeleton_dr[0].arn
      storage_class = "GLACIER"
      encryption_configuration { replica_kms_key_id = aws_kms_key.dr[0].arn }
    }
  }
  depends_on = [aws_s3_bucket_versioning.skeleton_dr[0]]
}

# --- Route 53 failover (off by default) ---
resource "aws_route53_health_check" "primary" {
  count             = var.enable_dr ? (var.enable_dns_failover ? 1 : 0) : 0
  fqdn              = var.dns_primary_target
  port              = 443
  type              = "HTTPS"
  resource_path     = "/healthz"
  failure_threshold = 3
  request_interval  = 30
}

resource "aws_route53_record" "primary" {
  count           = var.enable_dr ? (var.enable_dns_failover ? 1 : 0) : 0
  zone_id         = var.dns_zone_id
  name            = var.dns_name
  type            = "CNAME"
  ttl             = 60
  records         = [var.dns_primary_target]
  set_identifier  = "primary"
  health_check_id = aws_route53_health_check.primary[0].id
  failover_routing_policy { type = "PRIMARY" }
}

resource "aws_route53_record" "secondary" {
  count          = var.enable_dr ? (var.enable_dns_failover ? 1 : 0) : 0
  zone_id        = var.dns_zone_id
  name           = var.dns_name
  type           = "CNAME"
  ttl            = 60
  records        = [var.dns_secondary_target]
  set_identifier = "secondary"
  failover_routing_policy { type = "SECONDARY" }
}
