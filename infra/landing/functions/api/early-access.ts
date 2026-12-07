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
type Lang = "en" | "vi";

const TURNSTILE_VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const RESEND_SEND = "https://api.resend.com/emails";
const DEFAULT_ADDRESS = "dev@levyrail.com";
// One address, no display name, no line breaks: it goes into a header and a subject.
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const CONFIRM: Record<Lang, { subject: string; text: string }> = {
  en: {
    subject: "You're on the Levyrail early access list",
    text: [
      "Thank you for your interest in Levyrail.",
      "",
      "You are on the early access list. We will write again when your account is ready; Levyrail launches in January 2027, free during launch.",
      "",
      "If you did not ask for this, or want to be removed, reply to this email.",
      "",
      "Duc — Levyrail, Warsaw, Poland",
      "https://levyrail.com",
    ].join("\n"),
  },
  vi: {
    subject: "Bạn đã có tên trong danh sách dùng sớm Levyrail",
    text: [
      "Cảm ơn bạn đã quan tâm đến Levyrail.",
      "",
      "Bạn đã có tên trong danh sách dùng sớm. Chúng tôi sẽ viết lại khi tài khoản của bạn sẵn sàng; Levyrail ra mắt tháng 1/2027, miễn phí trong giai đoạn ra mắt.",
      "",
      "Nếu bạn không đăng ký, hoặc muốn huỷ, chỉ cần trả lời email này.",
      "",
      "Duc — Levyrail, Warsaw, Poland",
      "https://levyrail.com/vi/",
    ].join("\n"),
  },
};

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
  const lang: Lang = field(form, "lang") === "vi" ? "vi" : "en";
  const prefix = lang === "vi" ? "/vi" : "";
  const fail = () => redirect(request, `${prefix}/try-again`);

  const email = field(form, "email");
  const use = field(form, "use").slice(0, 1000);
  const token = field(form, "cf-turnstile-response");
  if (field(form, "website") !== "") return redirect(request, `${prefix}/thanks`); // a bot: say nothing
  if (email.length > 254 || !EMAIL.test(email)) return fail();
  if (field(form, "consent") !== "yes") return fail();
  if (token === "") return fail();

  const secret = env.TURNSTILE_SECRET_KEY ?? "";
  const resendKey = env.RESEND_API_KEY ?? "";
  if (secret === "" || resendKey === "") {
    console.error("early-access: TURNSTILE_SECRET_KEY or RESEND_API_KEY is not set");
    return fail();
  }

  try {
    const check = new FormData();
    check.set("secret", secret);
    check.set("response", token);
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip !== null) check.set("remoteip", ip);
    const verdict = await fetchImpl(TURNSTILE_VERIFY, { method: "POST", body: check });
    const body = (await verdict.json()) as { success?: unknown };
    if (body.success !== true) return fail();

    const team = env.EARLY_ACCESS_TO ?? DEFAULT_ADDRESS;
    const from = env.EARLY_ACCESS_FROM ?? DEFAULT_ADDRESS;
    const sent = await sendMail(fetchImpl, resendKey, {
      from,
      to: team,
      replyTo: email,
      subject: `Early access request: ${email}`,
      text: [
        `Email: ${email}`,
        `Language: ${lang}`,
        "Consent: yes",
        "",
        "What do you use agents for?",
        use === "" ? "(not answered)" : use,
      ].join("\n"),
    });
    if (!sent) {
      console.error("early-access: the request email was not accepted by Resend");
      return fail();
    }
    // The request reached us; a lost confirmation does not make the person try again.
    const confirmed = await sendMail(fetchImpl, resendKey, {
      from,
      to: email,
      replyTo: team,
      ...CONFIRM[lang],
    });
    if (!confirmed)
      console.error("early-access: the confirmation email was not accepted by Resend");
    return redirect(request, `${prefix}/thanks`);
  } catch (error) {
    console.error("early-access: outside call failed", error);
    return fail();
  }
}

export const onRequestPost = (context: { request: Request; env: Env }): Promise<Response> =>
  handleEarlyAccess(context.request, context.env);
