import { ActionReceiptV1, ActionStatusV1, ExecutionTokenResponse } from "@levyrail/contracts/api";
import { createApiKey, ExecutionTokenError, issueExecutionTokenChecked } from "@levyrail/db";
import { expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { ApiConfigError, loadApiConfig } from "../../apps/api/src/main.js";
import { missingId, tokenKeys, useApiFixture } from "../critical/api-fixture.js";
import {
  delegatedWorld,
  proposeDelegated,
  requestToken,
  type Side,
} from "../critical/delegated.js";
import { describePg } from "./fixture.js";

vi.mock("@levyrail/db", { spy: true });

const ttlVariable = "LEVYRAIL_EXECUTION_TOKEN_TTL_SECONDS";
const pepper = Buffer.alloc(32, 9).toString("base64");
const env = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: "postgres://fixture:fixture@127.0.0.1:1/fixture",
  LEVYRAIL_API_KEY_PEPPER: pepper,
};
const configFor = (ttl?: string) =>
  loadApiConfig(ttl === undefined ? env : { ...env, [ttlVariable]: ttl });

it.each([
  [undefined, 600],
  ["1", 1],
  ["2", 2],
  ["600", 600],
] as const)("reads deployment TTL %s as %s", (raw, seconds) => {
  expect(configFor(raw).tokenTtlSeconds).toBe(seconds);
});

it.each(["0", "601", "not-a-number"])("rejects deployment TTL %s at startup", (raw) => {
  expect(() => configFor(raw)).toThrow(ApiConfigError);
  expect(() => configFor(raw)).toThrow(ttlVariable);
});

describePg("delegated route boundaries with the runtime database role", () => {
  const fixture = useApiFixture();

  it("uses whole database seconds for default, capped and minimum-offset lifetimes", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const dbSecond = async () => {
      const { rows } = await f.pg.adminPool.query<{ seconds: string }>(
        "select floor(extract(epoch from clock_timestamp()))::bigint as seconds",
      );
      return Number(rows[0]?.seconds);
    };
    const keys = new Map(
      await Promise.all(
        (["A", "B"] as const).map(async (side) => {
          const tenant = f[side];
          const { key } = await createApiKey(f.pg.admin, tenant.org, ["actions:write"], {
            pepper,
            agentId: tenant.agent,
          });
          return [side, key] as const;
        }),
      ),
    );
    const cases = [
      { side: "A", raw: undefined, body: {}, offset: 600 },
      { side: "B", raw: "1", body: { ttl_seconds: 600 }, offset: 2 },
      { side: "A", raw: "2", body: {}, offset: 2 },
      { side: "B", raw: "600", body: { ttl_seconds: 1 }, offset: 2 },
    ] as const;
    for (const [i, { side, raw, body, offset }] of cases.entries()) {
      const actionId = await proposeDelegated(f, side, `ttl-propose-${String(i)}`);
      const app = createApp({
        db: f.pg.app,
        apiKey: { pepper },
        tokenKeys,
        tokenTtlSeconds: configFor(raw).tokenTtlSeconds,
      });
      const before = await dbSecond();
      const response = await app.request(`/v1/actions/${actionId}/execution-token`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${keys.get(side) ?? ""}`,
          "Content-Type": "application/json",
          "Idempotency-Key": '"issue-ttl"',
        },
        body: JSON.stringify(body),
      });
      const after = await dbSecond();
      expect(response.status).toBe(201);
      const expiry = Date.parse(ExecutionTokenResponse.parse(await response.json()).expires_at);
      expect(expiry % 1000).toBe(0);
      expect(expiry / 1000 - offset).toBeGreaterThanOrEqual(before);
      expect(expiry / 1000 - offset).toBeLessThanOrEqual(after);
    }
  });

  it("maps a missed lifetime window to retryable 503 and accepts the same key on retry", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const id = await proposeDelegated(f, "A", "retryable-window");
    // Inject only the database domain error, at the function the route calls: since #919 that is
    // issueExecutionTokenChecked, which reaches issueExecutionToken inside @levyrail/db where a spy
    // on the export does not apply. The retry uses the real database and its live hold.
    vi.mocked(issueExecutionTokenChecked).mockRejectedValueOnce(
      new ExecutionTokenError("token_lifetime", "fixture"),
    );
    const refused = await requestToken(f, "A", id, "retry-token");
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: "service_unavailable", retryable: true });
    const retry = await requestToken(f, "A", id, "retry-token");
    expect(retry.status).toBe(201);
    expect(ExecutionTokenResponse.parse(await retry.json()).action_id).toBe(id);
  });

  async function readers(f: ReturnType<typeof fixture>) {
    const readKey = (side: Side) =>
      f.key(f[side].org, ["actions:read", "receipts:read"], { agentId: f[side].agent });
    const [A, B] = await Promise.all([readKey("A"), readKey("B")]);
    const keys = { A, B };
    return (side: Side, id: string, suffix = "") =>
      f.app.request(`/v1/actions/${id}${suffix}`, {
        headers: { Authorization: `Bearer ${keys[side]}` },
      });
  }

  it("distinguishes a DENIED proposal with nothing held from an actual reservation in receipts", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const read = await readers(f);
    const denied = await proposeDelegated(f, "A", "denied", { type: "custom.forbidden_wire" });
    const allowed = await proposeDelegated(f, "B", "allowed", { estimate: 991n });
    const receipt = async (side: Side, id: string) => {
      const response = await read(side, id, "/receipt");
      expect(response.status).toBe(200);
      return ActionReceiptV1.parse(await response.json());
    };
    expect((await receipt("A", denied)).cost).toMatchObject({
      lines: [
        {
          kind: "action",
          operation_id: null,
          cost_status: "NOT_APPLICABLE",
          amount: { state: "not_applicable", note: "denied_nothing_held" },
        },
      ],
      total: { state: "known", amount_micros: "0" },
    });
    expect((await receipt("B", allowed)).cost.lines).toMatchObject([
      {
        kind: "action",
        operation_id: expect.any(String) as string,
        cost_status: "RESERVED",
        amount: { state: "pending", reserved_micros: "991" },
      },
    ]);
  });

  it("returns each tenant's own generic status and receipt with the same 404 for inaccessible and missing IDs", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const read = await readers(f);
    const [A, B] = await Promise.all([
      proposeDelegated(f, "A", "same-proposal-key"),
      proposeDelegated(f, "B", "same-proposal-key"),
    ]);
    for (const [side, own, other] of [
      ["A", A, B],
      ["B", B, A],
    ] as const) {
      for (const suffix of ["", "/receipt"]) {
        const [visible, inaccessible, absent] = await Promise.all([
          read(side, own, suffix),
          read(side, other, suffix),
          read(side, missingId, suffix),
        ]);
        expect(visible.status).toBe(200);
        const schema = suffix === "" ? ActionStatusV1 : ActionReceiptV1;
        expect(schema.parse(await visible.json()).action_id).toBe(own);
        expect([inaccessible.status, absent.status]).toEqual([404, 404]);
        expect(await inaccessible.text()).toBe(await absent.text());
      }
    }
  });
});
