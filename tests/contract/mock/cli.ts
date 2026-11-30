// `pnpm exec tsx tests/contract/mock/cli.ts [--decision ALLOW|REQUIRE_APPROVAL|DENY] [--port N]`
// Runs the mock API until it is stopped and prints `listening <url>` on the first line, for a
// client in another language (or a person with n8n) to talk to. Keys: `lr_test_agent_<8+ chars>`
// and `lr_test_human_<8+ chars>`.
import { MockLevyrail } from "./server.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const decision = arg("decision");
if (decision !== undefined && !["ALLOW", "REQUIRE_APPROVAL", "DENY"].includes(decision)) {
  process.stderr.write("--decision must be ALLOW, REQUIRE_APPROVAL or DENY\n");
  process.exit(2);
}
const mock = new MockLevyrail(
  decision === undefined ? {} : { decision: decision as "ALLOW" | "REQUIRE_APPROVAL" | "DENY" },
);
const url = await mock.start(Number(arg("port") ?? 0));
process.stdout.write(`listening ${url}\n`);
process.on("SIGTERM", () => {
  void mock.stop().then(() => process.exit(0));
});
