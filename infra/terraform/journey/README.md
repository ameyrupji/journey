# Journey Terraform root

One root, no modules: each part of the platform is one file with a name that says what is in it, so a resource is found by reading the file list.
The parts that can be switched off (`enable_services`, `enable_clickhouse`, `enable_cloudtrail`, `enable_edge`, `enable_dr`) put `count = var.enable_… ? 1 : 0` on their resources.

| File | What is in it |
|---|---|
| `versions.tf`, `providers.tf` | Terraform and provider versions; the `aws` provider (the local emulator or AWS) and the `aws.dr` alias of the passive region |
| `variables.tf`, `outputs.tf` | Every input of the root (with the switches above) and what it prints |
| `envs/local.tfvars`, `envs/prod.tfvars` | The values for the local emulator and for AWS |
| `network.tf` | VPC, subnets, route tables, endpoints, NAT, the security group of the services |
| `storage.tf` | KMS keys (platform and one per app), the raw (replay) and skeleton buckets with their lifecycle and object lock |
| `stream.tf` | The Kinesis stream that ingest writes and the indexer reads |
| `secrets.tf` | Generated keys and Secrets Manager (app keys, backend service keys, JWT secret, ClickHouse password, MongoDB URI) |
| `ingest.tf` | The ingest service: ECR, ECS cluster and service, load balancer, autoscaling, IAM |
| `indexer_query.tf` | The indexer and the query API: ECR, ECS services, the query load balancer, autoscaling, IAM (`enable_services`) |
| `clickhouse.tf` | The ClickHouse server on EC2 and its cold S3 tier (`enable_clickhouse`); its start-up script is `templates/clickhouse_user_data.sh.tftpl` |
| `audit.tf` | CloudTrail and its KMS key (`enable_cloudtrail`) |
| `edge.tf` | CloudFront, the web firewall, the UI bucket and the secret shared with the load balancers (`enable_edge`). what the SDK sends and reads (`/v1/replay*`, `/v1/events*`, `/v1/otlp/*`, `/v1/config*`, `/v1/flags*`, `/v1/content*`, `/v1/appconfig*`, `/v1/release*`) goes to ingest, `/api/*` (the Journey UI's calls; the query API answers under `/api`) to the query API, the rest to the UI bucket. Publish the UI with `scripts/deploy-ui.sh` (`local` for the emulator, with `envs/local-edge.tfvars` and its own state file) |
| `disaster_recovery.tf` | The passive region: replica buckets and keys, replication, DNS failover (`enable_dr`) |

Names: a name says what the resource is (`aws_kms_key.platform`, `aws_ecs_cluster.journey`); where ingest and the indexer/query API both have one,
the name starts with the part (`ingest_execution`, `indexer_query_execution`); locals start with the part too (`local.secrets_arns`, `local.network_azs`).

What is deployed where, and how: [../../../docs/deployment.md](../../../docs/deployment.md).

Use it with the emulator: `source infra/local/env.sh`, then `terraform init && terraform plan -var-file=envs/local.tfvars`. Check a change with
`terraform fmt -recursive` and `terraform validate`; `-refresh=false -state=/tmp/empty.tfstate` plans from nothing without touching the saved state.

**State from before the modules were removed.** The resources are the same (a plan of every configuration is identical to the one made with the modules), but
their addresses changed (`module.network.aws_vpc.this` is now `aws_vpc.journey`), so a `terraform.tfstate` made with the modules would plan to
destroy and create everything. The local emulator state is disposable: delete it and apply again. For a real state, add `moved` blocks (or `terraform state mv`) first.
