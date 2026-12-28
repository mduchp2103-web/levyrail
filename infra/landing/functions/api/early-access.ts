// POST /api/early-access: the early access form of the landing page (Cloudflare Pages Function).
//
// Checks the Turnstile token with Cloudflare, then sends two emails through Resend: the request to
// dev@levyrail.com, and a short confirmation to the person who asked. Nothing is stored. Every key
// is an environment variable of the Pages project (docs/runbook/landing-cloudflare-pages.md), never
// in the repository. A failed send is not retried (CLAUDE.md rule 5): the person sees "try again".

export interface Env {
  TURNSTILE_SECRET_KEY?: string;
  RESEND_API_KEY?: string;
  /** Where requests go. Default dev@levyrail.com. */
  EARLY_ACCESS_TO?: string;
  /** Sender of both emails; its domain must be verified in Resend. Default dev@levyrail.com. */
  EARLY_ACCESS_FROM?: string;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The action a widget of this form may name (F13-30). */
const ACTION = "early-access";
const TURNSTILE_VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const RESEND_SEND = "https://api.resend.com/emails";
const DEFAULT_ADDRESS = "dev@levyrail.com";
// One address, no display name, no line breaks: it goes into a header and a subject.
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const CONFIRM = {
  subject: "You're on the Levyrail early access list",
  text: [
    "Hi,",
    "",
    "Thanks for signing up. You're on the list, and we'll write when your account is ready. Levyrail launches in January 2027 and is free during launch.",
    "",
    "One quick question: what do your AI agents do today, and how do you check that the work was really done? Just hit reply. We read every answer.",
    "",
    "If you didn't sign up, or want to be removed, reply and we'll delete your email.",
    "",
    "The Levyrail team",
    "https://levyrail.com",
  ].join("\n"),
};

/**
 * Where the request came from, for the team's email only: the utm_source of the page that sent the
 * form if it has one, else that page's address without its query. Read from the Referer header the browser already
 * sends; no cookie, no new tracking. One line, at most 200 characters.
 */
export function source(request: Request): string {
  const referer = request.headers.get("Referer") ?? "";
  if (referer === "") return "(unknown)";
  let utm: string | null = null;
  try {
    utm = new URL(referer).searchParams.get("utm_source");
  } catch {
    // not a URL: pageOf cuts it at its query or fragment
  }
  // Without a utm_source only the page is named, never its query or fragment: a query string can
  // carry a token or another person's address (R8-7). Text that is not a URL is cut at its first ? or #.
  const value = utm !== null && utm.trim() !== "" ? `utm_source=${utm}` : pageOf(referer);
  return value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").slice(0, 200);
}

/**
 * The address of a page without its query or fragment (R8-7). A scheme other than http(s) is named
 * by its scheme only. Text that is not a URL is cut at its first "?" or "#".
 */
function pageOf(referer: string): string {
  try {
    const u = new URL(referer);
    if (u.protocol !== "http:" && u.protocol !== "https:") return u.protocol;
    return `${u.origin}${u.pathname}`;
  } catch {
    return referer.replace(/[?#].*$/s, "");
  }
}

/**
 * What Turnstile says about the token (F13-30): a token solved on another host, or for another
 * form, is refused. A real answer always carries the host name; an answer with none (the merged
 * tests stub `{ success: true }`) is not refused here, so a missing field is not what the check
 * stands on. A widget without an action reports an empty one.
 */
export function tokenIsOurs(
  verdict: { hostname?: unknown; action?: unknown },
  request: Request,
): boolean {
  const host = verdict.hostname;
  if (
    host !== undefined &&
    (typeof host !== "string" || host.toLowerCase() !== new URL(request.url).hostname.toLowerCase())
  )
    return false;
  const action = verdict.action;
  return action === undefined || action === "" || action === ACTION;
}

function redirect(request: Request, path: string): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: new URL(path, request.url).toString(), "Cache-Control": "no-store" },
  });
}

function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

async function sendMail(
  fetchImpl: Fetch,
  key: string,
  mail: { from: string; to: string; replyTo: string; subject: string; text: string },
): Promise<boolean> {
  const res = await fetchImpl(RESEND_SEND, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: `Levyrail <${mail.from}>`,
      to: [mail.to],
      reply_to: mail.replyTo,
      subject: mail.subject,
      text: mail.text,
    }),
  });
  return res.ok;
}

export async function handleEarlyAccess(
  request: Request,
  env: Env,
  fetchImpl: Fetch = fetch,
): Promise<Response> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return redirect(request, "/try-again");
  }
  const fail = () => redirect(request, "/try-again");

  const email = field(form, "email");
  const use = field(form, "use").slice(0, 1000);
  const token = field(form, "cf-turnstile-response");
  if (field(form, "website") !== "") return redirect(request, "/thanks"); // a bot: say nothing
  if (email.length > 254 || !EMAIL.test(email)) return fail();
  if (field(form, "consent") !== "yes") return fail();
  if (token === "") return fail();

  const secret = env.TURNSTILE_SECRET_KEY ?? "";
  const resendKey = env.RESEND_API_KEY ?? "";
  if (secret === "" || resendKey === "") {
    console.error("early-access: TURNSTILE_SECRET_KEY or RESEND_API_KEY is not set");
    return fail();
  }

  const team = env.EARLY_ACCESS_TO?.trim() || DEFAULT_ADDRESS;
  const from = env.EARLY_ACCESS_FROM?.trim() || DEFAULT_ADDRESS;
  try {
    const check = new FormData();
    check.set("secret", secret);
    check.set("response", token);
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip !== null) check.set("remoteip", ip);
    const verdict = await fetchImpl(TURNSTILE_VERIFY, { method: "POST", body: check });
    const body = (await verdict.json()) as {
      success?: unknown;
      hostname?: unknown;
      action?: unknown;
    };
    if (body.success !== true) return fail();
    // F13-30: a token solved on another site (or for another form) is not ours.
    if (!tokenIsOurs(body, request)) return fail();

    const sent = await sendMail(fetchImpl, resendKey, {
      from,
      to: team,
      replyTo: email,
      subject: `Early access request: ${email}`,
      text: [
        `Email: ${email}`,
        "Consent: yes",
        `Source: ${source(request)}`,
        "",
        "What do you use agents for?",
        use === "" ? "(not answered)" : use,
      ].join("\n"),
    });
    if (!sent) {
      console.error("early-access: the request email was not accepted by Resend");
      return fail();
    }
  } catch (error) {
    console.error("early-access: outside call failed", error);
    return fail();
  }
  // The request reached us; a lost confirmation does not make the person try again.
  try {
    const confirmed = await sendMail(fetchImpl, resendKey, {
      from,
      to: email,
      replyTo: team,
      ...CONFIRM,
    });
    if (!confirmed)
      console.error("early-access: the confirmation email was not accepted by Resend");
  } catch (error) {
    console.error("early-access: the confirmation email failed", error);
  }
  return redirect(request, "/thanks");
}

export const onRequestPost = (context: { request: Request; env: Env }): Promise<Response> =>
  handleEarlyAccess(context.request, context.env);
