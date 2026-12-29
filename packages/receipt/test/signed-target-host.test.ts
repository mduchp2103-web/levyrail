import { expect, it } from "vitest";
import { signedTargetHost } from "../src/index.js";

const host = (v: unknown) => signedTargetHost(Buffer.from(JSON.stringify(v), "utf8"));

it("reads the public host that was signed, and nothing else is a host", () => {
  expect(host({ target: { host: "shop.example.com" } })).toBe("shop.example.com");
  for (const v of [
    {},
    null,
    1,
    { target: null },
    { target: {} },
    { target: { host: 1 } },
    { target: { host: "a b" } },
  ])
    // prettier-ignore
    expect(host(v)).toBeNull();
  expect(signedTargetHost(Buffer.from("{", "utf8"))).toBeNull();
});
