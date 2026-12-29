# Levyrail nodes for n8n

> Status: not published yet. The built package was installed into a local n8n 2.50.19 (Node 24): both
> nodes and the credential load, and a workflow with the Levyrail node (propose, get, getBudget) ran
> against the contract mock of this repository
> ([`tests/contract/mock`](https://github.com/mduchp2103-web/levyrail/tree/main/tests/contract/mock)). It was not run against a
> live Levyrail account, the Connector node was not run, and the two importable workflows below were not
> imported. n8n's verification scanner (`@n8n/scan-community-package`) does not pass yet: the package's
> bundled SDK uses timers the scanner restricts.

Two nodes for the public v1 API of Levyrail ([`docs/api-spec-v1.md`](https://github.com/mduchp2103-web/levyrail/blob/main/docs/api-spec-v1.md),
[`apps/api/openapi.json`](https://github.com/mduchp2103-web/levyrail/blob/main/apps/api/openapi.json);
where this page differs, they win). They call the API through the TypeScript SDK
([`packages/sdk-ts`](https://github.com/mduchp2103-web/levyrail/tree/main/packages/sdk-ts)), so the
SDK's retry rule applies unchanged. Levyrail is the control layer between an agent's action and its
effect: you propose the action, a person (or your policy) approves it, your workflow does the work, and
Levyrail checks the result where it can read it and keeps one receipt.

**You can use its check alone:** your workflow writes with its own key, then the **Verify** operation asks
Levyrail to read the source and gives a verdict, signed once Levyrail signs it. [Start with that](#start-here-check-one-write).

## Install

Once the package is published, in a self-hosted n8n: **Settings → Community nodes → Install**, and enter
`@levyrail/n8n-nodes-levyrail`. The package has no run-time dependency: the SDK is bundled inside it,
and `n8n-workflow` is n8n's own. The package itself needs Node 20.19 or later; your n8n version may need a newer one (n8n 2.50.19
needs Node 24).

## Licence

MIT (`LICENSE`). The built files contain a copy of the Levyrail TypeScript SDK, which is under the
Apache License 2.0 (`LICENSE-APACHE-2.0`, `NOTICE`). The rest of the Levyrail repository keeps its
own licence: see [`LICENSING.md`](https://github.com/mduchp2103-web/levyrail/blob/main/LICENSING.md).

## Credentials: "Levyrail API"

| Field    | Value                                                                      |
| -------- | -------------------------------------------------------------------------- |
| Base URL | The API root without `/v1`: https, or http to `localhost` (a mock).        |
| API Key  | An **agent** key, `lr_test_…` or `lr_live_…`. Stored as a password in n8n. |

The key decides whose actions these are. The node has no field for an org, a client or an agent.
A wrong key shape or an address that is not https (or that holds a user name) stops the node with a
message that does not repeat the value.

"Test" on the credential runs one `GET /v1/usage` with the key (no body, one attempt, 10 seconds). It
checks the key's shape and the base URL (https, or http to `localhost`) first and sends nothing when
either is wrong. A refused key reads "The API refused the key (401)". No message repeats the key or the
address.

## Start here: check one write

[`templates/n8n/verify-notion-page.json`](https://github.com/mduchp2103-web/levyrail/blob/main/templates/n8n/verify-notion-page.json) is an n8n workflow file (Workflows → Import from file). It
makes a Notion page with **your own** Notion key, then the Levyrail node reads the page at the source and
answers a verdict. It needs no policy, approval or budget. Not imported into n8n: the repository runs its
expressions and the Verify step against the contract mock
([`test/template-verify.test.ts`](https://github.com/mduchp2103-web/levyrail/blob/main/integrations/n8n/test/template-verify.test.ts)).

1. In the Levyrail dashboard, open Connections and connect Notion with read-only access. Share one parent page
   with that integration, and with a second one of your own that may insert content.
2. In the workflow, set the **Levyrail API** credential on **Verify** (an agent key, not a sandbox one) and a
   **Notion API** credential, your second integration, on **Create page in Notion (your own key)**.
3. In the **Page** node, paste the address or the id of the parent page, and run.

The run ends at **The page is there** only for `VERIFIED`. Open the receipt at
`https://<your Levyrail dashboard>/v/<verification_id>`, with the id from the output of **Verify**. The other ends:

- **Not confirmed:** every other verdict. Read `verdict`, `code` and `failed` in its input, and do not make the
  page again. When `state` is `reading` there is no verdict yet: read it a little later with **Get Verification**.
- **Maybe made: look in Notion:** the Notion node failed or got no answer in time, so the page may be there. The
  item's `error` says what Notion answered: after a `401` or a `404` nothing was made. Otherwise look in Notion before you run the workflow again: each run makes a page. **Do not turn on Retry On Fail** for that node.
- **Paste the page's address:** the **Page** node holds no page id; nothing was made.

To check a write of a workflow you already have, take the time in a node **before** the write
(`{{ $now.toUTC().minus({ minutes: 1 }).toISO() }}`) and put **Verify** after it.

## Operations

| Operation             | Call                                                                               |
| --------------------- | ---------------------------------------------------------------------------------- |
| Verify                | `POST /v1/verifications` with an `Idempotency-Key`                                 |
| Get Verification      | `GET /v1/verifications/{id}`                                                       |
| Propose Action        | `POST /v1/actions` with an `Idempotency-Key`                                       |
| Get Action            | `GET /v1/actions/{id}`                                                             |
| List Actions          | `GET /v1/actions` (filters, `limit`, `cursor`)                                     |
| Get Budget            | `GET /v1/budget` (optional `currency`)                                             |
| Get Receipt           | `GET /v1/actions/{id}/receipt`                                                     |
| Issue Execution Token | `POST /v1/actions/{id}/execution-token` with an `Idempotency-Key`                  |
| Report Result         | `POST /v1/actions/{id}/result` with an `Idempotency-Key`                           |
| Get Confirmations     | `GET /v1/actions/{id}/confirmations` or `GET /v1/verifications/{id}/confirmations` |
| Get Evidence Pack     | `GET /v1/actions/{id}/evidence-pack` or `GET /v1/verifications/{id}/evidence-pack` |

**Verify** goes after the node that did the work: Levyrail reads the source with your org's
connected read-only account and answers a verdict. A verdict other than `VERIFIED` is an output
item, never an error, so the workflow decides (an IF node on `verdict`). With no connected account
for that source the verdict is `UNVERIFIABLE` with `code: no_credential`. **Async** answers at once
with `state: reading` (Sync does too when the source takes longer than its wait); read it again
with **Get Verification**. A sandbox key cannot verify: the API answers `422 sandbox_not_verifiable`. See
[docs/integrations/templates.md](https://github.com/mduchp2103-web/levyrail/blob/main/docs/integrations/templates.md).

**Get Confirmations** (_an API release from before these routes answers `404`, spec §6.6j_) lists
which side, the agency or the client, confirmed a receipt; pick **Receipt Of** an action or a
verification. A confirmation is a person's statement that they have seen the receipt. It verifies
nothing: branch on the receipt's own verdict. Each entry of `state` has the `confirmation_id` of a
row in `data` and a `status`: `active` (not withdrawn) or `withdrawn`. The row's `receipt_version`
says which version of the receipt was confirmed.
If a workflow turns the list into a message, `as: "client"` means "Confirmed through a link sent to
the address the agency registered for the client", and no more. When a withdrawal has
`address_changed_since_confirmation: true`, add "The address was changed after the confirmation."
No operation confirms or withdraws.

**Get Evidence Pack** (_an API release from before these routes answers `404`, spec §6.6i_) gives
the ZIP of a receipt's proofs; pick **Receipt Of** an action or a verification. The file is the
item's binary field `data`, at most 25 MiB, and the JSON holds `receipt_of`, `id`, `file_name` and `bytes` (the size). Pass it on as it
is, for example to a node that writes a file: a pack that is unzipped and zipped again is another
file. Nothing in it is checked by the download. One attempt takes at most 30
seconds, download included. There are at most three, with a wait of up to 10 seconds before the second
and the third: on a slow line the item fails with `timeout`, never with a part of the file. **Use this
operation as a step of the workflow, not as a tool of an AI agent:** n8n gives an agent only the JSON
(`receipt_of`, `id`, `file_name` and `bytes`) and leaves the file out.

It does not approve, deny or touch the kill switch. **The approval step is a person's**: they
decide in the dashboard as themselves, never with the agent's key, and never from a workflow.

Amounts (`amount_micros`) are decimal strings of micro-units (`"250000"` is 0.25). The node refuses
an amount that is a number (an expression such as `{{ 250000 }}` gives one): write it as text.

Each output item is the API's reply as JSON, untouched, or the file of **Get Evidence Pack**. One
exception for JSON: if a reply contains the API
key (for example because it was typed into a payload), that text is replaced with `[redacted]`.

## Retry, and when the outcome is unknown

- A read is safe to repeat. The four keyed calls (propose, execution token, result, verify) are resent by
  the SDK with the **same** `Idempotency-Key` and body, at most twice, after a network error, a
  timeout or an answer with `retryable: true` (spec §1.6–§1.8), and by the SDK also after a gateway's
  429, 502, 503 or 504 (not for a `Retry-After` over 10 seconds). The API answers a resend with the
  stored reply (for a verification: its current state).
- Without an Idempotency Key parameter, the node **derives the key** from n8n's execution ID, the
  node, its run index, the item's position and the request itself (for a proposal without its
  expiry, for a token without its TTL: the API compares neither on a replay; for a result only the
  action ID, so a changed report from the same item and run is a `409 idempotency_key_mismatch`; for a
  verification without Wait and the execution ID it sends as `external.action_id`, which never change within one execution). So n8n's **Retry On Fail**
  (which runs the node again in the same run, items already done included) sends the same key and
  body, and the API answers with the stored reply: no second action. Apart from those exceptions, a different request is a different key, and a different item, loop
  turn or execution always is. **Re-running a failed execution** in n8n is a new execution:
  set the Idempotency Key to an expression built from a stable ID (for example
  `{{ $json.order_id }}-propose`) if that must not make a second proposal.
- A key you write yourself is sent as it is for **every item**: a constant is shared by all of them
  (for a proposal or a verification the API then answers the first item's stored reply (a
  verification's current state), or a 409,
  for the others; the key of a token or a result is one action's). Build it from
  something that differs per item, such as `{{ $json.order_id }}`.
- When one item fails and **Continue On Fail** (named **On Error** in newer n8n versions: set it to
  **Continue**) is off, the node stops and n8n shows only the
  error: the outputs of the items before it are not passed on, though their actions were created.
  With a derived key, a retry finds them again; with Continue On Fail on, each item carries its own
  result or error.
- On an error the item fails with a message holding `code` and `outcome_unknown`. With **Continue
  On Fail**, the item's output is instead
  `{"error": {"code", "status", "retryable", "outcome_unknown", "attempts", "idempotency_key", …}}`.
- `outcome_unknown: true` means the call may have been done. Repeat the same call with the
  `idempotency_key` of the error, never with a new key. If the work itself (step 4 below) may
  have happened, do not repeat it: report the outcome `unknown`.

## The Levyrail Connector node

A second node in the same package, for five of the verified action types the API accepts:
`stripe.refund`, `shopify.refund_order`, `slack.post_message`, `discord.post_message` and
`teams.post_message` (the last two verify only once the connection for your Discord server or Teams
team is set up). It is the **Propose Action**
operation with typed fields instead of a JSON payload: the same call, the same Idempotency-Key rule
and the same errors. It does not approve, holds no key of any provider, and uses the same
"Levyrail API" credential.

- **Pick an Action Type**, fill its fields, set Expires At. The estimate is declared `0` (Estimate
  Currency only names its currency).
- **A refund's money is its own field** (Refund Amount, whole micro-units as text, and Refund
  Currency). It is never the estimate. A number is refused before anything is sent.
- **A message's text is never sent.** The node sends the SHA-256 of the exact Text you give (UTF-8,
  no normalisation, no trimming) and a Summary for the approver. Use the **same expression** in the
  node that posts, so what is verified is what was approved.
  - **Slack stores some text rewritten**: `&` as `&amp;`, `<` and `>` as `&lt;` and `&gt;` (a link
    stays `<url|label>`, a mention `<@U…>`). The read hashes the text as Slack returns it, so write
    the Text in that stored form and post exactly that. Otherwise the action ends `self_reported`
    with a text mismatch, which is the safe side and never a false `verified`.
  - A short or guessable text ("ok") can be recovered from its hash; the hash hides nothing there.
  - An empty or all-space text is refused, and a lone surrogate hashes as U+FFFD (the UTF-8 rule).
  - If the Text or the Summary holds a time (`{{ $now }}`), set the **Idempotency Key** from a
    stable ID: the derived key follows the payload, so Retry On Fail would otherwise make a second
    action.
- Bluesky messages join when the API accepts that type.

## A connector action

To refund a Stripe payment, Propose Action takes Type `stripe.refund` and the payload of
[`docs/integrations/connectors.md`](https://github.com/mduchp2103-web/levyrail/blob/main/docs/integrations/connectors.md) (Estimate `0`); the rest
is the sample workflow below. Your workflow makes the Stripe call itself (an HTTP Request node with
your key), reports the refund id as the External Action ID, and the receipt shows what Levyrail read.

## The importable workflow with an approval

[`templates/n8n/verified-action.json`](https://github.com/mduchp2103-web/levyrail/blob/main/templates/n8n/verified-action.json) is an n8n workflow file (Workflows → Import from file). It
proposes a Slack message through the Connector node, waits for a person to approve it in the
dashboard, posts it with **your own** Slack credential, reports the result and reads the receipt.
Not imported into n8n: the repository checks the file's graph and parameter names
([`test/template.test.ts`](https://github.com/mduchp2103-web/levyrail/blob/main/integrations/n8n/test/template.test.ts)), not a run. (The local run of the package above used a smaller workflow of
the Levyrail node only.)

- Set the **Levyrail API** credential on its Levyrail nodes (an agent key) and a **Slack API**
  credential on the HTTP Request node. The file holds no key; change the channel, the text and the
  summary in the **Message** node. That one node feeds both the proposal and the post, so the text
  that is verified is the text that was approved.
- The token is issued only on the branch where the action is `AUTHORIZED` and `NOT_STARTED`. While
  it is `PENDING` the workflow waits 30 seconds and reads again; any other state reads the receipt
  and stops. A run stops after an hour (`executionTimeout`).
- The workflow turns off saving of successful, failed and manual runs: the token is in a run's
  data. If you turn them back on, delete runs after the report.
- **Do not turn on Retry On Fail** for the posting node: a post that may have been made is never
  made again by the workflow. If Slack's answer has no `ok`, the result is reported `unknown`.
- Re-running a failed execution is a new execution; set the Idempotency Key of the Connector node
  from a stable ID if that must not make a second proposal.

## The sample workflow

The six steps of [`templates/sample-workflow.json`](https://github.com/mduchp2103-web/levyrail/blob/main/templates/sample-workflow.json), for any action type. A ready file for a Slack message is [above](#the-importable-workflow-with-an-approval); for any other work, build the flow from these nodes:

1. Levyrail, **Propose Action**: Type `http.request`, Payload `{"method", "url", "summary"}`,
   Estimate, Currency, Expires At, Idempotency Key from your stable ID.
2. Levyrail, **Get Action** in a loop with a Wait node: go on once `status.authorization` is
   `AUTHORIZED` and `status.execution` is `NOT_STARTED`; stop on any final state. A person
   approves in the dashboard meanwhile.
3. Levyrail, **Issue Execution Token**. The token is a secret for one report: n8n saves execution
   data by default, so this node's output (the token) is stored with the execution. In the
   workflow's **Settings**, turn **Save successful production executions** (and manual executions)
   **off**, or delete the execution after the report; the token cannot be used after it is
   reported or expires.
4. Your own nodes do the work.
5. Levyrail, **Report Result**: the token, the outcome and the cost items (or Cost `unknown`;
   never an invented provider request ID).
6. Levyrail, **Get Receipt**.

## Tests

`pnpm --filter @levyrail/n8n-nodes-levyrail test`. To try a workflow by hand against the mock:
`pnpm exec tsx tests/contract/mock/cli.ts` (in the repository) prints its address and an agent key and a human key.
