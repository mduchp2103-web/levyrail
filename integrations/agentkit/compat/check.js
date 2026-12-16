// The isolated check of @levyrail/agentkit against the real AgentKit (ADR-024 §2.1). AgentKit is
// installed only here, from this directory's own npm lockfile, outside the pnpm workspace:
//
//   cd integrations/agentkit/compat && npm ci --ignore-scripts \
//     && ../../../node_modules/.bin/tsc -p tsconfig.json && ../../../node_modules/.bin/tsx check.js
//
// (tsc and tsx are the workspace's, so run `pnpm install` at the root first.) JavaScript checked by
// tsc, so the repository's lint, which runs where AgentKit is not installed, reads it untyped. It checks that the
// vendored declarations are the installed ones, that the provider type-checks as AgentKit's
// `ActionProvider` (tsconfig.json), and that AgentKit lists and runs its actions against the mock API.
import assert from "node:assert/strict";
import console from "node:console";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { AgentKit } from "@coinbase/agentkit";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { ACTION_NAMES, levyrailActionProvider } from "../src/index.js";

const VERSION = "0.10.4";
// this directory's own install (the package exports no `package.json`)
const installed = fileURLToPath(new URL("node_modules/@coinbase/agentkit/", import.meta.url));
/** @type {{ version: string }} */
const pkg = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
assert.equal(pkg.version, VERSION, "the installed AgentKit is the pinned version");

// 1. the vendored declarations are the installed ones, byte for byte below their header
const vendor = new URL(`../vendor/agentkit-${VERSION}/`, import.meta.url);
for (const file of [
  "action-providers/actionProvider.d.ts",
  "network/types.d.ts",
  "wallet-providers/walletProvider.d.ts",
]) {
  const original = readFileSync(join(installed, "dist", file));
  const sha256 = createHash("sha256").update(original).digest("hex");
  const copy = readFileSync(new URL(file, vendor), "utf8");
  const header =
    `// Vendored from @coinbase/agentkit ${VERSION}, dist/${file}, unchanged below this header.\n` +
    `// sha256 of the original file: ${sha256}\n\n`;
  assert.equal(copy, header + original.toString("utf8"), file);
}

// 2. AgentKit lists the provider's actions under the pinned names, and none off the closed list
/**
 * A wallet provider of only the public members, so AgentKit's own analytics never run.
 *
 * @param {import("@coinbase/agentkit").Network} network
 * @returns {import("@coinbase/agentkit").WalletProvider}
 */
const wallet = (network) =>
  /** @type {import("@coinbase/agentkit").WalletProvider} */ (
    /** @type {unknown} */ ({
      getAddress: () => "0x0000000000000000000000000000000000000001",
      getNetwork: () => network,
      getName: () => "compat",
      getBalance: () => Promise.resolve(0n),
      nativeTransfer: () => Promise.reject(new Error("not used")),
    })
  );

const mock = new MockLevyrail({ decision: "ALLOW" });
const baseUrl = await mock.start();
try {
  // AgentKit's own type: tsc fails here when the provider is not an AgentKit provider
  /** @type {import("@coinbase/agentkit").ActionProvider} */
  const provider = levyrailActionProvider({
    apiKey: mockKey("agent", 1),
    baseUrl,
  });
  const base = await AgentKit.from({
    walletProvider: wallet({ protocolFamily: "evm", chainId: "84532", networkId: "base-sepolia" }),
    actionProviders: [provider],
  });
  const actions = base.getActions();
  assert.deepEqual(
    actions.map((a) => a.name),
    [...ACTION_NAMES],
  );
  const other = await AgentKit.from({
    walletProvider: wallet({ protocolFamily: "evm", chainId: "1", networkId: "ethereum-mainnet" }),
    actionProviders: [provider],
  });
  assert.deepEqual(other.getActions(), []);

  // 3. an action runs through AgentKit, with its schema read by AgentKit's own zod
  const propose = actions.find((a) => a.name === "propose_action");
  assert.ok(propose);
  /** @type {unknown} */
  const args = propose.schema.parse({
    type: "http.request",
    payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "compat" },
    estimate: { amount_micros: "250000", currency: "USD" },
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const text = await propose.invoke(args);
  assert.match(text, /A proposal is not permission\. ALLOW/);
  console.log(`@levyrail/agentkit against @coinbase/agentkit ${VERSION}: ok`);
} finally {
  await mock.stop();
}
