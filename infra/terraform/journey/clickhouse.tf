# Single-node ClickHouse on EC2 (Graviton) in a private subnet. Holds the event timeline, replay chunk pointers and audit log.
#  - Encrypted gp3 EBS (root + data), IMDSv2 required, no public IP, no SSH (use SSM Session Manager).
#  - Only the services security group can reach 8123/9000.
#  - Hot data on local EBS; cold data tiered to an S3 bucket via a ClickHouse storage policy (config.d/storage.xml).
#  - Daily BACKUP of database `journey` to the skeleton bucket under clickhouse-backups/ (systemd timer).
# GAP: one node = no HA. Add replicas (ClickHouse Keeper + ReplicatedMergeTree) before relying on this in prod.

data "aws_ssm_parameter" "clickhouse_al2023" {
  count = var.enable_clickhouse ? (var.clickhouse_ami_id == "" ? 1 : 0) : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

locals {
  clickhouse_ami = var.enable_clickhouse ? (var.clickhouse_ami_id != "" ? var.clickhouse_ami_id : data.aws_ssm_parameter.clickhouse_al2023[0].value) : null
}

# Cold tier. Not the skeleton bucket: that one moves objects to Glacier, which ClickHouse cannot read back.
resource "aws_s3_bucket" "clickhouse_cold" {
  count  = var.enable_clickhouse ? 1 : 0
  bucket = "journey-${var.environment}-clickhouse-cold"
}

resource "aws_s3_bucket_public_access_block" "clickhouse_cold" {
  count                   = var.enable_clickhouse ? 1 : 0
  bucket                  = aws_s3_bucket.clickhouse_cold[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "clickhouse_cold" {
  count  = var.enable_clickhouse ? 1 : 0
  bucket = aws_s3_bucket.clickhouse_cold[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.platform.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "clickhouse_cold" {
  count  = var.enable_clickhouse ? 1 : 0
  bucket = aws_s3_bucket.clickhouse_cold[0].id
  rule {
    id     = "expire"
    status = "Enabled"
    filter {}
    expiration {
      days = 400
    }
  }
}

resource "aws_security_group" "clickhouse" {
  count       = var.enable_clickhouse ? 1 : 0
  name        = "journey-${var.environment}-clickhouse"
  description = "ClickHouse: only the Journey services"
  vpc_id      = aws_vpc.journey.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_vpc_security_group_ingress_rule" "clickhouse_from_services" {
  for_each                     = var.enable_clickhouse ? toset(["8123", "9000"]) : toset([])
  security_group_id            = aws_security_group.clickhouse[0].id
  referenced_security_group_id = aws_security_group.services.id
  ip_protocol                  = "tcp"
  from_port                    = tonumber(each.key)
  to_port                      = tonumber(each.key)
}

data "aws_iam_policy_document" "clickhouse_assume" {
  count = var.enable_clickhouse ? 1 : 0
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "clickhouse" {
  count              = var.enable_clickhouse ? 1 : 0
  name               = "journey-${var.environment}-clickhouse"
  assume_role_policy = data.aws_iam_policy_document.clickhouse_assume[0].json
}

resource "aws_iam_role_policy_attachment" "clickhouse_ssm" {
  count      = var.enable_clickhouse ? 1 : 0
  role       = aws_iam_role.clickhouse[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "this" {
  count = var.enable_clickhouse ? 1 : 0
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.platform["clickhouse-password"].arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:ListBucket", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.clickhouse_cold[0].arn, "${aws_s3_bucket.clickhouse_cold[0].arn}/*"]
  }
  statement {
    actions   = ["s3:PutObject", "s3:GetObject", "s3:ListBucket"]
    resources = [aws_s3_bucket.skeleton.arn, "${aws_s3_bucket.skeleton.arn}/clickhouse-backups/*"]
  }
  statement {
    actions   = ["kms:GenerateDataKey", "kms:Decrypt"]
    resources = [aws_kms_key.platform.arn]
  }
}

resource "aws_iam_role_policy" "clickhouse" {
  count  = var.enable_clickhouse ? 1 : 0
  name   = "clickhouse"
  role   = aws_iam_role.clickhouse[0].id
  policy = data.aws_iam_policy_document.this[0].json
}

resource "aws_iam_instance_profile" "clickhouse" {
  count = var.enable_clickhouse ? 1 : 0
  name  = "journey-${var.environment}-clickhouse"
  role  = aws_iam_role.clickhouse[0].name
}

resource "aws_instance" "clickhouse" {
  count                  = var.enable_clickhouse ? 1 : 0
  ami                    = local.clickhouse_ami
  instance_type          = var.clickhouse_instance_type
  subnet_id              = aws_subnet.private[0].id
  availability_zone      = aws_subnet.private[0].availability_zone
  vpc_security_group_ids = [aws_security_group.clickhouse[0].id]
  iam_instance_profile   = aws_iam_instance_profile.clickhouse[0].name

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 30
    encrypted   = true
    kms_key_id  = aws_kms_key.platform.arn
  }

  # Data volume, mounted at /var/lib/clickhouse by user_data.
  ebs_block_device {
    device_name = "/dev/sdf"
    volume_type = "gp3"
    volume_size = var.clickhouse_data_volume_gb
    iops        = 6000
    throughput  = 400
    encrypted   = true
    kms_key_id  = aws_kms_key.platform.arn
  }

  user_data = templatefile("${path.module}/templates/clickhouse_user_data.sh.tftpl", {
    region              = var.region
    password_secret_arn = aws_secretsmanager_secret.platform["clickhouse-password"].arn
    cold_bucket         = aws_s3_bucket.clickhouse_cold[0].bucket
    backup_bucket       = aws_s3_bucket.skeleton.bucket
    ch_version          = "24.8.*"
  })
  user_data_replace_on_change = false

  tags = { Name = "journey-${var.environment}-clickhouse" }
}
