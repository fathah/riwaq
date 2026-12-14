# Evaluating knowledge answers

Use a fixed set of approved questions to check whether an agent's business answers improve after you change its knowledge or instructions. Save a baseline, make one change and rerun the same set. Compare complete runs and inspect cases where the outcome changed.

The score measures agreement with your references and support in the retrieved documents. Feedback counts user ratings. Retrieval coverage measures search similarity. These three measures answer different questions.

## Create an approved set

Use the organization operator API key. Include 1–10 questions with answers a human has checked. Use business facts that should appear in the agent's documents. Keep personal data and credentials out of examples. The service stores references, generated answers and grading outcomes for operators to review.

```sh
SETS="$B/agents/$AGENT/evaluations/sets"

SET_ID=$(curl -fsS -X POST "$SETS" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{
    "name": "Returns policy",
    "cases": [
      {
        "question": "How long do I have to return an unused item?",
        "expectedAnswer": "Unused items can be returned within 30 days of purchase."
      }
    ],
    "confirmApproved": true
  }' | jq -r .id)
```

Names allow 120 characters, questions 1,000 and reference answers 2,000. Each saved set has a stable ID and fixed contents. Create a separate set when references change. Saving or listing a set makes no model calls.

## Run only when ready to spend

The following request authorizes a single evaluation. Each case uses one query embedding and up to two model completions. Organization token and cost limits apply to completions. The agent's configured provider receives the question and relevant knowledge. The grading call also receives the generated answer and your reference.

```sh
curl -fsS -X POST "$SETS/$SET_ID/runs" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"confirmUsage": true}'
```

The request returns the saved result with HTTP 201. Allow time for sequential generation and grading. The service sets a 75-second deadline for model calls. If a client times out, inspect the history before rerunning. Each new POST authorizes another potentially billable run. No background job runs on a schedule.

## Interpret results

For each question the service searches the agent's default collection and organization-wide shared knowledge. With no relevant text the case fails and generation is skipped. Otherwise it uses the agent's instructions, the standard system prompt and the retrieved passages to generate an answer without showing the reference to the answering model.

The same configured model grades the answer in a separate call. A pass requires agreement with the approved answer, a judgment that the sources support the factual claims and a quoted passage the server can match in the retrieved text. This is an automated estimate. Matching a passage alone cannot prove that it supports a claim. Check unexpected results manually, especially when changing models, since that also changes the grader.

The evaluation bypasses intent routing, customer documents, personal memory, conversation history and tools. It creates no customer conversations, feedback, learning jobs or actions. It measures a single knowledge question at a time. It cannot measure reminder delivery, task success or multi-turn behavior.

| Status | Interpretation |
| --- | --- |
| `completed` | Every case has an outcome. `score` is `passed / total`, from 0 to 1. |
| `partial` | At least one case has an operational error. `score` is null. |
| `failed` | Every case had an operational error. `score` is null. |

Review `results` for the generated answer, expected answer, retrieved document IDs and outcome. Check `usage` for completion tokens and `usageEstimated` for estimation. Token accounting includes responses even if grading was incomplete. An exhausted quota before a run returns HTTP 429. A limit reached during a run stops further calls and leaves an incomplete result.

## Read earlier scores

```sh
curl -fsS "$SETS" -H "Authorization: Bearer $KEY"
curl -fsS "$SETS/$SET_ID/runs?limit=10" -H "Authorization: Bearer $KEY" \
  | jq '.[] | {createdAt, model, status, passed, total, score}'
```

Both lists are newest first and support `limit` and `offset`. Keep the same set and model for a straightforward comparison. The service saves outcomes and model names. It does not freeze a snapshot of the knowledge base.
