// F1 connectors (docs/debut/f1-connectors-spec.md §5a.2, D3): the seal of a connector secret.
// AES-256-GCM with the key of LEVYRAIL_CONNECTOR_SECRET_KEY; the additional authenticated data
// binds the org, the account, the provider and the host, so a ciphertext moved to another row
// does not open. `openConnectorSecret` is for the worker's read port only.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ConnectorProvider } from "../schema.js";
import type { SealedSecret } from "./connectors.js";

/** Its messages are printed at start-up (API and worker): a message never carries a value. */
export class ConnectorKeyError extends Error {
  override readonly name = "ConnectorKeyError";
}

export interface ConnectorKey {
  /** Stored with every secret; a secret of another id is not opened with this key. */
  readonly id: string;
  readonly key: Buffer;
}

/** Whose secret this is: what the seal is bound to. */
export interface ConnectorSealBinding {
  readonly orgId: string;
  readonly accountId: string;
  readonly provider: ConnectorProvider;
  readonly host: string | null;
}

/** The longest secret a seal takes (the table allows 4096 bytes plus the tag). */
export const CONNECTOR_SECRET_MAX_BYTES = 4096;

/**
 * `LEVYRAIL_CONNECTOR_SECRET_KEY` (32 bytes, base64) and `LEVYRAIL_CONNECTOR_SECRET_KEY_ID`
 * (1 to 32 of `a-z 0-9 _ -`, default `k1`). Null when no key is configured: nothing can be
 * connected and every read ends `no_credential`.
 */
export function connectorKeyFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ConnectorKey | null {
  const raw = env.LEVYRAIL_CONNECTOR_SECRET_KEY;
  if (raw === undefined || raw === "") return null;
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64") !== raw)
    throw new ConnectorKeyError("LEVYRAIL_CONNECTOR_SECRET_KEY must be 32 bytes, base64-encoded");
  const id = env.LEVYRAIL_CONNECTOR_SECRET_KEY_ID ?? "";
  if (id !== "" && !/^[a-z0-9_-]{1,32}$/.test(id))
    throw new ConnectorKeyError("LEVYRAIL_CONNECTOR_SECRET_KEY_ID is 1 to 32 of a-z 0-9 _ -");
  return { id: id === "" ? "k1" : id, key };
}

const aad = (b: ConnectorSealBinding): Buffer =>
  Buffer.from(
    `levyrail:connector:v1|${b.orgId}|${b.accountId}|${b.provider}|${b.host ?? ""}`,
    "utf8",
  );

/** AES-256-GCM over `secret` with `data` as the additional authenticated data. */
function seal(key: ConnectorKey, data: Buffer, secret: string): SealedSecret {
  const plain = Buffer.from(secret, "utf8");
  if (plain.length < 1 || plain.length > CONNECTOR_SECRET_MAX_BYTES)
    throw new ConnectorKeyError("a connector secret is 1 to 4096 bytes");
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key.key, nonce);
  c.setAAD(data);
  return {
    keyId: key.id,
    nonce,
    ciphertext: Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]),
  };
}

/** The plain text, or null: another key id, other authenticated data, or changed bytes. */
function open(key: ConnectorKey, data: Buffer, sealed: SealedSecret): string | null {
  if (sealed.keyId !== key.id || sealed.nonce.length !== 12 || sealed.ciphertext.length < 17)
    return null;
  try {
    const body = Buffer.from(sealed.ciphertext);
    const d = createDecipheriv("aes-256-gcm", key.key, Buffer.from(sealed.nonce));
    d.setAAD(data);
    d.setAuthTag(body.subarray(body.length - 16));
    return Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]).toString(
      "utf8",
    );
  } catch {
    return null;
  }
}

/** Seals `secret` for exactly this account. The plain text is not kept anywhere. */
export function sealConnectorSecret(
  key: ConnectorKey,
  binding: ConnectorSealBinding,
  secret: string,
): SealedSecret {
  return seal(key, aad(binding), secret);
}

/**
 * The plain secret, or null when it cannot be opened with this key for this account: another
 * key id, another org, account, provider or host, or changed bytes. Null means `no_credential`;
 * the reason is never told and nothing is thrown, so no error text can carry key material.
 */
export function openConnectorSecret(
  key: ConnectorKey,
  binding: ConnectorSealBinding,
  sealed: SealedSecret,
): string | null {
  return open(key, aad(binding), sealed);
}

/** Whose bot token this is (F2 §6, api-spec §4.15): the org, the installation row and the workspace. */
export interface SlackInstallationSealBinding {
  readonly orgId: string;
  readonly installationId: string;
  readonly teamId: string;
}

const slackAad = (b: SlackInstallationSealBinding): Buffer =>
  Buffer.from(`slack-installation:${b.orgId}:${b.installationId}:${b.teamId}`, "utf8");

/**
 * Seals the bot token of a Slack installation for exactly this org, installation and workspace,
 * with the same key as the connector secrets. A token moved to another row does not open, and a
 * connector secret never opens as a Slack token (nor the reverse): the bound data differ.
 */
export function sealSlackInstallationSecret(
  key: ConnectorKey,
  binding: SlackInstallationSealBinding,
  token: string,
): SealedSecret {
  return seal(key, slackAad(binding), token);
}

/** The bot token, or null when it cannot be opened with this key for this installation. */
export function openSlackInstallationSecret(
  key: ConnectorKey,
  binding: SlackInstallationSealBinding,
  sealed: SealedSecret,
): string | null {
  return open(key, slackAad(binding), sealed);
}
