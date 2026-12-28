# Edge: one CloudFront distribution in front of
#   /v1/replay*, /v1/events*, /v1/otlp/*  -> ingest ALB (what the SDK sends)
#   /v1/config*, /v1/flags*, /v1/content*, /v1/appconfig*, /v1/release*  -> ingest ALB (what the SDK reads: capture switch, flags, content,
#                                           application configuration, and which release this person gets; the UI's own calls are under /api)
#   /api/*                                -> query API (the Journey UI's calls; the query API answers under /api)
#   everything else                       -> private S3 bucket with the Journey UI (OAC)
# plus a WAFv2 web ACL (rate limit + AWS managed common rules). TLS 1.2+ when a custom certificate is supplied.
# WAF scope CLOUDFRONT only exists in us-east-1, so this root must run in us-east-1 (or add a us-east-1 provider alias).

locals {
  edge_ui_bucket = "" != "" ? "" : "journey-${var.environment}-ui"
  edge_custom    = var.edge_acm_certificate_arn != ""
}

data "aws_cloudfront_cache_policy" "disabled" {
  count = var.enable_edge ? 1 : 0
  name  = "Managed-CachingDisabled"
}

data "aws_cloudfront_cache_policy" "optimized" {
  count = var.enable_edge ? 1 : 0
  name  = "Managed-CachingOptimized"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_no_host" {
  count = var.enable_edge ? 1 : 0
  name  = "Managed-AllViewerExceptHostHeader"
}

# --- UI bucket (private; only this distribution can read it) ---
resource "aws_s3_bucket" "ui" {
  count  = var.enable_edge ? 1 : 0
  bucket = local.edge_ui_bucket
}

resource "aws_s3_bucket_public_access_block" "ui" {
  count                   = var.enable_edge ? 1 : 0
  bucket                  = aws_s3_bucket.ui[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "ui" {
  count  = var.enable_edge ? 1 : 0
  bucket = aws_s3_bucket.ui[0].id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_cloudfront_origin_access_control" "ui" {
  count                             = var.enable_edge ? 1 : 0
  name                              = "journey-${var.environment}-ui"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# SPA routing for the UI only: rewrite extension-less paths to /index.html (a custom error response would also
# rewrite API 403/404s, so it is not used).
resource "aws_cloudfront_function" "spa" {
  count   = var.enable_edge ? 1 : 0
  name    = "journey-${var.environment}-spa"
  runtime = "cloudfront-js-2.0"
  publish = true
  code    = <<-JS
    function handler(event) {
      var r = event.request;
      if (r.uri.indexOf('.') === -1) { r.uri = '/index.html'; }
      return r;
    }
  JS
}

# --- WAF ---
resource "aws_wafv2_web_acl" "edge" {
  count = var.enable_edge ? 1 : 0
  name  = "journey-${var.environment}"
  scope = "CLOUDFRONT"

  default_action {
    allow {}
  }

  rule {
    name     = "rate-limit"
    priority = 1
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = var.waf_rate_limit
        aggregate_key_type = "IP"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "rate-limit"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-common"
    priority = 2
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
        # rrweb chunks are far larger than the 8 KB body limit, so count instead of block.
        rule_action_override {
          name = "SizeRestrictions_BODY"
          action_to_use {
            count {}
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "aws-common"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "journey-${var.environment}"
    sampled_requests_enabled   = true
  }
}

# WAF logs without credentials or tokens (HIPAA: do not log Authorization).
resource "aws_cloudwatch_log_group" "waf" {
  count             = var.enable_edge ? 1 : 0
  name              = "aws-waf-logs-journey-${var.environment}"
  retention_in_days = 90
}

resource "aws_wafv2_web_acl_logging_configuration" "edge" {
  count                   = var.enable_edge ? 1 : 0
  resource_arn            = aws_wafv2_web_acl.edge[0].arn
  log_destination_configs = [aws_cloudwatch_log_group.waf[0].arn]
  redacted_fields {
    single_header { name = "authorization" }
  }
  redacted_fields {
    single_header { name = "x-journey-key" }
  }
}

# --- distribution ---
resource "aws_cloudfront_distribution" "edge" {
  count               = var.enable_edge ? 1 : 0
  enabled             = true
  comment             = "journey-${var.environment}"
  default_root_object = "index.html"
  aliases             = var.edge_domain_name != "" ? [var.edge_domain_name] : []
  web_acl_id          = aws_wafv2_web_acl.edge[0].arn
  http_version        = "http2and3"
  price_class         = "PriceClass_100"

  origin {
    origin_id                = "ui"
    domain_name              = aws_s3_bucket.ui[0].bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.ui[0].id
  }

  origin {
    origin_id   = "ingest"
    domain_name = aws_lb.ingest.dns_name
    custom_header {
      name  = "X-Origin-Verify"
      value = local.origin_verify_secret
    }
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = var.edge_origin_protocol_policy
      origin_ssl_protocols   = ["TLSv1.2"]
      origin_read_timeout    = 30
    }
  }

  origin {
    origin_id   = "query"
    domain_name = aws_lb.query[0].dns_name
    custom_header {
      name  = "X-Origin-Verify"
      value = local.origin_verify_secret
    }
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = var.edge_origin_protocol_policy
      origin_ssl_protocols   = ["TLSv1.2"]
      origin_read_timeout    = 60
    }
  }

  default_cache_behavior {
    target_origin_id       = "ui"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized[0].id
    compress               = true
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.spa[0].arn
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = toset(["/v1/replay*", "/v1/events*", "/v1/otlp/*", "/v1/config*", "/v1/flags*", "/v1/content*", "/v1/appconfig*", "/v1/release*"])
    content {
      path_pattern             = ordered_cache_behavior.value
      target_origin_id         = "ingest"
      viewer_protocol_policy   = "https-only"
      allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods           = ["GET", "HEAD"]
      cache_policy_id          = data.aws_cloudfront_cache_policy.disabled[0].id
      origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_no_host[0].id
    }
  }

  # The Journey UI's calls to the query API, which also answers under /api (the SDK's ingest routes share the other /v1 paths).
  # The Authorization header is forwarded, so nothing is cached.
  ordered_cache_behavior {
    path_pattern             = "/api/*"
    target_origin_id         = "query"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled[0].id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_no_host[0].id
    compress                 = true
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  viewer_certificate {
    cloudfront_default_certificate = !local.edge_custom
    acm_certificate_arn            = local.edge_custom ? var.edge_acm_certificate_arn : null
    ssl_support_method             = local.edge_custom ? "sni-only" : null
    minimum_protocol_version       = local.edge_custom ? "TLSv1.2_2021" : null
  }
}

data "aws_iam_policy_document" "ui" {
  count = var.enable_edge ? 1 : 0
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.ui[0].arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.edge[0].arn]
    }
  }
}

resource "aws_s3_bucket_policy" "ui" {
  count  = var.enable_edge ? 1 : 0
  bucket = aws_s3_bucket.ui[0].id
  policy = data.aws_iam_policy_document.ui[0].json
}
# Shared secret between CloudFront and both ALBs (X-Origin-Verify header). Only created when edge is on.
# NOTE: lives in Terraform state like the other generated secrets; rotate by tainting this resource.
resource "random_password" "origin_verify" {
  count   = var.enable_edge ? 1 : 0
  length  = 40
  special = false
}

locals {
  origin_verify_secret = var.enable_edge ? random_password.origin_verify[0].result : ""
}

locals {
  clickhouse_addr = var.enable_clickhouse ? ("${aws_instance.clickhouse[0].private_ip}:9000") : ""
}
