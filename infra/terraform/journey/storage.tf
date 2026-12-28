# Platform key: skeleton data, streams, audit logs.
resource "aws_kms_key" "platform" {
  description         = "journey-${var.environment} platform"
  enable_key_rotation = true
}

# One key per micro app so detail-tier access can be restricted per app (defense in depth).
resource "aws_kms_key" "app" {
  for_each            = toset(var.app_names)
  description         = "journey-${var.environment} detail tier: ${each.key}"
  enable_key_rotation = true
}

# Detail tier: replay chunks and event payloads, prefixed per app. 1 year retention.
resource "aws_s3_bucket" "raw" {
  bucket = "journey-${var.environment}-raw"
}

resource "aws_s3_bucket_public_access_block" "raw" {
  bucket                  = aws_s3_bucket.raw.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "raw" {
  bucket = aws_s3_bucket.raw.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "raw" {
  bucket = aws_s3_bucket.raw.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.platform.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "raw" {
  bucket = aws_s3_bucket.raw.id
  rule {
    id     = "replay-retention"
    status = "Enabled"
    filter {}
    transition {
      days          = var.replay_ia_transition_days
      storage_class = "STANDARD_IA"
    }
    expiration {
      days = var.replay_retention_days
    }
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
  }
}

# Skeleton + audit logs: long-term retention, moved to Glacier. No expiry (HIPAA 6 year minimum).
resource "aws_s3_bucket" "skeleton" {
  bucket = "journey-${var.environment}-skeleton"
}

resource "aws_s3_bucket_public_access_block" "skeleton" {
  bucket                  = aws_s3_bucket.skeleton.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "skeleton" {
  bucket = aws_s3_bucket.skeleton.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "skeleton" {
  bucket = aws_s3_bucket.skeleton.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.platform.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "skeleton" {
  bucket = aws_s3_bucket.skeleton.id
  rule {
    id     = "long-term-archive"
    status = "Enabled"
    filter {}
    transition {
      days          = 90
      storage_class = "GLACIER"
    }
  }
}

# S3 Object Lock, COMPLIANCE mode, on the skeleton/audit bucket (HIPAA 6 year documentation retention).
# Irreversible once data is written: leave off until you mean it. Applied via the config resource on the
# versioned bucket, so enabling it later does not replace the bucket.
resource "aws_s3_bucket_object_lock_configuration" "skeleton" {
  count  = var.skeleton_object_lock_enabled ? 1 : 0
  bucket = aws_s3_bucket.skeleton.id
  rule {
    default_retention {
      mode = "COMPLIANCE"
      days = var.skeleton_object_lock_days
    }
  }
  depends_on = [aws_s3_bucket_versioning.skeleton]
}
