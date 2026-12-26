// The motion illustrations on the home page (C6, #278 7600484287 item 4, 7601952030 item 2; home
// v2, rule 9 8086496547): the four Control cards (policy → approval → limit → pause) and the three
// steps to connect an agent (copy the install prompt → the agent adds Levyrail → a person approves
// its first action).
// CSS only, no script; motion only under prefers-reduced-motion: no-preference, so the resting
// state (every card lit) is what reduced motion shows. Every word matches the product: the install
// flow is apps/web/src/Install.tsx, and no time ("in X minutes") is claimed until it is measured.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const html = readFileSync(resolve(dir, "index.html"), "utf8");
const css = readFileSync(resolve(dir, "styles.css"), "utf8");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ");
const figure = (cls: string) =>
  new RegExp(`<figure class="${cls}"[\\s\\S]*?</figure>`).exec(html)?.[0] ?? "";

describe("home page motion illustrations", () => {
  it("shows the four Control cards in order, labelled as an illustration", () => {
    const how = /<section id="how"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    const f = text(how.slice(how.indexOf('class="ctl-grid')));
    expect(how).toContain('class="ctl-grid');
    const at = ["Policy", "Approval", "Limit", "Pause"].map((k) => f.indexOf(k));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(f).toContain("Illustration with sample data");
  });

  it("shows the three install steps, with no time claim and no approving agent", () => {
    const f = text(figure("install-demo"));
    for (const s of [
      "Copy the install prompt",
      "Your agent adds Levyrail",
      "Approve its first action",
      "The agent never approves for you.",
    ])
      expect(f).toContain(s);
    const connect = text(/<section id="connect"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "");
    expect(connect).toContain(
      "Copy one prompt, let your agent add Levyrail, and approve its first action.",
    );
    const section = text(/<div id="start"[\s\S]*?<\/figure>/.exec(html)?.[0] ?? "");
    expect(section).not.toMatch(/\bminutes?\b|\bseconds?\b/i);
  });

  it("moves only for people who have not asked for less motion, and runs no script", () => {
    const motion = css.indexOf("@media (prefers-reduced-motion: no-preference)");
    expect(motion).toBeGreaterThan(-1);
    for (const m of css.matchAll(/animation:\s*(lit|stamp|show|dots|press)/g))
      expect(m.index, m[0]).toBeGreaterThan(motion);
    expect(html).not.toMatch(
      /<script(?![^>]*(application\/ld\+json|src="\/splash\.js"|src="\/menu\.js"))/,
    );
    expect(html).not.toMatch(/\sstyle=/); // CSP: style-src 'self'
    for (const m of html.matchAll(/<span class="mock"[^>]*>/g))
      expect(m[0]).toContain('aria-hidden="true"');
  });
});
