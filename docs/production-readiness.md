# Riwaq production readiness

## Local release comparison, 14 December 2026

The [local validation report](local-release-check-2026-12-14.md) compares the
original release with the working copy after the memory and retrieval fixes.
The working copy passed 452 tests. The original release passed 175 tests but
failed both production dependency audits. The local model used fictional
customer profiles and real indexed documents. The Docker API image predates
the final fixes.

## Local API 1.8.0 verification, 14 December 2026

The local Node 22.19.0 and 24.11.1 runs each passed **445 tests across 51 files**
using disposable PostgreSQL and pgvector. The API and dashboard TypeScript checks
passed on both versions. The Next.js production build passed on Node 22, and
Compose configuration checks passed for both dashboard modes.

- [Organization tests](../tests/organization-customers.test.ts) cover three
  businesses with matching customer IDs, separate procedures, shared customer
  facts and invoices, group exclusions, correction and deletion, and directory
  traversal with 1,001 agents. Production capacity under concurrent load still
  needs workload testing.
- [Channel tests](../tests/messaging.scenarios.test.ts) exercise a phone order
  across agents and linked Telegram and WhatsApp identities, including relinking
  while an event is queued. Model and messaging responses were simulated.
- [Upgrade tests](../tests/learning-upgrade.test.ts) check existing records and
  pending work through migration `0043`. Review the [upgrade checklist](organization-customers.md#upgrade-an-existing-installation)
  before starting the API on existing data.
- The production dashboard ran against a simulated API. The checks included
  first organization setup, rejecting a stale customer form after switching
  businesses and using signed Playground requests from a single-business console.

The entries below describe earlier builds. Validate the production environment
with its approved provider, test accounts and traffic before customer rollout.

## Local API 1.7.0 verification, 14 December 2026

The working tree passed **425 tests across 50 files** on both Node 22.19.0 and
Node 24.11.1 with a disposable PostgreSQL database and simulated provider and
messaging traffic.
Checks include an upgrade from migration `0034` through `0041`, scoped feedback
and knowledge deletion, private routines, action recovery and reminder delivery.
API and dashboard typechecks and the Next.js production build passed on both
Node 24.11.1 and Node 22.19.0. Production Compose resolved the new `riwaq` and
`riwaq-web` image names.

The earlier image digests and CI evidence below apply to the November candidate.
Build and validate fresh images before rollout. [Live channel acceptance](channel-acceptance.md)
and [knowledge quality checks](evaluations.md) remain deployment-specific.

## Previous release candidate, 28 November 2026

The following record covers revision `81964fd` plus the November release changes.
The requested server capabilities are implemented, and
the complete automated gate passes: **374 tests across 44 files**, including a
rerun on the production Node 22 runtime.

This is a validated release candidate. Production activation requires the target's
credentials, channel onboarding, HTTPS and network policy, and acceptance checks
against its actual providers and business data. The checks below establish
implementation and fixture behavior; they do not establish live answer quality or
long-running production SLOs.

## Implemented capabilities

| Requirement | Implementation and boundary |
| --- | --- |
| Agent with memory | Bounded model/tool loop, durable customer facts, explicit remember/correct/forget operations, revision guards and replay journals. |
| Knowledge base | Document ingestion, embeddings, scoped retrieval, citations and explicit operator review before learned answers become shared knowledge. |
| Organization and agent data | Organization shared KBs and each agent's own default KB. Agent-private knowledge is available to that agent's customers; customer-private collections are separate. |
| Individual customer data | Canonical users and linked platform identities with signed customer tokens. In 1.8, customer facts and files follow the same person across agents. Conversations, reminders and workflows retain their original agent. |
| Smart routing | Fast paths and a bounded classifier choose conversation, knowledge, memory, action or clarification. Uncertain classification falls back to grounded retrieval. Embeddings and retrieval run when needed, and tools can search later. |
| Efficiency controls | Context, tool-round, timeout, response-size and scheduling limits; usage accounting includes router calls. Storage reservations include pending uploads and publications. Real model cost and task-success targets require workload evaluation. |
| Reminders | Explicit tools/APIs, calendar recurrence, optional passive extraction, timezone handling, frozen extraction plans, stable occurrences, renewable claims, retries and private delivery. |
| Cron and one-off work | Saved prompts run on numeric five-field cron expressions or one-off times, with customer identity, DST behavior, minimum intervals, coalesced missed runs, bounded retries and durable delivery handoff. |
| Business API tools | Operator-configured HTTPS endpoints, validated schemas, canonical identity substitution, encrypted credential injection, pinned DNS, response limits, private-conversation confirmation for interactive writes and durable effect journals. Scheduled access requires explicit configuration. |
| Secure secrets | Hashed organization API keys and encrypted LLM, channel, webhook and integration credentials. The signing master stays with the deployment operator; tenant operators issue customer tokens without receiving it. Transactional key rewrapping has fixture coverage. |
| Telegram | Private and group conversations use the canonical pipeline, durable intake, rate controls and bounded recovery. Group turns cannot access personal memory, customer documents or private business API tools. |
| WhatsApp | Cloud API private chats and eligible API-managed groups; signed webhooks, BSUID/phone identities, durable deduplication, leased processing, delivery recovery, credential rotation and private reminder templates. Provider restrictions appear below. |
| Independent API | Native HTTP and OpenAI-compatible chat, streaming, signed customer authentication, scoped management APIs and documented OpenAPI contracts. |

See [integration and workflow setup](integrations-and-workflows.md) for endpoints,
configuration examples, identity handling and transport setup.

The [real-world test matrix](real-world-test-cases.md) contains **44 new journeys:
four for each of eleven action areas**. Each scenario file has its own migrated
database, so recovery workers cannot consume another file's unfinished fixtures.
These journeys found and fixed WhatsApp credential updates applying connection
defaults to omitted settings. Rotation now preserves group enablement, API version
and template language; an explicit `groupsEnabled:false` still disables groups.

## Release hardening

Accepted upload text is encrypted in PostgreSQL atomically with the document;
Redis carries a wake-up reference rather than the sole source copy. Leased workers
recover after restart or queue loss and clear retained source after successful
indexing. Atomic storage reservations account for pending work and chunk overlap.
Completed learning and publication also use durable outboxes.

Group visibility is persisted and checked before history can resume. Personal
state and customer-private documents are excluded from group turns. Forward
migrations quarantine unfinished legacy group answers. API tool permissions,
confirmations and retries bind to customer scope and saved configuration; request
fingerprints reject reuse of an idempotency key for changed content.

Migration locks use a reserved database session. Legacy plaintext credentials are
sealed at startup. Outbound destinations are validated at configuration and call
time, and socket lookup pins approved public addresses while retaining TLS hostname
verification. Group and customer access are enforced by code and database guards.

HTTP authentication charges each request once across mounted routers. SSE capacity,
active metrics and duration measurement cover stream completion, cancellation and
failure. Logs contain server-generated request IDs, registered route patterns,
fixed error categories and safe codes, excluding reflected provider payloads,
credentials and customer identifiers. Prometheus configuration, eight alert rules
and a Grafana dashboard cover readiness, requests, latency, durable work and
scheduled workflow failures.

Production API and dashboard images use Node 22, run without root, and keep data
services private. Publishing waits for the reusable CI gate on the exact release
commit. Production dependency audits currently report no advisories for either
application.

## Validation evidence

The [structured validation record](release-validation.json) records source hashes,
local image IDs and the results below. The production and test images match the
final workspace source. Detailed session logs are under
`/private/tmp/riwaq-scenarios-20261128`; archive them with the eventual immutable
release commit and published image digests.

The structured record retains the earlier 19 November operational drill evidence
separately. Rows dated 19 November below were not repeated during this refresh.

| Check | Result and evidence |
| --- | --- |
| Full host release gate | API typecheck and **374/374 tests in 44/44 files passed**; `full-host-final.log`. |
| Production Node 22 test gate | Final rerun **374/374 tests in 44/44 files passed**; `full-node22-check.log`. |
| New real-world journeys | **44/44**, four each for memory, reminders, routing, API clients, customer data, business API actions, cron workflows, secrets, WhatsApp, Telegram and reviewed learning. Included in both full runs. |
| Dashboard typecheck and clean build | Typecheck passed; clean Node 22 Docker build passed with Next 16.4.6; `web-build.log`. |
| Production dependency audits | Fresh 28 November npm registry audits: API and dashboard each report **zero** production advisories. |
| Production container builds | API and dashboard builds passed; `api-build.log` and `web-build.log`. |
| Native local embeddings on Node 22 (19 November) | Three real vectors of 384 dimensions; related similarity 0.544 versus unrelated −0.054. This validates the embedding stack rather than agent answer quality. |
| Pinned public TLS (19 November) | Actual pinned-socket request returned HTTP 200. |
| Container API and dashboard smoke | Both returned HTTP 200; customer bearer auth succeeded, operator access returned 403, private KB creation returned 201, and customer schedule listing/protected metrics passed. See `stack-smoke.json`. |
| Readiness sample (19 November) | 100 samples at concurrency 10, p50 5.63 ms and p95 12.39 ms. This measures `/ready`, not model or customer task latency. |
| Monitoring configuration (19 November) | Prometheus validated its configuration and **eight alert rules**. Dashboard JSON parsed successfully. |
| Runtime identity | Final API container ran Node 22.23.5 as UID 1001, with `node --import tsx src/index.ts` as PID 1. |
| Shutdown and restart (19 November) | Local SIGTERM exited cleanly with status 0 in 262 ms; restart reached readiness HTTP 200 in 3,445 ms. |
| Fixture backup and restore (19 November) | Completed in 835 ms with exact source/restore counts: organizations 1, agents 1, knowledge bases 2, integration secrets 1. The restored encrypted secret decrypted successfully. This is a disposable local fixture, not a production RPO/RTO result. |

The suite includes provider HTTP/streaming contracts, routing, customer isolation,
customer-private retrieval, API confirmations and uncertain effects, cron/DST,
reminder replay, WhatsApp intake/delivery, durable ingestion, storage reservations,
secret rotation, migrations, request logging and streaming lifecycle. External
provider responses in integration fixtures are mocked; no live customer account
or production conversation was used.

## Production activation requirements

Configure the actual LLM and embedding providers, keys, exact hostname allowlists,
TLS termination, private database/cache networking and egress policy. Keep
deployment signing/encryption masters private. Configure the monitoring secret
mount and alert routing, and retain PostgreSQL, queue and key backups. Use the
[production runbook](production-runbook.md) for upgrades, recovery and rotation.

WhatsApp needs a registered Cloud API number, authorized access token, app secret,
public HTTPS callback and message subscription. See the
[Meta webhook documentation](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview/).
Its group capability requires an
eligible **Official Business Account**, supports API-managed invite groups with up
to **eight participants**, and does not connect arbitrary existing groups in the
WhatsApp app. Enable `groupsEnabled` only for that configured account.
[Meta Groups API](https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/).

Free-form WhatsApp replies use the latest verified inbound message to check the
service window. Later or recurring reminders need an approved utility template
with one body parameter, or another private delivery transport. Configure and
verify that template before accepting such schedules.

Business write endpoints must honor the configured idempotency header. A crash
after remote acceptance creates an uncertain outcome; the journal and operator
reconciliation workflow preserve the evidence but cannot make an uncooperative
provider execute exactly once. Telegram and WhatsApp delivery are also at-least-once
and can duplicate after ambiguous remote acceptance.

Run acceptance examples using the selected real model and business documents:
correct answers, useful retrieval, memory corrections, privacy, tool selection and
safe write confirmation. Measure cost per successful task, sustained throughput,
chat latency, delivery delay and recovery objectives under that deployment's load.
Fixture tests and the readiness sample do not prove those business-quality or SLO
targets. Record the deployed commit/digests and provider acceptance before enabling
customer traffic.
