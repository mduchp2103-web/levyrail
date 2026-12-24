// What n8n's community-node checks (`@n8n/node-cli` lint, ADR-free metadata) ask of the package:
// an icon on the credential and on both nodes, nodes usable as an AI agent's tools, and an icon
// file that ships next to each built file. The icon is the Levyrail mark of the landing page, byte for
// byte, and carries no script and no outside address.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNode } from "../scripts/build.js";
import { Levyrail, LevyrailApi, LevyrailConnector } from "../src/index.js";

const MARK = new URL("../../../infra/landing/public/favicon.svg", import.meta.url);

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "levyrail-n8n-icon-"));
  await buildNode(join(dir, "dist"));
}, 60_000);
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the icon and the tool flag n8n's community-node checks ask for", () => {
  it("the credential and both nodes name the same icon file", () => {
    expect(new LevyrailApi().icon).toBe("file:levyrail.svg");
    expect(new Levyrail().description.icon).toBe("file:levyrail.svg");
    expect(new LevyrailConnector().description.icon).toBe("file:levyrail.svg");
  });

  it("both nodes are usable as an AI agent's tools (every call is still proposed and approved)", () => {
    expect(new Levyrail().description.usableAsTool).toBe(true);
    expect(new LevyrailConnector().description.usableAsTool).toBe(true);
  });

  it.each(["nodes/Levyrail", "nodes/LevyrailConnector", "credentials"])(
    "the built %s directory holds the icon, the mark of the landing page byte for byte",
    async (sub) => {
      const built = await readFile(join(dir, "dist", sub, "levyrail.svg"), "utf8");
      expect(built).toBe(await readFile(MARK, "utf8"));
    },
  );

  it("the icon has no script and no address but its namespace", async () => {
    const svg = await readFile(MARK, "utf8");
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svg).not.toMatch(/<script|on[a-z]+=|href=|url\(\s*["']?https?:/i);
    expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', "")).not.toMatch(/https?:/);
  });
});
