environment        = "prod"
use_emulator       = false
app_names          = ["shell", "claims", "billing"]
ingest_shard_count = 20
az_count           = 3
ingest_min_tasks   = 3
ingest_max_tasks   = 100
# ingest_certificate_arn = "arn:aws:acm:..."  # required in prod
# ingest_image           = "<account>.dkr.ecr.us-east-1.amazonaws.com/journey-prod/ingest:<tag>"

# --- added: services, clickhouse, edge, audit, DR ---
# Secrets: export TF_VAR_mongo_uri='mongodb+srv://...'   (external MongoDB, never committed)
enable_services              = true
enable_clickhouse            = true
enable_nat_gateway           = true # ClickHouse EC2 package install/patching
clickhouse_instance_type     = "m7g.2xlarge"
clickhouse_data_volume_gb    = 2000
enable_cloudtrail            = true
skeleton_object_lock_enabled = false # TODO (docs/backlog.md): COMPLIANCE mode is irreversible; enable deliberately later
skeleton_object_lock_days    = 2190
indexer_min_tasks            = 3
indexer_max_tasks            = 40
query_min_tasks              = 3
query_max_tasks              = 20
enable_edge                  = true
edge_origin_protocol_policy  = "https-only" # needs ALB certs whose names match the CloudFront origins
waf_rate_limit               = 10000
# jwt_jwks_url             = "https://auth.example.com/.well-known/jwks.json"
# query_certificate_arn    = "arn:aws:acm:us-east-1:...:certificate/..."
# edge_domain_name         = "journey.example.com"
# edge_acm_certificate_arn = "arn:aws:acm:us-east-1:...:certificate/..."  # must be us-east-1
# cors_origins             = ["https://journey.example.com"]
enable_dr           = false # flip to true to create the passive region (replication + replica keys)
dr_region           = "us-west-2"
enable_dns_failover = false
# dns_zone_id = "Z..."; dns_name = "journey.example.com"; dns_primary_target = "..."; dns_secondary_target = "..."
suite_apps   = { shell = "maple-market", claims = "maple-market", billing = "maple-market" } # app -> suite; adjust to the real micro apps
service_apps = { "claims-api" = "claims", "billing-api" = "billing" }                        # adjust to the real service names
