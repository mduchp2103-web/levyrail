import type {
  CmsPost,
  CmsPublishRequest,
  CmsUnpublishRequest,
  CmsReader,
  CmsSiteRef,
  CmsWriteResult,
  CmsWriter,
  RuntimeEnv,
} from "@levyrail/contracts";
import {
  type ConnectorKey,
  type Db,
  cmsSiteSealBinding,
  cmsSiteSecretFor,
  openCmsSiteSecret,
  withOrg,
} from "@levyrail/db";

/** A site's WordPress credential, resolved on the server from `credential_ref`. */
export interface SiteCredential {
  readonly username: string;
  readonly applicationPassword: string;
}

export class CredentialError extends Error {
  override readonly name = "CredentialError";
  constructor(
    readonly code:
      | "credential_not_found"
      | "credential_malformed"
      | "invalid_credential_ref"
      | "credential_unopenable",
    /** The ref (a name, never a secret) is the only detail ever put in the message. */
    readonly ref: string,
  ) {
    super(`${code}: ${ref}`);
  }
}

export interface CredentialResolver {
  resolveCredential(credentialRef: string): SiteCredential;
}

/**
 * One canonical form, so one reference names exactly one secret: `credential_ref` must already
 * be `[A-Z0-9_]{1,64}` (e.g. `WP_DEMO_A`) and maps to `LEVYRAIL_CRED_<ref>` unchanged. Any other
 * spelling is refused before lookup, never normalised (Codex review of #106).
 */
export const CREDENTIAL_REF = /^[A-Z0-9_]{1,64}$/;

export const credentialVariable = (ref: string) => {
  if (!CREDENTIAL_REF.test(ref)) throw new CredentialError("invalid_credential_ref", "?");
  return `LEVYRAIL_CRED_${ref}`;
};

/** `username:application password`, both parts non-empty; null otherwise. */
const splitCredential = (raw: string): SiteCredential | null => {
  const colon = raw.indexOf(":");
  if (colon <= 0 || colon === raw.length - 1) return null;
  return { username: raw.slice(0, colon), applicationPassword: raw.slice(colon + 1) };
};

/**
 * `LEVYRAIL_CRED_<REF>` = `username:application password` (LEV-003b): development and tests only,
 * see `unsealedSiteResolver`. Errors carry a code and the ref, never the value.
 */
export function envCredentialResolver(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CredentialResolver {
  return {
    resolveCredential(ref) {
      const raw = env[credentialVariable(ref)];
      if (raw === undefined || raw === "") throw new CredentialError("credential_not_found", ref);
      const credential = splitCredential(raw);
      if (credential === null) throw new CredentialError("credential_malformed", ref);
      return credential;
    },
  };
}

/**
 * What a site without a sealed row falls back to (F10-2): `LEVYRAIL_CRED_<REF>` in development only.
 * Elsewhere such a site has no credential at all, even with the variable set: a reference is a name
 * that any organization's site can carry, so a process-wide secret must never answer to it.
 */
export function unsealedSiteResolver(
  mode: RuntimeEnv,
  env: Readonly<Record<string, string | undefined>>,
): CredentialResolver {
  if (mode === "development") return envCredentialResolver(env);
  return {
    resolveCredential(ref) {
      credentialVariable(ref); // the same refusal of a malformed reference
      throw new CredentialError("credential_not_found", ref);
    },
  };
}

/**
 * The undo's write through a client that may not have one (ADR-020 §3.2): nothing is sent then,
 * so `failed` is true.
 */
function unpublishWith(
  client: CmsWriter,
  site: CmsSiteRef,
  r: CmsUnpublishRequest,
): Promise<CmsWriteResult> {
  if (client.unpublishPost === undefined)
    return Promise.resolve({
      kind: "failed",
      errorClass: "adapter_misconfigured",
      httpStatus: null,
    });
  return client.unpublishPost(site, r);
}

/** Builds the CMS client of one site with its credential (the adapter, #77, once merged). */
export type CmsFactory = (site: CmsSiteRef, credential: SiteCredential) => CmsReader & CmsWriter;

/**
 * One reader/writer for every site: resolves the site's credential for each call and delegates
 * to a per-site client. No client is shared between sites (no singleton). A missing credential
 * throws before any request, so a dispatch stops at the draft read, before its attempt.
 */
export function siteCms(resolver: CredentialResolver, factory: CmsFactory): CmsReader & CmsWriter {
  const client = (site: CmsSiteRef) =>
    factory(site, resolver.resolveCredential(site.credentialRef));
  return {
    // async: a credential error becomes a rejection, like any other read or write failure.
    readPost: async (site: CmsSiteRef, postId: string): Promise<CmsPost> =>
      client(site).readPost(site, postId),
    publishPost: async (site: CmsSiteRef, r: CmsPublishRequest): Promise<CmsWriteResult> =>
      client(site).publishPost(site, r),
    unpublishPost: async (site: CmsSiteRef, r: CmsUnpublishRequest): Promise<CmsWriteResult> =>
      unpublishWith(client(site), site, r),
  };
}

/** The credential of a site of one org, read on the server (ADR-006 §2.2). */
export interface SiteCredentialSource {
  credentialFor(orgId: string, site: CmsSiteRef): Promise<SiteCredential>;
}

/**
 * The sealed row of the site first (`cms_site_secrets`, 0104), read under the job's org: another
 * org's site reads as no row. The fallback is asked only when there is NO row (#1234 step 1;
 * `unsealedSiteResolver`: outside development it has nothing to give). A row that exists and does not open (no key, another key, sealed for another org, site
 * or host, not `user:password`) is a refusal, `credential_unopenable`: never the environment.
 * The error names the site id only, never a value.
 */
export function sealedFirstSource(
  db: Db,
  key: ConnectorKey | null,
  fallback: CredentialResolver,
): SiteCredentialSource {
  return {
    async credentialFor(orgId, site) {
      const row = await withOrg(db, orgId, (tx) => cmsSiteSecretFor(tx, site.id));
      if (row === null) return fallback.resolveCredential(site.credentialRef);
      const refuse = () => new CredentialError("credential_unopenable", site.id);
      // The credential is sent to `site.baseUrl`: it must be the host the row was sealed for.
      if (key === null || row.siteId !== site.id || row.orgId !== orgId) throw refuse();
      if (new URL(row.baseUrl).host !== new URL(site.baseUrl).host) throw refuse();
      const raw = openCmsSiteSecret(
        key,
        cmsSiteSealBinding({ orgId, siteId: site.id, baseUrl: row.baseUrl }),
        row.sealed,
      );
      const credential = raw === null ? null : splitCredential(raw);
      if (credential === null) throw refuse();
      return credential;
    },
  };
}

/** The CMS client of one job: one site, its credential resolved once (#1234). */
export type CmsFor = (orgId: string, site: CmsSiteRef) => Promise<CmsReader & CmsWriter>;

/**
 * Resolves the credential once and binds the client to that site, so the draft read and the
 * one write of a dispatch use the same credential and no database read happens between the
 * attempt and the write (a throw there would be recorded as UNKNOWN). A call for another site
 * is refused.
 */
export function cmsForJob(source: SiteCredentialSource, factory: CmsFactory): CmsFor {
  return async (orgId, site) => {
    const client = factory(site, await source.credentialFor(orgId, site));
    const same = (other: CmsSiteRef) => {
      if (other.id !== site.id || other.baseUrl !== site.baseUrl)
        throw new CredentialError("credential_unopenable", other.id);
    };
    return {
      readPost: async (s: CmsSiteRef, postId: string): Promise<CmsPost> => {
        same(s);
        return client.readPost(s, postId);
      },
      publishPost: async (s: CmsSiteRef, r: CmsPublishRequest): Promise<CmsWriteResult> => {
        same(s);
        return client.publishPost(s, r);
      },
      unpublishPost: async (s: CmsSiteRef, r: CmsUnpublishRequest): Promise<CmsWriteResult> => {
        same(s);
        return unpublishWith(client, s, r);
      },
    };
  };
}

/**
 * The reader and writer a job uses. Without `cmsFor` (tests): the process-wide ones. With it: the
 * job's own client; when its credential cannot be resolved, a reader and writer that reject
 * without any request, so the job stops where a missing credential always stopped it (the
 * draft read of a dispatch, the read-back of a reconcile or verify), before any attempt. Any
 * other error (the database) rejects here.
 */
export async function cmsOfJob(
  deps: { readonly reader: CmsReader; readonly writer?: CmsWriter; readonly cmsFor?: CmsFor },
  orgId: string,
  site: CmsSiteRef,
): Promise<{ readonly reader: CmsReader; readonly writer?: CmsWriter }> {
  if (deps.cmsFor === undefined)
    return deps.writer === undefined
      ? { reader: deps.reader }
      : { reader: deps.reader, writer: deps.writer };
  try {
    const cms = await deps.cmsFor(orgId, site);
    return { reader: cms, writer: cms };
  } catch (e) {
    // Only a refusal stops the job as a missing credential does. Anything else (the database
    // away for a moment) is thrown on: the job fails, its claim lapses and it runs again, and
    // no verify result is stored for a blip.
    if (!(e instanceof CredentialError)) throw e;
    const fail = () => Promise.reject(e);
    return { reader: { readPost: fail }, writer: { publishPost: fail, unpublishPost: fail } };
  }
}
