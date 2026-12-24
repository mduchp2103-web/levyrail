// A small, strict stand-in for the Levyrail API of docs/api-spec-v1.md (§1, §3, §4), for the SDKs,
// the MCP server and the n8n node to run the sample workflow against: propose, approve (a human
// key), take the execution token, report the result, read the status and the receipt. It keeps
// everything in memory, speaks real HTTP on the loopback interface, parses every request with the
// schemas of @levyrail/contracts (and the payload with the adapters of @levyrail/actions-core) and
// checks each of its own answers with the schemas, so it can only say what the contract allows.
//
// It is NOT the API: one org, no database, no policy language (the decision is a setting), no
// verification run, no kill switch to set. Faults can be injected (503, 429, a dropped connection,
// a connection dropped after the work, a slow answer) to exercise the retry rule of spec §1.8.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AdapterPayloadError,
  PayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
  customAdapter,
  httpRequestAdapter,
  proposeFingerprint,
  type Adapter,
} from "../../../packages/actions-core/src/index.js";
import {
  CONNECTOR_CHECK,
  discordPostMessageAdapter,
  gmailSendMessageAdapter,
  judgeStripeRefund,
  mailchimpCreateCampaignAdapter,
  notionCreatePageAdapter,
  notionUpdatePageAdapter,
  shopifyRefundAdapter,
  slackPostMessageAdapter,
  stripeRefundAdapter,
  teamsPostMessageAdapter,
  woocommerceCreateProductAdapter,
  woocommerceRefundOrderAdapter,
  type ConnectorRead,
  type StripeRefundObject,
} from "../../../packages/connectors-verified/src/index.js";
import * as api from "../../../packages/contracts/src/api/index.js";
import {
  CancelActionRequest,
  CancelActionResponse,
  DecisionRequest,
  DecisionResponse,
  Problem,
  type ProblemCode,
  normalizeText,
  parseAgentIdempotencyKey,
  parseIdempotencyKey,
  problem,
  requestFingerprint,
} from "../../../packages/contracts/src/index.js";

type Decision = "ALLOW" | "REQUIRE_APPROVAL" | "DENY";
type Kind = "agent" | "human";
/** `drop`: no work, no answer. `drop_after`: the work is done, the answer is lost (§1.8). */
type Fault = "503" | "429" | "drop" | "drop_after" | "slow";
const FAULTS: readonly Fault[] = ["503", "429", "drop", "drop_after", "slow"];

export interface MockOptions {
  /** What the policy answers every proposal. Default `REQUIRE_APPROVAL` (the org has no policy). */
  readonly decision?: Decision;
  /** The org's one budget, limit in micro-units. Default 10 USD. */
  readonly budget?: { readonly currency: string; readonly limitMicros: bigint };
  /** Actions the org may create per UTC day (spec §6.5). Default 100. */
  readonly dailyActions?: number;
  /** Verifications the org may create per UTC day (spec §6.5, ADR-032 §3.8). Default 20. */
  readonly dailyVerifications?: number;
  /**
   * `api_keys.limit` of `GET /v1/usage` (`LEVYRAIL_FREE_MAX_KEYS`, ADR-032 §3.8): 1 to 1000, default
   * 10. `api_keys.live` is the keys that have called this mock so far, so it grows during a test.
   */
  readonly maxLiveKeys?: number;
  readonly now?: () => Date;
}
/** A Stripe refund the mock holds: the minor unit as text, Unix seconds, as Stripe writes them. */
export interface SeedRefund {
  readonly id: string;
  readonly payment_intent?: string;
  readonly charge?: string;
  readonly amount: string;
  readonly currency: string;
  readonly status: "succeeded" | "pending" | "failed" | "canceled";
  readonly created: number;
}
export interface Injection {
  /** Only requests whose `METHOD path` matches. Default: every request. */
  readonly match?: RegExp;
  readonly fault: Fault;
  /** How many requests it spoils. Default 1. */
  readonly times?: number;
}
export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
}

/**
 * A key of the documented shape (spec §1.2, `lr_test_<8>_<43>`). The API cannot tell a key's kind
 * from its text; the mock reads it from the 8 public characters: `agent` or `human`, then 3 digits.
 * Each key is its own principal (one agent, or one person), all of one org.
 */
export const mockKey = (kind: Kind, n: number): string =>
  `lr_test_${kind}${String(n).padStart(3, "0")}_${"k".repeat(42)}A`;
const KEY = /^lr_test_(agent|human)[0-9]{3}_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
/** The scopes of each kind of key, as apps/api gives them (spec §1.3). */
export const MOCK_SCOPES: Record<Kind, readonly string[]> = {
  agent: ["actions:write", "actions:read", "receipts:read"],
  human: ["actions:read", "receipts:read", "approvals:decide"],
};
/**
 * The verifiable types the mock knows (ADR-032 §3.2): their provider and their object rule. Any
 * other type, `http.request` and the reverse types among them, is `type_not_verifiable`.
 */
const VERIFIABLE: Readonly<Record<string, { provider: string; object: "caller" | "key" }>> = {
  "notion.create_page": { provider: "notion", object: "caller" },
  "slack.post_message": { provider: "slack", object: "caller" },
  "shopify.update_product": { provider: "shopify", object: "key" },
  // decision A (maintainer 8004992070; C1's declarations, #1949): a product and an article are
  // found by key, a refund by the id the caller reports
  "shopify.publish_product": { provider: "shopify", object: "key" },
  "shopify.publish_article": { provider: "shopify", object: "key" },
  "shopify.refund_order": { provider: "shopify", object: "caller" },
};
/**
 * The fields the adapter's `prepare` takes for a type found by key
 * (packages/connectors-verified/src/shopify-publish-content.ts), each required, `account` aside.
 * Their formats (`shop`, `blog_id`, `handle`, `title`) are not checked here.
 */
const KEY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "shopify.publish_product": ["shop", "handle", "title"],
  "shopify.publish_article": ["shop", "blog_id", "handle", "title"],
};
/**
 * The key a type found by key is read by (spec §4.20): the payload's `handle`, and for an article
 * `<blog_id>/<handle>`, since a handle is unique only within its blog. Null when it is missing.
 */
function objectKeyOf(type: string, expected: Readonly<Record<string, unknown>>): string | null {
  const handle = expected["handle"];
  if (typeof handle !== "string" || handle === "") return null;
  if (type !== "shopify.publish_article") return handle;
  const blog = expected["blog_id"];
  return typeof blog === "string" && blog !== "" ? `${blog}/${handle}` : null;
}
/** The org's one connector account per provider; any other id is `404` (rule 2). */
const MOCK_ACCOUNTS: Readonly<Record<string, string>> = {
  notion: "01900000-0000-7000-8000-0000000000b1",
  slack: "01900000-0000-7000-8000-0000000000b2",
  shopify: "01900000-0000-7000-8000-0000000000b3",
};
/** A JWS-shaped value: the mock signs nothing (ADR-032 §3.6 is the signer's). */
const MOCK_JWS = "eyJhbGciOiJFZERTQSJ9.eyJtb2NrIjp0cnVlfQ.bW9jaw";
const ORG = "01900000-0000-7000-8000-00000000000a";
const PUBLIC_ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = 86_400_000;
const SYSTEM = { kind: "system", id: null } as const;
const OFF = { state: "off" } as const;
const OFF_SINCE = { state: "off", since: null } as const;
const HIDDEN = { detail: "The resource does not exist or is not visible to this key." };
const OUTCOME = { succeeded: "SUCCEEDED", failed: "FAILED", unknown: "UNKNOWN" } as const;
/** A stable UUID (v8, RFC 9562) for a principal, from its key. */
const idOf = (key: string): string => {
  const h = createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const registry = createRegistry([
  customAdapter,
  httpRequestAdapter,
  stripeRefundAdapter,
  shopifyRefundAdapter,
  notionUpdatePageAdapter,
  mailchimpCreateCampaignAdapter,
  slackPostMessageAdapter,
  discordPostMessageAdapter,
  teamsPostMessageAdapter,
  woocommerceRefundOrderAdapter,
  woocommerceCreateProductAdapter,
  gmailSendMessageAdapter,
]);
const money = (m: bigint, basis: string) => ({ state: "known", amount_micros: String(m), basis });
const na = (note: string) => ({ state: "not_applicable", note });
const sum = (items: readonly { amount_micros: string }[]) =>
  items.reduce((s, i) => s + BigInt(i.amount_micros), 0n);

const REFUND_STATUS = ["succeeded", "pending", "failed", "canceled"];
/** The body of `/__mock/stripe-refunds`: a list of refunds, or null when it is not one. */
function seedRefunds(body: unknown): SeedRefund[] | null {
  if (!Array.isArray(body)) return null;
  const text = (v: unknown): v is string => typeof v === "string" && v !== "";
  const out: SeedRefund[] = [];
  for (const r of body as (Record<string, unknown> | null)[]) {
    if (
      typeof r !== "object" ||
      r === null ||
      !text(r.id) ||
      !(typeof r.amount === "string" && /^(0|[1-9][0-9]{0,18})$/.test(r.amount)) ||
      !(typeof r.currency === "string" && /^[A-Za-z]{3}$/.test(r.currency)) ||
      !REFUND_STATUS.includes(r.status as string) ||
      !Number.isSafeInteger(r.created) ||
      !(r.payment_intent === undefined || text(r.payment_intent)) ||
      !(r.charge === undefined || text(r.charge))
    )
      return null;
    out.push(r as unknown as SeedRefund);
  }
  return out;
}

class Refusal extends Error {
  constructor(
    readonly code: ProblemCode,
    readonly extra: Parameters<typeof problem>[1] = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(code);
  }
}
interface Issue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}
const invalid = (issues: readonly Issue[]) =>
  new Refusal("validation_failed", {
    errors: issues.map((i) => ({ path: `/${i.path.map(String).join("/")}`, message: i.message })),
  });
type Parsed<T> = { success: true; data: T } | { success: false; error: { issues: Issue[] } };
const parse = <T>(schema: { safeParse(v: unknown): Parsed<T> }, v: unknown): T => {
  const r = schema.safeParse(v);
  if (!r.success) throw invalid(r.error.issues);
  return r.data;
};

interface Event {
  readonly axis: "authorization" | "execution" | "verification";
  readonly from: string;
  readonly to: string;
  readonly actor: { readonly kind: "user" | "agent" | "system"; readonly id: string | null };
  readonly source: string;
  readonly reason: string | null;
  readonly occurred_at: string;
}
type Item = Omit<api.ReportedCostItem, "usage"> & { status: "recorded" | "duplicate" };
interface Action {
  readonly id: string;
  readonly operationId: string;
  readonly ownerKey: string;
  readonly adapter: Adapter;
  readonly snapshot: ReturnType<typeof actionSnapshot>["snapshot"];
  readonly hash: string;
  readonly estimate: bigint;
  readonly createdAt: number;
  readonly events: Event[];
  authorization: string;
  execution: string;
  /** The verifier's word (F1): only a `stripe.refund` is read back by the mock. */
  verification: string;
  verified?: { result: "pass" | "fail" | "unknown"; evidence: Record<string, unknown>; at: string };
  closedAt: string | null;
  approval?: { userId: string; answer: DecisionResponse };
  token?: { key: string; answer: api.ExecutionTokenResponse; issuedAt: string; expired: boolean };
  report?: { key: string; fingerprint: string; answer: api.ReportResultResponse };
  reported?: {
    outcome: string;
    late: boolean;
    external_action_id: string | null;
    reported_at: string;
  };
  items?: Item[];
  resolution?: { name: string; answer: api.ResolveUnknownResponse };
}

export class MockLevyrail {
  readonly requests: Seen[] = [];
  readonly actions = new Map<string, Action>();
  private readonly proposals = new Map<string, { fingerprint: string; body: unknown }>();
  private readonly providerRequests = new Set<string>();
  private readonly injections: { rule: Injection; left: number }[] = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private server: Server | undefined;
  private readonly decision: Decision;
  private readonly budget: { readonly currency: string; readonly limitMicros: bigint };
  private readonly dailyActions: number;
  private readonly dailyVerifications: number;
  private readonly maxLiveKeys: number;
  /**
   * The keys that have called this mock so far, each once: a well-formed key is a live key of the
   * one org (the route counts the org's unrevoked, unexpired rows). A first call sees 1, and the
   * count grows as other keys call: never a stable org count. Never echoed.
   */
  private readonly seenKeys = new Set<string>();
  private readonly now: () => Date;
  private spent = 0n;
  private blocked = false;

  constructor(options: MockOptions = {}) {
    this.decision = options.decision ?? "REQUIRE_APPROVAL";
    this.budget = options.budget ?? { currency: "USD", limitMicros: 10_000_000n };
    this.dailyActions = options.dailyActions ?? 100;
    this.dailyVerifications = options.dailyVerifications ?? 20;
    this.maxLiveKeys = options.maxLiveKeys ?? 10;
    // as the route at start-up: a limit the contract refuses fails here, not inside a handler
    if (!Number.isInteger(this.maxLiveKeys) || this.maxLiveKeys < 1 || this.maxLiveKeys > 1000)
      throw new RangeError("maxLiveKeys must be an integer from 1 to 1000");
    this.now = options.now ?? (() => new Date());
  }

  /** Listens on the loopback interface; resolves with the base URL. */
  async start(port = 0): Promise<string> {
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (res.headersSent) res.end();
        else this.send(res, 500, problem("internal"));
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    for (const timer of this.timers) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  /** Spoil the next requests that match. */
  inject(rule: Injection): void {
    this.injections.push({ rule, left: rule.times ?? 1 });
  }

  // ---------------------------------------------------------------------------------------------

  private iso(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }

  private send(res: ServerResponse, status: number, body: unknown, headers = {}): void {
    // a problem is held to the schema too, so the mock cannot invent a code or a status
    const type = status >= 400 ? "application/problem+json" : "application/json";
    if (status >= 400) Problem.parse(body);
    res.writeHead(status, { "Content-Type": type, ...headers });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://mock");
    const method = req.method ?? "GET";
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    let badJson = false;
    try {
      body = raw === "" ? undefined : JSON.parse(raw);
    } catch {
      badJson = true;
    }
    if (url.pathname.startsWith("/__mock/")) {
      this.control(res, method, url.pathname, body);
      return;
    }
    const headers = Object.entries(req.headers).map(([k, v]) => [k, v?.toString()] as const);
    const path = `${url.pathname}${url.search}`;
    this.requests.push({ method, path, headers: Object.fromEntries(headers), body });
    const at = `${method} ${url.pathname}`;
    const hit = this.injections.find((i) => i.left > 0 && (i.rule.match?.test(at) ?? true));
    if (hit !== undefined) hit.left -= 1;
    if (hit?.rule.fault === "drop") {
      req.socket.destroy();
      return;
    }
    if (hit?.rule.fault === "slow")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        this.timers.add(timer);
        timer.unref();
      });
    if (hit?.rule.fault === "drop_after") {
      // the work below is done as usual; whatever would be answered is not
      res.writeHead = () => res;
      res.end = (() => {
        req.socket.destroy();
        return res;
      }) as typeof res.end;
    }
    try {
      if (hit?.rule.fault === "503") throw new Refusal("service_unavailable");
      if (hit?.rule.fault === "429") throw new Refusal("rate_limited", {}, { "Retry-After": "1" });
      if (at === "GET /health") {
        res.writeHead(200).end();
        return;
      }
      // No credential (spec §6.6): a header that names someone is not read, and the same 404 for
      // anything not published, as the API answers it.
      if (method === "GET" && url.pathname.startsWith("/public/receipts/")) {
        const found = this.publicReceipts.get(url.pathname.slice("/public/receipts/".length));
        if (found === undefined)
          throw new Refusal("not_found", HIDDEN, { "Cache-Control": "no-store" });
        this.send(res, 200, found, { "Cache-Control": "no-store" });
        return;
      }
      const key = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const kind = KEY.exec(key)?.[1] as Kind | undefined;
      if (kind === undefined)
        throw new Refusal("unauthorized", {}, { "WWW-Authenticate": "Bearer" });
      // counted before the scope check: a well-formed key refused 403 forbidden_scope is still a live
      // key, as its row is in production (C4 on #2104)
      this.seenKeys.add(key);
      if (badJson) throw invalid([{ path: [], message: "the body is not JSON" }]);
      const idem = req.headers["idempotency-key"];
      const [status, answer] = this.route(method, url, key, kind, idem, body);
      this.send(res, status, answer);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      this.send(res, problem(e.code).status, problem(e.code, e.extra), e.headers);
    }
  }

  /** Control routes, for a client in another language: spoil requests, read what was sent. */
  private control(res: ServerResponse, method: string, path: string, body: unknown): void {
    if (method === "GET" && path === "/__mock/requests") {
      this.send(res, 200, this.requests);
      return;
    }
    if (method === "POST" && path === "/__mock/stripe-refunds") {
      const list = seedRefunds(body);
      if (list === null) {
        const errors = [
          { path: "/", message: "a list of refunds: id, amount, currency, status, created" },
        ];
        this.send(res, 400, problem("validation_failed", { errors }));
      } else {
        this.setStripeRefunds(list);
        res.writeHead(204).end();
      }
      return;
    }
    const { match, fault, times } = (body ?? {}) as Record<string, unknown>;
    if (method !== "POST" || path !== "/__mock/inject") {
      this.send(res, 404, problem("not_found"));
    } else if (
      !FAULTS.includes(fault as Fault) ||
      !(match === undefined || typeof match === "string") ||
      !(times === undefined || (Number.isInteger(times) && (times as number) > 0))
    ) {
      const errors = [{ path: "/fault", message: FAULTS.join(", ") }];
      this.send(res, 400, problem("validation_failed", { errors }));
    } else {
      let pattern: RegExp | undefined;
      try {
        pattern = match === undefined ? undefined : new RegExp(match);
      } catch {
        this.send(
          res,
          400,
          problem("validation_failed", { errors: [{ path: "/match", message: "not a pattern" }] }),
        );
        return;
      }
      this.inject({
        fault: fault as Fault,
        ...(pattern === undefined ? {} : { match: pattern }),
        ...(times === undefined ? {} : { times: times as number }),
      });
      res.writeHead(204).end();
    }
  }

  private route(
    method: string,
    url: URL,
    key: string,
    kind: Kind,
    idemHeader: string | undefined | string[],
    body: unknown,
  ): [number, unknown] {
    const idem = (): string => {
      // ADR-020 §2.1: an agent key's key must not start with `user:` (a person's namespace).
      const p = (kind === "agent" ? parseAgentIdempotencyKey : parseIdempotencyKey)(
        idemHeader?.toString(),
      );
      if (p.ok) return p.key;
      throw new Refusal(p.problem.code, p.problem.errors && { errors: p.problem.errors });
    };
    /** The generic 404 of §1.4: unknown, malformed, or another agent's. */
    const it = (): Action => {
      const id = url.pathname.split("/")[3] ?? "";
      const a = UUID.test(id) ? this.actions.get(id) : undefined;
      if (a === undefined || (kind === "agent" && a.ownerKey !== key))
        throw new Refusal("not_found", HIDDEN);
      this.tick(a);
      return a;
    };
    const ok = (v: unknown): [number, unknown] => [200, v];
    const routes: Record<string, [string[], () => [number, unknown]]> = {
      "POST /v1/actions": [["actions:write"], () => this.propose(key, idem(), body)],
      "GET /v1/actions": [["actions:read"], () => ok(this.list(url, key, kind))],
      "GET /v1/actions/{id}": [["actions:read"], () => ok(this.status(it()))],
      "GET /v1/actions/{id}/receipt": [["receipts:read"], () => ok(this.receipt(it()))],
      "POST /v1/actions/{id}/cancel": [
        ["actions:write", "approvals:decide"],
        () => this.cancel(it(), key, kind, body),
      ],
      "POST /v1/actions/{id}/undo": [
        ["actions:write", "approvals:decide"],
        () => {
          const k = idem();
          // a person's key is stored as `user:<user id>:<key>` within 255 characters (spec §1.6),
          // so it is refused with the other key errors, before the lookup
          if (kind === "human" && k.length > 213)
            throw invalid([
              { path: ["Idempotency-Key"], message: "1 to 213 characters for a person" },
            ]);
          // every undo the mock holds is refused, and a refusal stores no key to replay
          return this.undo(it(), kind, body);
        },
      ],
      "POST /v1/approvals/{id}/decision": [
        ["approvals:decide"],
        () => this.decide(it(), key, body),
      ],
      "POST /v1/actions/{id}/execution-token": [
        ["actions:write"],
        () => this.issueToken(idem(), it(), body),
      ],
      "POST /v1/actions/{id}/result": [["actions:write"], () => this.report(idem(), it(), body)],
      "POST /v1/actions/{id}/resolution": [
        ["approvals:decide"],
        () => this.resolve(it(), key, body),
      ],
      // ADR-032 §3.2 as amended: no scope of its own; an agent key with actions:write, a person's
      // key with approvals:decide (every person of the mock is an approver or above)
      "POST /v1/verifications": [
        ["actions:write", "approvals:decide"],
        () => {
          const k = idem();
          if (kind === "human" && k.length > 213)
            throw invalid([
              { path: ["Idempotency-Key"], message: "1 to 213 characters for a person" },
            ]);
          return this.verifyCreate(key, kind, k, body);
        },
      ],
      "GET /v1/verifications/{id}": [["actions:read"], () => ok(this.verifyGet(url, key, kind))],
      "GET /v1/budget": [["actions:read"], () => ok(this.getBudget(url))],
      "GET /v1/usage": [["actions:read"], () => ok(this.usage(kind))],
      "GET /v1/kill-switch": [
        ["actions:read"],
        () => ok(api.KillSwitchStatus.parse({ org: OFF_SINCE, api_keys: [], global: OFF })),
      ],
    };
    const template = url.pathname.replace(
      /^(\/v1\/(?:actions|approvals|verifications))\/[^/]+/,
      "$1/{id}",
    );
    const r = routes[`${method} ${template}`];
    if (r === undefined) throw new Refusal("not_found");
    // the scope first, then the kind (§1.2): with these keys, a scope is always what is missing
    if (!r[0].some((s) => MOCK_SCOPES[kind].includes(s))) throw new Refusal("forbidden_scope");
    return r[1]();
  }

  private event(
    a: Action,
    axis: Event["axis"],
    to: string,
    actor: Event["actor"],
    source: string,
    reason: string | null = null,
  ): void {
    a.events.push({ axis, from: a[axis], to, actor, source, reason, occurred_at: this.iso() });
    a[axis] = to;
  }

  /** What the clock has done since the last look: an offer ends, a token expires (ADR-007 §2.5). */
  private tick(a: Action): void {
    const now = this.now().getTime();
    const open = a.authorization === "PENDING" || a.authorization === "AUTHORIZED";
    if (open && a.execution === "NOT_STARTED" && Date.parse(a.snapshot.expires_at) <= now) {
      this.event(a, "authorization", "EXPIRED", SYSTEM, "expire", "approval offer expired");
      a.closedAt = this.iso();
    }
    if (a.token?.expired === false && Date.parse(a.token.answer.expires_at) <= now) {
      a.token.expired = true;
      if (a.execution === "DISPATCHING")
        this.event(a, "execution", "UNKNOWN", SYSTEM, "token_expiry", "token_expired");
    }
  }

  // ---------------------------------------------------------------------------------- propose

  private propose(key: string, idemKey: string, body: unknown): [number, unknown] {
    const req = parse(api.ProposeGenericActionRequest, body);
    const mode = req.execution_mode ?? "delegated";
    let fingerprint: string;
    try {
      fingerprint = proposeFingerprint({ ...req, execution_mode: mode });
    } catch {
      // a payload the canonical rules refuse: it matches no stored proposal
      fingerprint = requestFingerprint("POST", "/v1/actions", body);
    }
    // a replay is answered before any business check (§1.6), so also after the offer has ended
    const replay = this.proposals.get(`${key}|${idemKey}`);
    if (replay !== undefined) {
      if (replay.fingerprint !== fingerprint) throw new Refusal("idempotency_key_mismatch");
      return [200, replay.body];
    }
    const now = this.now().getTime();
    const today = this.iso().slice(0, 10);
    if (this.createdOn(today) >= this.dailyActions) {
      const left = Math.ceil((Date.parse(`${today}T00:00:00Z`) + DAY - now) / 1000);
      throw new Refusal("quota_exceeded", {}, { "Retry-After": String(left) });
    }
    const adapter = registry.resolve(req.type, mode);
    if ("refused" in adapter) throw new Refusal(adapter.refused);
    let prepared;
    try {
      prepared = adapter.prepare(canonicalPayload(req.payload));
    } catch (e) {
      if (!(e instanceof PayloadError || e instanceof AdapterPayloadError)) throw e;
      throw new Refusal("invalid_payload", { errors: [{ path: e.path, message: e.code }] });
    }
    const expires = Date.parse(req.expires_at);
    if (!(expires > now) || expires > now + 7 * DAY) throw new Refusal("invalid_expiry");
    const amount = BigInt(req.estimate.amount_micros);
    // a DENY takes no hold, so it is created whatever the budget says (§4.1)
    if (this.decision !== "DENY") {
      if (req.estimate.currency !== this.budget.currency) throw new Refusal("budget_unavailable");
      if (this.blocked) throw new Refusal("budget_blocked");
      if (amount > this.budget.limitMicros - this.spent - this.held())
        throw new Refusal("budget_exceeded");
    }
    let built;
    try {
      const declared = { state: "known", ...req.estimate, basis: "customer_estimate" } as const;
      built = actionSnapshot({
        action_type: req.type,
        execution_mode: "delegated",
        org_id: ORG,
        agent_id: idOf(key),
        payload_schema: prepared.payload_schema,
        payload: prepared.payload,
        target: prepared.target,
        estimate: adapter.estimate(prepared, declared),
        expires_at: new Date(expires).toISOString(),
      });
    } catch (e) {
      if (e instanceof AdapterPayloadError)
        throw new Refusal("invalid_payload", { errors: [{ path: e.path, message: e.code }] });
      if (!(e instanceof SnapshotError)) throw e;
      throw new Refusal("invalid_payload", { errors: [{ path: e.field, message: e.code }] });
    }
    const a: Action = {
      id: randomUUID(),
      operationId: randomUUID(),
      ownerKey: key,
      adapter,
      ...built,
      estimate: amount,
      createdAt: now,
      events: [],
      authorization: "PENDING",
      execution: "NOT_STARTED",
      verification: "NOT_CHECKED",
      closedAt: null,
    };
    this.actions.set(a.id, a);
    // the policy decides at propose, in the same transaction: ALLOW authorizes, DENY ends it
    if (this.decision !== "REQUIRE_APPROVAL") {
      const to = this.decision === "ALLOW" ? "AUTHORIZED" : "DENIED";
      this.event(a, "authorization", to, SYSTEM, "policy");
    }
    if (this.decision === "DENY") a.closedAt = this.iso();
    const answer = api.ProposeGenericActionResponse.parse({
      action_id: a.id,
      type: req.type,
      execution_mode: "delegated",
      snapshot_schema: a.snapshot.schema,
      snapshot_hash: a.hash,
      expires_at: a.snapshot.expires_at,
      policy: { version: this.decision === "REQUIRE_APPROVAL" ? null : 1, decision: this.decision },
    });
    this.proposals.set(`${key}|${idemKey}`, { fingerprint, body: answer });
    return [201, answer];
  }

  private createdOn(day: string): number {
    const all = [...this.actions.values()];
    return all.filter((a) => new Date(a.createdAt).toISOString().startsWith(day)).length;
  }

  // -------------------------------------------------------------------------------------- read

  private evidence(a: Action): "self_reported" | "verified" | null {
    if (a.verification === "VERIFIED") return "verified";
    const operator = a.events.some((e) => e.source === "operator");
    return a.report !== undefined || operator ? "self_reported" : null;
  }

  private status(a: Action): api.ActionStatusV1 {
    return api.ActionStatusV1.parse({
      action_id: a.id,
      type: a.snapshot.action_type,
      execution_mode: "delegated",
      sandbox: false,
      workflow_id: null,
      site_id: null,
      post_id: null,
      status: {
        authorization: a.authorization,
        execution: a.execution,
        verification: a.verification,
      },
      evidence_level: this.evidence(a),
      snapshot_hash: a.hash,
      expires_at: a.snapshot.expires_at,
      closed_at: a.closedAt,
      // the mock holds no undo: the three are always sent, as the API sends them (ADR-020 §3.6)
      undoes: null,
      undo: null,
      undone_by: null,
    });
  }

  private list(url: URL, key: string, kind: Kind): api.ListActionsResponse {
    const f = parse(api.ListActionsQuery, Object.fromEntries(url.searchParams));
    const limit = Number(f.limit ?? "25");
    const all = [...this.actions.values()]
      .filter((a) => kind === "human" || a.ownerKey === key)
      .map((a) => (this.tick(a), a))
      .filter((a) => (f.authorization_status ?? a.authorization) === a.authorization)
      .filter((a) => (f.execution_status ?? a.execution) === a.execution)
      .filter((a) => (f.type ?? a.snapshot.action_type) === a.snapshot.action_type)
      .filter((a) => (f.verification_status ?? a.verification) === a.verification)
      .filter(() => (f.execution_mode ?? "delegated") === "delegated")
      // newest first, ties by id
      .sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : -1));
    // a cursor is what this API handed out; anything else is the caller's mistake
    const start = f.cursor === undefined ? "0" : Buffer.from(f.cursor, "base64url").toString();
    if (!/^(0|[1-9][0-9]{0,8})$/.test(start))
      throw invalid([{ path: ["cursor"], message: "not a cursor of this API" }]);
    const end = Number(start) + limit;
    return api.ListActionsResponse.parse({
      data: all.slice(Number(start), end).map((a) => this.status(a)),
      next_cursor: end < all.length ? Buffer.from(String(end)).toString("base64url") : null,
    });
  }

  /** The hold of an action and what it spent (ADR-004a §2, spec §4.9); `known` unless pending. */
  private costLine(a: Action): { line: object; known?: bigint } {
    const line = {
      kind: "action",
      operation_id: a.operationId,
      estimated: money(a.estimate, "customer_estimate"),
    };
    if (a.items !== undefined) {
      const spent = sum(a.items.filter((i) => i.status === "recorded"));
      const dups = a.items.filter((i) => i.status === "duplicate");
      const metered = money(spent, "customer_reported");
      const duplicates = dups.map(({ provider_id, provider_request_id, amount_micros }) => ({
        provider_id,
        provider_request_id,
        amount_micros,
      }));
      return {
        known: spent,
        line: {
          ...line,
          cost_status: "METERED",
          amount: metered,
          metered,
          reserved: na("settled"),
          reconciled: na("no_billing_source"),
          ...(dups.length > 0 ? { duplicates } : {}),
        },
      };
    }
    if (a.execution === "NOT_STARTED" && !["PENDING", "AUTHORIZED"].includes(a.authorization)) {
      const released = {
        reserved: na("released"),
        metered: na("released"),
        reconciled: na("released"),
      };
      const amount = money(0n, "customer_estimate");
      return { known: 0n, line: { ...line, cost_status: "RELEASED", amount, ...released } };
    }
    // a hold, and nothing known to be spent: pending, never 0 (hard rule 7)
    return {
      line: {
        ...line,
        cost_status: a.token === undefined ? "RESERVED" : "PENDING",
        amount: { state: "pending", reserved_micros: String(a.estimate) },
        reserved: money(a.estimate, "customer_estimate"),
        metered: { state: "pending" },
        reconciled: na("no_billing_source"),
      },
    };
  }

  private held(): bigint {
    let held = 0n;
    for (const a of this.actions.values()) {
      this.tick(a);
      if (this.costLine(a).known === undefined) held += a.estimate;
    }
    return held;
  }

  /** The receipt of §3.2 and §4.9, from what the mock knows, checked with the schema. */
  private receipt(a: Action): api.ActionReceiptV1 {
    const { line, known } = this.costLine(a);
    const rule = this.decision === "ALLOW" ? "mock-allow" : "mock-deny";
    const policy =
      this.decision === "REQUIRE_APPROVAL"
        ? {
            version: null,
            decision: "REQUIRE_APPROVAL",
            matched_rules: [],
            document_hash: null,
            reason: "no_policy",
          }
        : {
            version: 1,
            decision: this.decision,
            matched_rules: [rule],
            document_hash: "a".repeat(64),
          };
    const t = a.token;
    const tokenState = a.report !== undefined ? "redeemed" : t?.expired ? "expired" : "live";
    const { approver, decided_at, decision } = a.approval?.answer ?? {};
    return api.ActionReceiptV1.parse({
      schema: "levyrail.receipt.v1",
      receipt_id: `rcpt_${a.id}`,
      action_id: a.id,
      workflow_id: null,
      type: a.snapshot.action_type,
      execution_mode: "delegated",
      sandbox: false,
      evidence_level: this.evidence(a),
      target: { kind: "generic", ...a.snapshot.target },
      snapshot: { schema: a.snapshot.schema, hash: a.hash, content: a.snapshot },
      policy,
      authorization: {
        status: a.authorization,
        expires_at: a.snapshot.expires_at,
        approval:
          decision === undefined ? null : { decision, snapshot_hash: a.hash, approver, decided_at },
      },
      execution: {
        status: a.execution,
        closed_at: a.closedAt,
        reconciliation_pending: false,
        manual_check_required: a.execution === "UNKNOWN",
        attempts: [],
        report: a.reported ?? null,
        token:
          t === undefined
            ? null
            : { issued_at: t.issuedAt, expires_at: t.answer.expires_at, state: tokenState },
      },
      verification: {
        status: a.verification,
        planned_checks: a.adapter.verification_plan(a.snapshot).map((c) => c.check),
        results:
          a.verified === undefined
            ? []
            : [
                {
                  result_id: randomUUID(),
                  check: CONNECTOR_CHECK,
                  result: a.verified.result,
                  checked_at: a.verified.at,
                  evidence: a.verified.evidence,
                },
              ],
      },
      cost: {
        currency: a.snapshot.estimate.state === "known" ? a.snapshot.estimate.currency : "",
        lines: [line],
        total:
          known === undefined
            ? { state: "pending", known_micros: "0" }
            : { state: "known", amount_micros: String(known) },
      },
      events: a.events.map((e, i) => ({ seq: i + 1, ...e })),
    });
  }

  // ----------------------------------------------------------------------------------- verify

  /** The published receipts, by `public_id`, as a test seeds them. */
  private readonly publicReceipts = new Map<string, api.PublicReceiptV1>();
  // any value: the contract checks it, so a client's own receipt type (open sets as plain strings) fits
  publishReceipt(publicId: string, receipt: unknown): void {
    if (!PUBLIC_ID.test(publicId)) throw new TypeError("a public_id is 22 characters of base64url");
    this.publicReceipts.set(publicId, api.PublicReceiptV1.parse(receipt));
  }

  /** The refunds the mock's Stripe holds (F1 §8.5); replaced whole, by a test or `/__mock/stripe-refunds`. */
  private stripeRefunds: StripeRefundObject[] = [];
  setStripeRefunds(list: readonly SeedRefund[]): void {
    this.stripeRefunds = list.map((r) => ({
      id: r.id,
      payment_intent: r.payment_intent ?? null,
      charge: r.charge ?? null,
      amount_minor: r.amount,
      currency: r.currency.toUpperCase(),
      status: r.status,
      created_at: new Date(r.created * 1000).toISOString(),
    }));
  }

  /**
   * What the worker's verifier does for a `stripe.refund` the moment the outcome is in: one read of
   * the payment's refunds (and of the refund the agent named, by id), judged by the same judge the
   * worker uses. Other connector types are not read by the mock and stay `NOT_CHECKED`. A real
   * verifier runs a moment later; the mock runs it at once so a client sees the end state.
   */
  private verify(a: Action, reported: string | null): void {
    const [check] = a.adapter.verification_plan(a.snapshot);
    if (check === undefined || a.snapshot.action_type !== "stripe.refund") return;
    const params = check.params as { payment: { kind: "payment_intent" | "charge"; id: string } };
    const { kind, id } = params.payment;
    const mine = this.stripeRefunds.filter((r) => r[kind] === id);
    const named = this.stripeRefunds.find((r) => r.id === reported && r[kind] !== id);
    const read: ConnectorRead = {
      result: "ok",
      context: { token_issued_at: a.token?.issuedAt ?? this.iso(), reported_object_id: reported },
      objects: named === undefined ? mine : [...mine, named],
      truncated: false,
    };
    const seen = judgeStripeRefund(check.params, read);
    const at = this.iso();
    const to = { pass: "VERIFIED", fail: "FAILED", unknown: "UNKNOWN" }[seen.result];
    a.verified = {
      result: seen.result,
      at,
      evidence: {
        fetched_at: at,
        last_edited_time: null,
        posted_at: null,
        properties_checked: null,
        ...(seen.evidence as Record<string, unknown>),
      },
    };
    this.event(a, "verification", to, SYSTEM, "verifier");
  }

  // ------------------------------------------------------------------------------------- write

  private cancel(a: Action, key: string, kind: Kind, body: unknown): [number, unknown] {
    const { reason } = parse(CancelActionRequest, body ?? {});
    if (a.authorization !== "CANCELLED") {
      if (a.execution !== "NOT_STARTED" || !["PENDING", "AUTHORIZED"].includes(a.authorization))
        throw new Refusal("too_late", {
          detail: `the action is ${a.authorization}, ${a.execution}`,
        });
      const actor = { kind: kind === "human" ? "user" : "agent", id: idOf(key) } as const;
      const text = reason == null ? null : normalizeText(reason);
      this.event(a, "authorization", "CANCELLED", actor, "cancel", text);
      a.closedAt = this.iso();
    }
    const answer = { action_id: a.id, authorization_status: "CANCELLED", cancelled_at: a.closedAt };
    return [200, CancelActionResponse.parse(answer)];
  }

  /**
   * The undo of an action (ADR-020 §3.5, spec §4.1b). The mock registers no reverse type yet
   * (ADR-020 §3.2 adapters come one provider per PR), so every action it holds answers
   * `409 not_undoable`, with the reason the API gives, in the order of spec §4.1b: the lookup
   * (`it`), the principal (a person and a delegated original), then the original's own state and
   * type (ADR-020 §2.2).
   */
  private undo(a: Action, kind: Kind, body: unknown): [number, unknown] {
    parse(api.UndoActionRequest, body ?? {});
    // every action of the mock is delegated: only its agent can execute the undo
    if (kind === "human") throw new Refusal("not_undoable", { reason: "agent_must_propose" });
    if (a.execution !== "SUCCEEDED")
      throw new Refusal("not_undoable", { reason: "execution_not_succeeded" });
    throw new Refusal("not_undoable", { reason: "type_has_no_undo" });
  }

  private decide(a: Action, key: string, body: unknown): [number, unknown] {
    const req = parse(DecisionRequest, body);
    const userId = idOf(key);
    const same = a.approval?.answer;
    // the same person, the same decision, the same hash: the recorded answer again (§3.4)
    if (
      same?.approver.user_id === userId &&
      same.decision === req.decision &&
      req.snapshot_hash === a.hash
    )
      return [200, same];
    // an offer whose time is up says so (spec §3.4), not that it is no longer pending
    if (a.authorization === "EXPIRED") throw new Refusal("action_expired");
    if (a.authorization !== "PENDING")
      throw new Refusal("not_pending", { detail: `the action is ${a.authorization}` });
    if (req.snapshot_hash !== a.hash) throw new Refusal("snapshot_mismatch");
    const answer = DecisionResponse.parse({
      action_id: a.id,
      decision: req.decision,
      snapshot_hash: a.hash,
      approver: { user_id: userId, display_name: "Ada" },
      decided_at: this.iso(),
    });
    a.approval = { userId, answer };
    const to = req.decision === "approve" ? "AUTHORIZED" : "REJECTED";
    this.event(a, "authorization", to, { kind: "user", id: userId }, "approval");
    if (req.decision === "reject") a.closedAt = this.iso();
    return [201, answer];
  }

  private issueToken(idemKey: string, a: Action, body: unknown): [number, unknown] {
    const req = parse(api.ExecutionTokenRequest, body ?? {});
    // no fingerprint: the same key is the same token whatever the body (§4.2)
    if (a.token !== undefined) {
      if (a.token.key !== idemKey) throw new Refusal("token_already_issued");
      return [200, a.token.answer];
    }
    if (a.authorization !== "AUTHORIZED" || a.execution !== "NOT_STARTED") {
      const detail = `the action is ${a.authorization}, ${a.execution}`;
      throw new Refusal("action_not_executable", { detail });
    }
    if (this.blocked) throw new Refusal("budget_blocked");
    const answer = api.ExecutionTokenResponse.parse({
      action_id: a.id,
      execution_token: randomBytes(32).toString("base64url"),
      expires_at: this.iso((req.ttl_seconds ?? 600) * 1000),
      snapshot_hash: a.hash,
    });
    a.token = { key: idemKey, answer, issuedAt: this.iso(), expired: false };
    this.event(a, "execution", "DISPATCHING", { kind: "agent", id: idOf(a.ownerKey) }, "token");
    return [201, answer];
  }

  private report(idemKey: string, a: Action, body: unknown): [number, unknown] {
    const req = parse(api.ReportResultRequest, body);
    const fingerprint = requestFingerprint("POST", "/v1/actions/{id}/result", req);
    if (a.report?.key === idemKey) {
      if (a.report.fingerprint !== fingerprint) throw new Refusal("idempotency_key_mismatch");
      return [200, a.report.answer];
    }
    // a token that is not the action's own is the generic 404, never a hint (§4.3)
    if (a.token === undefined || req.execution_token !== a.token.answer.execution_token)
      throw new Refusal("not_found", HIDDEN);
    if (a.report !== undefined) throw new Refusal("result_already_reported");
    const late = a.token.expired;
    if (req.cost.state === "reported") {
      a.items = req.cost.items.map(({ provider_id, provider_request_id, amount_micros }) => {
        // counted once per provider request, also within one report (hard rule 7)
        const id = `${provider_id}|${provider_request_id}`;
        const seen = this.providerRequests.has(id);
        this.providerRequests.add(id);
        if (!seen) this.spent += BigInt(amount_micros);
        return {
          provider_id,
          provider_request_id,
          amount_micros,
          status: seen ? "duplicate" : "recorded",
        };
      });
      // a cost above the hold is recorded in full and blocks the budget (§4.3)
      if (sum(a.items.filter((i) => i.status === "recorded")) > a.estimate) this.blocked = true;
    }
    // a late report concludes nothing: the expiry already left the outcome UNKNOWN (ADR-007 §2.5)
    if (!late) {
      const agent = { kind: "agent", id: idOf(a.ownerKey) } as const;
      this.event(a, "execution", OUTCOME[req.outcome], agent, "report");
      if (a.execution !== "UNKNOWN") a.closedAt = this.iso();
      if (a.execution === "SUCCEEDED") this.verify(a, req.external_action_id ?? null);
    }
    const answer = api.ReportResultResponse.parse({
      action_id: a.id,
      execution_status: a.execution,
      evidence_level: "self_reported",
      late,
      cost: a.items === undefined ? { state: "unknown" } : { state: "reported", items: a.items },
    });
    a.report = { key: idemKey, fingerprint, answer };
    const external_action_id = req.external_action_id ?? null;
    a.reported = { outcome: req.outcome, late, external_action_id, reported_at: this.iso() };
    return [201, answer];
  }

  private resolve(a: Action, key: string, body: unknown): [number, unknown] {
    const req = parse(api.ResolveUnknownRequest, body);
    if (a.resolution?.name === req.resolution) return [200, a.resolution.answer];
    if (a.execution !== "UNKNOWN") throw new Refusal("not_unknown");
    // the operator's word settles the outcome, never the cost (§4.7)
    const to = req.resolution === "confirmed_executed" ? "SUCCEEDED" : "FAILED";
    this.event(a, "execution", to, { kind: "user", id: idOf(key) }, "operator", req.resolution);
    a.closedAt = this.iso();
    const answer = api.ResolveUnknownResponse.parse({
      action_id: a.id,
      execution_status: to,
      evidence_level: "self_reported",
    });
    a.resolution = { name: req.resolution, answer };
    return [200, answer];
  }

  private getBudget(url: URL): api.BudgetStatus {
    const currency = url.searchParams.get("currency") ?? this.budget.currency;
    if (currency !== this.budget.currency) throw new Refusal("not_found");
    const held = this.held();
    const now = this.now();
    const month = (n: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + n, 1));
    return api.BudgetStatus.parse({
      budget_id: "01900000-0000-7000-8000-0000000000b1",
      currency,
      period: { start: month(0).toISOString(), end: month(1).toISOString() },
      limit_micros: String(this.budget.limitMicros),
      spent_micros: String(this.spent),
      held_micros: String(held),
      available_micros: String(this.budget.limitMicros - this.spent - held),
      blocked: this.blocked,
      blocked_reason: this.blocked ? "overage" : null,
    });
  }

  /**
   * Verify only (ADR-032, spec §4.20). The mock's source is a rule on the object id, so a client
   * can ask for each verdict: `missing-…` is not found, `pending-…` is scheduled, `old-…` was made
   * before `since`, `same-second-…` in its second, `wrong-title-…` has another title, `slow-…`
   * answers `202` and is decided at the next read; anything else is there as expected. A
   * `found-by-key` type (`shopify.update_product`, by `expected.handle`) takes no `object`.
   */
  private readonly verifications = new Map<
    string,
    /** `handle`: the object as the caller named it, kept for a late read and for duplicates. */
    { record: api.VerificationV1; ownerKey: string; due: boolean; handle: string }
  >();
  private readonly verificationKeys = new Map<string, { fingerprint: string; id: string }>();

  private verifyCreate(key: string, kind: Kind, idemKey: string, body: unknown): [number, unknown] {
    const fingerprint = requestFingerprint("POST", "/v1/verifications", body);
    const scoped = `${kind === "human" ? `user:${idOf(key)}` : key}|${idemKey}`;
    const replay = this.verificationKeys.get(scoped);
    if (replay !== undefined) {
      if (replay.fingerprint !== fingerprint) throw new Refusal("idempotency_key_mismatch");
      // a replay answers the current state, not the first body (spec §1.6, §4.20)
      return [200, this.verificationRead(replay.id)];
    }
    const req = parse(api.CreateVerificationRequest, body);
    const rule = VERIFIABLE[req.type];
    if (rule === undefined) throw new Refusal("type_not_verifiable");
    // the type's own payload check comes first, as the route runs `prepare` before the account and
    // object rules (spec §4.20): an unknown field, then a missing one (C4's nit on #2081)
    // notion.create_page: the real adapter's `prepare`, as the route runs it, so a payload the API
    // refuses (`parent` must be one of `page_id` / `database_id`, a UUID) is refused here too
    // (quickstart walk of 24/12: the mock accepted `{kind, id}`)
    if (req.type === "notion.create_page") {
      try {
        notionCreatePageAdapter.prepare(
          req.expected as Parameters<typeof notionCreatePageAdapter.prepare>[0],
        );
      } catch (e) {
        if (e instanceof AdapterPayloadError)
          throw new Refusal("invalid_payload", { detail: e.code });
        throw e;
      }
    }
    const fields = KEY_FIELDS[req.type];
    if (fields !== undefined) {
      if (Object.keys(req.expected).some((k) => k !== "account" && !fields.includes(k)))
        throw new Refusal("invalid_payload", { detail: "unknown_field" });
      if (fields.some((k) => req.expected[k] === undefined))
        throw new Refusal("invalid_payload", { detail: "missing_field" });
    }
    if (req.account !== undefined && req.account !== MOCK_ACCOUNTS[rule.provider])
      throw new Refusal("not_found", HIDDEN);
    const expectedAccount = req.expected["account"];
    if (expectedAccount !== undefined && expectedAccount !== req.account)
      throw new Refusal("account_mismatch");
    let objectId: string;
    if (rule.object === "caller") {
      if (req.object === undefined) throw new Refusal("object_required");
      // a Shopify refund id is REST digits; a GraphQL gid is refused, not rewritten (#1949)
      if (req.type === "shopify.refund_order" && !/^[1-9][0-9]{0,19}$/.test(req.object.id))
        throw new Refusal("invalid_payload", { detail: "object_id_malformed" });
      objectId = req.object.id;
    } else {
      if (req.object !== undefined) throw new Refusal("object_not_accepted");
      const objectKey = objectKeyOf(req.type, req.expected);
      if (objectKey === null) throw new Refusal("invalid_payload", { detail: "missing_field" });
      objectId = `handle:${objectKey}`;
    }
    const now = this.now().getTime();
    const since = Date.parse(req.since);
    if (since < now - 7 * DAY || since > now + 60_000) throw new Refusal("invalid_since");
    const today = this.iso().slice(0, 10);
    const used = [...this.verifications.values()].filter(
      (v) => v.record.created_at.slice(0, 10) === today,
    ).length;
    if (used >= this.dailyVerifications) {
      const left = Math.ceil((Date.parse(`${today}T00:00:00Z`) + DAY - now) / 1000);
      throw new Refusal("quota_exceeded", {}, { "Retry-After": String(left) });
    }
    const id = randomUUID();
    const record: api.VerificationV1 = {
      verification_id: id,
      state: "reading",
      type: req.type,
      provider: rule.provider,
      account: req.account ?? MOCK_ACCOUNTS[rule.provider] ?? null,
      object_id: rule.object === "caller" ? objectId : null,
      since: req.since,
      since_by: "caller",
      tier: req.tier,
      verdict: null,
      code: null,
      failed: null,
      counts: {},
      matched_by: null,
      duplicate_of: null,
      rechecks_of: null,
      external: req.external ?? null,
      cost: { state: "known", amount_micros: "0" },
      signature: null,
      created_at: this.iso(),
      decided_at: null,
    };
    const late = objectId.startsWith("slow-") || req.wait === "async";
    this.verifications.set(id, { record, ownerKey: key, due: late, handle: objectId });
    this.verificationKeys.set(scoped, { fingerprint, id });
    if (!late) this.decideVerification(id, objectId, rule.object);
    return [late ? 202 : 201, this.verificationRead(id, false)];
  }

  /** The judge of the mock's source, through the closed table of the contract (§3.3). */
  private decideVerification(id: string, objectId: string, rule: "caller" | "key"): void {
    const v = this.verifications.get(id);
    if (v === undefined) return;
    // an article's key is `<blog_id>/<handle>`: the verdict prefix is the handle's
    const bare = objectId.replace(/^handle:/, "").replace(/^[^/]*\//, "");
    const read: api.VerificationReadOutcome = bare.startsWith("missing-")
      ? { result: "unknown", code: "page_not_found" }
      : bare.startsWith("pending-")
        ? { result: "unknown", code: "not_published" }
        : bare.startsWith("old-")
          ? { result: "fail", code: "object_older_than_token" }
          : bare.startsWith("same-second-")
            ? { result: "unknown", code: "same_second_as_token" }
            : bare.startsWith("wrong-title-")
              ? { result: "fail", code: "title" }
              : { result: "pass" };
    const { verdict, code } = api.finalVerdictOf([read], v.record.tier);
    const failed = verdict === "MISMATCH" || code === "object_older_than_token" ? code : null;
    const earlier =
      verdict === "VERIFIED"
        ? [...this.verifications.values()].find(
            (o) =>
              o.record.verification_id !== id &&
              o.record.verdict === "VERIFIED" &&
              o.handle === v.handle &&
              o.record.type === v.record.type &&
              o.ownerKey === v.ownerKey,
          )
        : undefined;
    v.record = api.VerificationV1.parse({
      ...v.record,
      state: "done",
      verdict,
      code,
      failed,
      counts: verdict === "VERIFIED" ? { checks: 1 } : {},
      ...(code === "same_second_as_token" ? { hint: "send an earlier since" } : {}),
      matched_by: rule === "caller" ? "reported" : "search",
      duplicate_of: earlier?.record.verification_id ?? null,
      signature: "pending",
      decided_at: this.iso(),
    });
    v.due = false;
  }

  /** The record as read: a due read ends now; a done record is signed from its second read on. */
  private verificationRead(id: string, advance = true): api.VerificationV1 {
    const v = this.verifications.get(id);
    if (v === undefined) throw new Refusal("not_found", HIDDEN);
    if (advance && v.due) {
      this.decideVerification(id, v.handle, v.record.object_id === null ? "key" : "caller");
    } else if (advance && v.record.signature === "pending")
      v.record = { ...v.record, signature: { kid: "lr-mock-1", jws: MOCK_JWS } };
    return v.record;
  }

  private verifyGet(url: URL, key: string, kind: Kind): api.VerificationV1 {
    const id = url.pathname.split("/")[3] ?? "";
    const v = UUID.test(id) ? this.verifications.get(id) : undefined;
    // an agent key sees its own agent's; a person the org's; anything else is the generic 404
    if (v === undefined || (kind === "agent" && v.ownerKey !== key))
      throw new Refusal("not_found", HIDDEN);
    return this.verificationRead(id);
  }

  /**
   * Spec §6.5. `api_keys` is a person's view, as the route serves it (#2073): present for a
   * person's key, never for an agent key (least disclosure, ADR-032 §3.8).
   */
  private usage(kind: Kind): api.UsageResponse {
    const day = this.iso().slice(0, 10);
    const used = this.createdOn(day);
    const limit = this.dailyActions;
    const resets_at = new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString();
    const actions = { limit, used, remaining: Math.max(0, limit - used), resets_at };
    const vUsed = [...this.verifications.values()].filter(
      (v) => v.record.created_at.slice(0, 10) === day,
    ).length;
    const vLimit = this.dailyVerifications;
    const verifications = {
      limit: vLimit,
      used: vUsed,
      remaining: Math.max(0, vLimit - vUsed),
      resets_at,
    };
    const api_keys =
      kind === "human" ? { api_keys: { limit: this.maxLiveKeys, live: this.seenKeys.size } } : {};
    return api.UsageResponse.parse({ plan: "free", day, actions, verifications, ...api_keys });
  }
}
