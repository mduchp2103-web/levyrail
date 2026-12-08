# ADR-013 — What the approver was shown, on a chat surface

- Status: **Accepted** (C3, 8/12/2026; C4 "No blocking findings" at 613fec95, #902)
- Date: 2026-12-08
- Ticket: debut feature 2 (F2)
- Spec: `docs/debut/f2-chat-approval-spec.md` §1, §3, §4 (founder decisions D1–D5, #278
  7447715295). The spec asks for this ADR before any code of the prompt and the decision path
  (F2-c, C1's question 7504204020). It fixes the meaning of "shown" for chat; it adds no route and
  changes no receipt field.
- Amends: api-spec §3.4 (what "the approver was shown" means) for the chat surface only.
- Numbers: ADR-012 is VAT information; ADR-013 is this one.

## 1. Context

Hard rule 4 binds an approval to a versioned snapshot hash. In the dashboard a person sees the
whole snapshot before deciding, so "the approver was shown" the snapshot is true by construction. A
chat message is short, sits in a third party's app, and cannot show a payload in full. If a button
in chat could approve any type, a person would approve what the agent's `summary` says, which is
the agent's own text and proves nothing. The question is which actions a chat button may decide,
and what the message must show for that decision to count as the same decision as the dashboard's.

## 2. Decision

### 2.1 One decision, two surfaces

A press of Approve or Reject is the decision of api-spec §3.4, made by a person of the action's org
through the same function the dashboard uses, with the snapshot hash stored in the
`approval_prompts` row when the action became `PENDING` (F2 §3). It is never a newer hash, never a
hash taken from the press, and never a decision of the bot, the provider or the webhook. The
decision event keeps `source: "approval"` and adds `data.channel` (`telegram` | `slack`).

### 2.2 Buttons only where the decisive fields are shown in full

A message carries buttons **only** for a type in the table below, and only when **every**
decisive field of that type is present, well formed, and shown in full: never cut, never wrapped
into a link, never replaced by an ellipsis. In every other case (another type, a missing field, a
field too long or of an unexpected form) the message has only "Open in dashboard", and the action
is decided there as before. The downgrade is silent to the agent: it cannot ask for buttons.

| Type                   | Decisive fields shown in full                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `http.request`         | `method`; the whole `url` (no query, api-spec §4.11); whether `body_sha256` is bound (first 8 hex)  |
| `stripe.refund`        | `payment_intent` or `charge`; `amount` with its currency; `reason`; `account` if given              |
| `shopify.refund_order` | `shop`; `order_id`; `amount` with its currency; `account` if given (the free-text reason not shown) |
| any other type         | none: no buttons                                                                                    |

`notion.update_page`, `slack.post_message` and `gmail.send_message` stay out: what decides them is
the customer's text or personal data, which a chat message must not carry.

### 2.3 What every message shows, and never shows

Every message shows the action type, the agent's name, the estimate in its currency (formatted by
`packages/money`), the time the offer expires, the decisive fields, and the agent's `summary`
marked "the agent's own words", cleaned to one line and at most 300 characters. A message with
buttons also says "Chat limit: checks the declared estimate only" (D1). Agent text and fields are
rendered as code, never as markup. Link previews are off on both providers, so the provider never
fetches the customer's target.

A message never carries a payload field outside the table, a token, a header, a document body, or
the action id or hash in a button: a button carries only the opaque id of its `approval_prompts`
row.

**Shown as it really is** (C4 on #902). Every decisive field goes out in printable ASCII: a URL's
host must already be in punycode (an IDN host is not converted, it downgrades the message), and a
field holding any other character, a bidi or format control (U+202A–U+202E, U+2066–U+2069,
U+200B–U+200F) or a control character included, gets no buttons. The other decisive fields are
ASCII by their own patterns.

**Where a prompt goes** (C4 on #902). An approval prompt goes only to the private one-to-one chat
of a live identity (a Telegram chat id of a user, which is positive; a Slack direct-message
conversation, whose id starts with `D`), never to a group or a channel, even if the identity was
linked from one. Alerts may go to group destinations; prompts may not. `isPrivateChat` in
`packages/notify` is the one check the sender uses.

### 2.4 The renderer is the definition

The function that builds the message, `buildApprovalMessage` in `packages/notify` (pure: no
network, no database, no clock), is the single definition of 2.2 and 2.3. It reads only the fields
of the table, so a field outside it cannot be shown by mistake. The decision path never decides a
prompt whose message was built without buttons: the `approval_prompts` row records whether its
message had buttons, and a press on a prompt without them is refused like an unknown prompt.

### 2.5 Changing the table

Adding a type, or a field to a type, is an **amendment of this ADR** reviewed by C4, together with
the renderer change and a test that the new type gets buttons only when each of its decisive
fields is shown in full. Removing a type needs no amendment: it only removes buttons.

## 3. Consequences

- A chat approval and a dashboard approval of the same action are indistinguishable in the ledger
  except for `data.channel`; the receipt does not change.
- Types whose deciding content is free text are decided in the dashboard only. This is a
  deliberate limit, not a gap to fill with a summary.
- The ceiling of D1 bounds the declared estimate only, in its own currency (a different currency
  counts as above it); it is a convenience, not a control on money moved. The dashboard says so.
- One schema ask for C1: `approval_prompts` gains `with_buttons boolean NOT NULL`, written with the
  row (2.4). C1 confirms or proposes another way before F2-c.

## 4. Tests (pure, in `packages/notify`; the decision path's in C1's F2-c)

1. Each type of the table with every decisive field: buttons, and each field appears in the text
   unchanged.
2. Each decisive field in turn missing, malformed or one character over its bound: no buttons;
   likewise a URL with a non-ASCII host or path, a bidi, format or zero-width character, or a
   control character; a punycode host keeps its buttons.
3. Any other type, including the three named in 2.2: no buttons, whatever the payload holds.
4. A payload field outside the table, with a marker value: the marker appears in no message.
5. A `summary` with markup, control characters and 1,000 characters: shown as code, one line, at
   most 300 characters, marked as the agent's words.
6. A button carries neither the action id nor the hash.
7. `isPrivateChat`: a positive Telegram chat id and a Slack `D…` conversation are private; a
   negative Telegram id (a group or a channel) and a Slack `C…` or `G…` conversation are not.
8. (C1, F2-c) A press decides with the stored hash; a press on a prompt built without buttons is
   refused like an unknown prompt; the event carries `data.channel`; a prompt is never sent to a
   destination that `isPrivateChat` refuses.
