# Riwaq production runbook

## Required boundaries

- Run `docker-compose.prod.yml` or an equivalent orchestrated deployment.
- Deny all API-container egress by default. Permit DNS and only the IP/CIDR ranges of
  hosts listed in `LLM_ALLOWED_HOSTS`; route traffic through an egress proxy when provider
  addresses are dynamic. The application revalidates DNS at save time and call time, but
  network policy is the final defense against rebinding and redirect bypasses.
- Also permit approved embedding hosts, `api.telegram.org` when Telegram is enabled,
  `graph.facebook.com` when WhatsApp is enabled, authorized reminder webhook
  destinations and hosts in `API_TOOL_ALLOWED_HOSTS`. These are separate from the
  LLM hostname allowlist. Precache local embedding models if runtime downloads are denied.
- Keep Postgres and Redis/Dragonfly private. Terminate TLS at a trusted proxy and replace
  forwarded headers there; do not accept arbitrary client-supplied forwarding headers.

## Proposed SLOs (not yet demonstrated)

- Availability: 99.9% successful non-4xx requests over 30 days.
- Native chat latency: p95 below 8 seconds excluding provider-declared outages.
- Queue delay: p95 below 30 seconds; no failed job older than 15 minutes.
- Recovery point objective: 15 minutes. Recovery time objective: 60 minutes.

Alert on readiness failure, HTTP 5xx ratio above 2% for 5 minutes, queue failed count
above zero for 15 minutes, queue waiting age above 30 seconds, database saturation, and
tenant usage above 80% of any configured ceiling.

## Backup and restore drill

1. Take encrypted Postgres backups at least every 15 minutes and retain daily snapshots.
2. Restore into an isolated environment with the same pgvector major version.
3. Run migrations, `npm run typecheck`, and the PostgreSQL-backed suite.
4. Verify organization counts, private-KB ownership constraints, document/chunk counts,
   encrypted secret readability, and organization usage totals.
5. Record date, backup identifier, restore duration, row-count evidence, and operator.

## Credential rotation

1. Rotate organization API keys through a controlled administrative workflow.
2. For tenant LLM keys, update `/organizations/llm`; cached clients/config are invalidated.
3. To rotate `SECRET_ENCRYPTION_KEY`, stop all API and worker writers and take a
   backup. Supply `DATABASE_URL`, `OLD_SECRET_ENCRYPTION_KEY` and
   `NEW_SECRET_ENCRYPTION_KEY` securely to the maintenance process, then run
   `npm run secrets:rotate -- --dry-run`. This validates every encrypted envelope
   and reports counts only. If it succeeds, run the same command with `--apply`.
   All encrypted columns are rewrapped in one locked transaction, including
   system provider keys, integration secrets and pending ingestion source.
   One failure rolls back every change. Set the new `SECRET_ENCRYPTION_KEY` before restarting writers; never
   replace the running key before re-encryption. Explicitly plaintext legacy values
   are counted separately and sealed on startup under the new key. Verify the
   legacy plaintext count is cleared before accepting traffic. Never pass keys in
   command-line arguments or commit them to files.
4. Rotate `END_USER_SIGNING_SECRET` with a dual-key verification window or accept that all
   outstanding end-user tokens are immediately invalidated.
5. Record the rotation, affected key identifier, validation, and rollback result.

## Failure drills

Quarterly: restart the API during ingestion and learning, interrupt Redis, terminate a
streaming request during shutdown, restore Postgres, rotate secrets, and simulate a blocked
provider destination. Attach dated results to the release record; source code alone is not
evidence that these drills succeeded.

## Upgrade to API 1.6.0

Back up the database and encrypted secrets before deploying. The normal migration
runner applies forward-only, checksummed migrations; do not edit applied SQL files.

- `0017_learning_reliability.sql` quarantines legacy approved learned documents by
  changing their document status to `error` and candidates to `pending`. This keeps
  unreviewed text out of retrieval while retaining records. Operators must inspect
  and sanitize the exact question/answer before sharing again. Do not bulk flip
  their statuses back to approved.
- `0018_reminder_reliability.sql` adds timezone, occurrence identity, delivery audit
  fields, and recoverable claims. Existing reminder timezones default to UTC.
- `0019_chat_actions.sql` adds answer IDs/turn linkage, completion and usage flags,
  user timezones, and the PostgreSQL `learning_jobs` outbox. Completed answers and
  their learning intent are committed together; interrupted answers are not learned.
- `0020_memory_revision.sql` fences old background work after a correction or forget.
- `0021_tool_execution_journal.sql` records tool calls/results and request leases so
  channel retries replay previously saved actions instead of regenerating arguments.
- `0022_memory_operations.sql` commits tool memory mutation outcomes atomically
  with their revisions, protecting retries if a crash precedes outer journal updates.

### Production readiness upgrade

Stop every older API and worker replica before applying migrations `0023` through
`0026`; do not roll these changes out alongside older group-processing workers.
Back up PostgreSQL and retain the current encryption key first.

- `0023_group_privacy.sql` discards unfinished cached Telegram group answers and
  resets their delivery cursor. The next retry regenerates a group-safe answer.
  Input events and already processed records are retained; previously delivered
  messages cannot be recalled. A partially delivered response may be followed by a
  new answer after retry.
- `0024_reminder_extraction_plan.sql` freezes the first passive extraction plan.
  Relative dates use the original persisted user message time. Existing legacy
  auto reminders are adopted, including cancelled/completed schedules, so replay
  does not revive them. Unknown, never-created candidates from an old partial
  extraction need operator review.
- `0025_conversation_visibility.sql` persists private/group delivery context.
  Legacy conversations default to private; new group sessions start clean.
- `0026_channel_recovery_index.sql` supports chronological unfinished-event sweeps.

Startup now encrypts legacy webhook signing secrets as well as LLM and Telegram
credentials. Verify that the configured encryption key can open existing encrypted
values before restart. API images and CI use Node 22 LTS, matching the console.

### Queue persistence

Production Compose explicitly saves Dragonfly snapshots into `/data` every minute,
saves on orderly shutdown, and reloads the snapshot at startup. The volume must
be persistent and included in restore drills. Monitor snapshot success and disk
capacity. An abrupt crash can still lose writes since the last successful snapshot;
snapshot frequency is not a zero-loss guarantee. Accepted document text is retained
encrypted in PostgreSQL until indexing succeeds, and channel input is retained in
PostgreSQL for reconciliation. Redis loss can still reset its retry counters and
requires the documented recovery inspection.

### Routing and workflow upgrade

Apply forward migrations `0027` through `0034` after stopping older workers and
backing up PostgreSQL and the encryption master:

- `0027` adds WhatsApp dispatch leases, provider constraints and delivery transport.
- `0028` adds organization/agent/customer-private knowledge ownership and guards.
- `0029` adds saved workflows, stable execution occurrences and delivery handoff.
- `0030` adds encrypted integration secrets, API tool configurations, durable
  confirmations/effect journals and operator reconciliation. Retired names/journals
  are retained; do not delete them to work around uncertain external effects.
- `0031` adds the encrypted PostgreSQL ingestion outbox and bounded recovery.
- `0032` binds request idempotency keys to accepted request content.
- `0033` records operational routing metadata on persisted answers.
- `0034` adds atomic organization storage reservations, including pending ingestion
  and publication. Existing retained ingestion payloads reserve conservatively until
  indexing and source cleanup reconcile their actual size. Usage `storedChars`
  includes reservations; `indexedChars` reports indexed content alone.

New capabilities and API examples are in
[integration and workflow setup](integrations-and-workflows.md). Public clients
obtain a scoped token from their trusted tenant backend through
`POST /users/:userId/token`; never distribute the deployment signing master or
organization API keys to public clients.

The Node process runs directly as container PID 1 so SIGTERM reaches its bounded
shutdown handler. Verify readiness after restart and inspect ingestion, learning,
channel, schedule and external-action failures before enabling traffic.

### Upgrade to API 1.8.0

Read the [customer migration checklist](organization-customers.md#upgrade-an-existing-installation)
before starting the new server. Confirm each organization uses stable, unique
customer IDs across agents. Back up PostgreSQL and stop older workers and API
replicas. Startup migration `0042` shares customer facts and personal collections
across agents for that customer. Migration `0043` binds queued messages to sender
links. Check pending channel events and test one private conversation across two
agents after the upgrade. A business using a custom provider URL different from
the deployment default must supply its own provider key.

### Upgrade to API 1.7.0

Back up PostgreSQL before the upgrade. The startup migration runner applies
`0035` through `0041`. Keep API and worker versions aligned.

- `0035` records source ordering and completion for memory extraction.
- `0036` marks old ready documents with no chunks as errors and returns orphaned
  publications to pending review. Replace empty sources with searchable text.
- `0037` enables transient scheduled read failures to use the schedule retry budget.
- `0038` and `0040` enable private routines and evidence-backed corrections on
  new private interactive messages. Older answers can still be rated.
- `0039` stores operator-approved knowledge checks and score history. See
  [evaluation costs and interpretation](evaluations.md).
- `0041` binds keyed requests to their original user turn for action retries.

Protect messages, feedback, learning jobs and evaluation records in backups.
After upgrade, test a new chat, correct an answer and confirm a read-only routine
in staging. Follow the [private delivery checklist](channel-acceptance.md) when
test accounts are available. Publish the API and dashboard images under the new
`riwaq` and `riwaq-web` names before switching an existing deployment's image pins.

### Monitoring

Use `ops/prometheus.yml`, `ops/blackbox.yml`, `ops/prometheus-alerts.yml` and
`ops/grafana-dashboard.json` on the private service network. Mount the admin token
as the referenced secret file. Metrics include complete SSE lifetime, request
duration, cancellations, queue/outbox state and schedule failures. Log records use
server-generated request IDs, registered route patterns and safe error categories;
do not add provider response bodies or raw customer paths during incident debugging.

Deploy backend and console together: approval now requires
`{question, answer, confirmShared:true}` and returns 202 `publishing`; the legacy
organization auto-promotion setting accepts only 0. The learning report's preferred
fields are `retrievalCoverage` and `feedback`. `coverage.answerRate` is deprecated
and never measured correctness.

Keep `REMINDER_AUTO_EXTRACT=0` unless passive extraction is intentional.
`AGENT_TOOLS_ENABLED=1` and `AGENT_MAX_TOOL_ROUNDS=4` enable bounded user-requested
actions; set tools to 0 to disable them. Chat tools can operate only on the
authenticated user's reminders and memories and the agent's permitted knowledge.
Use `GET /agents/:id/capabilities` to inspect the enabled surface.

The default Compose dashboard receives the host admin credential and can manage
all organizations. For a business console set `RIWAQ_ADMIN_TOKEN=` explicitly
empty, provide only that organization's `RIWAQ_API_KEY`, and assign a unique login
token. Its Playground issues short-lived customer credentials on the server.
Reserve `riwaq-console-playground` for these test conversations.

## Learning recovery

Raw candidates are operator-only review material. Approval must contain the exact
sanitized text and explicit sharing confirmation; votes never authorize publication.
All users of the owning agent can retrieve the resulting approved document.

Inspect `/agents/:id/learned-answers?status=publishing` for `publicationError`,
`publicationAttempts`, and `publicationRetryAt`. Fix embedding/provider/configuration
errors first, then `POST /agents/:id/learned-answers/:laId/retry`. A 409 means the
publication is not retryable or a worker owns its current lease. Automatic retries
retain the same reviewed content and document identity.

The completed-turn outbox is separate from publication. Inspect
`GET /agents/:id/learning-jobs` for `messageId`, `attempts`, `status`
(`pending|processing|error|completed`), `nextAttemptAt`, and `lastError`.
The worker stops after five attempts. After correcting the cause, call
`POST /agents/:id/learning-jobs/:messageId/retry`; 202 returns
`{ok:true,status:"pending"}`. Completed jobs and active leases return 404; requests
carrying an end-user token return 403. Organization ownership is enforced. Retry
preserves the saved message and payload so idempotency and revision checks remain
effective; no direct database edits are needed.

Monitor `/metrics` for `riwaq_queue_learning_outbox_pending` and
`riwaq_queue_learning_outbox_failed`, alongside publication errors and reminder
failures. Do not put raw learning payloads in application logs or incident tickets.

## Reminder delivery and recovery

Configure an organization webhook or a connected Telegram/WhatsApp channel with a
known private chat for the canonical end user. The organization webhook takes
priority; group-only sessions never receive personal reminders. WhatsApp delivery
outside the customer-service window requires an approved utility template configured
on the channel. Tool creation rejects a missing usable destination. Operator API
scheduling permits staging before setup, so verify delivery configuration before
`scheduledFor`.

`scheduledFor` identifies the occurrence; `nextFireAt` can be a retry time.
`REMINDER_CLAIM_LEASE_MS` defaults to 300000 and renews while a worker is active.
Expired claims recover automatically. Failed deliveries back off until
`REMINDER_MAX_ATTEMPTS` (default 5), then enter `error`. After fixing delivery,
`POST /agents/:id/reminders/:rid/retry` retries error or abandoned firing rows.
The deliveries endpoint exposes transport, errors, and stable occurrence IDs.
Cancellation covers a firing row but cannot recall an in-flight remote send.

Delivery is at-least-once. Verify webhook HMAC signatures and deduplicate the stable
`occurrenceId` transactionally before sending email/SMS or performing other effects.
Test a crash after remote acceptance: sender-side leases cannot eliminate that
ambiguity, and Telegram offers no equivalent receiver idempotency key.

## Channel delivery recovery

Telegram reconciliation scans one chronological page of 100 unfinished events
every 30 seconds. Fixed event job IDs deduplicate submissions across replicas.
After the initial three queue attempts, recovery retries use a one, two, then four
minute backoff, up to six total starts. Failed jobs remain retained so their attempt
budget survives API restarts; retain Redis data as described above.

Use `GET /agents/:id/channel-events` to inspect delivery status, queue state,
attempts, and `automaticRetryExhausted`. It returns operator metadata without raw
event payloads or answer text. After resolving the cause, call
`POST /agents/:id/channel-events/:eventId/retry` to reset a failed event's budget.
Completed, inactive-channel, or currently queued/active events return 409.
Both routes require organization operator credentials and reject end-user tokens.
Retried sends preserve the cached safe answer and sent-part cursor. Remote
acceptance followed by a crash can still duplicate a Telegram message.

Uncached Telegram AI turns share the HTTP organization's fixed-window rate limit.
Commands and cached deliveries do not consume generation capacity. Rate rejection
keeps the event retryable and counts toward its six-attempt budget; inspect and
retry exhausted events after traffic subsides. Group membership and customer
admission rules must be defined separately before exposing a business bot.

## Remaining validation

The [validation record](production-readiness.md) distinguishes executed automated
and container checks from target-specific acceptance. Real model answer quality,
WhatsApp/Telegram account configuration, approved utility templates, external API
resource authorization/idempotency and production SLOs must be verified for the
chosen deployment. Record its immutable image digest, versions, fixtures and dated
results before directing real customer traffic to it.
