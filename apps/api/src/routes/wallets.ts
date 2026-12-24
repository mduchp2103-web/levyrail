// The limits of an x402 wallet (docs/api-spec-v1.md §4.14; ADR-009 §2.7): two session routes of a
// person of the org. An agent key can never raise its own limit: a key is `403`, and the org and the
// user come from the session, never from the request (hard rule 2). Amounts are atomic strings in
// and out and `bigint` between (never a `number`, never a cost). The comparison against a limit is
// the database's (`wallet_hold()`); nothing here repeats it.
import { SetWalletLimitRequest, WalletLimit, WalletLimitList } from "@levyrail/contracts/api";
import {
  WalletLimitInvalid,
  WalletVersionConflict,
  type WalletLimit as StoredWalletLimit,
  listWalletLimits,
  putWalletLimit,
  withOrg,
} from "@levyrail/db";
import { x402AssetList, x402AssetOf } from "@levyrail/x402-payment";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { signedInPerson } from "./person-session.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "./actions.js";

/** 100 recipients of 44 characters and the rest of the object fit well below this. */
const MAX_BODY = 16 * 1024;
const LIST_MAX = 100;

const text = (v: bigint | null): string | null => (v === null ? null : v.toString());

function body(w: StoredWalletLimit): WalletLimit {
  const out = WalletLimit.safeParse({
    network: w.network,
    asset: w.asset,
    wallet: w.wallet,
    max_per_payment: text(w.maxPerPayment),
    max_per_day: text(w.maxPerDay),
    max_per_month: text(w.maxPerMonth),
    allowed_recipients: w.allowedRecipients,
    totals: {
      held_today: w.totals.heldToday.toString(),
      spent_today: w.totals.spentToday.toString(),
      held_this_month: w.totals.heldThisMonth.toString(),
      spent_this_month: w.totals.spentThisMonth.toString(),
    },
    updated_at: w.updatedAt.toISOString(),
    version: w.version,
  });
  // The answer must match its contract: a mismatch is an error, never a wrong body.
  if (!out.success) throw new Error("a wallet limit does not match its contract");
  return out.data;
}

export function registerWalletRoutes(app: Hono<Env>, deps: ApiDeps): void {
  app.get("/v1/wallets/limits", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: false });
    if (state instanceof Response) return state;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const { orgId } = state.session;
    const rows = await withOrg(deps.db, orgId, (tx) => listWalletLimits(tx, orgId, LIST_MAX));
    // The closed list `PUT` accepts, so a client offers only those and shows amounts in decimals.
    const assets = x402AssetList().map((x) => ({
      network: x.network,
      asset: x.asset,
      symbol: x.symbol,
      decimals: x.decimals,
      testnet: x.testnet,
    }));
    const out = WalletLimitList.safeParse({ data: rows.data.map(body), more: rows.more, assets });
    if (!out.success) throw new Error("the wallet limits do not match their contract");
    return c.json(out.data, 200);
  });

  app.put("/v1/wallets/limits", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    // ADR-017 §2.2: setting a wallet limit needs `admin`, read before the body (spec §6.3b).
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    const { orgId, userId } = state.session;

    const tooLarge = () => problemResponse(c, "validation_failed", { detail: "body too large" });
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return tooLarge();
    const raw = await readBounded(c.req.raw, MAX_BODY);
    if (raw === null) return tooLarge();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const input = checkBody(SetWalletLimitRequest, json);
    if (input instanceof Response) return input;

    // The closed list is this route's (ADR-009 §2.3): the database checks the form only.
    const asset = input.asset.toLowerCase();
    if (x402AssetOf(input.network, asset) === null)
      return problemResponse(c, "validation_failed", {
        detail: "the network or the asset is not on the list",
      });
    const key = { network: input.network, asset, wallet: input.wallet.toLowerCase() };
    const limit = (v: string | null): bigint | null => (v === null ? null : BigInt(v));

    try {
      // `created` comes from the event of this very write (201 for the first row of a wallet, 200
      // for a replacement; §4.14): no read before it, so no race and no limit of 100 wallets.
      // The version is the one the person saw (ADR-009a §2.2), checked under the row lock in the
      // writing transaction; `null` creates only. It is always passed, never left out.
      const { limit: set, created } = await putWalletLimit(
        deps.db,
        orgId,
        userId,
        {
          ...key,
          maxPerPayment: limit(input.max_per_payment),
          maxPerDay: limit(input.max_per_day),
          maxPerMonth: limit(input.max_per_month),
          allowedRecipients: input.allowed_recipients?.map((a) => a.toLowerCase()) ?? null,
        },
        input.if_version,
      );
      return c.json(body(set), created ? 201 : 200);
    } catch (e) {
      if (e instanceof WalletLimitInvalid)
        return problemResponse(c, "validation_failed", { detail: e.reason });
      // Another save of this wallet came first (ADR-009a §2.2): nothing was written. The problem
      // names no value of the stored row; the person reloads and decides again.
      if (e instanceof WalletVersionConflict) return problemResponse(c, "version_conflict");
      throw e;
    }
  });
}
