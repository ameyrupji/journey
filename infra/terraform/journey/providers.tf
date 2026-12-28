# When use_emulator is true, the provider talks to aws-emulator. Endpoint, credentials and CA bundle
# come from the environment: `source infra/local/env.sh` before running Terraform.
provider "aws" {
  region = var.region

  skip_credentials_validation = var.use_emulator
  skip_metadata_api_check     = var.use_emulator
  skip_requesting_account_id  = false # the emulator answers STS GetCallerIdentity (account 000000000000)
  s3_use_path_style           = var.use_emulator

  default_tags {
    tags = {
      Project     = "journey-aws"
      Environment = var.environment
      Account     = "journey"
      DataClass   = "phi"
    }
  }
}

# Passive (DR) region. Only used by disaster_recovery.tf, when enable_dr = true.
provider "aws" {
  alias  = "dr"
  region = var.dr_region

  skip_credentials_validation = var.use_emulator
  skip_metadata_api_check     = var.use_emulator
  skip_requesting_account_id  = false # the emulator answers STS GetCallerIdentity (account 000000000000)
  s3_use_path_style           = var.use_emulator

  default_tags {
    tags = {
      Project     = "journey-aws"
      Environment = var.environment
      Account     = "journey"
      DataClass   = "phi"
      Role        = "dr"
    }
  }
}
