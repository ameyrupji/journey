# indexer (Kinesis consumer, no inbound) and query-api (behind an ALB, fronted by CloudFront in prod).
# Reuses the ECS cluster created by the ingest module. Fargate on Graviton (ARM64), private subnets, no public IPs.

locals {
  indexer_query_common_env = [
    { name = "AWS_REGION", value = var.region },
    { name = "CLICKHOUSE_ADDR", value = local.clickhouse_addr },
    { name = "CLICKHOUSE_DB", value = "journey" },
    { name = "CLICKHOUSE_USER", value = "journey" },
    { name = "S3_BUCKET", value = aws_s3_bucket.raw.bucket }, # what the Go services read (it was S3_RAW_BUCKET, which nothing reads)
  ]
  indexer_query_common_secrets = [for k in ["MONGO_URI", "CLICKHOUSE_PASSWORD"] : { name = k, valueFrom = local.secrets_arns[k] }]
  indexer_query_query_secrets  = [for k in ["MONGO_URI", "CLICKHOUSE_PASSWORD", "USER_HASH_KEY", "JWT_HS256_SECRET"] : { name = k, valueFrom = local.secrets_arns[k] }]
  indexer_query_all_keys       = concat([aws_kms_key.platform.arn], values(({ for k, v in aws_kms_key.app : k => v.arn })))
}

# --- ECR + logs ---
resource "aws_ecr_repository" "indexer_query" {
  for_each             = var.enable_services ? toset(["indexer", "query-api"]) : toset([])
  name                 = "journey-${var.environment}/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
}

resource "aws_cloudwatch_log_group" "indexer_query" {
  for_each          = var.enable_services ? toset(["indexer", "query-api"]) : toset([])
  name              = "/journey/${var.environment}/${each.key}"
  retention_in_days = 30
}

# --- IAM ---
data "aws_iam_policy_document" "indexer_query_ecs_assume" {
  count = var.enable_services ? 1 : 0
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# One execution role (image pull, logs, secret injection) shared by both services.
resource "aws_iam_role" "indexer_query_execution" {
  count              = var.enable_services ? 1 : 0
  name               = "journey-${var.environment}-svc-exec"
  assume_role_policy = data.aws_iam_policy_document.indexer_query_ecs_assume[0].json
}

resource "aws_iam_role_policy_attachment" "indexer_query_execution" {
  count      = var.enable_services ? 1 : 0
  role       = aws_iam_role.indexer_query_execution[0].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "indexer_query_execution_secrets" {
  count = var.enable_services ? 1 : 0
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = values(local.secrets_arns)
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.platform.arn]
  }
}

resource "aws_iam_role_policy" "indexer_query_execution_secrets" {
  count  = var.enable_services ? 1 : 0
  name   = "secrets"
  role   = aws_iam_role.indexer_query_execution[0].id
  policy = data.aws_iam_policy_document.indexer_query_execution_secrets[0].json
}

# Indexer task role: read the stream, write replay segments, use the keys. Nothing else.
resource "aws_iam_role" "indexer" {
  count              = var.enable_services ? 1 : 0
  name               = "journey-${var.environment}-indexer"
  assume_role_policy = data.aws_iam_policy_document.indexer_query_ecs_assume[0].json
}

data "aws_iam_policy_document" "indexer" {
  count = var.enable_services ? 1 : 0
  statement {
    actions = [
      "kinesis:GetRecords", "kinesis:GetShardIterator", "kinesis:DescribeStream",
      "kinesis:DescribeStreamSummary", "kinesis:ListShards",
    ]
    resources = [aws_kinesis_stream.ingest.arn]
  }
  statement {
    actions   = ["s3:PutObject", "s3:AbortMultipartUpload"]
    resources = ["${aws_s3_bucket.raw.arn}/replay/*"]
  }
  statement {
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = local.indexer_query_all_keys
  }
}

resource "aws_iam_role_policy" "indexer" {
  count  = var.enable_services ? 1 : 0
  name   = "indexer"
  role   = aws_iam_role.indexer[0].id
  policy = data.aws_iam_policy_document.indexer[0].json
}

# Query-api task role: read replay segments, and publish the capture switch and the feature flags (two objects).
resource "aws_iam_role" "query" {
  count              = var.enable_services ? 1 : 0
  name               = "journey-${var.environment}-query-api"
  assume_role_policy = data.aws_iam_policy_document.indexer_query_ecs_assume[0].json
}

data "aws_iam_policy_document" "query" {
  count = var.enable_services ? 1 : 0
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.raw.arn}/replay/*"]
  }
  statement {
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.raw.arn}/config/capture.json", "${aws_s3_bucket.raw.arn}/config/flags.json", "${aws_s3_bucket.raw.arn}/config/content.json", "${aws_s3_bucket.raw.arn}/config/appconfig.json"]
  }
  statement {
    actions   = ["kms:GenerateDataKey"] # the bucket is encrypted with the platform key
    resources = [aws_kms_key.platform.arn]
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = local.indexer_query_all_keys
  }
}

resource "aws_iam_role_policy" "query" {
  count  = var.enable_services ? 1 : 0
  name   = "query-api"
  role   = aws_iam_role.query[0].id
  policy = data.aws_iam_policy_document.query[0].json
}

# --- indexer service (no ALB, no inbound) ---
resource "aws_ecs_task_definition" "indexer" {
  count                    = var.enable_services ? 1 : 0
  family                   = "journey-${var.environment}-indexer"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 1024
  memory                   = 2048
  execution_role_arn       = aws_iam_role.indexer_query_execution[0].arn
  task_role_arn            = aws_iam_role.indexer[0].arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  container_definitions = jsonencode([{
    name      = "indexer"
    image     = var.indexer_image
    essential = true
    environment = concat(local.indexer_query_common_env, [
      { name = "KINESIS_STREAM", value = aws_kinesis_stream.ingest.name },
      { name = "MAX_SESSION_EVENTS", value = tostring(10000) },
      { name = "MAX_SESSION_REPLAY_EVENTS", value = tostring(100000) },
    ])
    secrets = local.indexer_query_common_secrets
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.indexer_query["indexer"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "indexer"
      }
    }
  }])
}

resource "aws_ecs_service" "indexer" {
  count           = var.enable_services ? 1 : 0
  name            = "indexer"
  cluster         = aws_ecs_cluster.journey.arn
  task_definition = aws_ecs_task_definition.indexer[0].arn
  desired_count   = var.indexer_min_tasks
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.services.id]
    assign_public_ip = false
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle {
    ignore_changes = [desired_count]
  }
}

resource "aws_appautoscaling_target" "indexer" {
  count              = var.enable_services ? 1 : 0
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.journey.name}/${aws_ecs_service.indexer[0].name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.indexer_min_tasks
  max_capacity       = var.indexer_max_tasks
}

resource "aws_appautoscaling_policy" "indexer_cpu" {
  count              = var.enable_services ? 1 : 0
  name               = "cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.indexer[0].service_namespace
  resource_id        = aws_appautoscaling_target.indexer[0].resource_id
  scalable_dimension = aws_appautoscaling_target.indexer[0].scalable_dimension
  target_tracking_scaling_policy_configuration {
    target_value       = 60
    scale_in_cooldown  = 600
    scale_out_cooldown = 120
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

# --- query-api: ALB (CloudFront origin) ---
data "aws_ec2_managed_prefix_list" "indexer_query_cloudfront" {
  count = var.enable_services ? (var.enable_edge ? 1 : 0) : 0
  name  = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_security_group" "query_alb" {
  count       = var.enable_services ? 1 : 0
  name        = "journey-${var.environment}-query-alb"
  description = "query-api ALB"
  vpc_id      = aws_vpc.journey.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_vpc_security_group_ingress_rule" "query_alb_world" {
  for_each          = var.enable_services ? (var.enable_edge ? toset([]) : toset(["80", "443"])) : toset([])
  security_group_id = aws_security_group.query_alb[0].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.key)
  to_port           = tonumber(each.key)
}

resource "aws_vpc_security_group_ingress_rule" "query_alb_cloudfront" {
  for_each          = var.enable_services ? (var.enable_edge ? toset(["80", "443"]) : toset([])) : toset([])
  security_group_id = aws_security_group.query_alb[0].id
  prefix_list_id    = data.aws_ec2_managed_prefix_list.indexer_query_cloudfront[0].id
  ip_protocol       = "tcp"
  from_port         = tonumber(each.key)
  to_port           = tonumber(each.key)
}

# Only the ALB may reach the query-api port on the shared services SG.
resource "aws_vpc_security_group_ingress_rule" "query_from_alb" {
  count                        = var.enable_services ? 1 : 0
  security_group_id            = aws_security_group.services.id
  referenced_security_group_id = aws_security_group.query_alb[0].id
  ip_protocol                  = "tcp"
  from_port                    = 8081
  to_port                      = 8081
}

resource "aws_lb" "query" {
  count              = var.enable_services ? 1 : 0
  name               = "journey-${var.environment}-query"
  load_balancer_type = "application"
  subnets            = aws_subnet.public[*].id
  security_groups    = [aws_security_group.query_alb[0].id]
  idle_timeout       = 60
  # An internet-facing load balancer needs the route to the internet gateway first.
  depends_on = [aws_route_table_association.public]
}

resource "aws_lb_target_group" "query" {
  count                = var.enable_services ? 1 : 0
  name                 = "journey-${var.environment}-query"
  port                 = 8081
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.journey.id
  deregistration_delay = 30
  health_check {
    path                = "/healthz"
    healthy_threshold   = 2
    unhealthy_threshold = 3
    interval            = 15
    timeout             = 5
    matcher             = "200"
  }
}

locals {
  indexer_query_guarded = var.enable_edge # known at plan time (the secret itself is not: it is generated)
}

resource "aws_lb_listener" "indexer_query_http" {
  count             = var.enable_services ? 1 : 0
  load_balancer_arn = aws_lb.query[0].arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type             = local.indexer_query_guarded ? "fixed-response" : (var.query_certificate_arn == "" ? "forward" : "redirect")
    target_group_arn = !local.indexer_query_guarded && var.query_certificate_arn == "" ? aws_lb_target_group.query[0].arn : null
    dynamic "fixed_response" {
      for_each = local.indexer_query_guarded ? [1] : []
      content {
        content_type = "text/plain"
        message_body = "forbidden"
        status_code  = "403"
      }
    }
    dynamic "redirect" {
      for_each = !local.indexer_query_guarded && var.query_certificate_arn != "" ? [1] : []
      content {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }
}

resource "aws_lb_listener_rule" "indexer_query_http_verified" {
  count        = var.enable_services ? (local.indexer_query_guarded ? 1 : 0) : 0
  listener_arn = aws_lb_listener.indexer_query_http[0].arn
  priority     = 1
  condition {
    http_header {
      http_header_name = "X-Origin-Verify"
      values           = [local.origin_verify_secret]
    }
  }
  action {
    type             = var.query_certificate_arn == "" ? "forward" : "redirect"
    target_group_arn = var.query_certificate_arn == "" ? aws_lb_target_group.query[0].arn : null
    dynamic "redirect" {
      for_each = var.query_certificate_arn == "" ? [] : [1]
      content {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }
}

resource "aws_lb_listener" "indexer_query_https" {
  count             = var.enable_services ? (var.query_certificate_arn == "" ? 0 : 1) : 0
  load_balancer_arn = aws_lb.query[0].arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.query_certificate_arn
  default_action {
    type             = local.indexer_query_guarded ? "fixed-response" : "forward"
    target_group_arn = local.indexer_query_guarded ? null : aws_lb_target_group.query[0].arn
    dynamic "fixed_response" {
      for_each = local.indexer_query_guarded ? [1] : []
      content {
        content_type = "text/plain"
        message_body = "forbidden"
        status_code  = "403"
      }
    }
  }
}

resource "aws_lb_listener_rule" "indexer_query_https_verified" {
  count        = var.enable_services ? (local.indexer_query_guarded && var.query_certificate_arn != "" ? 1 : 0) : 0
  listener_arn = aws_lb_listener.indexer_query_https[0].arn
  priority     = 1
  condition {
    http_header {
      http_header_name = "X-Origin-Verify"
      values           = [local.origin_verify_secret]
    }
  }
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.query[0].arn
  }
}

resource "aws_ecs_task_definition" "query" {
  count                    = var.enable_services ? 1 : 0
  family                   = "journey-${var.environment}-query-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.indexer_query_execution[0].arn
  task_role_arn            = aws_iam_role.query[0].arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  container_definitions = jsonencode([{
    name         = "query-api"
    image        = var.query_image
    essential    = true
    portMappings = [{ containerPort = 8081, protocol = "tcp" }]
    environment = concat(local.indexer_query_common_env, [
      { name = "PORT", value = tostring(8081) },
      { name = "JWT_JWKS_URL", value = var.jwt_jwks_url },
      { name = "CORS_ORIGINS", value = join(",", var.cors_origins) },
      { name = "SUITE_APPS", value = join(",", [for k, v in var.suite_apps : "${k}=${v}"]) },
      { name = "SERVICE_APPS", value = join(",", [for k, v in var.service_apps : "${k}=${v}"]) },
      { name = "CAPTURE_SUITES", value = join(",", var.capture_suites) },
    ])
    secrets = local.indexer_query_query_secrets
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.indexer_query["query-api"].name
        awslogs-region        = var.region
        awslogs-stream-prefix = "query-api"
      }
    }
  }])
}

resource "aws_ecs_service" "query" {
  count           = var.enable_services ? 1 : 0
  name            = "query-api"
  cluster         = aws_ecs_cluster.journey.arn
  task_definition = aws_ecs_task_definition.query[0].arn
  desired_count   = var.query_min_tasks
  launch_type     = "FARGATE"

  health_check_grace_period_seconds = 30

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.services.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.query[0].arn
    container_name   = "query-api"
    container_port   = 8081
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle {
    ignore_changes = [desired_count]
  }

  depends_on = [aws_lb_listener.indexer_query_http[0]]
}

resource "aws_appautoscaling_target" "query" {
  count              = var.enable_services ? 1 : 0
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.journey.name}/${aws_ecs_service.query[0].name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.query_min_tasks
  max_capacity       = var.query_max_tasks
}

resource "aws_appautoscaling_policy" "query_cpu" {
  count              = var.enable_services ? 1 : 0
  name               = "cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.query[0].service_namespace
  resource_id        = aws_appautoscaling_target.query[0].resource_id
  scalable_dimension = aws_appautoscaling_target.query[0].scalable_dimension
  target_tracking_scaling_policy_configuration {
    target_value       = 60
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
