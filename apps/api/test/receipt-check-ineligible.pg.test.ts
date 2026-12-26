// REAL POSTGRES, F12-1 (ADR-006 A1 §7.2 item 2): the private receipt of an `http.request` whose
// declared `http_check` is not eligible is served (200, the contract) with its stored plan: `[]` and
// NOT_CHECKED for an action proposed under the rule, and `["http_check"]` for an older row proposed
// before it. Two tenants (A, B), each with its own site, agent and user; read as levyrail_app.
import { randomUUID } from "node:crypto";
import { type AdapterRegistry, createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import {
  actions,
  createApiKey,
  decideApproval,
  issueExecutionTokenChecked,
  proposeGenericAction,
  reportExecutionResult,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const HOUR = 3_600_000;
const registry = createRegistry([httpRequestAdapter]);
/** As the adapter planned before F12-1: the declared check, eligible or not (an older stored row). */
const before = createRegistry([
  {
    ...httpRequestAdapter,
    verification_plan: (s) => {
      const v = (s as { payload?: { verification?: unknown } }).payload?.verification;
      return v === undefined ? [] : [{ check: "http_check", params: v as never }];
    },
  },
]);
const CHECKS = {
  check_not_on_target: {
    check: "http_check",
    url: "https://status.example.org/orders/1",
    expect: { status: 200, body_contains: "1" },
  },
  check_status_only: {
    check: "http_check",
    url: "https://api.example.com/orders/1",
    expect: { status: 200 },
  },
} as const;

describePg("F12-1: the receipt of an action whose check is not eligible (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: "s".repeat(40) },
      logger: { error: () => undefined },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const tenant = async (name: string) => {
    const t = await delegatedTenant(pgx, `${name}${String(++n)}`, 1_000_000n);
    const { key } = await createApiKey(pgx.admin, t.org, ["actions:read", "receipts:read"], {
      pepper: PEPPER,
      userId: t.user,
    });
    return { t, key };
  };
  /** Proposed with `reg`, approved, token issued and reported `succeeded`. */
  const settled = async (t: DelegatedTenant, verification: object, reg: AdapterRegistry) => {
    const now = new Date();
    const { actionId: action } = await withOrg(pgx.app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `ineligible-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: "https://api.example.com/v1/orders",
            summary: `Create order ${String(n)}`,
            verification,
          },
          estimate: { amount_micros: "10", currency: "USD" },
          expiresAt: new Date(now.getTime() + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry: reg,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keys[0],
        },
        now,
      ),
    );
    await withOrg(pgx.app, t.org, async (tx) => {
      const [a] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        action,
        { decision: "approve", snapshotHash: a?.h ?? "" },
        new Date(),
      );
    });
    const tokenId = randomUUID();
    const tokenHash = hex(`token:${action}`);
    await issueExecutionTokenChecked(
      pgx.app,
      t.org,
      {
        actionId: action,
        tokenId,
        apiKeyId: t.keys[0],
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${action}`,
      },
      new Date(),
    );
    await withOrg(pgx.app, t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: action,
        tokenId,
        tokenHash,
        apiKeyId: t.keys[0],
        outcome: "succeeded",
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${action}`,
        fingerprint: hex(`body:${action}`),
      }),
    );
    return action;
  };
  const receipt = async (key: string, action: string) => {
    const r = await call(app, "GET", `/v1/actions/${action}/receipt`, key);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { verification: { status: string; planned_checks: string[] } };
    ActionReceiptV1.parse(body);
    return body.verification;
  };

  it.each(Object.keys(CHECKS) as (keyof typeof CHECKS)[])(
    "%s: 200, planned_checks [] and NOT_CHECKED, in each tenant; another tenant's id is a 404",
    async (reason) => {
      const a = await tenant("CiA");
      const b = await tenant("CiB");
      const id = {
        A: await settled(a.t, CHECKS[reason], registry),
        B: await settled(b.t, CHECKS[reason], registry),
      };
      for (const [x, k] of [
        [a, "A"],
        [b, "B"],
      ] as const)
        expect(await receipt(x.key, id[k])).toMatchObject({
          status: "NOT_CHECKED",
          planned_checks: [],
        });
      expect((await call(app, "GET", `/v1/actions/${id.B}/receipt`, a.key)).status).toBe(404);
    },
  );

  // The stored row itself, read without the receipt route: it holds whatever the contract says.
  it.each(Object.keys(CHECKS) as (keyof typeof CHECKS)[])(
    "%s: the propose stores planned_checks [] and NOT_CHECKED, in each tenant",
    async (reason) => {
      for (const name of ["CsA", "CsB"]) {
        const { t } = await tenant(name);
        const id = await settled(t, CHECKS[reason], registry);
        const [row] = await pgx.admin
          .select({
            plan: actions.plannedChecks,
            v: actions.verificationStatus,
            org: actions.orgId,
          })
          .from(actions)
          .where(sql`${actions.id} = ${id}`);
        expect(row).toEqual({ plan: [], v: "NOT_CHECKED", org: t.org });
      }
    },
  );

  it('an older row whose stored plan is ["http_check"] keeps being served as it was stored', async () => {
    const a = await tenant("CoA");
    const b = await tenant("CoB");
    for (const x of [a, b]) {
      const id = await settled(x.t, CHECKS.check_status_only, before);
      expect(await receipt(x.key, id)).toMatchObject({ planned_checks: ["http_check"] });
    }
  });
});
