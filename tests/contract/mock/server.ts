// A small, strict stand-in for the Levyrail API of docs/api-spec-v1.md, for the SDKs, the MCP
// server, the n8n node and the templates to run the sample workflow against before the real
// routes ship (LEV-015, LEV-016, LEV-017): propose, approve (a human key), ask for the token,
// report the result, read. It keeps everything in memory, speaks real HTTP on the loopback
// interface, parses every request with the schemas of @levyrail/contracts and checks its own
// answers with them, so it can only say what the contract allows.
//
// It is NOT the API: one org, no database, no policy language (the decision is a setting), no
// receipt of its own yet. It exists so that "does this client follow the contract" has an answer
// today. Faults can be injected (a 503, a 429, a dropped connection, a slow answer) to exercise the
// retry rule of spec §1.8.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as api from "../../../packages/contracts/src/api/index.js";
import {
  CancelActionRequest,
  CancelActionResponse,
  DecisionRequest,
  DecisionResponse,
  PROBLEMS,
  PROBLEM_BASE,
  jcs,
  parseIdempotencyKey,
  requestFingerprint,
} from "../../../packages/contracts/src/index.js";

type Decision = "ALLOW" | "REQUIRE_APPROVAL" | "DENY";
type Fault = "503" | "429" | "drop" | "slow";

export interface MockOptions {
  /** What the policy answers to every proposal. Default `REQUIRE_APPROVAL`. */
  readonly decision?: Decision;
  /** The one budget: currency and limit in micro-units. Default 10 USD. */
  readonly budget?: { readonly currency: string; readonly limitMicros: bigint };
  readonly now?: () => Date;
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

interface ActionRecord {
  readonly id: string;
  readonly owner: string;
  readonly type: string;
  readonly estimate: { readonly amount_micros: string; readonly currency: string };
  readonly expiresAt: string;
  readonly hash: string;
  readonly decision: Decision;
  authorization: "PENDING" | "AUTHORIZED" | "DENIED" | "REJECTED" | "CANCELLED";
  execution: "NOT_STARTED" | "DISPATCHING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
  token: string | undefined;
  tokenKey: string | undefined;
  reportKey: string | undefined;
  reported: api.ReportResultResponse | undefined;
  closedAt: string | null;
}

interface Stored {
  readonly fingerprint: string;
  readonly status: number;
  readonly body: unknown;
}

const AGENT = /^lr_test_agent_[A-Za-z0-9_-]{8,}$/;
const HUMAN = /^lr_test_human_[A-Za-z0-9_-]{8,}$/;
const HUMAN_USER = "01900000-0000-7000-8000-0000000000aa";

export class MockLevyrail {
  readonly requests: Seen[] = [];
  readonly actions = new Map<string, ActionRecord>();
  private readonly replays = new Map<string, Stored>();
  private readonly providerRequests = new Set<string>();
  private readonly injections: { rule: Injection; left: number }[] = [];
  private server: Server | undefined;
  private readonly decision: Decision;
  private readonly budget: { currency: string; limitMicros: bigint };
  private readonly now: () => Date;
  private spent = 0n;

  constructor(options: MockOptions = {}) {
    this.decision = options.decision ?? "REQUIRE_APPROVAL";
    this.budget = options.budget ?? { currency: "USD", limitMicros: 10_000_000n };
    this.now = options.now ?? (() => new Date());
  }

  /** Listens on the loopback interface; resolves with the base URL. */
  async start(port = 0): Promise<string> {
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) this.problem(res, "internal", 500, false);
        res.end();
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }

  /** Spoil the next requests that match. */
  inject(rule: Injection): void {
    this.injections.push({ rule, left: rule.times ?? 1 });
  }

  // ---------------------------------------------------------------------------------------------

  private problem(
    res: ServerResponse,
    code: string,
    status: number,
    retryable: boolean,
    extra: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ): void {
    const title = (PROBLEMS as Record<string, { title: string } | undefined>)[code]?.title ?? code;
    this.send(
      res,
      status,
      { type: `${PROBLEM_BASE}${code}`, title, status, code, retryable, ...extra },
      { "Content-Type": "application/problem+json", ...headers },
    );
  }

  private send(
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void {
    const raw = body === undefined ? "" : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(raw);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://mock");
    const method = req.method ?? "GET";
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    let badJson = false;
    if (raw !== "")
      try {
        body = JSON.parse(raw);
      } catch {
        badJson = true;
      }
    this.requests.push({
      method,
      path: `${url.pathname}${url.search}`,
      headers: Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : v]),
      ),
      body,
    });

    // an injected fault spoils the request before any work is done
    const hit = this.injections.find(
      (i) => i.left > 0 && (i.rule.match?.test(`${method} ${url.pathname}`) ?? true),
    );
    if (hit !== undefined) {
      hit.left -= 1;
      switch (hit.rule.fault) {
        case "503": {
          this.problem(res, "service_unavailable", 503, true);
          return;
        }
        case "429": {
          this.problem(res, "rate_limited", 429, true, {}, { "Retry-After": "1" });
          return;
        }
        case "drop":
          req.socket.destroy();
          return;
        case "slow":
          await new Promise((r) => setTimeout(r, 2_000));
          break;
      }
    }

    const auth = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
    const key = auth?.[1] ?? "";
    const kind = AGENT.test(key) ? "agent" : HUMAN.test(key) ? "human" : undefined;
    if (url.pathname.startsWith("/v1/") && kind === undefined) {
      this.problem(res, "unauthorized", 401, false);
      return;
    }
    if (badJson) {
      this.validation(res, [{ path: "", message: "the body is not JSON" }]);
      return;
    }

    const seg = url.pathname.split("/").filter((s) => s !== "");
    const id = seg[2] ?? "";
    const idempotency = (): string | undefined => {
      const parsed = parseIdempotencyKey(req.headers["idempotency-key"] as string | undefined);
      if (!parsed.ok) {
        const missing = req.headers["idempotency-key"] === undefined;
        if (missing) this.problem(res, "idempotency_key_missing", 400, false);
        else
          this.validation(res, [
            { path: "header.Idempotency-Key", message: "not an RFC 9651 string" },
          ]);
        return undefined;
      }
      return parsed.key;
    };
    const needAgent = (): boolean => {
      if (kind === "agent") return true;
      this.problem(res, "wrong_principal_kind", 403, false);
      return false;
    };
    const needHuman = (): boolean => {
      if (kind === "human") return true;
      this.problem(res, "wrong_principal_kind", 403, false);
      return false;
    };
    const mine = (): ActionRecord | undefined => {
      const a = this.actions.get(id);
      if (a === undefined || (kind === "agent" && a.owner !== key)) {
        this.problem(res, "not_found", 404, false);
        return undefined;
      }
      return a;
    };

    if (method === "GET" && url.pathname === "/health") {
      this.send(res, 200, { status: "ok" });
      return;
    }

    if (method === "POST" && url.pathname === "/v1/actions") {
      if (!needAgent()) return;
      const k = idempotency();
      if (k === undefined) return;
      this.propose(res, key, k, method, url.pathname, body);
      return;
    }
    if (method === "GET" && url.pathname === "/v1/actions") {
      this.list(res, url, key, kind);
      return;
    }
    if (method === "GET" && seg.length === 3 && seg[0] === "v1" && seg[1] === "actions") {
      const a = mine();
      if (a !== undefined) this.send(res, 200, this.status(a));
      return;
    }
    if (method === "POST" && seg[3] === "cancel" && seg.length === 4) {
      const a = mine();
      if (a !== undefined) this.cancel(res, a, body);
      return;
    }
    if (method === "POST" && seg[0] === "v1" && seg[1] === "approvals" && seg[3] === "decision") {
      if (!needHuman()) return;
      const a = this.actions.get(seg[2] ?? "");
      if (a === undefined) {
        this.problem(res, "not_found", 404, false);
        return;
      }
      this.decide(res, a, body);
      return;
    }
    if (method === "POST" && seg[3] === "execution-token" && seg.length === 4) {
      if (!needAgent()) return;
      const k = idempotency();
      const a = k === undefined ? undefined : mine();
      if (a !== undefined && k !== undefined) this.issueToken(res, a, k, body);
      return;
    }
    if (method === "POST" && seg[3] === "result" && seg.length === 4) {
      if (!needAgent()) return;
      const k = idempotency();
      const a = k === undefined ? undefined : mine();
      if (a !== undefined && k !== undefined) this.report(res, a, k, body);
      return;
    }
    if (method === "GET" && url.pathname === "/v1/budget") {
      this.getBudget(res, url);
      return;
    }
    if (method === "GET" && url.pathname === "/v1/usage") {
      this.usage(res, key);
      return;
    }
    this.problem(res, "not_found", 404, false);
  }

  private validation(res: ServerResponse, errors: { path: string; message: string }[]): void {
    this.problem(res, "validation_failed", 400, false, { errors });
  }

  private status(a: ActionRecord): api.ActionStatusV1 {
    return api.ActionStatusV1.parse({
      action_id: a.id,
      type: a.type,
      execution_mode: "delegated",
      workflow_id: null,
      site_id: null,
      post_id: null,
      status: {
        authorization: a.authorization,
        execution: a.execution,
        verification: "NOT_CHECKED",
      },
      evidence_level:
        a.execution === "SUCCEEDED" || a.execution === "FAILED" || a.execution === "UNKNOWN"
          ? "self_reported"
          : null,
      snapshot_hash: a.hash,
      expires_at: a.expiresAt,
      closed_at: a.closedAt,
    });
  }

  private propose(
    res: ServerResponse,
    owner: string,
    idempotencyKey: string,
    method: string,
    path: string,
    body: unknown,
  ): void {
    const fingerprint = requestFingerprint(method, path, body);
    const replay = this.replays.get(`${owner}|${path}|${idempotencyKey}`);
    if (replay !== undefined) {
      if (replay.fingerprint !== fingerprint) {
        this.problem(res, "idempotency_key_mismatch", 409, false);
        return;
      }
      this.send(res, 200, replay.body);
      return;
    }
    const parsed = api.ProposeGenericActionRequest.safeParse(body);
    if (!parsed.success) {
      this.validation(
        res,
        parsed.error.issues.map((i) => ({ path: `/${i.path.join("/")}`, message: i.message })),
      );
      return;
    }
    const req = parsed.data;
    if (req.execution_mode === "managed") {
      this.problem(res, "execution_mode_not_allowed", 403, false);
      return;
    }
    const expires = Date.parse(req.expires_at);
    const now = this.now().getTime();
    if (!(expires > now) || expires > now + 7 * 86_400_000) {
      this.problem(res, "invalid_expiry", 422, false);
      return;
    }
    if (req.estimate.currency !== this.budget.currency) {
      this.problem(res, "budget_unavailable", 422, false);
      return;
    }
    if (BigInt(req.estimate.amount_micros) > this.budget.limitMicros - this.spent) {
      this.problem(res, "budget_exceeded", 409, false);
      return;
    }
    const action: ActionRecord = {
      id: randomUUID(),
      owner,
      type: req.type,
      estimate: req.estimate,
      expiresAt: new Date(expires).toISOString(),
      hash: createHash("sha256")
        .update(
          jcs({
            type: req.type,
            payload: req.payload,
            estimate: req.estimate,
            expires_at: req.expires_at,
          }),
        )
        .digest("hex"),
      decision: this.decision,
      authorization:
        this.decision === "ALLOW" ? "AUTHORIZED" : this.decision === "DENY" ? "DENIED" : "PENDING",
      execution: "NOT_STARTED",
      token: undefined,
      tokenKey: undefined,
      reportKey: undefined,
      reported: undefined,
      closedAt: this.decision === "DENY" ? new Date(now).toISOString() : null,
    };
    this.actions.set(action.id, action);
    const answer = api.ProposeGenericActionResponse.parse({
      action_id: action.id,
      type: action.type,
      execution_mode: "delegated",
      snapshot_schema: "levyrail.action.v1",
      snapshot_hash: action.hash,
      expires_at: action.expiresAt,
      policy: { version: null, decision: this.decision },
    });
    this.replays.set(`${owner}|${path}|${idempotencyKey}`, {
      fingerprint,
      status: 201,
      body: answer,
    });
    this.send(res, 201, answer);
  }

  private list(res: ServerResponse, url: URL, key: string, kind: string | undefined): void {
    const q: Record<string, string> = {};
    for (const [k, v] of url.searchParams) q[k] = v;
    const parsed = api.ListActionsQuery.safeParse(q);
    if (!parsed.success) {
      this.validation(
        res,
        parsed.error.issues.map((i) => ({ path: `/${i.path.join("/")}`, message: i.message })),
      );
      return;
    }
    const f = parsed.data;
    const limit = f.limit === undefined ? 25 : Number(f.limit);
    const all = [...this.actions.values()]
      .filter((a) => kind === "human" || a.owner === key)
      .filter(
        (a) => f.authorization_status === undefined || a.authorization === f.authorization_status,
      )
      .filter((a) => f.execution_status === undefined || a.execution === f.execution_status)
      .filter((a) => f.type === undefined || a.type === f.type);
    const start =
      f.cursor === undefined ? 0 : Number(Buffer.from(f.cursor, "base64url").toString("utf8"));
    const page = all.slice(start, start + limit);
    const next =
      start + limit < all.length ? Buffer.from(String(start + limit)).toString("base64url") : null;
    this.send(
      res,
      200,
      api.ListActionsResponse.parse({ data: page.map((a) => this.status(a)), next_cursor: next }),
    );
  }

  private decide(res: ServerResponse, a: ActionRecord, body: unknown): void {
    const parsed = DecisionRequest.safeParse(body);
    if (!parsed.success) {
      this.validation(res, [{ path: "", message: "invalid decision" }]);
      return;
    }
    if (parsed.data.snapshot_hash !== a.hash) {
      this.problem(res, "snapshot_mismatch", 409, false);
      return;
    }
    if (a.authorization !== "PENDING") {
      this.problem(res, "not_pending", 409, false);
      return;
    }
    a.authorization = parsed.data.decision === "approve" ? "AUTHORIZED" : "REJECTED";
    if (a.authorization === "REJECTED") a.closedAt = this.now().toISOString();
    this.send(
      res,
      201,
      DecisionResponse.parse({
        action_id: a.id,
        decision: parsed.data.decision,
        snapshot_hash: a.hash,
        approver: { user_id: HUMAN_USER, display_name: "Ada" },
        decided_at: this.now().toISOString(),
      }),
    );
  }

  private cancel(res: ServerResponse, a: ActionRecord, body: unknown): void {
    const parsed = CancelActionRequest.safeParse(body ?? {});
    if (!parsed.success) {
      this.validation(res, [{ path: "", message: "invalid cancel" }]);
      return;
    }
    if (a.authorization !== "CANCELLED") {
      if (
        a.execution !== "NOT_STARTED" ||
        !(a.authorization === "PENDING" || a.authorization === "AUTHORIZED")
      ) {
        this.problem(res, "too_late", 409, false);
        return;
      }
      a.authorization = "CANCELLED";
      a.closedAt = this.now().toISOString();
    }
    this.send(
      res,
      200,
      CancelActionResponse.parse({
        action_id: a.id,
        authorization_status: "CANCELLED",
        cancelled_at: a.closedAt,
      }),
    );
  }

  private issueToken(
    res: ServerResponse,
    a: ActionRecord,
    idempotencyKey: string,
    body: unknown,
  ): void {
    const parsed = api.ExecutionTokenRequest.safeParse(body ?? {});
    if (!parsed.success) {
      this.validation(res, [{ path: "", message: "invalid request" }]);
      return;
    }
    const ttl = parsed.data.ttl_seconds ?? 600;
    if (a.token !== undefined) {
      if (a.tokenKey !== idempotencyKey) {
        this.problem(res, "token_already_issued", 409, false);
        return;
      }
      this.send(res, 200, this.tokenAnswer(a, ttl));
      return;
    }
    if (a.authorization !== "AUTHORIZED" || a.execution !== "NOT_STARTED") {
      this.problem(res, "action_not_executable", 409, false, {
        detail: `the action is ${a.authorization}, ${a.execution}`,
      });
      return;
    }
    a.token = randomBytes(32).toString("base64url");
    a.tokenKey = idempotencyKey;
    a.execution = "DISPATCHING";
    this.send(res, 201, this.tokenAnswer(a, ttl));
  }

  private tokenAnswer(a: ActionRecord, ttl: number): api.ExecutionTokenResponse {
    return api.ExecutionTokenResponse.parse({
      action_id: a.id,
      execution_token: a.token,
      expires_at: new Date(this.now().getTime() + ttl * 1000).toISOString(),
      snapshot_hash: a.hash,
    });
  }

  private report(
    res: ServerResponse,
    a: ActionRecord,
    idempotencyKey: string,
    body: unknown,
  ): void {
    const parsed = api.ReportResultRequest.safeParse(body);
    if (!parsed.success) {
      this.validation(
        res,
        parsed.error.issues.map((i) => ({ path: `/${i.path.join("/")}`, message: i.message })),
      );
      return;
    }
    // a token that is not the action's own is the generic 404, never a hint
    if (a.token === undefined || parsed.data.execution_token !== a.token) {
      this.problem(res, "not_found", 404, false);
      return;
    }
    if (a.reported !== undefined) {
      if (a.reportKey !== idempotencyKey) {
        this.problem(res, "result_already_reported", 409, false);
        return;
      }
      this.send(res, 200, a.reported);
      return;
    }
    const outcome = parsed.data.outcome;
    a.execution =
      outcome === "succeeded" ? "SUCCEEDED" : outcome === "failed" ? "FAILED" : "UNKNOWN";
    const cost = parsed.data.cost;
    const items =
      cost.state === "reported"
        ? cost.items.map((item) => {
            const seen = this.providerRequests.has(
              `${item.provider_id}|${item.provider_request_id}`,
            );
            this.providerRequests.add(`${item.provider_id}|${item.provider_request_id}`);
            if (!seen) this.spent += BigInt(item.amount_micros);
            return {
              provider_id: item.provider_id,
              provider_request_id: item.provider_request_id,
              amount_micros: item.amount_micros,
              status: seen ? ("duplicate" as const) : ("recorded" as const),
            };
          })
        : undefined;
    a.reportKey = idempotencyKey;
    a.reported = api.ReportResultResponse.parse({
      action_id: a.id,
      execution_status: a.execution,
      evidence_level: "self_reported",
      late: false,
      cost: items === undefined ? { state: "unknown" } : { state: "reported", items },
    });
    this.send(res, 201, a.reported);
  }

  private getBudget(res: ServerResponse, url: URL): void {
    const currency = url.searchParams.get("currency") ?? this.budget.currency;
    if (currency !== this.budget.currency) {
      this.problem(res, "not_found", 404, false);
      return;
    }
    const held = [...this.actions.values()]
      .filter((a) => a.token !== undefined && a.reported === undefined)
      .reduce((sum, a) => sum + BigInt(a.estimate.amount_micros), 0n);
    const now = this.now();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    this.send(
      res,
      200,
      api.BudgetStatus.parse({
        budget_id: "01900000-0000-7000-8000-0000000000b1",
        currency,
        period: { start: start.toISOString(), end: end.toISOString() },
        limit_micros: String(this.budget.limitMicros),
        spent_micros: String(this.spent),
        held_micros: String(held),
        available_micros: String(this.budget.limitMicros - this.spent - held),
        blocked: false,
        blocked_reason: null,
      }),
    );
  }

  private usage(res: ServerResponse, key: string): void {
    const day = this.now().toISOString().slice(0, 10);
    const used = [...this.actions.values()].filter((a) => a.owner === key).length;
    const limit = 100;
    this.send(
      res,
      200,
      api.UsageResponse.parse({
        plan: "free",
        day,
        actions: {
          limit,
          used,
          remaining: Math.max(0, limit - used),
          resets_at: new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString(),
        },
      }),
    );
  }
}
