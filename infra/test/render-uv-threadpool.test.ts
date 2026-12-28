// F13-22 (C13): libuv runs at most half of its thread pool (4) as DNS lookups, and a slow name holds
// a slot past our deadline. The API and the worker are declared with a pool of 16 (8 lookups).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Service {
  name: string;
  envVars?: { key: string; value?: string }[];
}
const blueprint = parse(
  readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8"),
) as {
  services: Service[];
};

describe("UV_THREADPOOL_SIZE in render.yaml (F13-22)", () => {
  for (const name of ["levyrail-api", "levyrail-worker"]) {
    it(`${name} runs with a thread pool of 16`, () => {
      const service = blueprint.services.find((s) => s.name === name);
      const v = service?.envVars?.filter((e) => e.key === "UV_THREADPOOL_SIZE");
      expect(v).toEqual([{ key: "UV_THREADPOOL_SIZE", value: "16" }]);
    });
  }
  it("no other service sets it (it is not needed there)", () => {
    const others = blueprint.services.filter(
      (s) => !["levyrail-api", "levyrail-worker"].includes(s.name),
    );
    for (const s of others) {
      expect(s.envVars?.some((e) => e.key === "UV_THREADPOOL_SIZE") ?? false, s.name).toBe(false);
    }
  });
});
