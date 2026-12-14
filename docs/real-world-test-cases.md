# Real-world action test cases

These 44 automated journeys provide four cases for each of eleven important
action areas. They run against disposable PostgreSQL/pgvector databases. Routes,
identity checks, agent tools, durable journals and workers use the application
implementation. Controlled model, embedding and messaging/API endpoints make
success, outages and ambiguous responses repeatable without sending real customer
messages or changing real business accounts. Business workflow cases also run the
actual OpenAI SDK and verify outgoing webhook signatures.

Each new scenario file receives its own fully migrated database before application
modules load and disposes it after its clients stop. Global recovery, polling and
publication workers therefore cannot consume another file's unfinished fixtures.

Run the journeys with an explicit disposable `TEST_DATABASE_URL`:

```sh
npm test -- scenarios.test.ts
```

Run all regressions and the backend typecheck with the same fixture database:

```sh
npm run check
```

The database name must contain `test` as a distinct underscore-separated part.
The test setup creates and drops that database; never point it at a production
database. See [release validation](production-readiness.md) for the executed
results, production builds and remaining target-specific activation checks.

## Memory

Implementation: [agent action journeys](../tests/agent-actions.scenarios.test.ts),
`real-world memory actions`.

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| M1 | A traveller asks the assistant to remember an aisle-seat preference, then asks about it in a later chat. | The fact is persisted under that customer and enters the later private memory context. No document citation is invented. |
| M2 | A customer changes their meal preference from vegetarian to vegan. The agent lists existing memories and corrects the selected record. | The same record contains the new preference; later recall excludes the old, contradictory fact. |
| M3 | A customer asks the agent to forget a saved hotel while an older extraction task still exists. | The fact is deleted; the older revision cannot restore it or invoke another provider extraction. |
| M4 | A model accidentally supplies another customer's memory ID for an update. | The action fails, the other customer's record is unchanged, and their fact never enters the requesting customer's context. |

## Reminders

Implementation: [agent action journeys](../tests/agent-actions.scenarios.test.ts),
`real-world reminder actions`.

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| R1 | A patient requests a dentist reminder for 9 AM in India; two workers pick up due work. | The saved time is 03:30 UTC, customer and timezone remain correct, and one occurrence is delivered and completed. |
| R2 | The patient asks the agent to list and cancel the appointment reminder before delivery. | Both tools succeed; the row remains cancelled and the worker sends nothing. |
| R3 | The private delivery receiver returns HTTP 503 and succeeds on retry. | The reminder remains retryable, reuses its occurrence ID and content, records failed/successful attempts, and stops after success. |
| R4 | An appointment request omits the time, followed by a cancellation using another customer's reminder ID. | Neither operation changes a valid reminder; the assistant can ask for missing details and no delivery occurs. |

## Routing

Implementation: [agent action journeys](../tests/agent-actions.scenarios.test.ts),
`real-world routing decisions`.

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| I1 | A customer says hello. | One answer call, no embeddings/retrieval, no tool schemas, and no synthetic personal fact or topic extraction. |
| I2 | A customer asks whether an unused ticket is refundable. | Permitted policy text grounds the answer, citations identify the indexed document, and usage includes classifier and answer calls. |
| I3 | A customer says “Please change it for me” without identifying a target. | Clarification is selected; no business action, reminder or memory mutation occurs. |
| I4 | The classifier returns malformed output for a refund-policy question. | The system falls back to grounded knowledge retrieval, retains citations and accounts for the spent classifier tokens. |

## Native and OpenAI-compatible API clients

Implementation: [agent action journeys](../tests/agent-actions.scenarios.test.ts),
`real-world independent API clients`.

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| A1 | A public booking widget uses Alice's signed token while its body claims to be Bob. | The action and conversation belong to Alice; operator endpoints and another customer's conversation remain inaccessible. |
| A2 | An OpenAI-compatible client supplies a customer bearer token, a different `user`, and an unauthorized system override. | The authenticated customer wins, only their memories reach the tool result, and the client's system override is excluded. |
| A3 | A streaming OpenAI client receives an answer and submits feedback. | Chunks share one completion ID, text/usage match persistence, `[DONE]` terminates the stream, and only the owning customer can rate it. |
| A4 | A model stream fails after sending part of a native answer. | The partial answer and usage are retained as incomplete, provider secrets are absent from the error, and learning/feedback reject that answer. |

## Knowledge, customer-private data and identity

Implementation: [customer data journeys](../tests/customer-data.scenarios.test.ts).

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| C1 | Alice and Bob upload private account statements using token-only authentication. | Accepted text is encrypted in the outbox, real HTTP embedding/indexing makes only owned data searchable, and group/anonymous scopes cannot retrieve it. |
| C2 | Sales and support agents share company policy while holding separate agent and customer collections. | Retrieval combines exactly the intended organization, agent and customer sources; another agent/customer/tenant stays excluded. |
| C3 | A Telegram customer is linked to their CRM identity after uploading receipts and saving preferences. | Receipts and memories follow the canonical identity; the old identity and another customer lose access without losing the owned data. |
| C4 | A private upload encounters a provider outage, an operator retries it, and the customer deletes it. | Pending source remains encrypted and quota-reserved; only the operator can retry; successful deletion removes chunks/source and releases capacity for a replacement. |

## External business API actions

Implementation: [business workflow journeys](../tests/business-workflows.scenarios.test.ts),
`real-world business API action journeys`.

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| B1 | A customer tracks an order, then a different customer tries the same order number. | The canonical customer is bound into the URL; a matching order is returned only to its owner and credential fields are redacted. |
| B2 | A customer requests order cancellation, privately confirms it, and retries the confirmation. | No effect precedes confirmation; the upstream order is cancelled once and the saved outcome is replayed. |
| B3 | A shipping-address update is accepted upstream but its acknowledgement is lost. | Retry uses the original external idempotency key and recovers the accepted outcome with one actual address mutation. |
| B4 | A refund tool is disabled, and a group also asks to refund an order. | The disabled tool is unavailable; neither request produces a business write or exposes private account tools. |

## Cron and saved workflows

Implementation: [business workflow journeys](../tests/business-workflows.scenarios.test.ts),
`real-world scheduled workflow journeys`.

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| W1 | A customer requests a weekday 9 AM Kolkata invoice digest. | The agent creates the correct cron/timezone, a due run reads the customer's invoices, and one signed private report is handed off and delivered. |
| W2 | A stock-check request omits its time, then specifies a nonexistent London DST time, then supplies a valid correction. | Missing/invalid times create no workflow; the corrected one-off executes the approved stock API and delivers its result. |
| W3 | Bob attempts to cancel Alice's payment follow-up; Alice subsequently cancels it before it runs. | Ownership is enforced; Alice's cancellation prevents both payment-link creation and delivery. |
| W4 | A weekly CRM workflow is thirty days overdue and its first accepted write loses its acknowledgement. | Missed work is coalesced, retry preserves the effect key, and one CRM mutation produces one report. |

## Secrets and credential lifecycle

Implementation: [secret lifecycle journeys](../tests/secrets.scenarios.test.ts).

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| S1 | An operator rotates a named CRM credential while an existing configured tool remains active. | Subsequent HTTP calls use the new credential; neither management responses nor tool output expose secret values or encrypted envelopes. |
| S2 | Customer and cross-tenant callers attempt to inspect credentials or configure an integration. | Operator boundaries hold; a valid owner's call still binds its canonical customer and uses only that tenant's credential. |
| S3 | An operator dry-runs and applies an encryption-master rotation, restarts decryption under the new key, then exercises reverse-key recovery. | All five encrypted stores remain readable under the expected key; dry-run performs no writes and no secret text appears in the maintenance result. |
| S4 | A maintenance run encounters an invalid key or corrupt encrypted record before a repaired retry. | The invalid/incomplete rotation leaves every record unchanged; repairing the fixture allows one successful atomic apply. |

## WhatsApp

Implementation: [messaging journeys](../tests/messaging.scenarios.test.ts),
`whatsapp real customer journeys`.

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| WA1 | Signed customer input is accepted during a queue outage, then recovery executes a memory action and a provider replay arrives. | Durable intake and linked identity survive; one preference and one answer are committed; the completed replay does not regenerate or resend. |
| WA2 | A customer asks about their uploaded account and memory privately, then two participants ask in an enabled group. | Private context is available only privately; group answers exclude both participants' private documents and memories. |
| WA3 | Sending a long grounded answer fails partway through a multipart delivery. | Recovery preserves citations and the cached answer, resumes from the acknowledged cursor, and does not call the model again. |
| WA4 | A delayed reminder survives CRM identity linking and WhatsApp credential/template rotation. | The new signature/credential and approved template are used privately; retries share an occurrence; omitted settings remain unchanged and explicit group disablement takes effect. |

## Telegram

Implementation: [messaging journeys](../tests/messaging.scenarios.test.ts),
`telegram real customer journeys`.

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| T1 | Polling accepts a linked customer's request during a queue restart and later receives the same update. | Recovery executes the canonical memory tool once; the duplicate update does not repeat generation or delivery. |
| T2 | Customer account documents and preferences are used privately, followed by questions from multiple group participants. | Group context excludes customer-private documents and memory, and group identity/history remain separate. |
| T3 | A long grounded Telegram reply is interrupted after an acknowledged part. | Worker recovery uses the saved answer and cursor, retaining its original citations without repeating acknowledged parts. |
| T4 | A reminder survives CRM linking, bot-token replacement, private reconnection and subsequent group activity. | Delivery resolves the canonical customer's private chat, uses the replacement token, and records one stable occurrence across retry. |

## Reviewed learning and publication

Implementation: [reviewed-learning journeys](../tests/learning.scenarios.test.ts).

| Case | Real-world journey | Required outcome |
| --- | --- | --- |
| L1 | Customers approve useful private answers with feedback. | Votes remain customer-bound evidence and never automatically expose the raw private answer as shared knowledge. |
| L2 | An operator reviews a candidate and supplies sanitized question/answer text with explicit sharing consent. | Missing consent or invalid scope is rejected; only the exact reviewed text becomes indexed shared knowledge. |
| L3 | Approved publication encounters an embedding/provider failure and is retried after recovery. | Durable intent survives; recovery publishes one document without duplicate chunks or leaking the unreviewed answer. |
| L4 | Feedback is retracted or customer identities merge while a candidate is awaiting review. | Evidence counts remain accurate; identity changes and votes never bypass the operator review boundary. |

These deterministic journeys establish application behavior under repeatable
conditions. Live account onboarding, real-model quality, provider idempotency
support and production load acceptance remain deployment-specific checks.
