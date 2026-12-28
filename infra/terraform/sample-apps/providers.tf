# The apps account. Against the emulator, the endpoint, credentials and CA bundle come from the environment:
# `EMULATOR_PORT=9298 source infra/local/env.sh` before running Terraform (scripts/deploy-maple-market.sh does it).
provider "aws" {
  region = var.region

  skip_credentials_validation = var.use_emulator
  skip_metadata_api_check     = var.use_emulator
  skip_requesting_account_id  = false
  s3_use_path_style           = var.use_emulator

  default_tags {
    tags = {
      Project     = "journey-aws"
      Environment = var.environment
      Account     = "apps"
    }
  }
}
