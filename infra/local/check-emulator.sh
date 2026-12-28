#!/usr/bin/env bash
# Smoke-checks the emulator features Journey AWS needs. Run after starting the emulator.
cd "$(dirname "$0")" && source ./env.sh
ok(){ printf 'PASS  %s\n' "$1"; }; bad(){ printf 'FAIL  %s\n' "$1"; }
t(){ local n=$1; shift; if out=$("$@" 2>&1); then ok "$n"; else bad "$n :: $(echo "$out" | tail -1 | cut -c1-160)"; fi; }
B=journey-check-$RANDOM
t "sts get-caller-identity" aws sts get-caller-identity
echo "account: $(aws sts get-caller-identity --query Account --output text 2>/dev/null)"
t "kinesis create-stream (provisioned)" aws kinesis create-stream --stream-name jc --shard-count 2
t "kinesis put-record" aws kinesis put-record --stream-name jc --partition-key s1 --data aGk=
t "kinesis update-shard-count" aws kinesis update-shard-count --stream-name jc --target-shard-count 4 --scaling-type UNIFORM_SCALING
t "kms create-key" aws kms create-key --description jc
t "s3 create-bucket" aws s3api create-bucket --bucket $B --object-lock-enabled-for-bucket
t "s3 versioning" aws s3api put-bucket-versioning --bucket $B --versioning-configuration Status=Enabled
t "s3 lifecycle (IA 30d, expire 365d)" aws s3api put-bucket-lifecycle-configuration --bucket $B --lifecycle-configuration '{"Rules":[{"ID":"r","Status":"Enabled","Filter":{"Prefix":"replay/"},"Transitions":[{"Days":30,"StorageClass":"STANDARD_IA"}],"Expiration":{"Days":365}}]}'
t "s3 get lifecycle" aws s3api get-bucket-lifecycle-configuration --bucket $B
t "s3 object lock config" aws s3api put-object-lock-configuration --bucket $B --object-lock-configuration '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"COMPLIANCE","Days":1}}}'
t "s3 sse-kms default encryption" aws s3api put-bucket-encryption --bucket $B --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"aws:kms"}}]}'
t "s3 put-object" aws s3api put-object --bucket $B --key replay/a --body env.sh
t "iam create-role" aws iam create-role --role-name jc-role --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ecs-tasks.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
t "iam create-role (firehose trust)" aws iam create-role --role-name jc-fh-role --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"firehose.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
t "firehose create-delivery-stream (kinesis->s3)" aws firehose create-delivery-stream --delivery-stream-name jc-fh --delivery-stream-type KinesisStreamAsSource --kinesis-stream-source-configuration "KinesisStreamARN=arn:aws:kinesis:us-east-1:000000000000:stream/jc,RoleARN=arn:aws:iam::000000000000:role/jc-fh-role" --extended-s3-destination-configuration "RoleARN=arn:aws:iam::000000000000:role/jc-fh-role,BucketARN=arn:aws:s3:::$B"
t "ecs create-cluster" aws ecs create-cluster --cluster-name jc
t "ecs register fargate task def" aws ecs register-task-definition --family jc --requires-compatibilities FARGATE --network-mode awsvpc --cpu 256 --memory 512 --container-definitions '[{"name":"c","image":"public.ecr.aws/docker/library/nginx:latest","essential":true}]'
VPC=$(aws ec2 create-vpc --cidr-block 10.0.0.0/16 --query Vpc.VpcId --output text 2>&1); [[ $VPC == vpc-* ]] && ok "ec2 create-vpc" || bad "ec2 create-vpc :: $VPC"
S1=$(aws ec2 create-subnet --vpc-id $VPC --cidr-block 10.0.1.0/24 --availability-zone us-east-1a --query Subnet.SubnetId --output text 2>&1)
S2=$(aws ec2 create-subnet --vpc-id $VPC --cidr-block 10.0.2.0/24 --availability-zone us-east-1b --query Subnet.SubnetId --output text 2>&1)
[[ $S1 == subnet-* && $S2 == subnet-* ]] && ok "ec2 create-subnet x2 (2 AZs)" || bad "ec2 create-subnet :: $S1 $S2"
t "elbv2 create-load-balancer" aws elbv2 create-load-balancer --name jc-alb --type application --subnets $S1 $S2
t "ecs create-service (FARGATE)" aws ecs create-service --cluster jc --service-name jc --task-definition jc --desired-count 2 --launch-type FARGATE --network-configuration "awsvpcConfiguration={subnets=[$S1,$S2]}"
t "application-autoscaling register target" aws application-autoscaling register-scalable-target --service-namespace ecs --resource-id service/jc/jc --scalable-dimension ecs:service:DesiredCount --min-capacity 2 --max-capacity 10
t "application-autoscaling target-tracking policy" aws application-autoscaling put-scaling-policy --policy-name p --service-namespace ecs --resource-id service/jc/jc --scalable-dimension ecs:service:DesiredCount --policy-type TargetTrackingScaling --target-tracking-scaling-policy-configuration '{"TargetValue":60,"PredefinedMetricSpecification":{"PredefinedMetricType":"ECSServiceAverageCPUUtilization"}}'
t "logs create-log-group" aws logs create-log-group --log-group-name /jc
t "secretsmanager create-secret" aws secretsmanager create-secret --name jc --secret-string x
