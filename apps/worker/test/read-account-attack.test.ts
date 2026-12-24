// ADR-037 §2: the account a connector read was made with is the worker's own record, never the
// provider's or a port's say-so (C10, independent tester; connector-read-account.pg.test.ts holds
// the acceptance cases against a database). Here the answer is the attacker: it carries fields that
// look like an account, is copied on its way, or is shared by two orgs. None of that may put an
// account on a stored check (rule 2: the tenant comes from the credential, not from a payload).
import { randomUUID } from "node:crypto";
import type { ConnectorRead } from "@levyrail/connectors-verified";
import { describe, expect, it } from "vitest";
import { checkConnector } from "../src/verify/connector-check.js";
import { readAccountOf, withReadAccount } from "../src/verify/read-account.js";

const PAGE = "1c2d3e4f-0000-4000-8000-00000000000a";
const PARAMS = {
  provider: "notion",
  page: { id: PAGE },
  properties: { Status: { kind: "string", value: "Done" } },
};
const NOW = () => new Date("2026-12-24T04:00:00.000Z");
const ok = (
  extra: Record<string, unknown> = {},
  objects: unknown[] = [],
): ConnectorRead<unknown> => ({
  result: "ok",
  context: { token_issued_at: "2026-12-24T03:58:00.000Z", reported_object_id: null },
  truncated: false,
  objects,
  ...extra,
});
const outcomeFor = (answer: ConnectorRead<unknown>) =>
  checkConnector(PARAMS, randomUUID(), (() => Promise.resolve(answer)) as never, NOW);

describe("the account of a read is the worker's own mark", () => {
  const A = randomUUID();
  const B = randomUUID();
  const forged = [A, "00000000-0000-4000-8000-000000000000", "not-a-uuid", 7, {}, null];

  it("an answer that carries an account in any field it has is stored with none", async () => {
    for (const f of forged) {
      const objects = [
        {
          id: PAGE,
          last_edited_time: NOW().toISOString(),
          archived: false,
          properties: {},
          connector_account_id: f,
          account: f,
        },
      ];
      const answer = ok(
        { connector_account_id: f, connectorAccountId: f, account: f, accountId: f },
        objects,
      );
      (answer as { context: Record<string, unknown> }).context.connector_account_id = f;
      const o = await outcomeFor(answer);
      expect(Object.hasOwn(o, "connectorAccountId")).toBe(false);
      expect(JSON.stringify(o)).not.toContain("connectorAccountId");
    }
  });

  it("a marked answer is stored with its own account, and two equal answers keep two accounts", async () => {
    const a = withReadAccount(ok(), A);
    const b = withReadAccount(ok(), B);
    expect(a).not.toBe(b);
    expect(readAccountOf(a)).toBe(A);
    expect(readAccountOf(b)).toBe(B);
    expect((await outcomeFor(a)).connectorAccountId).toBe(A);
    expect((await outcomeFor(b)).connectorAccountId).toBe(B);
  });

  it("a copy of a marked answer (spread, JSON, structuredClone) loses the mark: no account, never another", async () => {
    const marked = withReadAccount(ok(), A);
    for (const copy of [
      { ...marked },
      JSON.parse(JSON.stringify(marked)),
      structuredClone(marked),
      Object.assign(Object.create(null) as object, marked),
    ] as ConnectorRead<unknown>[]) {
      expect(readAccountOf(copy)).toBeNull();
      expect(Object.hasOwn(await outcomeFor(copy), "connectorAccountId")).toBe(false);
    }
  });

  it("only an `ok` answer is marked, and only with an account: an error or a read with none has none", () => {
    const err: ConnectorRead<unknown> = { result: "unavailable", code: "provider_unavailable" };
    expect(readAccountOf(withReadAccount(err, A))).toBeNull();
    expect(readAccountOf(withReadAccount(ok(), null))).toBeNull();
    expect(readAccountOf(ok())).toBeNull();
    for (const bad of [null, undefined, "x", 7, []] as unknown[])
      expect(readAccountOf(bad as never)).toBeNull();
  });

  it("marking again replaces the account of that answer only", () => {
    const one = ok();
    const other = ok();
    withReadAccount(one, A);
    withReadAccount(other, A);
    withReadAccount(one, B);
    expect(readAccountOf(one)).toBe(B);
    expect(readAccountOf(other)).toBe(A);
    expect(readAccountOf(ok())).toBeNull();
  });
});
