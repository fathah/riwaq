# Riwaq production runbook

## Required boundaries

- Run `docker-compose.prod.yml` or an equivalent orchestrated deployment.
- Deny all API-container egress by default. Permit DNS and only the IP/CIDR ranges of
  hosts listed in `LLM_ALLOWED_HOSTS`; route traffic through an egress proxy when provider
  addresses are dynamic. The application revalidates DNS at save time and call time, but
  network policy is the final defense against rebinding and redirect bypasses.
- Also permit approved embedding hosts, `api.telegram.org` when Telegram is enabled,
  and authorized reminder webhook destinations. These are separate from the LLM
  hostname allowlist. Precache local embedding models if runtime downloads are denied.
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
3. To rotate `SECRET_ENCRYPTION_KEY`, deploy a controlled re-encryption job supporting
   both old and new keys before removing the old key. Do not replace it in place.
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

Production operator Playground requests require `RIWAQ_ADMIN_TOKEN` on the dashboard
server as well as the selected organization key and dashboard login token. Compose
forwards `ADMIN_TOKEN` automatically. Keep this credential server-side; public chat
clients should use their signed `X-End-User-Token` instead.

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

Configure either an organization webhook or a connected Telegram bot plus a known
private chat with the canonical end user. The organization webhook takes priority;
group-only Telegram sessions never receive personal reminders. Tool creation rejects
a missing destination. Operator API scheduling permits staging before setup, so
verify delivery configuration before `scheduledFor`.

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

## Remaining validation

Local tests cover scoped access, mocked provider streams, recovery paths, calendar
boundaries, and contract behavior. Real model tool selection, live Telegram/webhook
delivery, sustained load, and these proposed SLOs still require deployment-specific
evidence. Record dates, versions, fixtures, results, and unresolved failures for each
drill; a passing unit suite alone is not a production acceptance record.
