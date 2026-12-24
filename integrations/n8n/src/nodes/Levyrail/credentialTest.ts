/**
 * The check n8n runs when a connection is saved (#2033 part 2): one `GET /v1/usage` with the key,
 * which every kind of key may read and which returns no action data. It keeps the rules of `connect`
 * (the key's shape, https or localhost) and its answer repeats neither the key nor the address.
 */
import type {
  ICredentialsDecrypted,
  ICredentialTestFunctions,
  INodeCredentialTestResult,
} from "n8n-workflow";
import { LevyrailError, LevyrailNetworkError } from "@levyrail/sdk";
import { checkCredentials } from "./call.js";

/** The longest a saved connection waits for the API (the SDK's default is 30 seconds). */
const TIMEOUT_MS = 10_000;

export async function levyrailApiTest(
  this: ICredentialTestFunctions,
  credential: ICredentialsDecrypted,
): Promise<INodeCredentialTestResult> {
  const checked = checkCredentials(credential.data ?? {}, TIMEOUT_MS);
  if (!checked.ok) return { status: "Error", message: checked.message };
  try {
    await checked.connection.client.usage.get();
    return { status: "OK", message: "Connection tested successfully" };
  } catch (e) {
    if (e instanceof LevyrailError)
      return {
        status: "Error",
        message:
          e.status === 401
            ? "The API refused the key (401). Use an agent key (lr_test_ or lr_live_) that is not revoked."
            : `The API answered ${String(e.status)} (${e.code}).`,
      };
    if (e instanceof LevyrailNetworkError)
      return { status: "Error", message: "The API could not be reached: check the base URL." };
    return { status: "Error", message: "The connection could not be tested." };
  }
}
