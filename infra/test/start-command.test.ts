// F16-51 (round 5, ops #2): the start command of the API, worker and MCP images runs the program as
// the process that gets the signal. The `tsx` command is a parent that ends its child 60 ms after a
// SIGTERM, so a busy worker was cut in the middle of its own shutdown. Each CMD is read from its
// Dockerfile and run here the way the image runs it (`/app` is the repository, PATH has no `tsx`):
// a stand-in entry takes 400 ms to clean up after SIGTERM and must finish. No tenant data: N/A.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const IMAGES = [
  "infra/docker/api.Dockerfile",
  "infra/docker/worker.Dockerfile",
  "infra/mcp/Dockerfile",
];

const cmdOf = (file: string): string[] => {
  const line = readFileSync(resolve(root, file), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("CMD "))
    .at(-1);
  if (line === undefined) throw new Error(`${file} has no CMD`);
  return JSON.parse(line.slice(4)) as string[];
};

const ENTRY = `
import { setTimeout as sleep } from "node:timers/promises";
const type: string = "ts";
process.on("SIGTERM", () => {
  void sleep(400).then(() => {
    process.stdout.write("cleaned-up " + type + "\\n");
    process.exit(0);
  });
});
process.stdout.write("ready\\n");
setInterval(() => undefined, 1000);
`;

function runCmd(cmd: string[], entry: string): Promise<{ code: number | null; out: string }> {
  // The image's own paths: `/app/...` is the repository; the entry argument is the stand-in.
  const argv = cmd.map((a, i) =>
    i === cmd.length - 1 ? entry : a.startsWith("/app/") ? resolve(root, a.slice(5)) : a,
  );
  const [bin = "", ...args] = argv;
  return new Promise((done, fail) => {
    // PATH holds the directory of `node` and nothing else: no `tsx` command, as in the image.
    const child = spawn(bin, args, {
      cwd: dirname(entry),
      env: { PATH: dirname(process.execPath), NODE_ENV: "production" },
    });
    let out = "";
    let err = "";
    let stopped = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(new Error(`no shutdown; stdout: ${out} stderr: ${err}`));
    }, 15_000);
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      if (!stopped && out.includes("ready")) {
        stopped = true;
        child.kill("SIGTERM");
      }
    });
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, out });
    });
  });
}

describe("the start command lets the program finish its own shutdown (F16-51)", () => {
  const dir = mkdtempSync(join(tmpdir(), "levyrail-start-"));
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, ENTRY);
  it.each(IMAGES)(
    "%s: SIGTERM, 400 ms of cleanup, exit 0",
    async (file) => {
      const cmd = cmdOf(file);
      expect(cmd[0]).toBe("node"); // the program is the process that gets the signal
      const { code, out } = await runCmd(cmd, entry);
      expect(out).toContain("cleaned-up ts");
      expect(code).toBe(0);
    },
    20_000,
  );
  it("the loader is the same file in every image", () => {
    expect(new Set(IMAGES.map((f) => cmdOf(f).slice(0, 3).join(" "))).size).toBe(1);
  });
  it("cleanup", () => {
    rmSync(dir, { recursive: true, force: true });
  });
});
