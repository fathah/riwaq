# Riwaq local release validation

14 December 2026 • Asia/Kolkata

## What was tested

The remote `release` head and the local `release` ref both pointed to `81964fd` (API 1.6.0). The working copy is based on `80ad790` with uncommitted changes (API 1.8.0). Results for the working copy do not apply to the published branch.

| Check | Original release | Working copy |
| --- | --- | --- |
| Node.js | 20.20.2 | 22.19.0 |
| Automated tests | 175 passed in 21 files | 452 passed in 51 files |
| API and dashboard typechecks | Passed | Passed |
| Next.js production build | Passed | Passed |
| Production Compose configuration | Passed | Passed |
| API production dependency audit | 9 findings, including 5 high and 1 critical | 0 findings |
| Dashboard production dependency audit | 6 findings, including 4 high and 1 critical | 0 findings |

The original audits failed the release threshold. The table reports `npm audit --omit=dev --audit-level=high` by project, with no assumption that the two lists are disjoint. Early runs during image builds had installation and timeout failures. Both test suites were run locally with their original timeouts using isolated PostgreSQL 16 databases with pgvector.

## Conversations and storage

I used fictional stores, two customers per store, fresh conversations, a local OpenAI-compatible Qwen3 4B Instruct 2507 model, MiniLM embeddings, and Redis for background jobs. No customer transcripts, external model service, or live messaging accounts were used. The tests exercised HTTP requests to running APIs and production dashboard servers. They did not automate a visual browser.

| Working copy check | Observed result |
| --- | --- |
| First contact | Sales answered 23 days from delivery and stored the blue Nimbus Z4 order after one learning attempt. |
| Private customer context | Sales and Support recalled the order from fresh conversations. Returns combined that order, the shared 23-day policy and its own Violet Counter procedure through the OpenAI-compatible endpoint. |
| Separate conversations | Reusing a Sales conversation through Support returned HTTP 404. A different shopper on the same agent received HTTP 403. |
| Private agent knowledge | Sales gave the code JADE55. Support could not retrieve it. Support found Kestrel Desk in its repair guide. |
| Customer documents | Returns read locker 4072 at Birch Station from the receipt. Another shopper and a different business could not list its documents. |
| Business boundaries | The same customer identifier at Copper Hill Audio had no phone order and received its own 9-day policy. The model gave a contradictory opening disclaimer before stating the correct policy. |
| Memory changes | Support accepted a preference for delivery after 6 pm. When the model skipped the write, the background job saved it. Sales recalled it. Returns changed the same record to before 10 am, which Support recalled. Sales asked for clarification before deleting the preference. Quoting the fact completed the deletion. The stored profile retained only the phone order, and the workers finished with zero pending jobs and zero failures. |
| Streaming and persistence | Support streamed the blue Nimbus Z4 answer with usage and a completion marker. The order and six indexed documents survived an API restart. |
| Dashboard | Login, organization selection, overview, agents, knowledge, customers, customer detail and Playground worked. Switching businesses showed a different person with the same ID. A stale Playground request returned HTTP 409. The active Playground answered 23 days. |
| Reminder | A reminder in Asia/Kolkata returned the same ID on retry. Another organization could not access it. Cancellation was verified by reading back the status. Telegram and WhatsApp delivery was simulated in the automated suite. |

### Original branch

The initial Sales turn returned the correct 23-day policy but treated “ordered yesterday” as “delivered yesterday”. The learning job completed with no purchase fact saved. Neither Sales nor Support could identify the phone in new conversations. I then added the order through the Sales memory API. Sales recalled the blue Nimbus Z4, while Support and Returns could not identify it. Returns still retrieved both the 23-day policy and the Violet Counter procedure. The old branch stored customer facts separately for each agent.

The rate limit returned HTTP 429 after the setup requests, and the repair question timed out once. On retry, Support found Kestrel Desk and the dashboard Playground returned the 23-day policy. The learning queue finished with no pending or failed jobs.

## What changed during validation

- In the initial API image, the first mixed order and return-policy question failed to retrieve policy text. Returns guessed 14 days. The router now allows knowledge retrieval alongside a memory or action request and retains the full question for ambiguous cases.
- The local model sometimes acknowledged a memory request without a write. An explicit new fact can go through background extraction when the model skips the tool. The API withholds unverified success messages for recognized memory commands, including streaming replies.
- The memory search now handles English word forms such as “prefers deliveries” and “delivery preference” within the current organization and customer. Explicit corrections need an existing memory ID.

## Limits and images

Across 30 timed, non-streaming working-copy requests, median response time was 17.3 seconds. Times ranged from 12.2 to 43.7 seconds. These measurements include retries across code revisions on one laptop with one small model.

The model gave an inconsistent answer after deletion. It first said it lacked purchase information, then correctly named the blue Nimbus Z4. It also described an order as active without checking a live order system. Some responses included additional authorized documents of low relevance.

Before Docker was stopped, the arm64 builds of `riwaq:local-rc` and `riwaq-web:local-rc` completed. The API image predates the final local fixes. The original `riwaq-web:release-81964fd` build completed. Docker stopped while the original API image was unpacking. Multi-platform builds did not complete. No images, commits or release tags were pushed. A fresh build from the final source is needed before deployment.

Docker was offline during cleanup. Its temporary Compose project `rq-dhlt6-candidate`, test containers prefixed `rq-dhlt6-ci`, and associated Docker volumes or cache may remain. Check those names before starting Docker again. No existing application database or customer data was used.
