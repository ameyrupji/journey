variable "region" {
  type    = string
  default = "us-east-1"
}

variable "environment" {
  type        = string
  description = "local or prod"
}

variable "use_emulator" {
  type    = bool
  default = false
}

variable "app_names" {
  type        = list(string)
  description = "Micro apps. Each gets its own KMS key and S3 prefix for detail-tier data."
}

variable "ingest_shard_count" {
  type    = number
  default = 2
}

variable "replay_retention_days" {
  type    = number
  default = 365
}

variable "replay_ia_transition_days" {
  type    = number
  default = 30
}

variable "az_count" {
  type    = number
  default = 2
}

variable "enable_interface_endpoints" {
  type    = bool
  default = true
}

variable "ingest_image" {
  type    = string
  default = "public.ecr.aws/docker/library/nginx:stable"
}

variable "ingest_certificate_arn" {
  type    = string
  default = ""
}

variable "ingest_min_tasks" {
  type    = number
  default = 2
}

variable "ingest_max_tasks" {
  type    = number
  default = 50
}

# --- storage / audit ---
variable "skeleton_object_lock_enabled" {
  type        = bool
  default     = false
  description = "S3 Object Lock COMPLIANCE on the skeleton bucket. Irreversible once data is written; prod only."
}

variable "skeleton_object_lock_days" {
  type    = number
  default = 2190
}

variable "enable_cloudtrail" {
  type    = bool
  default = true
}

# --- network ---
variable "enable_nat_gateway" {
  type        = bool
  default     = false
  description = "Needed for the ClickHouse EC2 to install packages."
}

# --- secrets (MongoDB is external: connection string only) ---
variable "mongo_uri" {
  type        = string
  sensitive   = true
  default     = "mongodb://host.docker.internal:27017/journey"
  description = "External MongoDB URI. In prod pass via TF_VAR_mongo_uri; do not put it in a tfvars file."
}

variable "secret_recovery_window_days" {
  type    = number
  default = 30
}

# --- ingest runtime config ---
variable "jwt_jwks_url" {
  type        = string
  default     = ""
  description = "JWKS URL of the OAuth issuer (apps account). Empty = HS256 with the generated secret (local dev)."
}

# --- services (indexer, query-api) ---
variable "enable_services" {
  type    = bool
  default = true
}

variable "indexer_image" {
  type    = string
  default = "public.ecr.aws/docker/library/nginx:stable"
}

variable "query_image" {
  type    = string
  default = "public.ecr.aws/docker/library/nginx:stable"
}

variable "indexer_min_tasks" {
  type    = number
  default = 2
}

variable "indexer_max_tasks" {
  type    = number
  default = 20
}

variable "query_min_tasks" {
  type    = number
  default = 2
}

variable "query_max_tasks" {
  type    = number
  default = 10
}

variable "query_certificate_arn" {
  type    = string
  default = ""
}

variable "cors_origins" {
  type    = list(string)
  default = []
}

# --- clickhouse ---
variable "enable_clickhouse" {
  type    = bool
  default = true
}

variable "clickhouse_instance_type" {
  type    = string
  default = "m7g.xlarge"
}

variable "clickhouse_data_volume_gb" {
  type    = number
  default = 500
}

variable "clickhouse_ami_id" {
  type    = string
  default = ""
}

# --- edge (CloudFront + WAF + UI bucket) ---
variable "enable_edge" {
  type    = bool
  default = false
}

variable "edge_domain_name" {
  type    = string
  default = ""
}

variable "edge_acm_certificate_arn" {
  type    = string
  default = ""
}

variable "edge_origin_protocol_policy" {
  type    = string
  default = "https-only"
}

variable "waf_rate_limit" {
  type    = number
  default = 10000
}

# --- DR (passive region), all off by default ---
variable "enable_dr" {
  type    = bool
  default = false
}

variable "dr_region" {
  type    = string
  default = "us-west-2"
}

variable "enable_dns_failover" {
  type    = bool
  default = false
}

variable "dns_zone_id" {
  type    = string
  default = ""
}

variable "dns_name" {
  type    = string
  default = ""
}

variable "dns_primary_target" {
  type    = string
  default = ""
}

variable "dns_secondary_target" {
  type    = string
  default = ""
}

variable "suite_apps" {
  type        = map(string)
  default     = {}
  description = "Micro app -> app suite (for example { catalog = \"maple-market\" }). The Issues page uses it to apply a suite's choice of which kinds of error become issues. An app with no suite has every kind on."
}

variable "capture_suites" {
  type        = list(string)
  default     = ["maple-market"]
  description = "The app suites that have a capture switch in Administration > Journey configuration. Each needs its apps in suite_apps."
}

variable "service_apps" {
  type        = map(string)
  default     = {}
  description = "Backend service.name -> micro app, so access grants for a micro app also cover its backend spans."
}
