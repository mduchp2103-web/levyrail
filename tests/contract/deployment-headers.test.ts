import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

type Header = { path: string; name: string; value: string };
const loadInfraDependency = createRequire(new URL("../../infra/package.json", import.meta.url));
const { parse } = loadInfraDependency("yaml") as { parse: (text: string) => unknown };
const blueprint = parse(readFileSync(new URL("../../render.yaml", import.meta.url), "utf8")) as {
  services: { name: string; headers?: Header[] }[];
};

const headersFor = (service: string) =>
  new Map(
    blueprint.services
      .find((entry) => entry.name === service)
      ?.headers?.filter((header) => header.path === "/*")
      .map((header) => [header.name.toLowerCase(), header.value]),
  );

function check(headers: Map<string, string>, referrerPolicy: string) {
  expect(headers.get("content-security-policy")).toMatch(/(?:^|;\s*)frame-ancestors 'none'(?:;|$)/);
  expect(headers.get("strict-transport-security")).toMatch(/^max-age=31536000(?:;|$)/);
  expect(headers.get("x-content-type-options")).toBe("nosniff");
  expect(headers.get("referrer-policy")).toBe(referrerPolicy);
}

describe("deployed security header configuration", () => {
  it("applies the dashboard policy to all paths, including public receipts", () => {
    check(headersFor("levyrail-web"), "no-referrer");
  });

  it("applies the Cloudflare Pages landing policy to all paths", () => {
    const file = readFileSync(
      new URL("../../infra/landing/public/_headers", import.meta.url),
      "utf8",
    );
    const global = file.match(/^\/\*\s*\n((?:[ \t]+[^\n]+\n?)+)/m)?.[1];
    if (global === undefined) throw new Error("Missing global landing headers");
    const headers = new Map(
      global
        .trim()
        .split("\n")
        .map((line) => {
          const colon = line.indexOf(":");
          return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
        }),
    );
    check(headers, "strict-origin-when-cross-origin");
  });
});
