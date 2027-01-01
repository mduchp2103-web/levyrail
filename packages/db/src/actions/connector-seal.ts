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

export interface SealingKey {
  /** Stored with every secret; a secret of another id is not opened with this key. */
  readonly id: string;
  readonly key: Buffer;
}

/** The current key, the only one that seals, and while a rotation runs a second one that only opens. */
export interface ConnectorKey extends SealingKey {
  /** The old key while it is retired, or the new one while it is introduced (ADR-040 §2.5). */
  readonly secondary?: SealingKey;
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

const KEY_ENV = "LEVYRAIL_CONNECTOR_SECRET_KEY";
const SECONDARY_ENV = "LEVYRAIL_CONNECTOR_SECRET_KEY_SECONDARY";

/** One key of 32 bytes in base64, and its id; `null` for an id that is not set. */
function readKey(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): { key: Buffer | null; id: string | null } {
  const raw = env[name] ?? "";
  const key = raw === "" ? null : Buffer.from(raw, "base64");
  if (key !== null && (key.length !== 32 || key.toString("base64") !== raw))
    throw new ConnectorKeyError(`${name} must be 32 bytes, base64-encoded`);
  const id = env[`${name}_ID`] ?? "";
  if (id !== "" && !/^[a-z0-9_-]{1,32}$/.test(id))
    throw new ConnectorKeyError(`${name}_ID is 1 to 32 of a-z 0-9 _ -`);
  return { key, id: id === "" ? null : id };
}

/**
 * `LEVYRAIL_CONNECTOR_SECRET_KEY` (32 bytes, base64) and `LEVYRAIL_CONNECTOR_SECRET_KEY_ID`
 * (1 to 32 of `a-z 0-9 _ -`, default `k1`), and while the key is rotated
 * `LEVYRAIL_CONNECTOR_SECRET_KEY_SECONDARY` with its `_SECONDARY_ID` (ADR-040 §2.1). Null when no
 * key is configured: nothing can be connected and every read ends `no_credential`. A set that could
 * not work is refused by the name of its variable (§2.2); an empty value counts as absent.
 */
export function connectorKeyFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ConnectorKey | null {
  const current = readKey(env, KEY_ENV);
  const second = readKey(env, SECONDARY_ENV);
  const refuse = (why: string) => new ConnectorKeyError(why);
  if (second.key !== null && second.id === null)
    throw refuse(`${SECONDARY_ENV} needs ${SECONDARY_ENV}_ID`);
  if (second.key === null && second.id !== null)
    throw refuse(`${SECONDARY_ENV}_ID is set without ${SECONDARY_ENV}`);
  if (current.key === null) {
    if (second.key !== null) throw refuse(`${SECONDARY_ENV} is set without ${KEY_ENV}`);
    if (current.id !== null) throw refuse(`${KEY_ENV}_ID is set without ${KEY_ENV}`);
    return null;
  }
  const id = current.id ?? "k1";
  if (second.key === null || second.id === null) return { id, key: current.key };
  if (second.id === id)
    throw refuse(`${SECONDARY_ENV}_ID must differ from ${KEY_ENV}_ID (default k1)`);
  if (second.key.equals(current.key)) throw refuse(`${SECONDARY_ENV} must differ from ${KEY_ENV}`);
  return { id, key: current.key, secondary: { id: second.id, key: second.key } };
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

/**
 * The plain text, or null: an id of neither loaded key, other authenticated data, or changed bytes.
 * Only the key whose id the row carries is tried (ADR-040 §2.4).
 */
function open(keys: ConnectorKey, data: Buffer, sealed: SealedSecret): string | null {
  const key = [keys, keys.secondary].find((k) => k?.id === sealed.keyId);
  if (key === undefined || sealed.nonce.length !== 12 || sealed.ciphertext.length < 17) return null;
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
 * The plain secret, or null when it cannot be opened with a loaded key for this account: another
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

/** Whose WordPress credential this is (issue #130 item 1, ADR-006 §2.2). */
export interface CmsSiteSealBinding {
  readonly orgId: string;
  readonly siteId: string;
  /** The host of the site's `base_url` (lower case, with its port if it has one). */
  readonly host: string;
}

/** The binding of a site as `cms_sites` stores it; `baseUrl` is the row's https URL. */
export function cmsSiteSealBinding(site: {
  readonly orgId: string;
  readonly siteId: string;
  readonly baseUrl: string;
}): CmsSiteSealBinding {
  return { orgId: site.orgId, siteId: site.siteId, host: new URL(site.baseUrl).host };
}

const cmsSiteAad = (b: CmsSiteSealBinding): Buffer =>
  Buffer.from(`levyrail:cms-site:v1|${b.orgId}|${b.siteId}|${b.host}`, "utf8");

/**
 * Seals the credential of a managed site (`username:application password`) for exactly this org,
 * site and host, with the same key as the connector secrets. A row moved to another org or
 * site, or a site whose `base_url` now names another host, does not open; a connector secret
 * or a Slack token never opens as a site credential (nor the reverse): the bound data differ.
 */
export function sealCmsSiteSecret(
  key: ConnectorKey,
  binding: CmsSiteSealBinding,
  credential: string,
): SealedSecret {
  return seal(key, cmsSiteAad(binding), credential);
}

/**
 * The credential, or null when it cannot be opened with this key for this site. Null is a
 * refusal, not an absence: the caller fails the action and never falls back to another secret.
 */
export function openCmsSiteSecret(
  key: ConnectorKey,
  binding: CmsSiteSealBinding,
  sealed: SealedSecret,
): string | null {
  return open(key, cmsSiteAad(binding), sealed);
}
