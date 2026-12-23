import { spawn } from "node:child_process";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../tests/contract/mock/server.js";
import { APPROVAL_WAIT_MS, waitHint, whereIs } from "./typescript-sdk/run.js";

const ID = "8796a5e4-6bf8-4941-bf2b-8ba8f8c19ccf";
const HASH = "7a33c9db23941a029168036edc339c76aa80190badf0a1934eef50ddbbad5b9a";

it("example hint: the real API gets the dashboard link and the wait", () => {
  const text = waitHint({ baseUrl: "https://api.levyrail.com", id: ID, hash: HASH });
  expect(text).toContain(`https://app.levyrail.com/actions/${ID}`);
  expect(text).toMatch(/waits 3 minutes/);
  expect(APPROVAL_WAIT_MS).toBe(180_000);
  expect(text).not.toContain("curl");
  expect(waitHint({ baseUrl: "https://api.levyrail.com/", id: ID, hash: HASH })).toBe(text);
});

it("example hint: any other base URL gets the approval call, never a dashboard link or a key", () => {
  for (const baseUrl of ["http://127.0.0.1:44189", "http://127.0.0.1:44189/"]) {
    const text = waitHint({ baseUrl, id: ID, hash: HASH });
    expect(text).not.toContain("app.levyrail.com");
    expect(text).toContain(`http://127.0.0.1:44189/v1/approvals/${ID}/decision`);
    expect(text).toContain(`"snapshot_hash":"${HASH}"`);
    expect(text).toContain("$LEVYRAIL_HUMAN_KEY"); // the variable's name, not a key
    expect(text).not.toMatch(/lr_(test|live)_/);
    expect(text).toMatch(/waits 3 minutes/);
  }
});

it("example hint: the last line points at the dashboard only for the real API", () => {
  expect(whereIs("https://api.levyrail.com", ID)).toBe(`https://app.levyrail.com/actions/${ID}`);
  expect(whereIs("http://127.0.0.1:44189", ID)).toBe(`action ${ID}`);
});

it("example hint: the real script on the mock is approved with the printed call and finishes", async () => {
  const mock = new MockLevyrail({ decision: "REQUIRE_APPROVAL" });
  const baseUrl = await mock.start();
  try {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const child = spawn(`${root}node_modules/.bin/tsx`, ["examples/typescript-sdk/run.js"], {
      cwd: root,
      env: { ...process.env, LEVYRAIL_API_KEY: mockKey("agent", 1), LEVYRAIL_BASE_URL: baseUrl },
    });
    let out = "";
    const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
    const printed = new Promise((resolve) => {
      child.stdout.on("data", (d) => {
        out += d;
        if (out.includes("waits 3 minutes")) resolve(undefined);
      });
    });
    await printed;
    // A person does what the script printed: the call it shows, with a human key.
    const call = /curl -sS -X POST (\S+) .* -d '(\{.*\})'/.exec(out);
    expect(call).not.toBeNull();
    const [, url, body] = /** @type {RegExpExecArray} */ (call);
    expect(url).toBe(
      `${baseUrl}/v1/approvals/${/approvals\/(\S+)\/decision/.exec(url)?.[1]}/decision`,
    );
    const response = await globalThis.fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mockKey("human", 1)}`,
        "Content-Type": "application/json",
      },
      body,
    });
    expect(response.status).toBe(201);
    expect(await exited).toBe(0);
    expect(out).toMatch(/SUCCEEDED · action [0-9a-f-]{36}\n$/);
    expect(out).not.toContain("app.levyrail.com");
  } finally {
    await mock.stop();
  }
}, 30_000);
