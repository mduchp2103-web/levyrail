// The worker's start-up and the Google connect pair (ADR-011b §2.2): a pair that is off must never
// stop the worker, however the host stores "not set".
import { expect, it } from "vitest";
import {
  GoogleConnectClientError,
  googleConnectClientFromEnv,
} from "../src/verify/google-client.js";

const ID = "LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_ID";
const SECRET = "LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_SECRET";

it("a blank field next to one that was never created is off, not half a pair", () => {
  // A dashboard keeps a declared variable as an empty string and leaves out one never saved.
  for (const env of [
    { [ID]: "" },
    { [SECRET]: "" },
    { [ID]: "  " },
    { [SECRET]: "\t" },
    { [ID]: "", [SECRET]: undefined },
    { [ID]: undefined, [SECRET]: " " },
  ])
    expect(googleConnectClientFromEnv(env), JSON.stringify(env)).toBeNull();
});

it("a value on one side only is still half a pair and stops the start-up", () => {
  for (const env of [
    { [ID]: "client-id-1" },
    { [ID]: "client-id-1", [SECRET]: "" },
    { [ID]: "client-id-1", [SECRET]: "  " },
    { [SECRET]: "s3cret-value" },
    { [ID]: "", [SECRET]: "s3cret-value" },
  ])
    expect(() => googleConnectClientFromEnv(env), JSON.stringify(env)).toThrow(
      GoogleConnectClientError,
    );
});
