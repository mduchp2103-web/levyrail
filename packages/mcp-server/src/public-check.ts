/**
 * `check_public_page` (ADR-038 §8, amendment A1, proposed): `POST /v1/public-checks` with the agent's
 * key, then `GET /v1/public-checks/{public_id}` while the page is being read. Offered only when
 * `LEVYRAIL_MCP_PUBLIC_CHECK=on`. The POST makes a public page and has no idempotency key, so it is
 * sent once and never again (hard rule 5); only the read repeats. The answer is copied field by
 * field: a secret, a salt or anything else the API might add never reaches the model.
 */
import { z } from "zod";

export const PUBLIC_CHECK_LIMITS = {
  postTimeoutMs: 25_000,
  readTimeoutMs: 5_000,
  everyMs: 3_000,
  /** The last read starts before this; with its timeout the call ends under an MCP client's 60 s. */
  untilMs: 45_000,
} as const;

export interface PublicCheckOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
  readonly limits?: typeof PUBLIC_CHECK_LIMITS | Record<keyof typeof PUBLIC_CHECK_LIMITS, number>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Shapes only; the API holds the full rules (§2.3) and refuses what they refuse. */
export const publicCheckInput = z
  .object({
    url: z
      .string()
      .max(2048)
      .regex(/^https:\/\/[^/?#@:\s]+(?:\/[^?#\s]*)?$/)
      .describe("The public page: https, a host name, a path; no port, query or fragment"),
    contains: z
      .string()
      .min(20)
      .max(2000)
      .describe(
        "Text that a visitor should see on that page: 20 to 500 characters once runs of white space count as one",
      ),
  })
  .strict();

const UUID = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
const Reply = z
  .object({
    verification_id: UUID,
    public_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    state: z.enum(["reading", "done"]),
    verdict: z.enum(["VERIFIED", "MISMATCH", "NOT_FOUND", "UNVERIFIABLE"]).nullable(),
    code: z
      .string()
      .regex(/^[a-z0-9_]{1,64}$/)
      .nullable(),
    retention_until: z.string().regex(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
    page_url: z
      .string()
      .max(300)
      .regex(/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9/_-]*$/)
      .nullable(),
  })
  // the JSON must not say what the line does not: a verdict only when done, a page only when VERIFIED
  .refine((r) => (r.state === "done") === (r.verdict !== null))
  .refine((r) => (r.code !== null) === (r.verdict !== null && r.verdict !== "VERIFIED"))
  .refine((r) => r.page_url === null || r.verdict === "VERIFIED");
type Reply = z.infer<typeof Reply>;

export interface PublicCheckAnswer {
  readonly line: string;
  readonly result?: Reply;
  readonly isError?: true;
}

const SAY = "Not confirmed.";
const UNKNOWN =
  `[levyrail] The answer to the page check was lost. ${SAY} A check may have been made, and its page ` +
  "may be public: do not call this again for the same page; tell the user.";
/** A refusal that does not say whether the first call was stored. */
const AMBIGUOUS: ReadonlySet<number> = new Set([408, 409, 425]);
const refused = (status: number, code: string | null): PublicCheckAnswer => {
  const why =
    status === 404
      ? "The public page check is switched off."
      : status === 401 || status === 403
        ? "This key may not ask for a page check."
        : status === 429
          ? "The limit of page checks is reached: try later."
          : `Levyrail cannot check this page: ${String(status)}${code === null ? "" : ` ${code}`}.`;
  return { line: `[levyrail] ${why} ${SAY}`, isError: true };
};

function lineOf(r: Reply): string {
  const end = r.retention_until.slice(0, 10);
  if (r.state === "reading")
    return `[levyrail] Still reading the page (check ${r.public_id}). ${SAY} Do not ask for the same check again; tell the user it is not confirmed.`;
  if (r.verdict === "VERIFIED" && r.code === null)
    return (
      "[levyrail] VERIFIED: this address showed this text to Levyrail's reader at that time. " +
      "It says nothing about who wrote it or about the rest of the site. " +
      (r.page_url === null
        ? ""
        : `Public page, for anyone with the link until ${end}: ${r.page_url}`)
    ).trim();
  if (r.verdict === "MISMATCH")
    return `[levyrail] MISMATCH: the text was not in the page as sent. ${SAY} This says nothing else about the site.`;
  if (r.verdict === "NOT_FOUND") return `[levyrail] NOT_FOUND: there is no page there. ${SAY}`;
  if (r.verdict === "UNVERIFIABLE")
    return `[levyrail] UNVERIFIABLE: the page could not be judged${r.code === null ? "" : ` (${r.code})`}. ${SAY} It does not mean the text is missing.`;
  return `[levyrail] No verdict. ${SAY}`;
}
const answerOf = (r: Reply): PublicCheckAnswer => ({ line: lineOf(r), result: r });

async function json(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}
const codeOf = (body: unknown): string | null => {
  const p = z.object({ code: z.string().regex(/^[a-z0-9_]{1,64}$/) }).safeParse(body);
  return p.success ? p.data.code : null;
};

export async function checkPublicPage(
  input: z.infer<typeof publicCheckInput>,
  options: PublicCheckOptions,
): Promise<PublicCheckAnswer> {
  const send = options.fetch ?? fetch;
  const limits = options.limits ?? PUBLIC_CHECK_LIMITS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const path = `${options.baseUrl.replace(/\/+$/, "")}/v1/public-checks`;
  const call = (url: string, init: RequestInit, ms: number) =>
    send(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(ms),
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        accept: "application/json",
        "content-type": "application/json",
      },
    });

  let last: Reply;
  try {
    // once: a second one would make a second public page
    const res = await call(
      path,
      { method: "POST", body: JSON.stringify({ url: input.url, contains: input.contains }) },
      limits.postTimeoutMs,
    );
    const body = await json(res);
    // a 5xx may come after the check was stored, a 503 too (the route's own rule)
    if (
      res.status >= 500 ||
      AMBIGUOUS.has(res.status) ||
      (res.ok && res.status !== 201 && res.status !== 202)
    )
      return { line: UNKNOWN, isError: true };
    if (res.status !== 201 && res.status !== 202) return refused(res.status, codeOf(body));
    const parsed = Reply.safeParse(body);
    if (!parsed.success) return { line: UNKNOWN, isError: true };
    last = parsed.data;
  } catch {
    return { line: UNKNOWN, isError: true };
  }

  while (last.state === "reading" && now() - started + limits.everyMs < limits.untilMs) {
    await sleep(limits.everyMs);
    try {
      const res = await call(`${path}/${last.public_id}`, { method: "GET" }, limits.readTimeoutMs);
      const parsed = Reply.safeParse(await json(res));
      // only the answer about this check counts; anything else leaves it as it was
      if (res.status !== 200 || !parsed.success) continue;
      if (
        parsed.data.public_id === last.public_id &&
        parsed.data.verification_id === last.verification_id
      )
        last = parsed.data;
    } catch {
      // the read is safe to repeat
    }
  }
  return answerOf(last);
}
