import { spawn } from "node:child_process";
import { once } from "node:events";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";
import { MockLevyrail, mockKey } from "../contract/mock/server.js";

const script = fileURLToPath(new URL("delegated.js", import.meta.url));

for (const [run, decision] of [
  ["allow", "ALLOW"],
  ["approval", "REQUIRE_APPROVAL"],
  ["quota", "ALLOW"],
]) {
  const mock = new MockLevyrail({ decision, ...(run === "quota" ? { dailyActions: 1 } : {}) });
  const url = await mock.start();
  try {
    const child = spawn(process.env.K6_BIN ?? "k6", ["run", "--quiet", script], {
      stdio: "inherit",
      env: {
        ...process.env,
        LOAD_SMOKE: "1",
        LOAD_QUOTA_SMOKE: run === "quota" ? "1" : "0",
        K6_NO_USAGE_REPORT: "true",
        LOAD_RUN_ID: run,
        LEVYRAIL_BASE_URL: url,
        LOAD_A_AGENT_1: mockKey("agent", 1),
        LOAD_A_AGENT_2: mockKey("agent", 2),
        LOAD_B_AGENT_1: mockKey("agent", 3),
        LOAD_B_AGENT_2: mockKey("agent", 4),
        LOAD_A_HUMAN: mockKey("human", 1),
        LOAD_B_HUMAN: mockKey("human", 2),
      },
    });
    const [exit] = await once(child, "exit");
    if (exit !== 0) throw new Error(`k6 ${run} smoke exited with ${String(exit)}`);
  } finally {
    await mock.stop();
  }
}
