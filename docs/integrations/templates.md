# Templates for Make, Zapier and LangChain, and the n8n node (LEV-017): what they are

Levyrail works with any agent or automation that can make an HTTP call. This page says what we
ship for four tools, and, as important, what we do **not** claim. The contract is
[`docs/api-spec-v1.md`](../api-spec-v1.md) and `apps/api/openapi.json`; where this page differs,
they win. The sample workflow is the one of [`quickstart.md`](quickstart.md).

## Where to start

With a check, not with an approval: [`templates/verify-first.md`](../../templates/verify-first.md) is one
request that any HTTP step can send, and
[`templates/n8n/verify-notion-page.json`](../../templates/n8n/verify-notion-page.json) is the same as an n8n
workflow to import. Both need a connected source and an agent key, and no policy, approval or budget
(ADR-032). The rest of this page is the full workflow, for an action that is proposed first.

## What is shipped

| Tool      | What                                                                                        | Form                                    | How it is checked                                                                    |
| --------- | ------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------ |
| Any tool  | a **template**: one request that checks a write                                             | `templates/verify-first.md`             | `tests/contract/verify-first-template.test.ts`, against the mock                     |
| n8n       | a **workflow to import**: make a Notion page, then check it                                 | `templates/n8n/verify-notion-page.json` | `integrations/n8n/test/template-verify.test.ts`: its expressions and the Verify step |
| Make      | a **template**: the HTTP calls of the sample workflow, step by step, for Make's HTTP module | `templates/make/README.md`              | the shared steps file (below)                                                        |
| Zapier    | a **template**: the same calls for "Webhooks by Zapier" (custom request)                    | `templates/zapier/README.md`            | the shared steps file                                                                |
| LangChain | a **template**: Python code, three tools over the Levyrail Python SDK                       | `templates/langchain/`                  | the SDK's tests and a run against the mock                                           |
| n8n       | a **node** (`integrations/n8n`), the only one here that is more than a template             | package                                 | its own tests and a run of the sample workflow against the mock                      |

Not here, on purpose: an official Make or Zapier app, an importable Make blueprint or Zap export
(we cannot test an import here, so we do not publish one), a hosted version of any of them.
Every README states in its first lines: _"Not tested inside <tool>. These steps are replayed
against a mock of the API; check them in your own account."_ We never write "supports every
platform", "certified" or "official".

## The sample workflow

Six steps of the agent, in this order, the same as the quickstart; the file also holds the person's
approval (`POST /v1/approvals/{action_id}/decision`, a human key) as a step of its own, between 2 and 3. **One file, `templates/sample-workflow.json`,
holds them as data** (method, path, headers, body with `{{name}}` placeholders, what to keep from
the reply). The READMEs are written from it and a test fails if one of them names a path, header or
field the file does not have.

1. `POST /v1/actions` with an `Idempotency-Key`: propose.
2. `GET /v1/actions/{id}`: wait for `authorization = AUTHORIZED` (a person decides in the dashboard,
   with the key of a human, never with the agent's key).
3. `POST /v1/actions/{id}/execution-token` with an `Idempotency-Key`.
4. The tool does the work itself (a placeholder step; the template does not do it for you).
5. `POST /v1/actions/{id}/result` with an `Idempotency-Key`.
6. `GET /v1/actions/{id}/receipt`.

## Rules every template follows

- **Retry.** Only a read, or a call that carries an `Idempotency-Key` with the same key and body
  every time, may be sent again (spec §1.6–§1.8). Each README says where its tool's own retry
  setting is and tells the person to set it so (Make and Zapier may resend on their own: the
  template says to turn that off for the three keyed calls or to keep the key fixed per run).
  An unknown outcome (timeout, dropped connection) is not a failure to repeat with a new key.
- **Secrets.** The key goes in the tool's secret or connection store, never in the template, never
  in a screenshot, and never into a run's saved data. Placeholders only: `{{agent_key}}`.
- **Tenant from the key.** No template sets an org, client or agent in a body or a header.
- **Money.** `amount_micros` is a decimal string in every step; no template turns it into a number
  (Make and Zapier often do: the README shows the setting that keeps it text).
- **The approval step is a person's.** A template never approves for the agent.

## The n8n node

Operations: propose action, get action, list actions (`GET /v1/actions`, `implemented`), get
budget, get receipt, issue execution token, report result, and verify (`POST /v1/verifications`,
ADR-032 §5: placed after any node that writes; a keyed call, its `external.source` `n8n`) and get
verification (`GET /v1/verifications/{id}`), and, both `planned` (ADR-034 §7) and of an action's receipt
or a verification's: get evidence pack (the ZIP, as the item's binary data) and get confirmations (the
list; a person's statements, which verify nothing). A verdict other than `VERIFIED` is a value the workflow
branches on, never an error and never a reason to run the write again. It does not approve, deny or touch the kill switch. Credentials: base URL
and agent key, in n8n's credential store. It uses the retry rule above (keyed calls resend with the
same key, others never), and it treats a 2xx as a value and any other answer as an error that
carries `code` and `outcome_unknown`.

## Tests that define "done"

1. `templates/sample-workflow.json` is valid against its own schema and every step matches an
   operation of the OpenAPI projection (method, path, `Idempotency-Key` exactly where the
   operation requires it).
2. A replay runs the six steps from the file against the mock (`tests/contract/mock`) with an
   agent key and, for the decision, a human key, and ends with a receipt. A run with a changed
   body between a first call and its resend gets the conflict the API gives.
3. Each README mentions every step's method and path and does not mention a path outside the
   file; each starts with the "not tested inside" sentence.
4. The LangChain template: the three tools exist, take no tenant field, and run the sample
   workflow against the mock; an unknown outcome returns the key and does not make a new proposal.
5. The n8n node: each operation sends the request the file lists; a keyed call sends the same key
   on a resend; a 5xx on an unkeyed call is not resent; the key is in no error and no output.
