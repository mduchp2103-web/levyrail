/**
 * Local development only, like fake-client.ts (which is its only importer): per-org sample answers
 * for the budget, notification, chat and wallet screens, so each can be opened in its loaded
 * state. The org is the signed-in one, never a request field (hard rule 2); an id of another org
 * is the generic 404. Amounts are the API's digit strings, never a `number` (hard rule 1).
 */
import { ApiProblem } from "../api.js";
import type { BudgetStatus } from "../budget.js";
import type {
  ChatIdentity,
  NotificationSettings,
  NotificationSettingsInput,
} from "../notifications.js";
import { MAX_MICROS } from "../notifications.js";
import {
  ADDRESS,
  ATOMIC,
  type SetWalletLimit,
  type WalletAsset,
  type WalletLimit,
} from "../wallets.js";

export interface FakeScreensOrg {
  readonly orgId: string;
  readonly budget: BudgetStatus;
  readonly notifications: NotificationSettings;
  readonly chats: ChatIdentity[];
  readonly wallets: WalletLimit[];
}
type Answer = (id: string, body: unknown) => Promise<unknown>;

/**
 * Made-up tokens the fake accepts, shaped like ADR-009 §2.3 assets. Not registry data: the real
 * contract addresses and decimals live only in packages/assets/registry/assets.yaml (the source
 * scan of packages/assets enforces that), so these addresses are invented and the precision is
 * the fake's own.
 */
const FAKE_TOKEN_PRECISION = 6;
export const FAKE_ASSETS: readonly [mainnet: WalletAsset, testnet: WalletAsset] = [
  {
    network: "eip155:8453",
    asset: "0x00000000000000000000000000000000000a55e1",
    symbol: "USDC",
    decimals: FAKE_TOKEN_PRECISION,
    testnet: false,
  },
  {
    network: "eip155:84532",
    asset: "0x00000000000000000000000000000000000a55e2",
    symbol: "USDC",
    decimals: FAKE_TOKEN_PRECISION,
    testnet: true,
  },
];

const problem = (status: number, code: string) => new ApiProblem({ status, code });
const later = <T>(answer: () => T): Promise<T> => Promise.resolve().then(answer);

/** §1.7: one `{path, message}` per refused field, paths spelled as the API spells them (`$.a[0].b`). */
type Issue = { path: string; message: string };
function invalid(errors: readonly Issue[]): ApiProblem {
  const p = { status: 400, code: "validation_failed", errors };
  return new ApiProblem(p);
}
function check(errors: readonly Issue[]): void {
  if (errors.length > 0) throw invalid(errors);
}
type Body = Record<string, unknown>;
const isBody = (v: unknown): v is Body => typeof v === "object" && v !== null && !Array.isArray(v);
/** The request schemas are strict: a field they do not name is refused (§4.14, §4.15). */
function onlyKnown(b: Body, keys: readonly string[], at: string, out: Issue[]): void {
  for (const k of Object.keys(b))
    if (!keys.includes(k)) out.push({ path: `${at}.${k}`, message: "unknown field" });
}
/** A body is an object with no field the route does not know, before anything reads it. */
function bodyOf(body: unknown, keys: readonly string[]): Body {
  if (!isBody(body)) throw invalid([{ path: "$", message: "an object" }]);
  const out: Issue[] = [];
  onlyKnown(body, keys, "$", out);
  check(out);
  return body;
}

const amount = (v: unknown) => v === null || (typeof v === "string" && ATOMIC.test(v));
const EVENTS = ["anomaly_alert", "kill_switch_on", "verification_mismatch", "weekly_report"];
const MICROS = /^(0|[1-9][0-9]{0,29})$/;
const CURRENCY = /^[A-Z]{3}$/;
/** zod's `z.email()` pattern, the contract's check of an address (CreateEmailCheckRequest). */
const EMAIL =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;
const isEmail = (v: unknown) => typeof v === "string" && v.length <= 254 && EMAIL.test(v);
/** The form of a destination per channel, as in packages/contracts/src/api/chat.ts. */
const FORM: Record<string, (d: string) => boolean> = {
  telegram: (d) => /^-?[1-9][0-9]{0,19}$/.test(d),
  slack: (d) => /^[CG][A-Z0-9]{8,20}$/.test(d),
  email: isEmail,
};

function settingsIssues(b: Body): Issue[] {
  const out: Issue[] = [];
  const bad = (path: string, message: string) => out.push({ path, message });
  if (typeof b["chat_enabled"] !== "boolean") bad("$.chat_enabled", "a boolean");
  const c = b["chat_ceiling"];
  if (c !== null) {
    if (!isBody(c) || typeof c["amount_micros"] !== "string" || typeof c["currency"] !== "string")
      bad("$.chat_ceiling", "null, or a string amount_micros and currency");
    else {
      onlyKnown(c, ["amount_micros", "currency"], "$.chat_ceiling", out);
      if (!MICROS.test(c["amount_micros"]) || BigInt(c["amount_micros"]) > MAX_MICROS)
        bad("$.chat_ceiling.amount_micros", "an integer string of at most 2^63 - 1");
      if (!CURRENCY.test(c["currency"])) bad("$.chat_ceiling.currency", "three capitals");
    }
  }
  const ds = b["destinations"];
  if (!Array.isArray(ds) || ds.length > 20) bad("$.destinations", "a list of at most 20");
  else
    ds.forEach((d: unknown, i) => {
      const at = `$.destinations[${String(i)}]`;
      if (!isBody(d)) return bad(at, "an object");
      onlyKnown(d, ["channel", "destination", "events", "enabled"], at, out);
      if (typeof d["enabled"] !== "boolean") bad(`${at}.enabled`, "a boolean");
      const form = typeof d["channel"] === "string" ? FORM[d["channel"]] : undefined;
      if (form === undefined) bad(`${at}.channel`, "telegram, slack or email");
      else if (typeof d["destination"] !== "string" || !form(d["destination"]))
        bad(`${at}.destination`, "not a destination of this channel");
      const ev: unknown = d["events"];
      if (
        !Array.isArray(ev) ||
        ev.length === 0 ||
        !ev.every((e) => typeof e === "string" && EVENTS.includes(e)) ||
        new Set(ev).size !== ev.length
      )
        bad(`${at}.events`, "1 to 4 events, each once");
      // As the contract (ADR-027 §2.4): the weekly report goes by e-mail only.
      else if (d["channel"] !== "email" && ev.includes("weekly_report"))
        bad(`${at}.events`, "weekly_report is for an email destination");
    });
  return out;
}

const WALLET_KEYS = [
  "network",
  "asset",
  "wallet",
  "max_per_payment",
  "max_per_day",
  "max_per_month",
  "allowed_recipients",
  "if_version",
] as const;
/** A stored limit's version (ADR-009a §2.1): 1 when created, +1 on every save, a 32-bit integer. */
const isVersion = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 2147483647;
const isAddress = (v: unknown): v is string => typeof v === "string" && ADDRESS.test(v);

function walletIssues(b: Body): Issue[] {
  const out: Issue[] = [];
  const bad = (path: string, message: string) => out.push({ path, message });
  const { network, asset, wallet } = b;
  if (
    !isAddress(asset) ||
    !FAKE_ASSETS.some((a) => a.network === network && a.asset === asset.toLowerCase())
  )
    bad("$.asset", "not an asset of the closed list for this network");
  if (!isAddress(wallet)) bad("$.wallet", "0x and 40 hex digits");
  for (const k of ["max_per_payment", "max_per_day", "max_per_month"] as const)
    if (!amount(b[k])) bad(`$.${k}`, "null or an atomic integer string");
  const r = b["allowed_recipients"];
  if (r !== null) {
    if (!Array.isArray(r) || r.length > 100 || !r.every(isAddress))
      bad("$.allowed_recipients", "null or at most 100 addresses");
    else if (new Set(r.map((x) => x.toLowerCase())).size !== r.length)
      bad("$.allowed_recipients", "a recipient is listed once");
  }
  // Required (ADR-009a §2.2): null creates the row only, a version replaces only that version.
  if (b["if_version"] !== null && !isVersion(b["if_version"]))
    bad("$.if_version", "null or a version: an integer from 1");
  return out;
}
const order = (w: WalletLimit) => [w.network, w.asset, w.wallet].join(" ");

/** Routes in the shape of fake-client.ts; `signedIn` is the org of the session, or null. */
export function fakeScreenRoutes(
  seed: readonly FakeScreensOrg[],
  signedIn: () => string | null,
  now: () => Date,
): [string, RegExp, Answer][] {
  const orgs = structuredClone(seed);
  let serial = 0;
  const org = (): FakeScreensOrg => {
    const found = orgs.find((o) => o.orgId === signedIn());
    if (found === undefined) throw problem(401, "unauthorized");
    return found;
  };
  const chat = (id: string): ChatIdentity => {
    const found = org().chats.find((c) => c.id === id);
    if (found === undefined) throw problem(404, "not_found");
    return found;
  };
  const next = () => `00000000-0000-4000-8000-${(0xc00 + ++serial).toString(16).padStart(12, "0")}`;
  const after = (minutes: number) => new Date(now().getTime() + minutes * 60_000).toISOString();

  return [
    [
      "GET",
      /^\/v1\/budget$/,
      (query) =>
        later(() => {
          const { budget } = org();
          const asked = new URLSearchParams(query).getAll("currency");
          if (asked.length > 1 || asked.some((c) => !CURRENCY.test(c)))
            throw invalid([{ path: "$.currency", message: "one code of three capitals" }]);
          const [currency] = asked;
          if (currency !== undefined && currency !== budget.currency)
            throw problem(404, "not_found");
          return structuredClone(budget);
        }),
    ],
    // Nothing waits for an owner in the samples (ADR-004d); the two decisions have no fake.
    [
      "GET",
      /^\/v1\/budget\/open$/,
      () => later(() => ({ blocks: [], held: [], next_cursor: null })),
    ],
    [
      "GET",
      /^\/v1\/notifications\/settings$/,
      () => later(() => structuredClone(org().notifications)),
    ],
    [
      "PUT",
      /^\/v1\/notifications\/settings$/,
      (_, body) =>
        later(() => {
          const o = org();
          const raw = bodyOf(body, ["chat_enabled", "chat_ceiling", "destinations"]);
          check(settingsIssues(raw));
          const b = raw as unknown as NotificationSettingsInput;
          const settings: NotificationSettings = {
            chat_enabled: b.chat_enabled,
            chat_ceiling: b.chat_ceiling,
            destinations: b.destinations.map((d) => ({ ...d, id: next() })),
          };
          Object.assign(o, { notifications: settings });
          return structuredClone(settings);
        }),
    ],
    [
      "POST",
      /^\/v1\/notifications\/email-checks$/,
      (_, body) =>
        later(() => {
          org();
          if (!isEmail(bodyOf(body, ["email"])["email"]))
            throw invalid([{ path: "$.email", message: "an e-mail address" }]);
          return { expires_at: after(24 * 60) };
        }),
    ],
    [
      "POST",
      /^\/v1\/chat\/links$/,
      (_, body) =>
        later(() => {
          org();
          const { provider } = bodyOf(body, ["provider"]);
          if (provider !== "telegram" && provider !== "slack")
            throw invalid([{ path: "$.provider", message: "telegram or slack" }]);
          // 10 characters of Crockford's base-32 (no I, L, O, U), valid 10 minutes (§4.15).
          return { code: `FAKE${String(++serial).padStart(6, "0")}`, expires_at: after(10) };
        }),
    ],
    [
      "GET",
      /^\/v1\/chat\/identities$/,
      () => later(() => ({ identities: structuredClone(org().chats) })),
    ],
    [
      "POST",
      /^\/v1\/chat\/identities\/([^/]+)\/confirm$/,
      (id) =>
        later(() => {
          const c = chat(id);
          // Not pending is the same generic 404 as not the caller's or unknown (§4.15).
          if (c.state !== "pending") throw problem(404, "not_found");
          c.state = "live";
          return structuredClone(c);
        }),
    ],
    [
      "DELETE",
      /^\/v1\/chat\/identities\/([^/]+)$/,
      (id) =>
        later(() => {
          const c = chat(id);
          if (c.state !== "revoked")
            Object.assign(c, { state: "revoked", revoked_at: now().toISOString() });
          return structuredClone(c);
        }),
    ],
    [
      "GET",
      /^\/v1\/wallets\/limits$/,
      () =>
        later(() => ({
          data: structuredClone(org().wallets),
          more: false,
          assets: structuredClone(FAKE_ASSETS),
        })),
    ],
    [
      "PUT",
      /^\/v1\/wallets\/limits$/,
      (_, body) =>
        later(() => {
          const o = org();
          const raw = bodyOf(body, WALLET_KEYS);
          check(walletIssues(raw));
          const b = raw as unknown as SetWalletLimit;
          const key = {
            network: b.network,
            asset: b.asset.toLowerCase(),
            wallet: b.wallet.toLowerCase(),
          };
          const same = (w: WalletLimit) =>
            w.network === key.network && w.asset === key.asset && w.wallet === key.wallet;
          const old = o.wallets.find(same);
          // ADR-009a §2.2: checked after the body, before anything is written; the problem names
          // no value of the stored row.
          if (b.if_version === null ? old !== undefined : old?.version !== b.if_version)
            throw problem(409, "version_conflict");
          const saved: WalletLimit = {
            ...key,
            max_per_payment: b.max_per_payment,
            max_per_day: b.max_per_day,
            max_per_month: b.max_per_month,
            allowed_recipients: b.allowed_recipients?.map((r) => r.toLowerCase()) ?? null,
            totals: old?.totals ?? {
              held_today: "0",
              spent_today: "0",
              held_this_month: "0",
              spent_this_month: "0",
            },
            updated_at: now().toISOString(),
            version: old === undefined ? 1 : old.version + 1,
          };
          if (old === undefined) o.wallets.push(saved);
          else o.wallets[o.wallets.indexOf(old)] = saved;
          // Ordered by network, asset and wallet (§4.14).
          o.wallets.sort((x, y) => (order(x) < order(y) ? -1 : order(x) > order(y) ? 1 : 0));
          return structuredClone(saved);
        }),
    ],
  ];
}
