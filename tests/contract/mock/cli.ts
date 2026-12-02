// `pnpm exec tsx tests/contract/mock/cli.ts [--decision ALLOW|REQUIRE_APPROVAL|DENY] [--port N]`
// Runs the mock API until it is stopped and prints `listening <url>` on the first line, then the
// keys it accepts, for a client in another language (or a person with n8n) to talk to. Any key of
// the shape `lr_test_agentNNN_<43>` or `lr_test_humanNNN_<43>` works; each is its own principal.
import { MockLevyrail, mockKey } from "./server.js";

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
const url = await mock.start(Number(arg("port") ?? "0"));
process.stdout.write(
  `listening ${url}\nagent key ${mockKey("agent", 1)}\nhuman key ${mockKey("human", 1)}\n`,
);
const stop = () => {
  void mock.stop().then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
