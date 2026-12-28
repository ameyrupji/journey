environment                = "local"
use_emulator               = true
app_names                  = ["shell", "claims", "billing"]
enable_interface_endpoints = false
# 0 tasks locally: the emulator cannot pull images yet and caps itself at 512 (failed) tasks.
# Raise to 1 once real images are in the local ECR repos.
ingest_min_tasks = 0
ingest_max_tasks = 2

# --- added: services, secrets, clickhouse, audit; edge/DR/object-lock stay off locally ---
enable_services = true
# EC2 is gated off locally: after RunInstances the emulator's EC2 API (describe/terminate) hung and made
# terraform refresh/destroy stall. ClickHouse runs from infra/local/docker-compose.yml instead.
enable_clickhouse            = false
enable_nat_gateway           = false
enable_cloudtrail            = true
enable_edge                  = false
enable_dr                    = false
skeleton_object_lock_enabled = false
indexer_min_tasks            = 0
indexer_max_tasks            = 2
query_min_tasks              = 0
query_max_tasks              = 2
cors_origins                 = ["http://localhost:5173"]
suite_apps                   = { shell = "maple-market", claims = "maple-market", billing = "maple-market" }
service_apps                 = { "claims-api" = "claims", "billing-api" = "billing" }
