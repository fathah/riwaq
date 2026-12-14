# Integrations and saved workflows

Riwaq routes each turn to conversation, knowledge, personal memory, an action, or a
clarification. Greetings and explicit reminder/schedule/confirmation requests use a
fast path. Other requests use a bounded model classifier; malformed output falls
back to retrieval. Knowledge and memory are embedded only when needed. Tools can
search again during execution. Responses expose operational `routing` metadata;
classifier usage is included in the turn's token totals.

## Customer identity and private knowledge

Keep organization API keys on trusted tenant servers. Provision a canonical user
with `POST /users/connect`, then obtain a token from `POST /users/:userId/token`,
optionally supplying `{"expiresInSeconds":3600}`. Public clients send
`X-End-User-Token` without an organization API key. OpenAI SDK clients can use the
same customer token as their bearer API key. Never distribute the deployment
master `END_USER_SIGNING_SECRET` to tenants. Customer credentials cannot access
operator management routes.

Each customer belongs to one organization and can use their saved facts and
files across that organization's agents in private chats. See the
[customer linking guide](organization-customers.md) for linking Telegram and
WhatsApp to a single person. An operator can create collections before picking
an agent with `POST /users/:userId/knowledge-bases`.

Create a collection through an agent with `POST /agents/:id/customer-knowledge-bases` and
`{"name":"My documents"}`. Signed customers are bound automatically; operators
supply `endUserId`. Upload and inspect documents through
`/knowledge-bases/:kbId/documents`. Customer requests can manage only their own
collections and documents. Group turns exclude customer-private knowledge and
personal memory. An agent's default KB remains available to every user of that
agent. Shared organization KBs remain readable by every organization agent.
Signed customers can directly read their own documents and approved publications.
Other business documents are available as context through the scoped chat service.

Accepted upload text is encrypted in a PostgreSQL outbox atomically with the
document. Redis carries a wake-up document ID rather than the sole source copy.
Leased workers recover after restarts or queue loss, and clear source text after
indexing. Operators inspect/retry failures at
`GET /knowledge-bases/:kbId/ingestion-jobs` and
`POST /knowledge-bases/:kbId/ingestion-jobs/:docId/retry`.

Organization storage quotas reserve capacity atomically when uploads or reviewed
publications are accepted. Pending source is included in `usage.storedChars`;
`usage.indexedChars` reports indexed-only characters. Reservations cover chunk
overlap and are reconciled when retained source is cleared. Deleting a document
releases its reservation. Concurrent uploads cannot oversubscribe the ceiling.

## Business API tools

Set `API_TOOL_ALLOWED_HOSTS` to exact approved HTTPS hostnames; empty disables
business API tools. Store a credential with `POST /integration-secrets`:

```json
{"name":"crm","value":"provider-credential"}
```

Only metadata is returned. Reusing the name rotates the encrypted credential.
Configure a tool with `POST /agents/:id/api-tools`:

```json
{
  "name":"order_status",
  "description":"Look up this customer's order status",
  "method":"GET",
  "url":"https://crm.example.com/customers/{customerId}/orders",
  "parameters":{
    "type":"object",
    "properties":{"order":{"type":"string","maxLength":100}},
    "required":["order"],
    "additionalProperties":false
  },
  "secretId":"secret-uuid",
  "dataScope":"customer",
  "allowScheduled":true
}
```

The model sees `api_order_status`. The server fixes the URL, validates arguments,
injects credentials, validates and pins socket DNS, rejects redirects, and limits
timeouts and response size. URL templates substitute canonical `{customerId}`,
`{organizationId}` and `{agentId}`. Customer tools require the customer substitution;
public data needs explicit operator `dataScope:"public"`. Identity and credential
parameters are excluded from model input. The external endpoint must authorize
requested resources under that canonical customer. The supported JSON schema is a
bounded subset without regex, remote references or executable code.

Groups cannot invoke business API tools. A retired tool preserves journals and
reserves its name; use a new versioned name for a replacement configuration.

External writes first return the exact pending action for the assistant to show.
The customer must reply `Confirm`, `Approve`, or `Go ahead` in a later turn of the
same private conversation. Keep `conversationId` when continuing native chat.
For `POST /v1/chat/completions`, send the previous response's `riwaq.conversationId`
as the next request's top-level `conversationId` together with client-owned history.
Use one `Idempotency-Key` per user turn. A confirmation is a new user turn.
Approval binds customer, action, parameters, configuration and credential version,
and expires after ten minutes. `list_pending_actions` lets the assistant inspect
the saved parameters. Models cannot supply approval themselves.

Write endpoints must honor the configured idempotency header. Riwaq preserves the
same external key through uncertain failures and stops after three attempts.
Operators inspect `GET /agents/:id/api-tool-runs`, verify the outcome externally
using `externalIdempotencyKey`, then record it with
`POST /agents/:id/api-tool-runs/:runId/resolve`:

```json
{"resolution":"succeeded","summary":"Verified in the provider","confirmedExternalOutcome":true}
```

Resolution sends no external request and preserves the audit. It rejects live
leases. Never delete journals or invent success to make an uncertain effect vanish.

## Cron and one-off workflows

Users can request saved tasks in chat. Equivalent customer-scoped APIs use
`POST /agents/:id/schedules`:

```json
{
  "title":"Morning order report",
  "prompt":"Use order_status to report order A123",
  "timezone":"Asia/Dubai",
  "cronExpression":"0 9 * * 1-5"
}
```

Supply `runAt` instead of `cronExpression` for a one-off ISO date/time. Operators
supply `endUserId`; customer tokens supply their own identity. Cron accepts numeric
five-field expressions with lists, ranges and steps. The default minimum interval
is five minutes, controlled by `SCHEDULE_MIN_INTERVAL_MINUTES`. DST gaps are skipped;
repeated wall-clock times fire once. Missed runs coalesce instead of replaying an
unbounded backlog.

Saved prompts use private customer knowledge and API tools explicitly marked
`allowScheduled:true`. Internal tools are read-only during scheduled execution;
synthetic turns do not create more schedules or become personal memories. Enabling
scheduled external writes authorizes those configured tools for saved workflows;
interactive confirmation does not recur on each occurrence.

Each run uses the saved timezone without modifying the customer's profile. Scheduled
GET requests can recover from temporary failures (HTTP 408, 425, 429 or 5xx) within
the workflow retry budget. Writes keep their original effect key and attempt limit.
Stable occurrence IDs, renewable leases and bounded retries protect execution. The
answer is saved before an atomic handoff to reminder delivery. Inspect
`/agents/:id/schedules/:scheduleId/runs`; cancel with `DELETE` on the schedule or
retry an error with `POST /agents/:id/schedules/:scheduleId/retry`.

## WhatsApp

Connect a registered Cloud API number with `POST /agents/:id/channels/whatsapp`.
Supply `phoneNumberId`, `businessAccountId`, `accessToken`, `appSecret`, and a random
`verifyToken` of at least 24 characters. Credentials are encrypted and omitted from
returned metadata. `PATCH /agents/:id/channels/:channelId/whatsapp` rotates them
without discarding events or sessions.

Configure Meta's public HTTPS callback as `/webhooks/whatsapp/:channelId`, supply
the verification token, subscribe the app to account messages, and permit egress to
`graph.facebook.com`. Intake verifies raw-body HMAC, persists and deduplicates events,
and recovers independently of Telegram polling. Both phone and business-scoped user
identifiers are supported.

Set `groupsEnabled:true` for eligible Official Business Accounts using Meta's
API-managed invite groups. The supported API has up to eight participants; it does
not connect an arbitrary group created in the WhatsApp app. Group replies use group
history and permitted business knowledge, without personal tools, memory, customer
documents or business API tools.
[Meta Groups API](https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/).

Free-form replies require an open service window. Later/recurring WhatsApp reminders
need an approved utility template with one body parameter: configure
`reminderTemplateName` and `reminderTemplateLanguage`. Otherwise use an organization
webhook or private Telegram connection. The latest verified inbound private message
determines the service window. Delivery is at-least-once; remote acceptance followed
by a crash can duplicate a message.

## Operations

`.env.production.example` and production Compose expose routing, API-tool and
scheduler settings. `ops/` contains Prometheus scrape/readiness configuration, alert
rules and a Grafana dashboard. Mount the referenced admin-token secret file; never
commit real tokens. Logs use server-generated request IDs, route patterns and safe
error categories.

See the [production runbook](production-runbook.md) for upgrades, backup/restore and
master-key rotation. Target-specific credentials, WhatsApp onboarding/account
eligibility, HTTPS callbacks and external resource ownership must be configured
before enabling customer traffic.
