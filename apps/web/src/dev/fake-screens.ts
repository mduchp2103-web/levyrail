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
    symbol: "USDC (fake)",
    decimals: FAKE_TOKEN_PRECISION,
    testnet: false,
  },
  {
    network: "eip155:84532",
    asset: "0x00000000000000000000000000000000000a55e2",
    symbol: "USDC (fake)",
    decimals: FAKE_TOKEN_PRECISION,
    testnet: true,
  },
];

const problem = (status: number, code: string) => new ApiProblem({ status, code });
const later = <T>(answer: () => T): Promise<T> => Promise.resolve().then(answer);
const amount = (v: unknown) => v === null || (typeof v === "string" && ATOMIC.test(v));
const EVENTS = ["anomaly_alert", "kill_switch_on", "verification_mismatch"];

function validSettings(b: NotificationSettingsInput | undefined): boolean {
  if (b === undefined || typeof b.chat_enabled !== "boolean" || !Array.isArray(b.destinations))
    return false;
  const c = b.chat_ceiling;
  if (
    c !== null &&
    !(
      /^(0|[1-9][0-9]{0,18})$/.test(c.amount_micros) &&
      BigInt(c.amount_micros) <= MAX_MICROS &&
      /^[A-Z]{3}$/.test(c.currency)
    )
  )
    return false;
  return b.destinations.every(
    (d) =>
      typeof d.enabled === "boolean" &&
      ["telegram", "slack", "email"].includes(d.channel) &&
      d.destination.trim() !== "" &&
      d.events.length > 0 &&
      d.events.every((e) => EVENTS.includes(e)),
  );
}

function validWallet(b: SetWalletLimit | undefined): boolean {
  return (
    b !== undefined &&
    typeof b.asset === "string" &&
    typeof b.wallet === "string" &&
    FAKE_ASSETS.some((a) => a.network === b.network && a.asset === b.asset.toLowerCase()) &&
    ADDRESS.test(b.wallet) &&
    amount(b.max_per_payment) &&
    amount(b.max_per_day) &&
    amount(b.max_per_month) &&
    (b.allowed_recipients === null ||
      (Array.isArray(b.allowed_recipients) && b.allowed_recipients.every((r) => ADDRESS.test(r))))
  );
}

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
  const inAnHour = () => new Date(now().getTime() + 3_600_000).toISOString();

  return [
    [
      "GET",
      /^\/v1\/budget$/,
      (query) =>
        later(() => {
          const { budget } = org();
          const currency = new URLSearchParams(query).get("currency");
          if (currency !== null && currency !== budget.currency) throw problem(404, "not_found");
          return structuredClone(budget);
        }),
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
          const b = body as NotificationSettingsInput | undefined;
          if (b === undefined || !validSettings(b)) throw problem(400, "validation_failed");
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
          const email = (body as { email?: unknown } | undefined)?.email;
          if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+$/.test(email))
            throw problem(400, "validation_failed");
          return { expires_at: inAnHour() };
        }),
    ],
    [
      "POST",
      /^\/v1\/chat\/links$/,
      () =>
        later(
          () => (
            org(),
            { code: `FAKE-${String(++serial).padStart(4, "0")}`, expires_at: inAnHour() }
          ),
        ),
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
          if (c.state === "revoked") throw problem(409, "conflict");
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
          const b = body as SetWalletLimit | undefined;
          if (b === undefined || !validWallet(b)) throw problem(400, "validation_failed");
          const key = {
            network: b.network,
            asset: b.asset.toLowerCase(),
            wallet: b.wallet.toLowerCase(),
          };
          const same = (w: WalletLimit) =>
            w.network === key.network && w.asset === key.asset && w.wallet === key.wallet;
          const old = o.wallets.find(same);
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
          };
          if (old === undefined) o.wallets.push(saved);
          else o.wallets[o.wallets.indexOf(old)] = saved;
          return structuredClone(saved);
        }),
    ],
  ];
}
