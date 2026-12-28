# Secrets Manager secrets shared by ingest, indexer, query-api and ClickHouse.
# Generated values (user-hash key, JWT HS256 secret, ClickHouse password, per-app ingest keys, per-backend service keys) are created here with
# the random provider. NOTE: they therefore live in Terraform state, so state must be encrypted and access-controlled.
# MongoDB is external: only its connection string is stored here (pass it with TF_VAR_mongo_uri, never commit it).

resource "random_password" "clickhouse" {
  length  = 32
  special = false
}

resource "random_password" "user_hash_key" {
  length  = 64
  special = false
}

resource "random_password" "jwt_hs256" {
  length  = 64
  special = false
}

# One ingest key per micro app. Ingest maps key -> app name (APP_KEYS = "key=app,key=app").
resource "random_password" "app_key" {
  for_each = toset(var.app_names)
  length   = 40
  special  = false
}

# One key per backend service. A backend reads its own configuration with it, and nothing else: the per-app keys above are in every browser, so
# they must never be able to read a backend's configuration. A key can be rotated on its own by replacing it (terraform apply -replace=...).
resource "random_password" "service_key" {
  for_each = toset(sort(keys(var.service_apps)))
  length   = 40
  special  = false
}

locals {
  secrets_names = ["mongo-uri", "clickhouse-password", "user-hash-key", "jwt-hs256", "app-keys"]
  secrets_values = {
    "mongo-uri"           = var.mongo_uri
    "clickhouse-password" = random_password.clickhouse.result
    "user-hash-key"       = random_password.user_hash_key.result
    "jwt-hs256"           = random_password.jwt_hs256.result
    "app-keys"            = join(",", [for a in var.app_names : "${random_password.app_key[a].result}=${a}"])
  }
}

resource "aws_secretsmanager_secret" "platform" {
  for_each                = toset(local.secrets_names)
  name                    = "journey/${var.environment}/${each.key}"
  kms_key_id              = aws_kms_key.platform.arn
  recovery_window_in_days = var.use_emulator ? 0 : var.secret_recovery_window_days
}

resource "aws_secretsmanager_secret_version" "platform" {
  for_each      = toset(local.secrets_names)
  secret_id     = aws_secretsmanager_secret.platform[each.key].id
  secret_string = local.secrets_values[each.key]
}

# Only when there is a backend that needs one: Secrets Manager does not keep an empty secret.
resource "aws_secretsmanager_secret" "service_keys" {
  count                   = length(sort(keys(var.service_apps))) > 0 ? 1 : 0
  name                    = "journey/${var.environment}/service-keys"
  kms_key_id              = aws_kms_key.platform.arn
  recovery_window_in_days = var.use_emulator ? 0 : var.secret_recovery_window_days
}

resource "aws_secretsmanager_secret_version" "service_keys" {
  count         = length(sort(keys(var.service_apps))) > 0 ? 1 : 0
  secret_id     = aws_secretsmanager_secret.service_keys[0].id
  secret_string = join(",", [for s in sort(keys(var.service_apps)) : "${random_password.service_key[s].result}=${s}"])
}

locals {
  secrets_arns = merge({
    MONGO_URI           = aws_secretsmanager_secret.platform["mongo-uri"].arn
    CLICKHOUSE_PASSWORD = aws_secretsmanager_secret.platform["clickhouse-password"].arn
    USER_HASH_KEY       = aws_secretsmanager_secret.platform["user-hash-key"].arn
    JWT_HS256_SECRET    = aws_secretsmanager_secret.platform["jwt-hs256"].arn
    APP_KEYS            = aws_secretsmanager_secret.platform["app-keys"].arn
  }, length(sort(keys(var.service_apps))) > 0 ? { SERVICE_KEYS = aws_secretsmanager_secret.service_keys[0].arn } : {})
  secrets_service_keys = { for s in sort(keys(var.service_apps)) : s => random_password.service_key[s].result }
}
