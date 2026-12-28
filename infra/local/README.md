# Local environment (aws-emulator)

`scripts/up.sh` (in the repo root) does steps 1 to 3 below for you, and starts the rest of the stack; these are the manual steps.

1. Build once: `docker build -t aws-emulator infra/local/emulator` (picks the package for your CPU, Intel or ARM; needs internet)
2. Start (account 1, Journey): 
   `docker run -d --name journey-emulator --memory=2g --memory-swap=2g -p 127.0.0.1:9297:9297 -e HOME="$HOME" -v "$HOME/.aws/emulator:$HOME/.aws/emulator" aws-emulator -p 9297`
   The apps account is a second instance (`scripts/up.sh` starts it as `journey-apps-emulator`): `-p 9298`, and `EMULATOR_PORT=9298 source infra/local/env.sh` to use it. Both report account 000000000000 and cannot reach each other; see `infra/terraform/sample-apps/README.md`.
3. `source infra/local/env.sh` (affects only the current shell; credentials are regenerated on each emulator start).
4. `infra/local/check-emulator.sh` smoke-tests the features Journey needs.
5. Terraform: `cd infra/terraform/journey && terraform init && terraform apply -var-file=envs/local.tfvars`

6. Optional visual console (StackPort, read-only): `docker compose -f infra/local/stackport/docker-compose.yml up -d`, then
   open http://127.0.0.1:8090. It browses what Terraform created (VPCs, ECS, load balancers, KMS, Kinesis, S3, secrets,
   logs, IAM, CloudTrail) and connects to the running `journey-emulator` without restarting it. Stop it with `down`.
   Port 8090 because the Journey ingest uses 8080. It has no login, so it is published on 127.0.0.1 only. It picks up
   the emulator's new keys and certificate after a restart by itself. See the comments in the compose file for why a small
   `bridge` container is needed (the emulator's certificate only covers 127.0.0.1).
   The apps account has its own console: `docker compose -f infra/local/stackport/docker-compose.apps.yml up -d`, then
   http://127.0.0.1:8091 (same setup, pointed at the emulator on 9298; stop it with `down`).
   It has no Kinesis record viewer; use `aws kinesis get-records` for that.

Notes: telemetry is off in the Dockerfile. Emulator state is in memory and is lost when the container stops or restarts.
MongoDB for testing is a plain container (not part of the emulator).

## Known limitation: ECS tasks
The emulator really launches ECS task containers and pulls their image. In the first test the pull of the
placeholder `public.ecr.aws/docker/library/nginx:stable` timed out (no outbound access from the emulator
container to public.ecr.aws), so the service stayed at 0 running tasks and the ALB had no healthy targets.
The Terraform config itself applies cleanly. Once the Go ingest service exists, push its image to the local ECR
repo (`terraform output ingest_ecr_repo`) and set `ingest_image`, or fix outbound access, to verify end to end.
