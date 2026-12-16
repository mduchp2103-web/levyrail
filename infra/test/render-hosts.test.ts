// Every Render address written in render.yaml belongs to a service declared in it (issue #1031 item 2).
// Render gives a web service the host `<service name>.onrender.com`, so a renamed service, a typo or a
// rewrite to a service without a public address would silently send the dashboard's API calls (and
// its cookies) somewhere else. render-blueprint.test.ts pins the literal addresses; this file checks
// that the addresses, the names and the headers agree with each other, whatever the names become.
// Two-tenant data: N/A (configuration only).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Service {
  type: string;
  name: string;
  runtime?: string;
  routes?: { type: string; source: string; destination: string }[];
  headers?: { path: string; name: string; value: string }[];
}

const text = readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8");
const services = (parse(text, { merge: true }) as { services: Service[] }).services;
// Only a web service has a public onrender.com address; a worker or a cron job has none.
const webHosts = new Set(
  services.filter((s) => s.type === "web").map((s) => `${s.name}.onrender.com`),
);
// The whole dotted host, bounded on both sides: `evil.levyrail-api.onrender.com` and
// `levyrail-api.onrender.com.evil.io` must not read as `levyrail-api.onrender.com`.
const onrenderHosts = (s: string): string[] =>
  [...s.matchAll(/(?<![a-z0-9.-])[a-z0-9][a-z0-9.-]*\.onrender\.com(?![a-z0-9.-])/gi)].map((m) =>
    m[0].toLowerCase(),
  );

const web = services.find((s) => s.name === "levyrail-web");
const proxied = (web?.routes ?? []).filter(
  (r) => r.type === "rewrite" && /^https?:\/\//.test(r.destination),
);

describe("render.yaml names only Render addresses of services it declares", () => {
  it("reads the whole host, so a longer or lookalike host is not mistaken for a declared one", () => {
    expect(onrenderHosts("https://evil.levyrail-api.onrender.com/x")).toEqual([
      "evil.levyrail-api.onrender.com",
    ]);
    expect(onrenderHosts("levyrail-api.onrender.com.evil.io")).toEqual([]);
    expect(onrenderHosts("evil-levyrail-api.onrender.com, a.onrender.com;")).toEqual([
      "evil-levyrail-api.onrender.com",
      "a.onrender.com",
    ]);
  });

  it("every *.onrender.com literal in the file, comments included, is the host of a declared web service", () => {
    const found = onrenderHosts(text);
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((h) => !webHosts.has(h))).toEqual([]);
  });

  it("the dashboard proxies exactly /v1/*, /public/* and the receipt keys path, over https, to one host, path for path", () => {
    expect(web).toBeDefined();
    expect(proxied.map((r) => r.source).sort()).toEqual([
      "/.well-known/levyrail-receipt-keys.json",
      "/public/*",
      "/v1/*",
    ]);
    const hosts = new Set<string>();
    for (const r of proxied) {
      const url = new URL(r.destination.replace("*", "x"));
      expect(url.protocol).toBe("https:");
      expect(r.destination).toBe(`${url.origin}${r.source}`);
      hosts.add(url.host);
    }
    expect(hosts.size).toBe(1);
  });

  it("that host is the Render address of the declared API web service, not of a static site", () => {
    const [host] = proxied.map((r) => new URL(r.destination.replace("*", "x")).host);
    const target = services.find((s) => `${s.name}.onrender.com` === host);
    expect(target, `no service in render.yaml is served at ${host}`).toBeDefined();
    expect(target?.type).toBe("web");
    expect(target?.runtime).not.toBe("static");
    // Not the MCP server or any other Docker web service: the one service named as the API. Strict on
    // purpose: a second `-api` web service must be added here knowingly, not by accident.
    const apis = services.filter((s) => s.type === "web" && s.name.endsWith("-api"));
    expect(apis.map((s) => s.name)).toEqual([target?.name]);
  });

  it("no header of any service (CSP connect-src included) names an undeclared Render host", () => {
    for (const s of services)
      for (const h of s.headers ?? []) {
        expect([s.name, h.name, onrenderHosts(h.value).filter((x) => !webHosts.has(x))]).toEqual([
          s.name,
          h.name,
          [],
        ]);
        if (h.name.toLowerCase() !== "content-security-policy") continue;
        const connect = h.value
          .split(";")
          .map((d) => d.trim().split(/\s+/))
          .find(([d]) => d === "connect-src");
        const stray = (connect?.slice(1) ?? [])
          .filter((src) => /onrender\.com/i.test(src))
          .filter(
            (src) => !webHosts.has(new URL(src.includes("://") ? src : `https://${src}`).host),
          );
        expect([s.name, stray]).toEqual([s.name, []]);
      }
  });
});
