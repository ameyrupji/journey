# Maple Market in the apps account: the shell and the micro frontends (web/demo, built by scripts/deploy-maple-market.sh) in a private
# S3 bucket behind one CloudFront distribution, which also sends the shop's API calls to the three backend services:
#   /api/login                            -> auth       (the shell's backend: the demo sign-in)
#   /api/products*, /api/recommendations* -> catalog
#   /api/cart*, /api/checkout*            -> checkout
#   everything else                       -> the bucket (extension-less paths such as /catalog open index.html)
# No web firewall, no replication, no audit trail: this account stands in for an application team's account, not for Journey's.

locals {
  site_bucket = "maple-${var.environment}-site"
  backends = {
    auth     = { port = var.auth_port }
    catalog  = { port = var.catalog_port }
    checkout = { port = var.checkout_port }
  }
  # path pattern -> backend
  api_routes = {
    "/api/login"            = "auth"
    "/api/products*"        = "catalog"
    "/api/recommendations*" = "catalog"
    "/api/cart*"            = "checkout"
    "/api/checkout*"        = "checkout"
  }
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_no_host" {
  name = "Managed-AllViewerExceptHostHeader"
}

resource "aws_s3_bucket" "site" {
  bucket        = local.site_bucket
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "maple-${var.environment}-site"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# The shop is a single-page app: /catalog, /checkout, /admin ... are all index.html. A path with a dot is a file.
resource "aws_cloudfront_function" "spa" {
  name    = "maple-${var.environment}-spa"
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

resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  comment             = "maple-${var.environment}"
  default_root_object = "index.html"
  http_version        = "http2and3"
  price_class         = "PriceClass_100"

  origin {
    origin_id                = "site"
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  dynamic "origin" {
    for_each = local.backends
    content {
      origin_id   = origin.key
      domain_name = var.backend_host
      custom_origin_config {
        http_port              = coalesce(origin.value.port, 80)
        https_port             = coalesce(origin.value.port, 443)
        origin_protocol_policy = var.backend_protocol_policy
        origin_ssl_protocols   = ["TLSv1.2"]
        origin_read_timeout    = 30
      }
    }
  }

  default_cache_behavior {
    target_origin_id       = "site"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id
    compress               = true
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.spa.arn
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = local.api_routes
    content {
      path_pattern             = ordered_cache_behavior.key
      target_origin_id         = ordered_cache_behavior.value
      viewer_protocol_policy   = "https-only"
      allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods           = ["GET", "HEAD"]
      cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
      origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_no_host.id
      compress                 = true
    }
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

data "aws_iam_policy_document" "site" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.site.arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.site.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id
  policy = data.aws_iam_policy_document.site.json
}
