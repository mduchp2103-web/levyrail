/**
 * Cloudflare Turnstile in the browser (ADR-005 §2.6). The token proves nothing by itself: the API
 * checks it with Cloudflare. The site key is public (`VITE_TURNSTILE_SITE_KEY`).
 */
export type HumanCheck = () => Promise<string>;

interface TurnstileApi {
  render(
    el: HTMLElement,
    o: {
      sitekey: string;
      action: string;
      callback: (t: string) => void;
      "error-callback": () => void;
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

/** A check that renders the widget into `el` and resolves with its token (action `magic_link`). */
export function turnstileCheck(el: () => HTMLElement | null, siteKey: string): HumanCheck {
  return async () => {
    const t = await load();
    const target = el();
    if (target === null) throw new Error("no element for turnstile");
    return new Promise<string>((resolve, reject) => {
      const id = t.render(target, {
        sitekey: siteKey,
        action: "magic_link",
        callback: (token) => {
          t.remove(id);
          resolve(token);
        },
        "error-callback": () => {
          t.remove(id);
          reject(new Error("turnstile failed"));
        },
      });
    });
  };
}
