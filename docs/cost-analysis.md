# Cost analysis: running Journey AWS at 100k, 200k and 500k transactions per second

Prepared 2026-12-04 for budget planning. **These are estimates, not quotes**: they come from the design in `docs/architecture.md` and the Terraform in `infra/terraform/journey`, a list of stated assumptions (section 2), and AWS list prices for us-east-1, on demand. No load test has been run yet. Expect the real bill to land within about -30% / +50% of these numbers until one is.

## 1. The answer

**What "transaction" means here:** one event sent from a browser or a backend to Journey's ingest endpoint (a click, a page view, a trace span, a chunk of replay). The app does not have a measured transaction rate yet, so every figure is tied to that definition.

**Two readings of the question**, because "500k per second" for a whole month is 1.3 trillion events:

- **Sustained:** the rate holds 24 hours a day, 30 days a month. This is the literal reading and the most expensive one.
- **Peak:** that is the busiest moment, and the average over a month is 20% of it. This is how the architecture note frames scale ("100K+ events/sec peak") and is the more likely reading. The servers that must be sized for the peak (stream shards, ClickHouse, MongoDB) cost the same in both tables; everything that follows usage is five times smaller.

| Reading | 100k / s | 200k / s | 500k / s |
|---|---:|---:|---:|
| **Peak, average 20%: per month** | $14,098 | $21,568 | $47,966 |
| **Peak, average 20%: per year** | $169,175 | $258,820 | $575,590 |
| Sustained 24/7: per month | $39,115 | $71,660 | $173,194 |
| Sustained 24/7: per year | $469,377 | $859,916 | $2,078,331 |
| Sustained, per year with a 1-year compute commitment | $460,911 | $844,382 | $2,044,624 |
| Peak (20%), per year with a 1-year compute commitment | $163,869 | $249,744 | $558,032 |
| Cost per million events (sustained / peak 20%) | $0.15 / $0.27 | $0.14 / $0.21 | $0.13 / $0.19 |

All figures are the **steady state from month 13 onward**, when a full year of data has built up. The first year is cheaper because storage is still filling (section 5).

**What drives the bill (sustained):** storage of a year of events and replays, in two regions, is the largest block at 42%, 45%, 47% of the total at 100k, 200k and 500k. The front door (CloudFront and the web firewall, which charge per request) is next at 25%, 27%, 28%. Servers are small by comparison. The stream itself, which one might expect to dominate, is under 2%.

Section 6 lists the levers. Keeping only half of the events (sampling ordinary sessions) alone takes about **40 to 50% off** the sustained figure; cheaper long-term storage and not copying replays to the second region are about 20 to 25% each. They overlap, so they do not simply add up.

## 2. Assumptions

Everything below is an input. Change one and the numbers move with it.

| # | Assumption | Value | Where it comes from |
|---|---|---|---|
| 1 | Transaction | one event | defined above |
| 2 | Size of an event on the wire | 200 bytes after batching and compression | `docs/architecture.md` section 9 |
| 3 | Events per HTTP request | 50 on average (the SDK allows up to 200 and flushes every 5 seconds, so many requests are not full) | `web/sdk/src/init.ts` (200 max, 5 s); 50 is an estimate |
| 4 | Requests per second at the peak | events per second ÷ 50: 2,000, 4,000, 10,000 | from 3 |
| 5 | One Kinesis record per request (about 10 KB, so one 25 KB billing unit) | yes | `services/internal/producer` batches requests into records |
| 6 | A month | 30 days = 2,592,000 seconds | |
| 7 | Data kept | 1 year. Standard storage for the first 30 days, then Infrequent Access until day 365 | architecture notes, section 4 (S3 detail tier) |
| 8 | S3 object size | 4 MiB segments, written by the indexer | architecture notes, section 4 |
| 9 | Events that become searchable timeline rows in ClickHouse | 10%, about 100 bytes per row on disk | estimate. The rest is replay data that goes to S3 only |
| 10 | Ingest speed | 5,000 events per second per vCPU, run at a 60% CPU target | estimate; the 60% target is the Terraform default. **Needs a load test** |
| 11 | Indexer speed | 8,000 events per second per vCPU, 50% target | estimate. Needs a load test |
| 12 | A Fargate vCPU comes with 2 GB of memory | yes | `ingest` and `services` modules use a similar ratio |
| 13 | A session | 1,000 events and a 1.5 KB lookup record in MongoDB, kept 12 months | estimate |
| 14 | Stream shards are bought for the peak (not auto-scaled down) and carry 30% spare | yes | `prod.tfvars` fixes the shard count |
| 15 | Region | us-east-1 and a passive second region that receives a copy of the data | `docs/architecture.md` section 8 |

**Prices used** (us-east-1, on demand). Checked on 2026-12-04 against AWS or third-party price listings where marked ✔; the others are AWS list prices from memory and are marked ?. Please re-check the ? lines in the AWS Pricing Calculator before they go into a budget.

| Item | Price | Checked |
|---|---|---|
| Fargate Arm | $0.03238 per vCPU-hour, $0.00356 per GB-hour | ✔ ([AWS Fargate pricing](https://aws.amazon.com/fargate/pricing/)) |
| Kinesis, provisioned | $0.015 per shard-hour, $0.014 per million 25 KB units | ✔ via listings; AWS's own US table did not load ([Kinesis pricing](https://aws.amazon.com/kinesis/data-streams/pricing/)) |
| EC2 m7g.2xlarge | $0.3264 per hour (so m7g.4xlarge $0.6528, m7g.large $0.0816); 1-year Savings Plan $0.2398 | ✔ via listings (DoiT, Vantage, Holori) |
| CloudFront | $0.01 per 10,000 HTTPS requests, $0.02 per GB sent to the origin | ✔ via listings ([CloudFront pricing](https://aws.amazon.com/cloudfront/pricing/)) |
| S3 | Standard $0.023 per GB-month, Infrequent Access $0.0125, PUT $0.005 per 1,000, transition $0.01 per 1,000 | ✔ for IA and transition; ? for the rest |
| Application Load Balancer | $0.0225 per hour plus $0.008 per capacity unit-hour (1 GB per hour is one unit) | ✔ for the hourly charge; ? for the unit rate |
| AWS WAF | $5 per web ACL, $1 per rule, $0.60 per million requests | ? |
| EBS gp3 | $0.08 per GB-month | ? |
| Cross-region data transfer | $0.02 per GB | ? |
| Interface VPC endpoint | $0.01 per hour per zone, $0.01 per GB | ? |
| MongoDB | priced as Amazon DocumentDB db.r6g.4xlarge at $2.216 per hour (8 times the r6g.large price) plus $0.10 per GB-month. Journey's real MongoDB is **external** (an Enterprise license, outside this account), so this is a stand-in | ? and a stand-in |
| CloudWatch Logs | $0.50 per GB ingested | ? |

## 3. The numbers

### 3a. Peak rate, average 20% of it (the likely reading)

| Item | 100k / s | 200k / s | 500k / s |
|---|---:|---:|---:|
| **Servers that take the traffic** | | | |
| Ingest (Fargate ARM) | $192 | $384 | $961 |
| Indexer (Fargate ARM) | $173 | $288 | $721 |
| Query API (Fargate ARM) | $346 | $346 | $346 |
| **Stream** | | | |
| Kinesis shards | $285 | $569 | $1,424 |
| Kinesis PUT units | $15 | $29 | $73 |
| **Front door** | | | |
| CloudFront requests | $1,037 | $2,074 | $5,184 |
| CloudFront to origin | $207 | $415 | $1,037 |
| WAF | $632 | $1,254 | $3,120 |
| ALB | $101 | $185 | $437 |
| VPC endpoints (Kinesis, etc.) | $169 | $273 | $584 |
| **Storage** | | | |
| S3 storage (events + replays) | $1,664 | $3,328 | $8,320 |
| S3 requests and transitions | $37 | $74 | $185 |
| **Search and lookup** | | | |
| ClickHouse servers | $1,132 | $2,085 | $3,991 |
| ClickHouse disks (EBS, 30 days hot) | $108 | $216 | $539 |
| ClickHouse cold data in S3 | $135 | $269 | $674 |
| MongoDB (external, DocumentDB-priced) | $4,993 | $5,133 | $10,406 |
| **Compliance and safety** | | | |
| Logs and audit (CloudWatch, CloudTrail) | $160 | $170 | $201 |
| KMS (per-app keys) | $50 | $50 | $50 |
| Security baseline allowance | $500 | $500 | $500 |
| **Second region (passive)** | | | |
| Passive region: replication transfer | $207 | $415 | $1,037 |
| Passive region: replica storage + warm stack | $1,955 | $3,510 | $8,176 |
| **Total per month** | **$14,098** | **$21,568** | **$47,966** |
| **Total per year** | **$169,175** | **$258,820** | **$575,590** |

### 3b. Sustained 24/7 at that rate (the literal reading)

| Item | 100k / s | 200k / s | 500k / s |
|---|---:|---:|---:|
| **Servers that take the traffic** | | | |
| Ingest (Fargate ARM) | $961 | $1,922 | $4,806 |
| Indexer (Fargate ARM) | $721 | $1,442 | $3,604 |
| Query API (Fargate ARM) | $346 | $346 | $346 |
| **Stream** | | | |
| Kinesis shards | $285 | $569 | $1,424 |
| Kinesis PUT units | $73 | $145 | $363 |
| **Front door** | | | |
| CloudFront requests | $5,184 | $10,368 | $25,920 |
| CloudFront to origin | $1,037 | $2,074 | $5,184 |
| WAF | $3,120 | $6,231 | $15,562 |
| ALB | $437 | $857 | $2,119 |
| VPC endpoints (Kinesis, etc.) | $584 | $1,102 | $2,658 |
| **Storage** | | | |
| S3 storage (events + replays) | $8,320 | $16,641 | $41,602 |
| S3 requests and transitions | $185 | $371 | $927 |
| **Search and lookup** | | | |
| ClickHouse servers | $1,132 | $2,085 | $3,991 |
| ClickHouse disks (EBS, 30 days hot) | $539 | $1,078 | $2,696 |
| ClickHouse cold data in S3 | $674 | $1,347 | $3,368 |
| MongoDB (external, DocumentDB-priced) | $5,553 | $6,253 | $13,205 |
| **Compliance and safety** | | | |
| Logs and audit (CloudWatch, CloudTrail) | $201 | $252 | $406 |
| KMS (per-app keys) | $50 | $50 | $50 |
| Security baseline allowance | $500 | $500 | $500 |
| **Second region (passive)** | | | |
| Passive region: replication transfer | $1,037 | $2,074 | $5,184 |
| Passive region: replica storage + warm stack | $8,176 | $15,952 | $39,280 |
| **Total per month** | **$39,115** | **$71,660** | **$173,194** |
| **Total per year** | **$469,377** | **$859,916** | **$2,078,331** |

### 3c. How the sizes were worked out (sustained)

| Size | 100k / s | 200k / s | 500k / s |
|---|---:|---:|---:|
| Events per month | 259 billion | 518 billion | 1,296 billion |
| Data per month (events × 200 B) | 51.8 TB | 103.7 TB | 259.2 TB |
| Requests per second at the peak (events ÷ 50) | 2,000 | 4,000 | 10,000 |
| Kinesis shards (peak MB/s × 1.3, 1 MB/s per shard) | 26 | 52 | 130 |
| Ingest vCPUs (events ÷ (5,000 × 0.6)) | 33 | 67 | 167 |
| Indexer vCPUs (events ÷ (8,000 × 0.5)) | 25 | 50 | 125 |
| Load balancer capacity units (GB per hour) | 72 | 144 | 360 |
| S3 objects written per month (data ÷ 4 MiB) | 12.4 million | 24.7 million | 61.8 million |
| ClickHouse servers (1 shard per 15,000 rows/s at the peak, 2 copies, m7g.4xlarge) + 3 Keeper | 2 + 3 | 4 + 3 | 8 + 3 |
| ClickHouse rows per month on disk | 2.6 TB | 5.2 TB | 13.0 TB |
| MongoDB servers (1 shard per 5,000 upserts/s, 3 copies) | 3 | 3 | 6 |
| MongoDB data after 12 months (sessions × 1.5 KB × 1.5 for indexes) | 7 TB | 14 TB | 35 TB |

Worked examples at 100k sustained: Fargate ingest = 33.3 vCPU × (0.03238 + 2 × 0.00356) × 730 h = $961. Kinesis = 26 shards × $0.015 × 730 = $285. CloudFront = 5.18 billion requests ÷ 10,000 × $0.01 = $5,184. Storage = 51.8 TB × $23 (first month) + 11 × 51.8 TB × $12.50 (the other eleven months) = $8,320.

## 4. Component notes

- **Fargate (ingest, indexer, query API).** They follow traffic: sizes in 3c, scaled to the average load in the 20% table with a floor of 6 vCPU each. The query API is sized for people, not traffic (12 vCPU, six tasks), so it is the same in every column.
- **Kinesis.** Provisioned shards are the cheap choice at this volume. On-demand mode would cost about $0.04 per GB ingested, which at 100k sustained is $2,070 a month against $358 for shards and units. Shards do not shrink with the average, so the 20% table pays full price for them.
- **Front door.** The design puts CloudFront and a web firewall in front of the load balancer. Both charge per request, which is why batching matters so much. Note the 10,000 requests per second at 500k: ask AWS to pre-scale the load balancer before a launch.
- **VPC endpoints.** The Terraform already gives the tasks private paths to Kinesis and S3, so traffic does **not** go through the NAT gateway. If it did, NAT's $0.045 per GB would add about $2,300 a month at 100k sustained. The NAT gateway that remains (for ClickHouse patching) is about $35 a month and is left out.
- **S3.** The largest line. The cost is the year of retention, not the writes (writes are under 1% because objects are 4 MiB). Reading replays when people watch them is left out; it is small unless a large share of sessions is replayed.
- **ClickHouse.** Self-run on EC2 (as the architecture says) because it needs local disks and sits inside the BAA scope. The Terraform runs one m7g.2xlarge today; this analysis assumes a proper cluster with two copies and three Keeper nodes, because one node cannot carry 10k rows per second plus queries with a failover. **ClickHouse Cloud** is the alternative: less to run, but check that it signs a BAA and compare its quote; it is not priced here.
- **MongoDB.** Journey's own MongoDB is outside this account and not on this bill. It is priced here as if it ran on AWS so the total is complete. At 500k sustained the session volume (500 new sessions a second) makes this a big database: confirm its owner can provide it. Sessions of 1,000 events are a guess; shorter sessions raise this line.
- **HIPAA lines.** AWS signs the BAA at no charge, and the services used are eligible. **Dedicated tenancy is not required** by HIPAA for these services, so it is $0 here. Costs that exist are: per-app KMS keys, CloudTrail, CloudWatch audit logs, and a security baseline allowance (GuardDuty, Config and similar) that is a flat $500 guess, not a calculation. AWS Support (a paid plan is usual in regulated work, about 10% of spend) is **not** included.
- **Second region.** A copy of the stored data in a second region, plus a small warm stack ($400 a month, a guess). The copy of the replays is the second-largest storage line. See section 6 for the cheaper choice.

## 5. First year, and the commitment option

The figures above are the steady state. In year 1 storage is still filling (the first month holds one month of data, the last holds twelve), so the year costs less. In the sustained reading year 1 is about $383,841, $688,844, $1,650,651 for 100k, 200k and 500k; in the 20% reading $152,068, $224,605, $490,054.

A one-year commitment (Compute Savings Plan) is worth about 20% on Fargate and 26.5% on the ClickHouse servers (EC2). It saves $706, $1,295, $2,809 a month sustained (about $8,466, $15,534, $33,707 a year). It is a small saving because servers are a small part of the bill. Storage, the stream and per-request charges cannot be committed that way.

## 6. What would cut the bill most

Monthly saving at **sustained** load; each is measured on its own against the table in 3b, so they do not add up exactly.

| Lever | 100k / s | 200k / s | 500k / s | Cost of doing it |
|---|---:|---:|---:|---|
| Keep 50% of events (sample non-error sessions) | $15,796 | $32,545 | $85,739 | Less data for ordinary sessions. Error sessions are always kept, so debugging is not hurt. |
| Glacier Instant Retrieval instead of Infrequent Access after 30 days | $10,135 | $20,269 | $50,674 | Opening an old replay costs a little more per GB; storage is about two thirds cheaper. Approximate: its extra request fees are not counted. |
| Replicate only the skeleton to the passive region, not replays | $8,813 | $17,626 | $44,064 | After losing the main region, old replays would not be there. A business decision. |
| Batch 200 events per request (SDK maximum) instead of 50 | $6,275 | $12,550 | $36,229 | Browsers wait longer to send, so a closed tab loses a little more. Fewer requests mean less CloudFront, firewall and stream-record cost. |
| Drop CloudFront (keep WAF on the ALB) | $6,221 | $12,442 | $31,104 | Lose edge caching of config and a layer of protection. Firewall per-request charges stay. |
| 1-year compute commitment (Fargate -20%, EC2 -26.5%) | $706 | $1,295 | $2,809 | A one-year promise; saves little. |

Also worth doing before any money is spent: **shorter retention** for ordinary sessions than for error sessions (the 1-year rule is the biggest single driver), and **smaller replay data** (mask more, record fewer mouse moves). Both reduce the largest line.

## 7. Risks and unknowns

- **The real transaction rate.** Everything scales from the rate and the 200-byte event size. A 400-byte event doubles storage. Measure both from a real day of traffic.
- **Load test.** The ingest and indexer speeds (assumptions 10 and 11) have not been measured. The architecture's build order calls for a 10k and 100k events-per-second test; until then compute could be off by a factor of two either way, though compute is only about 5% of the sustained bill.
- **Retention rule.** One year for replays and event detail, six years or more for the skeleton and audit logs in Glacier. The six-year audit and skeleton storage is not in these tables (it is small next to replays but not zero); the exact HIPAA retention for timeline details is an open item in `docs/architecture.md`.
- **MongoDB** is outside the account, so its true cost sits on another budget and may not scale linearly.
- **Prices change and some are unverified** (the ? lines in section 2). Egress to end users is left out because ingest answers are tiny; replay playback and the UI are small next to this volume.
- **Not included:** engineering time, the sample apps account, the test/staging environment (about 5 to 10% of production if run at a fraction of size), AWS Support, taxes, and the 6-year Glacier archive.
- **Peak versus average.** If the peak is brief, shards, ClickHouse and MongoDB, which are bought for the peak, become a large share of the 20% table (shards are 2 to 3%, ClickHouse 9 to 11%). A queue-and-smooth approach or on-demand stream mode can lower that cost; it would need design work.
