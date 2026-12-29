// R6PD-6: a thrown error's `name` is written to a log only when it is a short word.
import { describe, expect, it } from "vitest";
import type { Db } from "@levyrail/db";
import { errorClassName } from "../src/error-class-name.js";
import { createApp } from "../src/index.js";

const named = (name: string): Error => Object.assign(new Error("m"), { name });

describe("errorClassName", () => {
  it("keeps an ordinary class name", () => {
    expect(errorClassName(new TypeError("x"))).toBe("TypeError");
    expect(errorClassName(named("PostgresError"))).toBe("PostgresError");
  });
  it.each([
    ["a line break", "Err\nINJECTED: forged log line"],
    ["a space and a secret-looking tail", "Error sk_live_0123456789abcdef"],
    ["a URL", "https://user:pass@host/x"],
    ["more than 64 characters", "A".repeat(65)],
    ["an empty name", ""],
  ])("withholds a name with %s", (_why, name) => {
    expect(errorClassName(named(name))).toBe("error");
    expect(errorClassName(named(name), "?")).toBe("?");
  });
  it("answers the fallback for a value that is not an Error, and for a name that is not text", () => {
    expect(errorClassName("boom")).toBe("error");
    expect(errorClassName(null, "?")).toBe("?");
    expect(errorClassName(Object.assign(new Error("m"), { name: 5 as never }), "?")).toBe("?");
  });
});

describe("the routes that log a failure write only a filtered class name", () => {
  it("public anchors: a reader that throws an error with a forged name leaves the name out of the log", async () => {
    const logged: string[] = [];
    const forged = named("Error\nlevyrail: api stopped sk_live_canary-91");
    const app = createApp({
      db: null as unknown as Db,
      apiKey: { pepper: "p".repeat(40) },
      publicAnchors: { days: () => Promise.reject(forged) },
      logger: {
        error: (...a: unknown[]) => logged.push(a.map(String).join(" ")),
        warn: () => undefined,
        info: () => undefined,
      },
    } as never);
    expect((await app.request("/public/anchors")).status).toBe(500);
    expect(logged).toEqual(["public anchors: the read failed (?)"]);
    expect(logged.join("\n")).not.toContain("canary-91");
    expect(logged.join("\n")).not.toMatch(/\n/);
  });
});
