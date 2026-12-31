// The customer's two-step sign-in (ADR-041, Proposed) as one journey and its attacks, written as
// todo cases until the routes exist. A todo is neither a pass nor a failure, so this file keeps CI
// green today; each case becomes a real one, in the same order and under the same name, when its
// route is live (the switch `E2E_TWO_STEP=1` then turns the file on, as the other attack files do).
//
// The cases follow the acceptance list of the ADR and use the same two people in two organizations,
// a person who is in both, and two browsers. Nothing here reads a database: every case goes through
// the public routes of the running stack, the mail outbox of the test stack, and the response
// headers. A code, a ticket, a secret or a recovery code is never printed or kept in a log.
import { describe, it } from "vitest";

describe("two-step sign-in: the journey of one person", () => {
  it.todo("a person signs up and signs in by the link as today: no second step is asked");
  it.todo("setup answers the secret and its otpauth address once, and the active state stays off");
  it.todo(
    "a wrong app code does not turn it on; the right one does and answers ten recovery codes once",
  );
  it.todo("the recovery codes are not shown again: the list answers only how many are left");
  it.todo("turning it on ends the person's other sessions and keeps the one that confirmed");
  it.todo(
    "the next sign-in by the link answers `second_step: required` in its body, sets no session cookie",
  );
  it.todo(
    "the ticket is in no URL, redirect or Location header, and the second-step cookie is __Host-, HttpOnly, Secure, SameSite=Strict",
  );
  it.todo(
    "a right code with the ticket and its cookie makes the session; the session shows `second_step: true`",
  );
  it.todo("the same journey by the six-digit sign-in code ends the same way");
  it.todo(
    "the account's mail outbox holds one message per change (on, replaced, recovery code used) and none holds a code or a secret",
  );
});

describe("two-step sign-in: the ticket is one browser's and used once", () => {
  it.todo(
    "the same ticket with another browser's cookie, or with no cookie, answers invalid_second_step",
  );
  it.todo("another person's right code on this person's ticket does not sign anyone in");
  it.todo("two parallel right calls on one ticket make exactly one session");
  it.todo(
    "an expired ticket, a used ticket, a used time step and a person who turned the step off in between all answer the same status, body and headers",
  );
  it.todo("a ticket of the setup purpose is refused by verify, and a verify ticket by setup");
});

describe("two-step sign-in: tries are counted before the code is read", () => {
  it.todo(
    "twenty parallel wrong codes end at five counted; the sixth, right or wrong, is 429 with Retry-After",
  );
  it.todo("a new first step gives no new tries: the count is the person's, not the ticket's");
  it.todo(
    "the twenty-first wrong app code of a day is refused while a recovery code still signs in",
  );
  it.todo("a right recovery code is not refused because of wrong app codes");
  it.todo(
    "five wrong recovery codes end the ticket and leave the person's app-code count as it was",
  );
  it.todo(
    "a time step that was accepted once is refused again, also when two requests race for it",
  );
});

describe("two-step sign-in: recovery and a lost phone", () => {
  it.todo(
    "a recovery code signs in once and is refused the second time; the step stays on; a mail is sent",
  );
  it.todo("that session may replace the app without a code for fifteen minutes and not after");
  it.todo("a new set of recovery codes voids every older code");
  it.todo("setup with the step on and no code is refused and the active secret still works");
  it.todo("a pending secret older than fifteen minutes is refused by confirm");
});

describe("two-step sign-in: the first step is not weakened", () => {
  it.todo(
    "the OAuth callback is unchanged and links no provider identity until the second step is passed",
  );
  it.todo("an OAuth first step that is never finished leaves no linked identity and no session");
  it.todo(
    "a locked account gets no ticket, and an account locked between the steps gets no session",
  );
  it.todo("a person deleted between the steps gets no session");
  it.todo("a person without the step, in an account that does not require it, signs in as before");
});

describe("two-step sign-in: two organizations, two people", () => {
  it.todo("a person in both organizations has one step, and one phone serves both");
  it.todo(
    "organization A's person never reads, confirms, disables or resets organization B's person's step",
  );
  it.todo("the status route shows only the caller's own `enabled` and count, never a secret");
  it.todo("a client switch keeps `second_step` and does not ask again");
  it.todo("a client switch racing a revocation leaves no live session");
});

describe("two-step sign-in: what an account may require", () => {
  it.todo(
    "only the holder sets the requirement, and only with a current code; a stolen session cannot lift it",
  );
  it.todo(
    "a member with no step reaches only setup and confirm, and gets a session only after confirming",
  );
  it.todo("a member of another account is not asked");
  it.todo("disable is refused for a person whose account requires the step");
  it.todo("turning the requirement on revokes no session");
  it.todo("a person's human keys survive a change of the step, and the status says so");
});

describe("two-step sign-in: nothing leaks", () => {
  it.todo(
    "no code, ticket, secret or recovery code is in an error body, a header, the events list or a log line the stack writes",
  );
  it.todo(
    "the events of a change are one per organization of the person, with no secret and no address",
  );
  it.todo("the runtime key of an organization reaches none of the second-step routes");
  it.todo("a real browser draws the setup page's QR without a request to any other host");
  it.todo("the owner's page still works with its own secret and cookie");
});
