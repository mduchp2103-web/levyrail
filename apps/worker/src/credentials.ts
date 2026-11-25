import type {
  CmsPost,
  CmsPublishRequest,
  CmsReader,
  CmsSiteRef,
  CmsWriteResult,
  CmsWriter,
} from "@levyrail/contracts";

/** A site's WordPress credential, resolved on the server from `credential_ref`. */
export interface SiteCredential {
  readonly username: string;
  readonly applicationPassword: string;
}

export class CredentialError extends Error {
  override readonly name = "CredentialError";
  constructor(
    readonly code: "credential_not_found" | "credential_malformed" | "invalid_credential_ref",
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

/**
 * First resolver (LEV-003b): `LEVYRAIL_CRED_<REF>` = `username:application password`. The
 * encrypted store replaces it in LEV-007. Errors carry a code and the ref, never the value.
 */
export function envCredentialResolver(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CredentialResolver {
  return {
    resolveCredential(ref) {
      const raw = env[credentialVariable(ref)];
      if (raw === undefined || raw === "") throw new CredentialError("credential_not_found", ref);
      const colon = raw.indexOf(":");
      if (colon <= 0 || colon === raw.length - 1)
        throw new CredentialError("credential_malformed", ref);
      return { username: raw.slice(0, colon), applicationPassword: raw.slice(colon + 1) };
    },
  };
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
  };
}
