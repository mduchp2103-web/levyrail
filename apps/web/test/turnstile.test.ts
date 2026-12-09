import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { turnstileCheck } from "../src/turnstile.js";

type Options = {
  sitekey: string;
  action: string;
  callback: (t: string) => void;
  "error-callback": () => void;
  "timeout-callback": () => void;
  "expired-callback": () => void;
};
const w = window as unknown as { turnstile?: unknown };

function fakeTurnstile() {
  const rendered: { el: HTMLElement; options: Options }[] = [];
  const removed: string[] = [];
  const api = {
    render(el: HTMLElement, options: Options) {
      rendered.push({ el, options });
      return `widget-${rendered.length}`;
    },
    remove(id: string) {
      removed.push(id);
    },
  };
  return { api, rendered, removed };
}
const scripts = () => [...document.head.querySelectorAll("script")];

beforeEach(() => {
  delete w.turnstile;
  for (const s of scripts()) s.remove();
});
afterEach(() => {
  delete w.turnstile;
  for (const s of scripts()) s.remove();
});

describe("Turnstile in the browser (ADR-005 §2.6)", () => {
  it("renders the widget with the public site key and the magic_link action, and resolves with its token", async () => {
    const { api, rendered, removed } = fakeTurnstile();
    w.turnstile = api;
    const el = document.createElement("div");
    const pending = turnstileCheck(() => el, "site-key-1")();
    await vi.waitFor(() => {
      expect(rendered).toHaveLength(1);
    });
    expect(rendered[0]?.el).toBe(el);
    expect(rendered[0]?.options.sitekey).toBe("site-key-1");
    expect(rendered[0]?.options.action).toBe("magic_link");
    rendered[0]?.options.callback("token-xyz");
    await expect(pending).resolves.toBe("token-xyz");
    expect(removed).toEqual(["widget-1"]);
    expect(scripts()).toHaveLength(0); // already loaded: no second script
  });

  it("renders the widget with the action the caller asks for (oauth_start, ADR-011 §2.6)", async () => {
    const { api, rendered } = fakeTurnstile();
    w.turnstile = api;
    const pending = turnstileCheck(() => document.createElement("div"), "k")("oauth_start");
    await vi.waitFor(() => {
      expect(rendered).toHaveLength(1);
    });
    expect(rendered[0]?.options.action).toBe("oauth_start");
    rendered[0]?.options.callback("tok-oauth");
    await expect(pending).resolves.toBe("tok-oauth");
  });

  it("a failed widget is removed and the check rejects, with no token", async () => {
    const { api, rendered, removed } = fakeTurnstile();
    w.turnstile = api;
    const pending = turnstileCheck(() => document.createElement("div"), "k")();
    await vi.waitFor(() => {
      expect(rendered).toHaveLength(1);
    });
    rendered[0]?.options["error-callback"]();
    await expect(pending).rejects.toThrow("turnstile failed");
    expect(removed).toEqual(["widget-1"]);
  });

  it.each(["timeout-callback", "expired-callback"] as const)(
    "%s removes the widget and rejects, so the form is not left waiting",
    async (name) => {
      const { api, rendered, removed } = fakeTurnstile();
      w.turnstile = api;
      const pending = turnstileCheck(() => document.createElement("div"), "k")();
      await vi.waitFor(() => {
        expect(rendered).toHaveLength(1);
      });
      rendered[0]?.options[name]();
      await expect(pending).rejects.toThrow("turnstile failed");
      expect(removed).toEqual(["widget-1"]);
    },
  );

  it("with no element to render into it fails instead of rendering anywhere", async () => {
    const { api, rendered } = fakeTurnstile();
    w.turnstile = api;
    await expect(turnstileCheck(() => null, "k")()).rejects.toThrow("no element for turnstile");
    expect(rendered).toHaveLength(0);
  });

  it("loads Cloudflare's script from the Turnstile address, then renders", async () => {
    const { api, rendered } = fakeTurnstile();
    const pending = turnstileCheck(() => document.createElement("div"), "k")();
    await vi.waitFor(() => {
      expect(scripts()).toHaveLength(1);
    });
    const script = scripts()[0];
    expect(script?.src).toBe(
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
    );
    w.turnstile = api;
    script?.onload?.(new Event("load"));
    await vi.waitFor(() => {
      expect(rendered).toHaveLength(1);
    });
    rendered[0]?.options.callback("t");
    await expect(pending).resolves.toBe("t");
  });

  it("a script that loads without defining turnstile is an error", async () => {
    const pending = turnstileCheck(() => document.createElement("div"), "k")();
    await vi.waitFor(() => {
      expect(scripts()).toHaveLength(1);
    });
    scripts()[0]?.onload?.(new Event("load"));
    await expect(pending).rejects.toThrow("turnstile did not load");
  });

  it("a script that cannot be fetched is an error", async () => {
    const pending = turnstileCheck(() => document.createElement("div"), "k")();
    await vi.waitFor(() => {
      expect(scripts()).toHaveLength(1);
    });
    scripts()[0]?.onerror?.(new Event("error"));
    await expect(pending).rejects.toThrow("turnstile did not load");
  });
});
