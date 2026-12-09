/**
 * The TypeScript section of /start (docs/lev-005/screen-quickstart-ts.md): the three calls of the
 * `curl` scripts, with the SDK of `packages/sdk-ts`. Only text: the key comes from the environment,
 * never from this page.
 */

/**
 * Is `@levyrail/sdk` on npm? Not yet (`packages/sdk-ts/README.md`: private package). The page says
 * so while this is `false`; publishing is one change here and in its test.
 */
export const SDK_PUBLISHED = false;

/** The snippet. `origin` and `expiresAt` are fixed per visit, like the `curl` scripts. */
export function tsScript(origin: string, expiresAt: string): string {
  return [
    `// propose.ts: run as an ES module (top-level await), e.g. npx tsx propose.ts`,
    `import { createClient, LevyrailError, LevyrailNetworkError } from "@levyrail/sdk";`,
    ``,
    `// The key comes from the environment: never write it in the code.`,
    `const client = createClient({ apiKey: process.env.LEVYRAIL_API_KEY!, baseUrl: ${JSON.stringify(origin)} });`,
    ``,
    `try {`,
    `  // The estimate is a string of micro-units, never a number.`,
    `  const action = await client.actions.propose({`,
    `    type: "custom.hello",`,
    `    payload: { message: "Hello from my agent" },`,
    `    estimate: { amount_micros: "0", currency: "USD" },`,
    `    expires_at: ${JSON.stringify(expiresAt)},`,
    `  });`,
    `  console.log(action.action_id, action.policy.decision); // then approve it in the dashboard`,
    `} catch (e) {`,
    `  // Either error can mean the call was done: read e.outcomeUnknown, and do not resend`,
    `  // a mutating call by hand. Read the action first (client.actions.get).`,
    `  if (e instanceof LevyrailError) console.error(e.code, e.retryable, e.outcomeUnknown);`,
    `  else if (e instanceof LevyrailNetworkError) console.error("no answer", e.outcomeUnknown);`,
    `  else throw e;`,
    `}`,
    ``,
    `// --- report.ts: run it after the action is approved, with ACTION_ID set to its id`,
    `// (same imports, client and catch block as above)`,
    `const actionId = process.env.ACTION_ID!;`,
    `const token = await client.actions.issueExecutionToken(actionId);`,
    ``,
    `// ... your agent does its own work here, exactly once ...`,
    ``,
    `// Levyrail does not invent a cost: say it is unknown.`,
    `await client.actions.reportResult(actionId, {`,
    `  execution_token: token.execution_token,`,
    `  outcome: "succeeded",`,
    `  cost: { state: "unknown" },`,
    `});`,
  ].join("\n");
}

export function QuickstartTs({
  origin,
  expiresAt,
  sdkPublished = SDK_PUBLISHED,
}: {
  origin: string;
  expiresAt: string;
  sdkPublished?: boolean;
}) {
  return (
    <details>
      <summary>TypeScript</summary>
      {sdkPublished ? (
        <pre role="region" tabIndex={0} aria-label="Install command">
          npm install @levyrail/sdk
        </pre>
      ) : (
        <p>The TypeScript SDK is not on npm yet; in the closed beta you get the package from us.</p>
      )}
      <p>
        The same steps as the scripts above, in TypeScript: propose, then (after the approval) ask
        for the token and report. A receipt stays self-reported until Levyrail has stored evidence
        from an independent read.
      </p>
      <pre
        role="region"
        tabIndex={0}
        aria-label="TypeScript quickstart"
        data-testid="quickstart-ts"
      >
        {tsScript(origin, expiresAt)}
      </pre>
    </details>
  );
}
