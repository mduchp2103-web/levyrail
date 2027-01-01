// ADR-040 §2.2: the second sealing key is a secret of its own, so no other key of the API may equal it.
// The names are written out: a list that loses one turns this red.
import { expect, it } from "vitest";
import { slackOtherSecretsOf } from "../src/routes/slack-webhook.js";
import { verifyHashKeyFromEnv } from "../src/verification-ports.js";

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const SECONDARY = "LEVYRAIL_CONNECTOR_SECRET_KEY_SECONDARY";

it.each(["LEVYRAIL_CONNECTOR_SECRET_KEY", SECONDARY])(
  "the verification hash key may not be %s",
  (name) => {
    const env = { LEVYRAIL_VERIFY_HASH_KEY: KEY.toString("hex"), [name]: KEY.toString("base64") };
    expect(() => verifyHashKeyFromEnv(env)).toThrow(
      `LEVYRAIL_VERIFY_HASH_KEY must differ from ${name}`,
    );
  },
);

it("the Slack signing secret may not be the second sealing key", () => {
  expect(slackOtherSecretsOf({ [SECONDARY]: "value-2" })).toEqual(["value-2"]);
});
