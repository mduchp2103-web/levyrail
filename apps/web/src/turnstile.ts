/**
 * Cloudflare Turnstile in the browser (ADR-005 §2.6). The token proves nothing by itself: the API
 * checks it with Cloudflare. The site key is public (`VITE_TURNSTILE_SITE_KEY`).
 */
export type HumanCheckAction = "magic_link" | "oauth_start" | "plan_reservation";
/** `action` is what the API expects of the route that gets the token (default `magic_link`). */
export type HumanCheck = (action?: HumanCheckAction) => Promise<string>;

interface TurnstileApi {
  render(
    el: HTMLElement,
    o: {
      sitekey: string;
      action: string;
      callback: (t: string) => void;
      "error-callback": () => void;
      "timeout-callback": () => void;
      "expired-callback": () => void;
    },
  ): string;
  remove(id: string): void;
}

const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

function load(): Promise<TurnstileApi> {
  const w = window as unknown as { turnstile?: TurnstileApi };
  if (w.turnstile) return Promise.resolve(w.turnstile);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SCRIPT;
    s.async = true;
    s.onload = () => {
      if (w.turnstile) resolve(w.turnstile);
      else reject(new Error("turnstile did not load"));
    };
    s.onerror = () => {
      reject(new Error("turnstile did not load"));
    };
    document.head.appendChild(s);
  });
}

/** A check that renders the widget into `el` and resolves with its token for the given action. */
export function turnstileCheck(el: () => HTMLElement | null, siteKey: string): HumanCheck {
  return async (action = "magic_link") => {
    const t = await load();
    const target = el();
    if (target === null) throw new Error("no element for turnstile");
    return new Promise<string>((resolve, reject) => {
      const fail = () => {
        t.remove(id);
        reject(new Error("turnstile failed"));
      };
      const id = t.render(target, {
        sitekey: siteKey,
        action,
        callback: (token) => {
          t.remove(id);
          resolve(token);
        },
        "error-callback": fail,
        // The visitor left an interactive challenge open until it timed out, or the token ran out
        // before it was used: neither calls `callback`, so without these the promise never settles
        // and the sign-in form stays on "sending".
        "timeout-callback": fail,
        "expired-callback": fail,
      });
    });
  };
}
