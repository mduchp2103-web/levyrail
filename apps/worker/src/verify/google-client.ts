// The Google app of the Search Console connect button, as the worker needs it for the token
// exchange of a read (ADR-011b §2.2): the one OAuth client pair that reaches the worker.

export interface GoogleConnectClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Its messages name the variable and the rule, never a value. */
export class GoogleConnectClientError extends Error {
  override readonly name = "GoogleConnectClientError";
}

const ID = "LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_ID";
const SECRET = "LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_SECRET";

/**
 * `LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_ID` and `…_CLIENT_SECRET`, by the rule of the API's
 * pairs (ADR-011 §2.7): no value on either side, absent or blank, is off (null: every Search
 * Console read ends `no_credential`); a value on one side only, or one that is not 8 to 512
 * printable characters,
 * stops the start-up; the secret is not the id.
 */
export function googleConnectClientFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): GoogleConnectClient | null {
  const id = env[ID];
  const secret = env[SECRET];
  // Off: neither side has a value. A host keeps a declared variable that was left empty as ""
  // and leaves out one that was never saved, so blank and absent are the same "not set" here;
  // a blank field next to a missing one must not stop the worker as half a pair would.
  if ((id ?? "").trim() === "" && (secret ?? "").trim() === "") return null;
  for (const [name, value, other] of [
    [ID, id, SECRET],
    [SECRET, secret, ID],
  ] as const) {
    if (value === undefined)
      throw new GoogleConnectClientError(`${name} is required with ${other}`);
    if (!/^[!-~]{8,512}$/.test(value))
      throw new GoogleConnectClientError(
        `${name} must be 8 to 512 printable characters, no spaces`,
      );
  }
  if (id === secret) throw new GoogleConnectClientError(`${SECRET} must not equal ${ID}`);
  return { clientId: id as string, clientSecret: secret as string };
}
