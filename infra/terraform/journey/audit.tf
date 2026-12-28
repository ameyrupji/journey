# Audit trail: CloudTrail with S3 data events for the raw and skeleton buckets, delivered to the skeleton bucket
# under cloudtrail/ (long-term, optionally Object Lock COMPLIANCE via the storage module).

data "aws_caller_identity" "current" {
  count = var.enable_cloudtrail ? 1 : 0

}

data "aws_partition" "current" {
  count = var.enable_cloudtrail ? 1 : 0

}

locals {
  audit_trail_name = "journey-${var.environment}"
  audit_trail_arn  = var.enable_cloudtrail ? ("arn:${data.aws_partition.current[0].partition}:cloudtrail:${var.region}:${data.aws_caller_identity.current[0].account_id}:trail/${local.audit_trail_name}") : null
}

# Dedicated key so CloudTrail can write without touching the platform key policy.
data "aws_iam_policy_document" "key" {
  count = var.enable_cloudtrail ? 1 : 0
  statement {
    sid       = "AccountAdmin"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current[0].partition}:iam::${data.aws_caller_identity.current[0].account_id}:root"]
    }
  }
  statement {
    sid       = "CloudTrailEncrypt"
    actions   = ["kms:GenerateDataKey*"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = [local.audit_trail_arn]
    }
  }
  statement {
    sid       = "CloudTrailDescribe"
    actions   = ["kms:DescribeKey"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
  }
}

resource "aws_kms_key" "trail" {
  count               = var.enable_cloudtrail ? 1 : 0
  description         = "journey-${var.environment} cloudtrail"
  enable_key_rotation = true
  policy              = data.aws_iam_policy_document.key[0].json
}

# Skeleton bucket policy: CloudTrail delivery + TLS only.
data "aws_iam_policy_document" "bucket" {
  count = var.enable_cloudtrail ? 1 : 0
  statement {
    sid       = "CloudTrailAclCheck"
    actions   = ["s3:GetBucketAcl"]
    resources = [aws_s3_bucket.skeleton.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = [local.audit_trail_arn]
    }
  }
  statement {
    sid       = "CloudTrailWrite"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.skeleton.arn}/cloudtrail/AWSLogs/${data.aws_caller_identity.current[0].account_id}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "s3:x-amz-acl"
      values   = ["bucket-owner-full-control"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = [local.audit_trail_arn]
    }
  }
  dynamic "statement" {
    for_each = !var.use_emulator ? [1] : []
    content {
      sid       = "DenyInsecureTransport"
      effect    = "Deny"
      actions   = ["s3:*"]
      resources = [aws_s3_bucket.skeleton.arn, "${aws_s3_bucket.skeleton.arn}/*"]
      principals {
        type        = "*"
        identifiers = ["*"]
      }
      condition {
        test     = "Bool"
        variable = "aws:SecureTransport"
        values   = ["false"]
      }
    }
  }
}

resource "aws_s3_bucket_policy" "skeleton" {
  count  = var.enable_cloudtrail ? 1 : 0
  bucket = aws_s3_bucket.skeleton.bucket
  policy = data.aws_iam_policy_document.bucket[0].json
}

resource "aws_cloudtrail" "journey" {
  count                         = var.enable_cloudtrail ? 1 : 0
  name                          = local.audit_trail_name
  s3_bucket_name                = aws_s3_bucket.skeleton.bucket
  s3_key_prefix                 = "cloudtrail"
  kms_key_id                    = aws_kms_key.trail[0].arn
  is_multi_region_trail         = true
  include_global_service_events = true
  enable_log_file_validation    = true

  # Who read which replay / detail object, and who changed what.
  event_selector {
    read_write_type           = "All"
    include_management_events = true
    data_resource {
      type   = "AWS::S3::Object"
      values = ["${aws_s3_bucket.raw.arn}/", "${aws_s3_bucket.skeleton.arn}/"]
    }
  }

  depends_on = [aws_s3_bucket_policy.skeleton[0]]
}
