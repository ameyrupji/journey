locals {
  ingest_extra_env = {
    JWT_JWKS_URL = var.jwt_jwks_url
  }
  ingest_secrets = merge({
    APP_KEYS         = local.secrets_arns["APP_KEYS"]
    USER_HASH_KEY    = local.secrets_arns["USER_HASH_KEY"]
    JWT_HS256_SECRET = local.secrets_arns["JWT_HS256_SECRET"]
  }, contains(keys(local.secrets_arns), "SERVICE_KEYS") ? { SERVICE_KEYS = local.secrets_arns["SERVICE_KEYS"] } : {})
}

resource "aws_ecr_repository" "ingest" {
  name                 = "journey-${var.environment}/ingest"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
}

resource "aws_cloudwatch_log_group" "ingest" {
  name              = "/journey/${var.environment}/ingest"
  retention_in_days = 30
}

# --- security groups ---
data "aws_ec2_managed_prefix_list" "ingest_cloudfront" {
  count = var.enable_edge ? 1 : 0
  name  = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_security_group" "ingest_alb" {
  name        = "journey-${var.environment}-ingest-alb"
  description = "Ingest ALB: CloudFront only in prod (edge enabled), open when edge is off (local)"
  vpc_id      = aws_vpc.journey.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_vpc_security_group_ingress_rule" "ingest_alb_world" {
  for_each          = var.enable_edge ? toset([]) : toset(["80", "443"])
  security_group_id = aws_security_group.ingest_alb.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.key)
  to_port           = tonumber(each.key)
}

resource "aws_vpc_security_group_ingress_rule" "ingest_alb_cloudfront" {
  for_each          = var.enable_edge ? toset(["80", "443"]) : toset([])
  security_group_id = aws_security_group.ingest_alb.id
  prefix_list_id    = data.aws_ec2_managed_prefix_list.ingest_cloudfront[0].id
  ip_protocol       = "tcp"
  from_port         = tonumber(each.key)
  to_port           = tonumber(each.key)
}

resource "aws_security_group" "ingest_task" {
  name        = "journey-${var.environment}-ingest-task"
  description = "Ingest tasks: only the ALB can reach them"
  vpc_id      = aws_vpc.journey.id
  ingress {
    from_port       = 8080
    to_port         = 8080
    protocol        = "tcp"
    security_groups = [aws_security_group.ingest_alb.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# --- IAM ---
data "aws_iam_policy_document" "ingest_ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ingest_execution" {
  name               = "journey-${var.environment}-ingest-exec"
  assume_role_policy = data.aws_iam_policy_document.ingest_ecs_assume.json
}

resource "aws_iam_role_policy_attachment" "ingest_execution" {
  role       = aws_iam_role.ingest_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# Let ECS read the injected secrets (and decrypt them with the platform key).
data "aws_iam_policy_document" "ingest_execution_secrets" {
  count = length(local.ingest_secrets) > 0 ? 1 : 0
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = values(local.ingest_secrets)
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.platform.arn]
  }
}

resource "aws_iam_role_policy" "ingest_execution_secrets" {
  count  = length(local.ingest_secrets) > 0 ? 1 : 0
  name   = "secrets"
  role   = aws_iam_role.ingest_execution.id
  policy = data.aws_iam_policy_document.ingest_execution_secrets[0].json
}

resource "aws_iam_role" "ingest_task" {
  name               = "journey-${var.environment}-ingest-task"
  assume_role_policy = data.aws_iam_policy_document.ingest_ecs_assume.json
}

# Least privilege: write to the one stream, use the one key.
data "aws_iam_policy_document" "task" {
  statement {
    actions   = ["kinesis:PutRecord", "kinesis:PutRecords", "kinesis:DescribeStreamSummary"]
    resources = [aws_kinesis_stream.ingest.arn]
  }
  statement {
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = [aws_kms_key.platform.arn]
  }
  # The capture switch and the feature flags: two small objects, read only. The bucket is encrypted with the platform key, which the statement above already covers.
  dynamic "statement" {
    for_each = aws_s3_bucket.raw.arn == "" ? [] : [1]
    content {
      actions   = ["s3:GetObject"]
      resources = ["${aws_s3_bucket.raw.arn}/config/capture.json", "${aws_s3_bucket.raw.arn}/config/flags.json", "${aws_s3_bucket.raw.arn}/config/content.json", "${aws_s3_bucket.raw.arn}/config/appconfig.json"]
    }
  }
}

resource "aws_iam_role_policy" "ingest_task" {
  name   = "ingest"
  role   = aws_iam_role.ingest_task.id
  policy = data.aws_iam_policy_document.task.json
}

# --- ALB ---
resource "aws_lb" "ingest" {
  name               = "journey-${var.environment}-ingest"
  load_balancer_type = "application"
  subnets            = aws_subnet.public[*].id
  security_groups    = [aws_security_group.ingest_alb.id]
  idle_timeout       = 30
  # An internet-facing load balancer needs the route to the internet gateway first.
  depends_on = [aws_route_table_association.public]
}

resource "aws_lb_target_group" "ingest" {
  name        = "journey-${var.environment}-ingest"
  port        = 8080
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.journey.id

  deregistration_delay = 30

  health_check {
    path                = "/"
    healthy_threshold   = 2
    unhealthy_threshold = 3
    interval            = 15
    timeout             = 5
    matcher             = "200"
  }
}

# Origin-verify: the prefix list allows every CloudFront distribution, so CloudFront also sends a secret header
# that only our distribution knows. Without it the ALB answers 403. Off (empty secret) when edge is disabled.
locals {
  ingest_guarded = var.enable_edge # known at plan time (the secret itself is not: it is generated)
}

resource "aws_lb_listener" "ingest_http" {
  load_balancer_arn = aws_lb.ingest.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = local.ingest_guarded ? "fixed-response" : (var.ingest_certificate_arn == "" ? "forward" : "redirect")
    target_group_arn = !local.ingest_guarded && var.ingest_certificate_arn == "" ? aws_lb_target_group.ingest.arn : null
    dynamic "fixed_response" {
      for_each = local.ingest_guarded ? [1] : []
      content {
        content_type = "text/plain"
        message_body = "forbidden"
        status_code  = "403"
      }
    }
    dynamic "redirect" {
      for_each = !local.ingest_guarded && var.ingest_certificate_arn != "" ? [1] : []
      content {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }
}

resource "aws_lb_listener_rule" "ingest_http_verified" {
  count        = local.ingest_guarded ? 1 : 0
  listener_arn = aws_lb_listener.ingest_http.arn
  priority     = 1
  condition {
    http_header {
      http_header_name = "X-Origin-Verify"
      values           = [local.origin_verify_secret]
    }
  }
  action {
    type             = var.ingest_certificate_arn == "" ? "forward" : "redirect"
    target_group_arn = var.ingest_certificate_arn == "" ? aws_lb_target_group.ingest.arn : null
    dynamic "redirect" {
      for_each = var.ingest_certificate_arn == "" ? [] : [1]
      content {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }
}

resource "aws_lb_listener" "ingest_https" {
  count             = var.ingest_certificate_arn == "" ? 0 : 1
  load_balancer_arn = aws_lb.ingest.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.ingest_certificate_arn

  default_action {
    type             = local.ingest_guarded ? "fixed-response" : "forward"
    target_group_arn = local.ingest_guarded ? null : aws_lb_target_group.ingest.arn
    dynamic "fixed_response" {
      for_each = local.ingest_guarded ? [1] : []
      content {
        content_type = "text/plain"
        message_body = "forbidden"
        status_code  = "403"
      }
    }
  }
}

resource "aws_lb_listener_rule" "ingest_https_verified" {
  count        = local.ingest_guarded && var.ingest_certificate_arn != "" ? 1 : 0
  listener_arn = aws_lb_listener.ingest_https[0].arn
  priority     = 1
  condition {
    http_header {
      http_header_name = "X-Origin-Verify"
      values           = [local.origin_verify_secret]
    }
  }
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.ingest.arn
  }
}

# --- ECS Fargate (Graviton / ARM64) ---
resource "aws_ecs_cluster" "journey" {
  name = "journey-${var.environment}"
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_ecs_task_definition" "ingest" {
  family                   = "journey-${var.environment}-ingest"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.ingest_execution.arn
  task_role_arn            = aws_iam_role.ingest_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  container_definitions = jsonencode([{
    name         = "ingest"
    image        = var.ingest_image
    essential    = true
    portMappings = [{ containerPort = 8080, protocol = "tcp" }]
    environment = concat([
      { name = "KINESIS_STREAM", value = aws_kinesis_stream.ingest.name },
      { name = "AWS_REGION", value = var.region },
      { name = "PORT", value = tostring(8080) },
      { name = "SERVICE_APPS", value = join(",", [for k, v in var.service_apps : "${k}=${v}"]) },
      { name = "S3_BUCKET", value = aws_s3_bucket.raw.bucket },
      { name = "SUITE_APPS", value = join(",", [for k, v in var.suite_apps : "${k}=${v}"]) },
      { name = "CAPTURE_POLL", value = "15s" },
    ], [for k, v in local.ingest_extra_env : { name = k, value = v }])
    secrets                = [for k, v in local.ingest_secrets : { name = k, valueFrom = v }]
    readonlyRootFilesystem = false
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.ingest.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "ingest"
      }
    }
  }])
}

resource "aws_ecs_service" "ingest" {
  name            = "ingest"
  cluster         = aws_ecs_cluster.journey.id
  task_definition = aws_ecs_task_definition.ingest.arn
  desired_count   = var.ingest_min_tasks
  launch_type     = "FARGATE"

  health_check_grace_period_seconds = 30

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.ingest_task.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.ingest.arn
    container_name   = "ingest"
    container_port   = 8080
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # Autoscaling owns the desired count after creation.
  lifecycle {
    ignore_changes = [desired_count]
  }

  depends_on = [aws_lb_listener.ingest_http]
}

# --- autoscaling: CPU and requests per task ---
resource "aws_appautoscaling_target" "ingest" {
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.journey.name}/${aws_ecs_service.ingest.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.ingest_min_tasks
  max_capacity       = var.ingest_max_tasks
}

resource "aws_appautoscaling_policy" "ingest_cpu" {
  name               = "cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.ingest.service_namespace
  resource_id        = aws_appautoscaling_target.ingest.resource_id
  scalable_dimension = aws_appautoscaling_target.ingest.scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value       = 60
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

resource "aws_appautoscaling_policy" "ingest_requests" {
  name               = "requests-per-task"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.ingest.service_namespace
  resource_id        = aws_appautoscaling_target.ingest.resource_id
  scalable_dimension = aws_appautoscaling_target.ingest.scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value       = 1000
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
    predefined_metric_specification {
      predefined_metric_type = "ALBRequestCountPerTarget"
      resource_label         = "${aws_lb.ingest.arn_suffix}/${aws_lb_target_group.ingest.arn_suffix}"
    }
  }
}
