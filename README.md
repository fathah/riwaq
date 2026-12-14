<p align="center">
<img src="./assets/riwaq.webp" width="50%"/>
</p>

Riwaq is a self-hosted, API-first AI agent manager. One installation hosts many
businesses. Each **organization** owns its customers, shared knowledge and agents.
Each **agent** also has its own instructions and private knowledge base. In private
chats, the same **customer** can move between agents and linked channels with their
saved facts and files. Other customers and businesses have separate records.

See [Organizations, agents and customers](docs/organization-customers.md) for setup,
a phone order example and the **upgrade checklist for existing customer IDs**.

Provider-agnostic on both sides:

- **Outbound** — each agent runs on Anthropic Claude **or any OpenAI-compatible endpoint**
  (OpenAI, OpenRouter, Groq, Together, local Ollama/vLLM/LM Studio…).
- **Inbound** — one canonical response contract (Riwaq's own), with a serializer that
  also speaks **OpenAI** (`/v1/chat/completions`, or `?format=openai`). The output shape
  is identical no matter which provider backs the agent, and stays stable as new
  backends/formats are added.
- **Channels** — connect Telegram bots and WhatsApp Cloud API numbers. Private chats
  use the same routing, customer memory, knowledge, actions and quotas as the API
  and Playground. Groups use business knowledge and isolated group history.

Docker-first, API-first.

The server includes intent routing, customer-private document knowledge, encrypted
business API tools, timezone-aware cron workflows, and WhatsApp Cloud API chat and
groups. See [integration and workflow setup](docs/integrations-and-workflows.md)
and the [production validation record](docs/production-readiness.md) before rollout.

---

## What it does

A business creates an **agent**, uploads **knowledge**, and end-users chat with it. Each
turn runs one pipeline:

```
message ─▶ intent route ─▶ scoped knowledge/memory when needed ─▶ model/tool loop ─▶ answer
                                                                            │
                                     persist answer + background learning ◀──┘
```

Riwaq commits a background job with each completed interactive response. Eligible
private turns can yield durable **memories** and optional timed reminders. Knowledge
questions feed **topics** and retrieval gap reports. The configured provider handles
model calls through its API.

Two features build on those signals:

- **Reviewed learning** — thumbs-up answers become operator-only review candidates.
  Operators edit the exact question and answer, remove private information, and explicitly
  confirm sharing before publication into the agent's KB. Votes never publish automatically.
  A learning report separates retrieval coverage from user feedback. See [Self-learning](#self-learning).
- **Reminders** — create, list, and cancel reminders through chat tools or the API.
  Delivery uses an organization webhook or the user's private Telegram or WhatsApp
  chat with this agent; later WhatsApp delivery needs an approved template.
  See [Reminders](#reminders).

### Built-in actions

Agents can read the current time, search permitted knowledge, create/list/cancel the
current user's reminders, and inspect/remember/correct/forget that user's memories.
The server supplies organization, agent, and user identity; the model cannot choose
another user's scope. Writes require an explicit user request. Missing date, time,
timezone, or cancellation target should trigger a clarification.

All built-in capabilities start enabled for each agent. Open **Agents → select an agent → Capabilities**
to change them. Each switch saves immediately. Setting `AGENT_TOOLS_ENABLED=0` blocks
tool calls server-wide and locks the switches without changing saved preferences.

Operators can list all switches with `GET /agents/:id/capabilities?includeDisabled=true`
and send `{"name":"create_reminder","enabled":false}` to `PATCH /agents/:id/capabilities`
to disable reminder creation for one agent. The server checks permissions on tool calls,
including retries and scheduled runs. The corresponding switches also control automatic
knowledge search, memory recall, memory updates and reminder extraction. Disabling a
capability preserves existing data, reminders and schedules. Operators retain management access.

`AGENT_MAX_TOOL_ROUNDS=4`
bounds tool rounds (maximum 12 calls per turn), followed by a final model response.
`GET /agents/:id/capabilities` lists the available tools. `actions` records successful
and failed calls in the chat response. Private chats can learn recurring combinations
of read-only actions. See [Self-learning](#self-learning).

An action journal saves tool calls before execution and stores their results.
Send a unique `Idempotency-Key` for each chat turn and repeat it only with the same
input on retry. A retry resumes the original user turn and its journal. The provider
may generate the final answer again. An active or conflicting key returns HTTP 409
before a new turn is written or a stream opens.

### Telegram bots

Open **Agents → Connect Telegram** in the console. Create a bot with `@BotFather`
and paste its raw token. Riwaq connects through outbound long polling, so it works
from localhost, Docker, private networks, and hosts behind NAT without a public URL,
TLS certificate, reverse proxy, or additional gateway service.

Every Telegram message enters the canonical agent chat service, so answers and
learning stay consistent with the Playground and HTTP API. A new Telegram contact is
usually provisioned as `telegram:<user-id>`. A collision or retired ID gets a fresh ID. It can later be linked to the business's
canonical customer ID from **Users** (or `POST /users/connect`), migrating memories
and reminders. Group participants do not share conversation history. `/new` starts a
fresh conversation.

Group replies use business knowledge and group history only. Personal memory,
customer timezone, and reminder/memory tools are available in private chats.
Conversation visibility is persisted so a group cannot resume private history,
even for the same customer.

Channel conversations also rotate automatically after **30 minutes of inactivity**
or **20 user turns**, whichever comes first. These defaults are configurable with
`CHANNEL_SESSION_IDLE_MINUTES` and `CHANNEL_SESSION_MAX_TURNS`. Rotation retains the
old transcript for history/audit while starting clean short-term model context;
canonical user memories and reminders continue across sessions.

The bot token is never returned by the API and is encrypted at rest when
`SECRET_ENCRYPTION_KEY` is configured. Telegram updates are deduplicated before
being handed to the durable channel worker. A PostgreSQL advisory lock ensures only
one Riwaq replica polls each bot. WhatsApp Cloud API uses the same channel tables
and canonical pipeline through signed HTTPS webhooks. See
[WhatsApp setup and group restrictions](docs/integrations-and-workflows.md#whatsapp).

**Knowledge and user scope:**

| Data | Access |
| --- | --- |
| Agent private KB | All users of its owning agent |
| Organization shared KB | All agents and their users in the organization |
| Customer profile, personal facts and customer files | The same customer in private chats with any agent of this organization. Excluded from groups. |
| Agent-wide notes and instructions | The owning agent only |
| Conversation history, reminders, workflows and action permissions | Bound to the agent and customer. Private and group histories are separate. |
| Learning review candidates | Operator-only until exact reviewed text is published |

Organization boundaries are enforced by authenticated routes and database constraints.
Upload personal documents to a customer-private collection rather than the agent's
default KB when they need per-customer access control.

---

## Quick start

The easiest local setup builds the API and starts PostgreSQL, DragonflyDB, and the API
together:

```bash
cp .env.example .env
# For signed customer chats, set END_USER_SIGNING_SECRET with openssl rand -base64 32.
# Use a separate random value for SECRET_ENCRYPTION_KEY.
# Set an LLM: ANTHROPIC_API_KEY, or OPENAI_API_KEY + OPENAI_BASE_URL for any
# OpenAI-compatible endpoint (OpenAI, Groq, OpenRouter, Ollama…). Embeddings work
# out of the box with no key (offline local model); see "Embeddings" below.
docker compose up --build
```

The API boots at `http://localhost:3000`, runs migrations automatically (including the
pgvector `vector` extension), and is ready when you see `listening on ...`.

```bash
curl localhost:3000/health      # {"ok":true}
```

The optional Next.js management console is available at `http://localhost:3001`.
Set a strong `RIWAQ_DASHBOARD_TOKEN` and the API's `ADMIN_TOKEN` to create your
first business in **Organizations**. The host console can manage every business.

For production, use a separate deployment directory with `docker-compose.prod.yml`
and `.env.production.example`. Compose reads `.env` and pulls the published images.

```bash
cp -n .env.production.example .env
# Replace every change-me value, then:
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
curl http://localhost:3000/ready
```

See [Docker and deployment](DOCKER.md) for Docker-only commands, configuration,
upgrades, logs, image tags, and GHCR publishing details.

> In the local development stack, Postgres publishes on host port **5433** (to avoid
> clashing with a local Postgres on 5432). The production stack does not publish its
> database or cache ports.

## Web dashboard

The dashboard in [`web/`](web/) is a separate Next.js App Router application. It
keeps the organization API key on the server and protects management actions with
an HTTP-only signed session.

By default Compose passes the host's `ADMIN_TOKEN` to the dashboard. **Keep that
console private to the host.** To give a business its own console, run a separate
web service against the same API with `RIWAQ_ADMIN_TOKEN=` explicitly empty, only
that organization's `RIWAQ_API_KEY`, and a unique `RIWAQ_DASHBOARD_TOKEN`. The
single-business Playground obtains a short-lived customer token on the server.

It currently provides:

- a host directory at `/organizations` for creating and opening organizations, with deployment information at `/system/settings`;
- a workspace sidebar with Overview, Agents, Users, Playground, Knowledge, and Settings for the selected organization;
- a server-proxied Playground for chatting with any agent in the active organization, including citations, answer ratings, action results, and token usage;
- per-agent learning review and reminder management, including failed publication/delivery retries;
- API readiness, organization usage, token quota, and storage summaries;
- modal workflows for agent and shared knowledge-base creation;
- organization user management, external identity linking, and per-user memory editing across agents;
- modal organization LLM provider, model, endpoint, and key configuration;
- admin-token-protected organization listing, creation, rename, and workspace switching;
- toast feedback after successful or failed management actions.

With `RIWAQ_ADMIN_TOKEN`, the console opens the directory until you select an
organization. The selection is stored in a signed, HTTP-only cookie. **All
organizations** clears the selection. Locking the console clears both cookies.
With only `RIWAQ_API_KEY`, the console opens that organization directly.

The organization directory lists the newest organizations first, 20 per page.
Search by name or ID, filter by model provider, or sort by name or creation date.
The dashboard uses `GET /admin/organization-directory` for server-side pagination.
The original `GET /admin/organizations` still returns the full array.

**System settings** lets host administrators manage chat and embedding providers, organization
quotas, retrieval, memory, agent tools, messaging, reminders, workflows and request limits.
Save each section separately. **Reset** followed by **Save changes** removes an override
and restores its environment value or built-in default. Other API replicas and pollers
check for changes every five seconds. A tool or worker disabled at startup stays disabled
on that server.

**AI connections → Configure chat** supports OpenAI-compatible and Anthropic-compatible
APIs. Choose a base URL (presets include OpenAI, Groq and OpenRouter) and enter a key.
**Next** loads model IDs from the provider for search and selection. You can enter an ID
manually if the catalog is unavailable. **Save changes** activates the model.
`POST /admin/system/models` takes `provider`, `baseUrl` and optionally `apiKey` without
saving anything. A saved key is reused only for the same provider and endpoint.

Provider keys require `SECRET_ENCRYPTION_KEY`. Riwaq encrypts saved keys and never sends them
back to the browser. Configure the provider allowlist, embedding dimension,
database connections and deployment credentials in the server environment. On upgrades,
keep your existing secrets and embedding configuration.

With `X-Admin-Token`, read `GET /admin/system/settings` and send the current revision with
only changed fields to `PATCH /admin/system/settings`, for example
`{"revision":0,"changes":{"AGENT_MAX_TOOL_ROUNDS":3}}`. A null value restores the default.
A stale revision returns HTTP 409.

**AI connections** shows active models without contacting providers. Select
**Test embeddings** to check only the embedding service or **Test connections**
to check both services. The combined check requests a short chat reply and embeds sample text, verifying
that the vector is usable and matches `EMBEDDING_DIM`. Each result shows the
model, elapsed time and any error. These checks run only on demand, use no
customer data and may incur provider charges. With `X-Admin-Token`, read model
names via `GET /admin/system/ai` and run the checks via
`POST /admin/system/test-embeddings` or `POST /admin/system/test-ai`.

For local development outside Docker:

```bash
cd web
cp .env.example .env.local
npm install
npm run dev
```

If the environment values are missing or invalid, the console stays in setup mode
and does not expose management actions.

---

## Authentication

- `POST /organizations` returns an **API key once** — store it. It is admin-token
  protected when `ADMIN_TOKEN` is configured and rate-limited otherwise.
- Tenant endpoints require `Authorization: Bearer <key>`. The key resolves to a
  single org and grants operator authority. Keep this key on trusted servers.
- Admin organization endpoints require `X-Admin-Token`. The management console can
  combine it with a signed, server-selected
  organization ID to switch workspaces. These credentials never reach browser code.
- Trusted tenant backends issue customer tokens through `POST /users/:userId/token`
  using their organization API key. The deployment-wide signing master stays with
  the deployment operator. Public clients send only `X-End-User-Token`; they never
  receive an organization API key. Claims bind organization, customer and expiry,
  and customer requests are denied access to operator routes. Native/OpenAI chat,
  customer knowledge and scoped workflow APIs support this customer-only mode.

---

## Walkthrough

```bash
B=http://localhost:3000

# 1. Create an org — save the apiKey it returns
curl -sX POST $B/organizations -H "X-Admin-Token: $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"name":"Acme"}'
KEY=riwaq_...        # from the response

# 2. Create an agent (auto-creates its private KB)
curl -sX POST $B/agents -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"name":"Support Bot","systemPrompt":"You are Acme support."}'
AGENT=...            # agent.id from the response

# 2b. Connect an existing business customer to a platform identity (idempotent)
curl -sX POST $B/users/connect -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{
    "userId":"customer_4821",
    "displayName":"Amina Rahman",
    "provider":"shopify",
    "namespace":"store_in",
    "externalUserId":"gid://shopify/Customer/42"
  }'

# 3. Add knowledge to the agent's private KB (text…)
curl -sX POST $B/agents/$AGENT/documents -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' \
  -d '{"name":"refunds","text":"Refunds are available within 30 days of purchase."}'

#    …or upload a file (pdf / txt / md):
curl -sX POST $B/agents/$AGENT/documents -H "authorization: Bearer $KEY" -F file=@handbook.pdf

# 4. After authenticating the customer, issue a token on the business backend.
# Requires END_USER_SIGNING_SECRET on the API and jq in this shell.
END_USER_TOKEN=$(curl -fsS -X POST "$B/users/customer_4821/token" \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{}' | jq -er '.token')

# Chat using only the signed customer credential.
curl -sX POST $B/agents/$AGENT/chat -H "authorization: Bearer $END_USER_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"message":"What is the refund window?"}'
# → { conversationId, messageId, answer, citations:[...], model, usage, finishReason, actions, usageEstimated }   (canonical shape)
#   add ?stream=1 for SSE (events: meta → token → done)
#   add ?format=openai to get the OpenAI chat.completion shape from this same endpoint

# 5. Feedback on an assistant message
MESSAGE_ID=...       # messageId from the chat response
curl -sX POST "$B/messages/$MESSAGE_ID/feedback" -H "authorization: Bearer $END_USER_TOKEN" \
  -H 'content-type: application/json' -d '{"rating":"up"}'

# 6. Analytics — most-asked topics, auto-clustered
curl -s $B/agents/$AGENT/analytics/top-questions -H "authorization: Bearer $KEY"
```

### Choosing the LLM

The most specific configured chat setting wins.

```
agent override  →  organization config  →  system settings  →  deployment default
```

An organization can **bring its own endpoint/key/model**. `provider` is `anthropic` (Claude) or `openai` (**any**
OpenAI-compatible endpoint: OpenAI, OpenRouter, Groq, Together, Ollama, vLLM, LM Studio…).
When a business selects a different endpoint, configure its own provider key.
Deployment credentials stay on the deployment's configured endpoint.

**Per-organization** (most common — BYO key/endpoint):

```bash
curl -sX PUT $B/organizations/llm -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{
    "provider":"openai",
    "baseUrl":"https://openrouter.ai/api/v1",
    "apiKey":"sk-or-...",
    "model":"openai/gpt-4o-mini"
  }'
# send a field as null to clear it (falls back to .env); GET /organizations/me shows
# the config with the key masked (hasApiKey: true)
```

**Per-agent override** (optional — a specific agent on a different model/provider):

```bash
curl -sX POST $B/agents -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"name":"Premium Bot","model":"claude-sonnet-4-6","provider":"anthropic"}'
```

`GET /agents/:id` returns `effectiveLlm` (the resolved provider/model/baseURL, key omitted).
Everything else — RAG, memory, analytics, the inbound API — works identically regardless
of provider.

### Shared knowledge bases

```bash
# Create a shared KB at the org level; every agent in this org can read it
KB=$(curl -sX POST $B/knowledge-bases -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"name":"Company Policies"}' | jq -r .id)

curl -sX POST $B/knowledge-bases/$KB/documents -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"name":"pto","text":"Employees get 25 PTO days."}'
```

Every agent in this organization now retrieves across **its private KB + all shared KBs**.
The legacy link/unlink endpoints retain association metadata; unlinking does not revoke
access to a shared KB. Keep agent-specific documents in its private KB.

---

## Embeddings

Open **System settings → AI connections → Configure embeddings**. Choose Local,
OpenAI-compatible, Cloudflare Workers AI or Voyage AI. For OpenAI-compatible services
enter the base URL, model ID and key. For Workers AI enter the account ID and token.
Dashboard URLs require public HTTPS and must pass the deployment allowlist.
Save and use **Test embeddings** to check the returned vector.

Choose the provider before sending traffic. Wait for all replicas to refresh before
indexing. Stored vectors or pending indexing and learning jobs lock the provider,
model and base URL. Credentials can still be rotated. Changing providers on an
empty installation clears the previous embedding overrides. The database dimension
is always read-only.

Pluggable, with an **offline fallback** so it runs with no API key:

| Provider | Set `EMBEDDINGS_PROVIDER` | Needs | Default model (dim) |
|---|---|---|---|
| **local** (default fallback) | `local` | nothing — in-process, offline | `all-MiniLM-L6-v2` (384) |
| **Cloudflare Workers AI** | `cloudflare` | `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` | `@cf/qwen/qwen3-embedding-0.6b` (1024, reduced to the configured dimension) |
| **voyage** | `voyage` | `EMBEDDINGS_API_KEY` | `voyage-3` (1024) |
| **openai-compatible** | `openai` | `EMBEDDINGS_API_KEY` + `EMBEDDINGS_BASE_URL` | `text-embedding-3-small` |

If `EMBEDDINGS_PROVIDER` is unset: uses **voyage** when `EMBEDDINGS_API_KEY` is set,
otherwise the **local** offline model (one-time ~23 MB download, then cached). Docker
Compose persists that download in the `modelcache` volume. The
`openai` provider points at any `/v1/embeddings` server — OpenAI, a local Ollama, or
LM Studio.

> **Dimension is locked at first migration** via `EMBEDDING_DIM` (default 384, matching
> the local model). All providers must emit that dimension — OpenAI's `text-embedding-3-*`
> can via its `dimensions` param; Voyage needs `EMBEDDING_DIM=1024`. Changing it later
> means re-creating the vectors.

### Cloudflare Qwen3 embeddings

Obtain the account ID and Workers AI token from [Cloudflare](https://developers.cloudflare.com/workers-ai/get-started/rest-api/).
Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` on the backend. The
`cloudflare` provider uses [Qwen3 Embedding 0.6B](https://developers.cloudflare.com/workers-ai/models/qwen3-embedding-0.6b/)
and its dedicated token. Riwaq builds the [OpenAI-compatible base URL](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/)
`https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1` automatically.
Leave `OPENAI_BASE_URL` for chat. Cloudflare embeddings ignore
`EMBEDDINGS_BASE_URL` and `EMBEDDINGS_API_KEY`.
Riwaq takes the first `EMBEDDING_DIM` components of
the model output and normalizes the result. Supported sizes are 32–1024.
For a new database, select Workers AI in the dashboard or set `EMBEDDINGS_PROVIDER=cloudflare` before starting.

For an existing database, keep its current dimension. Equal vector sizes
do not make two embedding models compatible. To switch the entire deployment
once you have permission to send data to Cloudflare, follow these steps.

1. Stop the API and all workers, drain queued work, and back up the database.
2. Run `npm run migrate` and then `npm run embeddings:cloudflare -- --apply`.
   This sends each organization's chunks, memory facts, questions and any unlinked topic labels in separate batches to Cloudflare.
   It recomputes topic centroids, replaces the stored vectors and clears conflicting
   dashboard provider, model and base URL overrides in one transaction.
   Provider failures roll back database changes. Provider usage still applies.
3. After success, set `EMBEDDINGS_PROVIDER=cloudflare` and restart. Run
   **Test connections** in System settings. To revert, restore the backup
   and its matching configuration together.

## Output formats

There is **one canonical result** internally; every wire format is a pure projection of
it (`src/serializers.ts`). The provider is normalized away *before* serialization, so a
Claude-backed and a GPT-backed agent return byte-identical structure.

```
provider (anthropic | openai | future) ─▶ canonical ChatResult ─▶ serializer ─▶ native | openai
```

- **Native** (default) — Riwaq's own shape: `{ conversationId, messageId, answer, citations, model, usage, finishReason, actions, usageEstimated }`.
  This is the stable, first-party contract you build against.
  `messageId` identifies the stored assistant answer for feedback. `usage` includes all
  model rounds; `usageEstimated` marks missing provider usage filled by estimates.
  Native SSE emits `meta` (IDs, citations, model), `token`, then `done` (answer,
  messageId, citations, actions, usage, usageEstimated, finishReason). Final citations
  include knowledge sources discovered by tools during the turn. Interrupted answers are
  retained for audit as incomplete and excluded from feedback and learning.
- **OpenAI** — request it two ways:
  - the dedicated endpoint `POST /v1/chat/completions` (OpenAI in, OpenAI out), or
  - `?format=openai` on the native endpoint (native in, OpenAI out).

Adding a new output format later = one branch in the serializer; the pipeline and the
canonical result don't change, so existing clients never break.

## OpenAI-compatible API (inbound)

> This is the **inbound** side — Riwaq _speaking_ the OpenAI protocol to clients. It's the
> OpenAI projection of the same canonical result, and is independent of which provider an
> agent uses _outbound_; a Claude-backed agent is still reachable here.

Point an OpenAI client at `http://localhost:3000/v1`, use the signed **customer token**
as its API key, and pass the **agent id or name** as `model`. Server operators may
also supply an organization API key together with `X-End-User-Token`.

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3000/v1",
    api_key="<signed customer token>",
)

resp = client.chat.completions.create(
    model="Support Bot",                       # agent id or name
    messages=[{"role": "user", "content": "What is the refund window?"}],
    user="u_123",                              # → endUserId for memory & analytics
)
print(resp.choices[0].message.content)
# resp.riwaq → { conversationId, messageId, citations, actions, usageEstimated } (non-standard extension; safely ignored by strict clients)
```

```bash
# streaming, raw HTTP
curl -sX POST $B/v1/chat/completions -H "authorization: Bearer $CUSTOMER_TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"model\":\"$AGENT\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"stream\":true}"
```

- **Confirmations** — pass the returned `riwaq.conversationId` as `conversationId`
  on the subsequent confirmation request. For the Python SDK use
  `extra_body={"conversationId": resp.riwaq["conversationId"]}`. Send the updated
  message history including the user's explicit confirmation and use a new request key.
- **Timezone** — private interactive chat can set the profile with the `timezone`
  field (IANA name). A scheduled workflow runs in its own timezone and leaves the
  profile unchanged. Clarify ambiguous local times before setting reminders.
- **History is client-owned** — send the full `messages` array each call (OpenAI contract).
- **Client `system` messages are ignored** — the agent's own system prompt and grounding
  rules stay authoritative.
- **`stream: true`** emits standard `chat.completion.chunk` frames ending in `[DONE]`;
  set `stream_options.include_usage` for a usage frame.

Works out of the box with the `openai` SDKs, LangChain, OpenWebUI, LibreChat, and similar.

---

## Self-learning

Riwaq learns within the application. It retrieves saved facts, corrections and
knowledge for future requests to an existing model provider. No model training
or training data export is involved.

- **Memory** — Riwaq compares the original user turns when updating similar facts.
  Explicit edits and deletions take precedence over older jobs. Incomplete or malformed
  extraction responses remain retryable. The `list_memories` tool accepts a literal
  `query` and an `offset` to find older facts in pages of 20.
- **Private corrections** — on the first downvote of an eligible factual reply,
  Riwaq can spend one query embedding and up to one completion checking current
  knowledge. A proposed correction must quote an accessible passage verbatim.
  The feedback response includes the passage and source, or `correction: null` when
  no evidence qualifies. The model can misinterpret a passage. Use the Playground
  or send `{"rating":"down","correction":"My preferred pickup time is noon."}`
  to `POST /messages/:id/feedback` to supply your own correction. Send `null` as the
  correction to clear it. A correction applies to the same question for the same
  agent and customer, including in a new private chat. Deleting the document removes
  a sourced correction. Private corrections stay out of the shared publication queue.
- **Learned skills** — after two consecutive successful uses of the same sequence,
  or one successful use with a helpful vote, Riwaq can reuse 2–4 distinct local
  read tools. For example, asking “List my reminders and tell me the time” can
  trigger fresh `current_time` and `list_reminders` calls before the model answers.
  Other permitted reads are `list_schedules` and unfiltered `list_memories`. Only
  a reminder status filter can be saved. New requests always read current data.
  The trigger matches case-sensitive text after trimming and Unicode normalization.
  A downvote on the latest result stops reuse. The customer can list and delete
  skills using the routes below. Future repetitions can teach the skill again.
  Writes, external APIs, groups and scheduled runs are excluded.
- **Answer quality** — use the agent's Learning page or [evaluation API](docs/evaluations.md)
  to compare repeated runs against the same approved reference answers. Each
  run requires explicit confirmation of provider usage. These are estimates of
  business knowledge accuracy and source support.

- **Feedback** — a completed answer's `messageId` can receive `up` or `down` from
  its authenticated user. Candidate grouping requires both similar questions and
  matching answers. Repeated votes do not inflate distinct-user counts; changing a
  vote retracts that answer's support.
- **Review** — raw candidate text remains operator-only. Edit the exact question and
  answer to remove personal details, verify the claim, and explicitly confirm sharing.
  Approved text will be readable by every user of that agent. No number of votes
  publishes raw conversation text automatically.
- **Publish** — approval returns HTTP 202 with `status:"publishing"`. A durable
  publication worker indexes the saved reviewed text, then marks it `approved`.
  Failed attempts expose `publicationError`, `publicationAttempts`, and
  `publicationRetryAt`. Deleting a published document returns the candidate to
  `pending` for fresh review. Uploads without searchable text return HTTP 422.
- **Report** — `retrievalCoverage` measures similarity coverage, while `feedback`
  reports actual up/down ratings. Neither is an answer-correctness evaluation.
  Legacy `coverage.answerRate` remains a deprecated retrieval-only alias.

```bash
# Review pending material as an operator; do not attach an end-user token.
curl -s "$B/agents/$AGENT/learned-answers?status=pending" -H "authorization: Bearer $KEY"
curl -sX POST $B/agents/$AGENT/learned-answers/<id>/approve \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
    "question":"What is the refund window?",
    "answer":"Refunds are available within 30 days of purchase.",
    "confirmShared":true
  }'
# → 202 { "ok":true, "status":"publishing" }

# Retry a failed/stalled publication after fixing its underlying cause.
curl -sX POST $B/agents/$AGENT/learned-answers/<id>/retry -H "authorization: Bearer $KEY"
curl -s $B/agents/$AGENT/analytics/learning -H "authorization: Bearer $KEY"
# → { retrievalCoverage:{totalQuestions,covered,uncovered,coverageRate},
#     feedback:{up,down}, gaps:[...], learned:{pending,publishing,approved,rejected}, coverage:{...} }
```

`PUT /organizations/learning` is deprecated and accepts only
`{"autoPromoteThreshold":0}`; nonzero values return 400. The upgrade quarantines
legacy published learned documents by marking them unavailable to retrieval and
returns their candidates to pending review. Source records are retained for review.

Completed-turn learning has a separate outbox. Operators can inspect
`GET /agents/:id/learning-jobs` for message IDs, attempts, status, next attempt, and
sanitized errors, then retry an unfinished job with
`POST /agents/:id/learning-jobs/:messageId/retry` (202 `pending`). Active leases and
completed jobs cannot be retried. These endpoints reject end-user-scoped requests.
Metrics expose `riwaq_queue_learning_outbox_pending` and
`riwaq_queue_learning_outbox_failed` for monitoring.

---

## Reminders

Ask an agent to create a reminder with an explicit time and timezone, or use the
operator API. An organization webhook takes priority. Without one, delivery resolves
the canonical user's identity to this agent's connected **private Telegram or
WhatsApp chat**; later/recurring WhatsApp delivery requires an approved utility
template. Group-only sessions are never used. Chat tools reject scheduling if no destination
exists. The operator API can stage reminders before delivery is configured, but they
will enter `error` if no destination exists when due.

```bash
# Optional webhook — signing secret returned ONCE; store it securely.
curl -sX PUT $B/organizations/webhook -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"url":"https://acme.example.com/riwaq-hook"}'

# Use an explicit local time + IANA timezone, or an ISO timestamp with an offset.
curl -sX POST $B/agents/$AGENT/reminders -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{
    "title":"Acme plan renewal",
    "dueAt":"2027-03-03T09:00:00",
    "timezone":"Asia/Kolkata",
    "recurrence":"yearly",
    "message":"Your Acme plan renews today.",
    "endUserId":"u_123",
    "idempotencyKey":"customer-123-renewal-2027"
  }'
```

- **Timing** — `dueAt` anchors the original schedule; `scheduledFor` is the current
  occurrence; `nextFireAt` may instead be a retry time. Recurrence preserves local
  time through DST, clamps short months, and retains the original month-end/leap-day
  anchor. Past occurrences are skipped after successful delivery to avoid a backlog
  flood. Invalid calendar dates and nonexistent DST input times are rejected. The
  operator API accepts a date-only value as 09:00 local; chat tools require a time.
- **Recovery** — leased claims recover after process crashes. Failures retry with
  backoff and eventually enter `error`. `POST /agents/:id/reminders/:rid/retry` retries
  error or abandoned firing reminders. Cancellation also covers firing reminders,
  but cannot recall a message already being sent.
- **Delivery** — webhooks use an SSRF-guarded POST signed with
  `X-Riwaq-Signature: sha256=<hmac>` over `timestamp.body`. Delivery history records
  transport and occurrence IDs. Delivery is **at-least-once**: a crash after remote
  acceptance can cause repetition. Webhook receivers must deduplicate `occurrenceId`.
  Telegram provides no equivalent receiver idempotency guarantee.
- **Extraction** — passive `REMINDER_AUTO_EXTRACT` defaults to **0**. Opting in adds
  a background model call, preserves explicit times, and applies horizon/user caps
  and occurrence deduplication. Missing times are omitted. Turns invoking reminder
  tools suppress passive extraction to avoid a second reminder.

Webhook payload:

```json
{ "type":"reminder", "reminderId":"…", "occurrenceId":"reminder-id:scheduled-instant",
  "agentId":"…", "endUserId":"u_123", "title":"Acme plan renewal", "message":"…",
  "dueAt":"…", "scheduledFor":"…", "timezone":"Asia/Kolkata", "firedAt":"…",
  "recurrence":"yearly", "source":"api", "occurrence":1 }
```

---

## Endpoints

| Method | Path                                      | Notes                                                                             |
| ------ | ----------------------------------------- | --------------------------------------------------------------------------------- |
| POST   | `/organizations`                          | admin token when configured (required in production), returns `apiKey` once                                                 |
| GET    | `/organizations/me`                       | current org + LLM config (key masked)                                             |
| GET    | `/organizations/usage`                    | persistent token/spend usage + live storage counts and ceilings                   |
| PUT    | `/organizations/llm`                      | set org LLM config `{ provider?, baseUrl?, apiKey?, model? }` (null clears)       |
| PUT    | `/organizations/learning`                 | deprecated; accepts only `{ autoPromoteThreshold: 0 }`               |
| PUT    | `/organizations/webhook`                  | set reminder webhook `{ url, secret? }`; returns signing secret once (null clears) |
| POST   | `/agents`                                 | `{ name, systemPrompt?, provider?, model? }`; auto-creates the agent's private KB |
| PATCH  | `/agents/:id`                             | update persistent agent instructions with `{ systemPrompt }`; empty clears custom instructions |
| GET    | `/agents/:id/memories`                    | list organization customer facts and this agent’s notes, or only notes with `?scope=agent` |
| POST   | `/agents/:id/memories`                    | add `{ fact, endUserId? }`; omit/null identity for agent-wide memory |
| PATCH  | `/agents/:id/memories/:memoryId`          | edit a memory and regenerate its embedding |
| DELETE | `/agents/:id/memories/:memoryId`          | delete one memory |
| GET    | `/users`                                  | search organization customers by ID or display name with `?search=` |
| POST   | `/users/connect`                          | idempotently create/link `{ userId, provider?, namespace?, externalUserId?, mergeExisting? }` |
| GET    | `/users/:userId`                          | user profile and connected platform identities |
| PATCH  | `/users/:userId`                          | update `{ displayName }` |
| GET, POST, DELETE | `/users/:userId/memories`       | list, add `{ fact }` or forget all personal facts across agents in the organization |
| PATCH, DELETE | `/users/:userId/memories/:memoryId` | correct or delete one personal fact |
| GET, POST | `/users/:userId/knowledge-bases`         | list or create a customer collection with `{ name }` |
| GET, DELETE | `/knowledge-bases/:kbId`               | look up metadata as an operator, or remove a customer collection |
| DELETE | `/users/:userId/identities/:identityId`   | disconnect one platform mapping without deleting user state |
| GET    | `/agents`                                 | list agents with `?search=`, `limit` and `offset`                                       |
| GET    | `/agents/:id/capabilities` | enabled built-in tools, or all with `?includeDisabled=true` |
| PATCH  | `/agents/:id/capabilities` | change one built-in tool with `name` and `enabled` |
| GET    | `/agents/:id`                             | agent + accessible private/shared KBs                                             |
| POST   | `/knowledge-bases`                        | create a shared KB                                                                |
| GET    | `/knowledge-bases`                        | list the org's KBs                                                                |
| POST   | `/agents/:id/knowledge-bases`             | legacy association metadata; shared KBs already reach all org agents                                                      |
| GET    | `/agents/:id/knowledge-bases`             | KBs the agent can read                                                            |
| DELETE | `/agents/:id/knowledge-bases/:kbId`       | remove legacy association; does not revoke shared KB access                                                     |
| POST   | `/knowledge-bases/:kbId/documents`        | upload file or text → async ingest                                                |
| POST   | `/agents/:id/documents`                   | convenience: upload into the agent's private KB                                   |
| GET    | `/knowledge-bases/:kbId/documents`        | list documents (with status)                                                      |
| DELETE | `/knowledge-bases/:kbId/documents/:docId` | delete (cascades to chunks)                                                       |
| POST   | `/agents/:id/chat`                        | `{ endUserId, message, conversationId?, timezone? }`; `?stream=1` SSE; `?format=openai`      |
| POST   | `/messages/:id/feedback`                  | Rating `up` or `down`. Down accepts optional private `correction` text or null |
| GET    | `/agents/:id/learned-skills` | Customer's read-only routines. Operators supply `?endUserId=…` |
| DELETE | `/agents/:id/learned-skills/:skillId` | Forget a routine for the same customer scope |
| GET, POST | `/agents/:id/evaluations/sets` | List or save approved knowledge checks (operator) |
| GET, POST | `/agents/:id/evaluations/sets/:setId/runs` | View history or authorize one evaluation (operator) |
| GET    | `/agents/:id/analytics/top-questions`     | most-asked topics                                                                 |
| GET    | `/agents/:id/analytics/learning`          | retrieval coverage, feedback, gaps, publication states                          |
| GET    | `/agents/:id/learning-jobs` | operator-only background learning status, paginated |
| POST   | `/agents/:id/learning-jobs/:messageId/retry` | retry unfinished unleased learning job → 202 pending |
| GET    | `/agents/:id/learned-answers`             | learned-answer candidates (`?status=pending\|publishing\|approved\|rejected`)                 |
| POST   | `/agents/:id/learned-answers/:laId/approve` | review `{ question, answer, confirmShared:true }` → 202 publishing                                         |
| POST   | `/agents/:id/learned-answers/:laId/retry` | retry saved reviewed publication |
| POST   | `/agents/:id/learned-answers/:laId/reject` | operator rejection                                                              |
| POST   | `/agents/:id/reminders`                   | schedule a reminder `{ title, dueAt, timezone?, message?, prompt?, recurrence?, endUserId?, idempotencyKey? }` |
| GET    | `/agents/:id/reminders`                   | list reminders (`?status=`)                                                        |
| GET    | `/agents/:id/reminders/:rid`              | get one reminder                                                                  |
| DELETE | `/agents/:id/reminders/:rid`              | cancel a reminder                                                                 |
| POST   | `/agents/:id/reminders/:rid/retry` | retry failed or abandoned delivery |
| GET    | `/agents/:id/reminders/:rid/deliveries`   | webhook/private Telegram/WhatsApp delivery audit trail                                             |
| POST   | `/v1/chat/completions`                    | OpenAI-compatible; `model` = agent id/name; `stream` supported                    |
| GET    | `/v1/models`                              | the org's agents, as OpenAI models                                                |
| GET    | `/health`                                 | DB ping                                                                           |
| GET    | `/ready`                                  | DB + configured Redis/Dragonfly readiness                                         |
| GET    | `/openapi.json`                           | versioned OpenAPI 3.1 contract                                                    |
| GET    | `/metrics`                                | admin-token-protected Prometheus metrics                                          |

---

## Architecture

```
organization (tenant boundary, scoped by API key)
 ├── shared KBs ─────────────── available to every agent in this business
 ├── customers
 │    └── customer 42 ───────── linked channels, facts and files across private chats
 ├── Sales ──────────────────── private Sales KB, instructions, conversations
 └── Support ────────────────── private Support KB, instructions, conversations
```

- **Retrieval** searches the organization's shared KBs, the active agent's private
  KB and, in private chats, that customer's collections. Upload only business
  content to an agent's private KB. Any customer of that agent can ask about it.
- **Memory** follows the organization customer. Agents recall relevant or recent
  personal facts. Agent-wide notes stay with the owning agent.
- **Topics** form automatically — each question is embedded and assigned to the nearest
  topic centroid (whose centroid then shifts toward it via a running mean), or seeds a new
  cluster. Counts + recency give "most asked" with no manual tagging.
- **Reviewed learning** turns sanitized operator-approved answers into KB knowledge;
  **reminders** deliver by webhook, private Telegram or configured private WhatsApp
  templates (see the sections above).
- The **background learning loop** (memory, topics, gap signal, optional reminder
  extraction) uses a PostgreSQL outbox written atomically with completed answers.
  Memory revisions fence older jobs after a correction or forget request.
- **Tool memory operations** commit their result and revision with the mutation,
  preventing a crash before outer journal persistence from repeating the change.
- **Retrieval** orders by cosine distance so the HNSW index is used, raises `ef_search`
  for the per-tenant filter, drops sub-threshold chunks, and packs under a char budget.

### Project layout

```
src/
├── index.ts            # Hono bootstrap: migrations, route mounting, workers + reminder scheduler
├── env.ts              # zod-validated environment
├── db/                 # schema, SQL migrations (vector ext), client, ownership guards
├── lib/                # embeddings, llm, chunk, parse, url-guard, guarded-fetch, webhook, crypto, queue, uuid, pagination
├── middleware/         # auth (API key → orgId), operations (request ids, metrics)
├── services/           # chat pipeline, ingest, retrieve, memory, topics, learn, learning, reminders, usage
├── routes/             # organizations, agents, knowledge-bases, documents, chat, openai, feedback, analytics, learning, reminders
└── prompts/            # system prompt + grounding rule, memory extraction, topic labels
```

---

## Stack

TypeScript · [Hono](https://hono.dev) · Postgres + [pgvector](https://github.com/pgvector/pgvector) ·
[Drizzle ORM](https://orm.drizzle.team) · LLM via Anthropic Claude **or** any
OpenAI-compatible endpoint (per agent) · embeddings via Voyage, an OpenAI-compatible
endpoint, **or** a local offline model (transformers.js) — no key required.

## Configuration

| Variable               | Required               | Description                                                             |
| ---------------------- | ---------------------- | ----------------------------------------------------------------------- |
| `DATABASE_URL`         | yes                    | Postgres connection string (pgvector-enabled)                           |
| `ANTHROPIC_API_KEY`    | for `anthropic` agents | Anthropic Claude key                                                    |
| `OPENAI_API_KEY`       | for `openai` agents    | Key for the OpenAI-compatible endpoint                                  |
| `OPENAI_BASE_URL`      | no                     | OpenAI-compatible base URL (default `https://api.openai.com/v1`)        |
| `LLM_DEFAULT_PROVIDER` | no                     | `anthropic` (default) or `openai` — used when an agent omits `provider` |
| `EMBEDDINGS_PROVIDER`  | no                     | `voyage` \| `openai` \| `cloudflare` \| `local`. Unset → voyage if key set, else local  |
| `EMBEDDINGS_API_KEY`   | for voyage/openai      | embeddings key (not needed for `local`)                                 |
| `EMBEDDINGS_BASE_URL`  | no                     | `/v1` server for the `openai` embeddings provider                       |
| `EMBEDDING_DIM`        | no                     | vector dimension, locked at first migration (default 384)               |
| `SECRET_ENCRYPTION_KEY` | production            | canonical base64 32-byte AES-256-GCM key                                |
| `END_USER_SIGNING_SECRET` | production          | base64 32+ byte HMAC key for trusted end-user tokens                     |
| `LLM_ALLOWED_HOSTS`    | production             | comma-separated outbound provider hostname allowlist                    |
| `REDIS_URL`            | production             | Redis/Dragonfly URL for durable jobs, shared limits, and caches          |
| `ADMIN_TOKEN`          | production             | gates organization provisioning, management, and the metrics endpoint   |
| `RATE_LIMIT_PER_ORG`   | no                     | requests per organization per window (default 120)                      |
| `MAX_CONCURRENT_REQUESTS_PER_ORG` | no          | per-node concurrent request cap per organization (default 20)           |
| `SHUTDOWN_TIMEOUT_MS`  | no                     | maximum graceful HTTP drain time (default 15000)                        |
| `ORG_MAX_TOTAL_TOKENS` | no                     | persistent per-org token ceiling (default 10,000,000)                   |
| `ORG_MAX_ESTIMATED_COST_MICROS` | no            | persistent estimated-spend ceiling                                     |
| `ORG_MAX_DOCUMENTS`    | no                     | live per-org document ceiling                                           |
| `ORG_MAX_STORED_CHARS` | no                     | live chunk-content storage ceiling                                      |
| `RETRIEVAL_MIN_SIMILARITY` | no                 | drop chunks below this cosine similarity (default 0.2)                  |
| `CHUNK_MAX_CHARS` / `CHUNK_OVERLAP_CHARS` | no      | chunk sizing; defaults fit the local embedder (1000 / 150)             |
| `AGENT_TOOLS_ENABLED` | no | enable scoped built-in chat tools (default 1) |
| `AGENT_MAX_TOOL_ROUNDS` | no | model tool rounds per turn, range 1–8 (default 4); at most 12 calls |
| `REMINDER_CLAIM_LEASE_MS` | no | renewable reminder claim duration (default 300000) |
| `REMINDER_SCHEDULER_ENABLED` | no               | run the reminder poller on this node (default on)                       |
| `REMINDER_AUTO_EXTRACT` | no                    | opt-in passive reminder extraction (default off)          |
| `DB_STATEMENT_TIMEOUT_MS` | no                  | server-side query timeout; 0 disables (default 30000)                   |
| `PORT`                 | no                     | HTTP port (default 3000)                                                |

See [.env.example](.env.example) for the full set (retrieval, self-learning, and
reminder tuning knobs included).

## Development

The backend automatically loads the project-root `.env` before validating configuration
(Node.js 20.12+). Copy `.env.example` to `.env` on first setup and configure
`DATABASE_URL`. Existing shell/container variables take precedence; tests skip the
local file to keep credentials and integrations isolated.

When running the API directly with `npm run dev` or `bun run dev`, use
`localhost` in `DATABASE_URL`: port `5433` for the Compose database, or your native
PostgreSQL port (usually `5432`) and credentials. The hostname `db` only resolves
inside Docker; Compose supplies that address to the containerized API automatically.
To run only the Compose database, use `docker compose up -d db` first.

```bash
npm install
npm run dev        # tsx watch, hot reload
npm run typecheck  # tsc --noEmit
npm run migrate    # apply migrations standalone
```

With a disposable `TEST_DATABASE_URL`, run `npm run check` for the complete suite,
or `npm test -- scenarios.test.ts` for the
[44 real-world action journeys](docs/real-world-test-cases.md).

## Status & roadmap

Working: tenancy + org auth, agents with auto private KB, shared KBs, ingestion
(pdf/txt/md), HNSW-indexed retrieval, per-agent LLM provider (Anthropic or any
OpenAI-compatible endpoint), native + inbound-OpenAI-compatible chat (with streaming),
per-user memory, topic analytics, authenticated feedback, **reviewed learning**, scoped
chat tools, **customer-private documents**, **intent routing**, configurable
**business API tools**, **cron workflows**, and **recoverable reminders**
(webhooks/private Telegram/WhatsApp, timezone-aware recurrence, optional passive
extraction). WhatsApp groups use Meta's eligible API-managed group capability;
personal data and tools remain restricted to private conversations.

Production controls now include signed end-user identity, encrypted tenant credentials,
explicit provider allowlists, admin-gated provisioning, per-org rate/concurrency limits,
request-time destination revalidation, persistent token/spend/storage governance,
PostgreSQL outboxes with encrypted ingestion payloads, readiness, request IDs,
safe structured logs, Prometheus metrics and alert rules, a Grafana dashboard,
OpenAPI 3.1, bounded shutdown, socket-level connection pinning, and non-root images.

Further work includes read-only shared-KB roles, retrieval re-ranking, conversation
summarization and distributed tracing. Deployment operators must apply infrastructure
egress policy, configure channels and providers, and validate business-quality and
load targets. See the [release validation record](docs/production-readiness.md) for
completed tests and the current deployment checks.

Local automated tests verify contracts and failure recovery with mocked provider/delivery
responses. Use the [Telegram and WhatsApp checklist](docs/channel-acceptance.md) for
private staging accounts. Live model tool quality, real channel delivery, sustained production load
and deployment recovery SLOs require dated acceptance results for the target
environment. Reviewed learning retains explicit operator control over shared
knowledge publication.
