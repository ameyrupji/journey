data "aws_availability_zones" "available" { state = "available" }

locals {
  network_azs = slice(data.aws_availability_zones.available.names, 0, var.az_count)
}

resource "aws_vpc" "journey" {
  cidr_block           = "10.20.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "journey-${var.environment}" }
}

resource "aws_internet_gateway" "journey" {
  vpc_id = aws_vpc.journey.id
  tags   = { Name = "journey-${var.environment}" }
}

# Public subnets: ALB only. Private subnets: Fargate tasks, no public IPs.
resource "aws_subnet" "public" {
  count                   = var.az_count
  vpc_id                  = aws_vpc.journey.id
  availability_zone       = local.network_azs[count.index]
  cidr_block              = cidrsubnet("10.20.0.0/16", 8, count.index)
  map_public_ip_on_launch = false
  tags                    = { Name = "journey-${var.environment}-public-${local.network_azs[count.index]}" }
}

resource "aws_subnet" "private" {
  count             = var.az_count
  vpc_id            = aws_vpc.journey.id
  availability_zone = local.network_azs[count.index]
  cidr_block        = cidrsubnet("10.20.0.0/16", 8, count.index + 10)
  tags              = { Name = "journey-${var.environment}-private-${local.network_azs[count.index]}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.journey.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.journey.id
  }
}

resource "aws_route_table_association" "public" {
  count          = var.az_count
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.journey.id
}

resource "aws_route_table_association" "private" {
  count          = var.az_count
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

# S3 gateway endpoint is free and keeps S3 traffic off the internet.
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.journey.id
  service_name      = "com.amazonaws.${var.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
}

resource "aws_security_group" "endpoints" {
  name        = "journey-${var.environment}-endpoints"
  description = "HTTPS from inside the VPC to interface endpoints"
  vpc_id      = aws_vpc.journey.id
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["10.20.0.0/16"]
  }
}

locals {
  network_interface_services = ["kinesis-streams", "ecr.api", "ecr.dkr", "logs", "kms"]
}

resource "aws_vpc_endpoint" "interface" {
  for_each            = var.enable_interface_endpoints ? toset(local.network_interface_services) : toset([])
  vpc_id              = aws_vpc.journey.id
  service_name        = "com.amazonaws.${var.region}.${each.key}"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.private[*].id
  security_group_ids  = [aws_security_group.endpoints.id]
  private_dns_enabled = true
}

resource "aws_eip" "nat" {
  count  = var.enable_nat_gateway ? 1 : 0
  domain = "vpc"
}

# Single NAT: egress-only convenience for boot/patching. Not on the data path, so AZ loss is tolerable.
resource "aws_nat_gateway" "journey" {
  count         = var.enable_nat_gateway ? 1 : 0
  allocation_id = aws_eip.nat[0].id
  subnet_id     = aws_subnet.public[0].id
  depends_on    = [aws_internet_gateway.journey]
}

resource "aws_route" "private_nat" {
  count                  = var.enable_nat_gateway ? 1 : 0
  route_table_id         = aws_route_table.private.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.journey[0].id
}

# Shared by the indexer and query-api tasks. Also the only source allowed to reach ClickHouse.
resource "aws_security_group" "services" {
  name        = "journey-${var.environment}-services"
  description = "Indexer and query-api tasks"
  vpc_id      = aws_vpc.journey.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
