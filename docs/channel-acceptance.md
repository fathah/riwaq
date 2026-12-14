# Private channel and reminder checks

The automated tests simulate provider traffic. Use this checklist when an operator is ready to send real messages to a private test account. Record each channel separately. A successful API response records provider acceptance. Check the recipient's device to confirm arrival.

## Prepare a test environment

- [ ] Use a dedicated staging organization, an operator API key and an agent for each channel. Use only a tester's private account and harmless text. Keep tokens and personal identifiers out of tickets, screenshots and logs.
- [ ] Confirm `GET /ready` returns `ready: true`. Enable the reminder scheduler on at least one worker. For chat tests, enable agent tools and configure a model. For Telegram, enable polling.
- [ ] Use an organization with no reminder webhook. A configured webhook takes priority over both channels, and Telegram takes priority over WhatsApp when both resolve for one user. Leave production routing unchanged.
- [ ] Use the staging base URL and `Authorization: Bearer <organization-api-key>` for operator requests. Send JSON request bodies with `Content-Type: application/json`. Replace angle brackets with test values. Use a new run identifier for each test.

## Connect and identify the recipient

| Channel | Connect the test agent | Confirm intake |
| --- | --- | --- |
| Telegram | Use **Connect Telegram** or `POST /agents/<agent>/channels/telegram` with `{"token":"<test-bot-token>"}`. Use a dedicated bot because connection clears its existing webhook. | Send `/start` to the bot privately. Check for the greeting and a processed event. |
| WhatsApp | Follow the [WhatsApp setup](integrations-and-workflows.md#whatsapp) with a test number and groups disabled. Use the returned `webhookPath` for the signed callback. | Send a private text from the test account. Check the reply and a processed event. |

- [ ] Check `GET /agents/<agent>/channels` for the intended provider, active status and recent `lastReceivedAt`. Check the matching `channelId` in `GET /agents/<agent>/channel-events`.
- [ ] Find the canonical ID with `GET /users`. Verify the provider and identity using `GET /users/<url-encoded-user-id>`. For WhatsApp, match the namespace to the connected business account. Use this canonical ID in the checks below.

## Run for each channel

1. In the private chat, ask “Remind me in five minutes to check test receipt R17. Use Asia/Kolkata.” Replace R17 with the run identifier. Find the item in `GET /agents/<agent>/reminders?status=scheduled`. Check the recipient, due time, timezone and reminder ID.
2. Send `/new`. Check for a fresh-conversation acknowledgement. Leave the chat idle until the reminder arrives. Allow two configured reminder polling intervals after the due time before investigating a delay.
3. Confirm the correct private account received one matching message. Verify `GET /agents/<agent>/reminders/<reminder>` shows `completed` and `fireCount: 1`. Inspect `GET /agents/<agent>/reminders/<reminder>/deliveries` for a successful attempt, the expected `telegram` or `whatsapp` transport, and a stable `occurrenceId` across any retries. Record any duplicate or missing message.
4. To check cancellation independently of model behavior, send the following body to `POST /agents/<agent>/reminders` twice, using identical values and a future UTC instant at least five minutes away.

   ```json
   {
     "title": "Cancel test R17",
     "endUserId": "<canonical-id>",
     "dueAt": "<YYYY-MM-DDTHH:mm:ssZ>",
     "timezone": "UTC",
     "idempotencyKey": "cancel-<run-id>"
   }
   ```

   Confirm both responses contain the same ID. Use `DELETE /agents/<agent>/reminders/<reminder>` before the due time. Check for `cancelled`, zero deliveries and no device message after the due time plus two polling intervals.

## WhatsApp delayed delivery

- [ ] With an approved utility template configured, request a one-off reminder at least 25 hours ahead. Leave the private chat idle for the entire interval so another inbound message cannot reopen the service window. Confirm the template, language, body and private recipient on the device. Verify the delivery audit as above.
- [ ] On a test agent without a template or another delivery route, request the same delay in chat. Confirm the agent reports the missing route and no reminder is scheduled. The operator API allows staging reminders before delivery is available, so use chat for this check.

## Check a customer handoff

Use only approved staging identities after completing the individual reminder
checks. Link the tester's Telegram ID and WhatsApp number to one staging
customer as described in the [linking guide](organization-customers.md).

1. In a private Telegram chat with Sales, ask it to remember a fictional phone
   order with a unique reference. Confirm that reference appears under **Users**.
2. Ask Returns in a private WhatsApp chat about the previous order without
   naming it. Confirm the reference and ensure the Sales-only procedure is absent.
3. Repeat with a second test customer and a separate staging organization using
   the same canonical ID. Neither should receive the previous reference.
4. Delete the test fact and open new private conversations. Check that the
   saved record is gone. Remove the staging links and documents after testing.

## Record and clean up

Record the build, channel, UTC due and arrival times, transport, reminder and occurrence IDs, attempt count, device observation and pass or failure. Mark any unrun check as pending. If delivery fails, inspect the event and reminder audits separately. After correcting a known failure, use `POST /agents/<agent>/reminders/<reminder>/retry` only for a failed or abandoned reminder. A provider may already have received a message when the local response was lost. Verify the test device first.

Cancel remaining test reminders. Disconnect only newly created test channels with `DELETE /agents/<agent>/channels/<channel>` after recording the evidence. Remove the test callback and revoke temporary test credentials when finished.
