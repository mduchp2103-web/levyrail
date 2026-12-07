// Runs only on the routes of public/_routes.json: /api/* and the early access page.
//
// Puts the Turnstile site key (the public half, environment variable TURNSTILE_SITE_KEY of the
// Pages project) into the form's widget, so the key lives in Cloudflare and not in the repository.
// Every other response passes through untouched.

interface ElementLike {
  setAttribute(name: string, value: string): void;
}
interface Rewriter {
  on(selector: string, handler: { element(el: ElementLike): void }): Rewriter;
  transform(response: Response): Response;
}
declare const HTMLRewriter: new () => Rewriter;

export interface MiddlewareEnv {
  TURNSTILE_SITE_KEY?: string;
}

export function withSiteKey(response: Response, siteKey: string, rewriter: Rewriter): Response {
  const type = response.headers.get("Content-Type") ?? "";
  if (!type.includes("text/html")) return response;
  if (siteKey === "") console.error("early-access: TURNSTILE_SITE_KEY is not set");
  return rewriter
    .on(".cf-turnstile", {
      element(el) {
        el.setAttribute("data-sitekey", siteKey);
      },
    })
    .transform(response);
}

export async function onRequest(context: {
  env: MiddlewareEnv;
  next: () => Promise<Response>;
}): Promise<Response> {
  const response = await context.next();
  return withSiteKey(response, context.env.TURNSTILE_SITE_KEY ?? "", new HTMLRewriter());
}
