/**
 * The check n8n runs when a connection is saved (#2033 part 2): one `GET /v1/usage` with the key,
 * which every kind of key may read and which returns no action data. It keeps the rules of `connect`
 * (the key's shape, https or localhost). Its answer is built from fixed text and the status: it never
 * repeats the key, the address or any text the server sent, and the code only when it has the shape
 * of a Levyrail code and does not hold the key.
 */
import type {
  ICredentialsDecrypted,
  ICredentialTestFunctions,
  INodeCredentialTestResult,
} from "n8n-workflow";
import { LevyrailError, LevyrailNetworkError } from "@levyrail/sdk";
import { checkCredentials } from "./call.js";

/** The longest a saved connection waits for the API: one request, no retry (the SDK waits 30 s, twice more). */
const LIMITS = { timeoutMs: 10_000, maxRetries: 0 } as const;
/** A problem `code` of the API: lower case words with `_`. Anything else is not repeated. */
const CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** The part of `UsageResponse` that tells the Levyrail API from any other JSON service. */
function isUsage(value: unknown): boolean {
  if (typeof value !== "object" || value === null || !("actions" in value)) return false;
  const actions: unknown = value.actions;
  if (typeof actions !== "object" || actions === null) return false;
  const counts = actions as Record<string, unknown>;
  return Number.isFinite(counts["limit"]) && Number.isFinite(counts["used"]);
}

const error = (message: string): INodeCredentialTestResult => ({ status: "Error", message });

export async function levyrailApiTest(
  this: ICredentialTestFunctions,
  credential: ICredentialsDecrypted,
): Promise<INodeCredentialTestResult> {
  const checked = checkCredentials(credential.data ?? {}, LIMITS);
  if (!checked.ok) return error(checked.message);
  const { apiKey, client } = checked.connection;
  try {
    const usage: unknown = await client.usage.get();
    // another service behind the address may answer 2xx: the usage reply has `actions`, an object
    // with a number `limit` and a number `used` (contract UsageResponse)
    if (!isUsage(usage))
      return error(
        "The address answered, but it does not look like the Levyrail API: check the base URL.",
      );
    return { status: "OK", message: "Connection tested successfully" };
  } catch (e) {
    if (e instanceof LevyrailError) {
      if (e.status === 401)
        return error(
          "The API refused the key (401). Use an agent key (lr_test_ or lr_live_) that is not revoked.",
        );
      const code = CODE.test(e.code) && !e.code.includes(apiKey) ? ` (${e.code})` : "";
      return error(`The API answered ${String(e.status)}${code}.`);
    }
    if (e instanceof LevyrailNetworkError)
      return error("The API could not be reached: check the base URL.");
    return error("The connection could not be tested.");
  }
}
