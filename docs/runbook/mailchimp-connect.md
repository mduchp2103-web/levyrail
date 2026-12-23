# Runbook: connecting Mailchimp (and the one real connect before the switch goes on)

Spec: `docs/api-spec-v1.md` §6.6g; connector: `docs/connectors/mailchimp.md` §5. The route
`POST /v1/connectors/mailchimp/connect` is registered only while `LEVYRAIL_MAILCHIMP_CONNECT` is `on`.
It is `off` in `render.yaml`, and any other value than `off` or `on` stops the API at start-up.

Mailchimp issues no read-only key. The key Levyrail holds can do more than Levyrail uses, including
sending email to the audiences. The connect therefore asks the person to say they know that
(`writes_acknowledged`), the adapter only ever sends one `GET` of a fixed path (guards 1 and 2 of
mailchimp.md §5), and the Connectors page shows the sentence of guard 5 before the key is pasted.

## 1. What the connect does

1. A signed-in owner or admin pastes the key, names 1 to 20 audience ids and acknowledges the
   warning. The org comes from the session, never from the request.
2. The API takes the data center from the key's last part (`us` and one or two digits) and nothing
   else, and makes one call: `GET https://<data center>.api.mailchimp.com/3.0/?fields=account_id`
   with Basic authentication (user `levyrail`, the key as the password). It follows no redirect.
3. The `account_id` it returns is stored with the sealed key, the host (`<data center>.api.mailchimp.com`)
   and the audience ids. Audiences are not read at connect.
4. One live Mailchimp account per org; a second connect is `409 connector_exists`.

| Answer of Mailchimp                                                            | Levyrail answers           |
| ------------------------------------------------------------------------------ | -------------------------- |
| a `4xx` other than `429`, or a `2xx` JSON object without a usable `account_id` | `422 credential_refused`   |
| timeout, network error, `429`, `5xx`, a redirect, a cut-off or non-JSON answer | `503 provider_unavailable` |

## 2. The one real connect (before the switch is turned on)

**Precondition:** the dashboard form that shows the guard 5 sentence and sends
`writes_acknowledged` is merged and deployed (the Mailchimp card on the Connectors page). The route
refuses a body without that acknowledgement, so the switch must not go on before the form exists.

Mailchimp's documents give the key's form, the API root and its `account_id`, but Levyrail has not
yet seen them on a real account. Do this once, on a test account, before the switch goes on.
**Needs a person with a Mailchimp test account; the key is typed only by that person, never in a
chat, a ticket or a pull request.**

1. In the test account, create an API key (Account, Extras, API keys). Note only its _form_: 32
   lower-case hexadecimal characters, a hyphen, and the data center, for example `us21`. If the
   form differs, stop and write what differs (not the key): the pattern is widened by a code
   change (`MAILCHIMP_API_KEY` in `packages/contracts/src/api/connectors.ts` and `checks.ts`;
   widening is additive, spec §1.9). The data center keeps the form `us[0-9]{1,2}`.
2. Note one audience id (Audience, Settings, Audience name and defaults). It matches
   `^[0-9a-z]{1,20}$`.
3. With the switch `on` on a staging API (never first on production), open the Connectors page,
   connect Mailchimp with the key, the audience id and the acknowledgement.
4. Check: the page lists one Mailchimp account with the host `<data center>.api.mailchimp.com`;
   a second connect answers `409`; a key with one hex digit changed answers the refused message,
   not an error page.
5. Record in this file (§4): the date, the data center, that the form matched, and that
   `account_id` matched `^[0-9a-z]{1,64}$`. Never record the key or the account id.
6. Revoke the account from the page and delete the test key in Mailchimp.

Only after §4 has a record does the switch go on in production: Render dashboard, the API service,
`LEVYRAIL_MAILCHIMP_CONNECT` = `on`, **Save only**, then deploy a specific commit. It needs
`LEVYRAIL_CONNECTOR_SECRET_KEY` (without it a connect answers `503`).

## 3. When it does not finish

- **`422 credential_refused`:** the key is wrong, revoked, or from another data center than its
  suffix says. Create a new key and try again; the page never shows the key back.
- **`503 provider_unavailable`:** Mailchimp or the network did not answer in time. Try again later.
  Nothing was stored.
- **`409 connector_exists`:** an account is already live. Revoke it on the page first.
- **`429 rate_limited`:** ten connects per org per hour are allowed, of any provider, refused ones
  included.
- **`403`:** `insufficient_role` (only an owner or an admin may connect) or `account_locked`.
- **`400 validation_failed`:** the body is closed; the answer names the field, never the value.
- **`503 service_unavailable`:** the deployment has no `LEVYRAIL_CONNECTOR_SECRET_KEY`.

## 4. Recorded answers

_None yet. The one real connect of §2 is not done._
