# Organizations, agents and customers

One Riwaq API can serve many businesses. Create one organization per business.
Use the same stable customer ID for one person across every agent in a business.
Two businesses may both have a customer `cust-7`. Their records are independent.

## What an agent can use

| Information | Used by |
| --- | --- |
| Company policies, store locations and delivery terms | Every agent in that organization |
| Sales playbook, Sales instructions and Sales-wide notes | Sales only. Any Sales customer may receive answers based on them. |
| Customer profile, saved preferences, order details and customer documents | Any agent having a private conversation with that customer in that organization |
| Conversation transcript, pending action, reminder, workflow or learned routine | Its original agent and customer in the applicable conversation or feature scope |

A Sales chat can use a phone order saved by Support. Sales does not receive
Support's transcript or private procedure. A group conversation excludes personal
facts, files and tools even when a registered customer sends the message.
Organization operators can manage customer records across their business.

## Set up the console

1. Protect the API with `ADMIN_TOKEN`. Give the host dashboard a separate strong
   `RIWAQ_DASHBOARD_TOKEN`. Compose forwards the API admin credential by default.
2. Open **Organizations**, create the business, securely save the one-time API key
   and select the business. Create Sales and Support under **Agents**.
3. Create shared policies under **Knowledge**. Put each team's procedures in its
   agent's private collection. Use **Users** for receipts and other personal files.
4. To give a business its own login, run a separate web service pointing at the
   same API. Use a distinct hostname and dashboard token, that business's
   `RIWAQ_API_KEY` and an explicitly empty `RIWAQ_ADMIN_TOKEN=`. Keep the host
   console private. Anyone with its login can select any organization.

Use `search`, `limit` and `offset` with `GET /agents`, `/users` and
`/knowledge-bases`. Each API page returns at most 200 items. There is no fixed
agent count limit. Size the database, provider capacity and per-organization
quotas for your workload.

## Link a customer across channels

Authenticate the customer through your own business system first. From the
trusted business backend send each of the following JSON bodies separately to
`POST /users/connect` with `Authorization: Bearer <organization-api-key>`.
The examples use fictional identifiers.

```json
{"userId":"cust-7","displayName":"Amina","provider":"telegram","externalUserId":"123456789"}
```

```json
{"userId":"cust-7","provider":"whatsapp","namespace":"600000000000001","externalUserId":"+12025550123"}
```

Telegram uses the numeric sender ID and the default namespace. WhatsApp uses
the WhatsApp Business Account ID as the namespace and the customer's number
with country code or business-scoped user ID. Verify ownership of each account.
Matching names alone do not establish identity. Channel setup is separate from
linking a customer. See [WhatsApp setup](integrations-and-workflows.md#whatsapp).

If an identity already belongs to another record, the API returns 409. Review
both records before sending `mergeExisting: true`. This moves durable data and
other links from the previous profile. A new link after a disconnect cannot
receive an old queued reply. Never recycle a customer ID for a different person.

## Record an order and use it in a private chat

A trusted backend can create the profile using just `{"userId":"cust-7"}`.
Then use the following calls, even before any agents exist.

| Request | Purpose |
| --- | --- |
| `POST /users/cust-7/memories` with `{"fact":"Customer ordered a mobile phone, order A123."}` | Save a fact for private chats across agents. |
| `GET /users/cust-7/memories` | List facts. The originating agent may be absent. |
| `PATCH /users/cust-7/memories/{memoryId}` with `{"fact":"Order A123 was returned."}` | Correct the fact for all agents. |
| `DELETE /users/cust-7/memories/{memoryId}` | Forget one fact. Omitting the final ID clears the customer's saved facts across the business. |
| `POST /users/cust-7/knowledge-bases` with `{"name":"Receipts"}` | Create a customer collection. Upload the receipt to `POST /knowledge-bases/{kbId}/documents`. |
| `POST /users/cust-7/token` with `{}` | Issue a short-lived customer token. Give only that token to the authenticated customer. |

Send the customer token as the bearer credential to `POST /agents/{id}/chat`
or `POST /v1/chat/completions`. Use a new conversation when changing agents.
For example, ask Support about the phone, then ask Returns for the return
policy. The token determines the customer and organization. The selected agent
determines the additional procedures and allowed actions.

Riwaq retrieves a bounded set of relevant or recent facts. The configured model
can extract new details from eligible private messages in the background.
For immediate handoffs, write the fact directly from your backend. Use the
business order API to verify ownership and current status before acting. Facts
may be customer claims and can be edited or forgotten. Removing a fact leaves
original conversations and uploaded files intact.

Riwaq sends a turn's selected context to the configured inference provider.
Use providers, embeddings, tools and delivery endpoints approved for that
business. A custom organization model endpoint that differs from the host's
endpoint needs its own credential. No model training is involved.

## Upgrade an existing installation

Back up PostgreSQL and confirm each customer ID represents one person within
its organization. If different agents reused a generic ID for unrelated people,
separate those records **before** upgrading. Review customer collections for
material that should remain an agent procedure. Stop old API and worker
processes before applying the startup migrations.

- `0042` makes existing personal facts and customer collections available across
  the organization's agents for the same customer. It preserves agent ownership
  of general notes and procedures. It carries current pending extractions forward
  and keeps superseded jobs stale. Review `MEMORY_MAX_PER_USER` before rollout.
  The retention limit now applies to the combined record on future writes.
- `0043` ties queued channel events to their original sender link. For older
  events, Riwaq skips delivery when it cannot verify the link existed at intake.
  Check pending events during cutover.

Before enabling traffic, verify two organizations with the same test customer
ID, two agents with different private procedures and a second customer. Check
that only the intended customer sees the order. Follow the [channel acceptance
guide](channel-acceptance.md) when test accounts are available.
