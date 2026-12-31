// F16-51 (review): the MCP image starts http-main.ts with `node`, which has no default SIGTERM action
// as the first process of a container, so the entry must handle the signal itself and exit 0.
// The real entry is run as the image runs it (node + the tsx loader). No tenant data: N/A.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../..");

describe("http-main.ts handles SIGTERM itself", () => {
  it("closes and exits 0 within the grace period", async () => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        resolve(root, "infra/node_modules/tsx/dist/loader.mjs"),
        resolve(root, "packages/mcp-server/src/http-main.ts"),
      ],
      {
        cwd: root,
        env: { PATH: "", LEVYRAIL_API_URL: "http://127.0.0.1:9", PORT: "0" },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let err = "";
    let sent = false;
    const result = await new Promise<{ code: number | null; signal: string | null }>(
      (done, fail) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          fail(new Error(`did not stop; stderr: ${err}`));
        }, 15_000);
        child.stderr.on("data", (d: Buffer) => {
          err += d.toString();
          if (!sent && err.includes("listening")) {
            sent = true;
            child.kill("SIGTERM");
          }
        });
        child.on("error", fail);
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          done({ code, signal });
        });
      },
    );
    expect(result).toEqual({ code: 0, signal: null });
    expect(err).toContain("SIGTERM, closing");
  }, 20_000);
});
