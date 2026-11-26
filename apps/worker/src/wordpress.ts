import { WordPressAdapter } from "@levyrail/cms-wordpress";
import type { CmsFactory } from "./credentials.js";

/**
 * The CMS client of one site (LEV-003d): the WordPress adapter (#77) with the site's resolved
 * credential, allowed to reach only the host of the site's own `base_url`. A development CA
 * comes from `ca` (tests) or `NODE_EXTRA_CA_CERTS` (local stack); both only in development.
 */
export function wordPressFactory(
  ca?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): CmsFactory {
  // The worker decides development mode from its own environment; the adapter checks
  // process.env too. Both must agree, so refuse here first (independent review of #121, S4).
  if (ca !== undefined && env.LEVYRAIL_ENV !== "development")
    throw new Error("dev_ca_outside_development");
  return (site, credential) =>
    new WordPressAdapter({
      site,
      allowedHosts: URL.canParse(site.baseUrl) ? [new URL(site.baseUrl).hostname] : [],
      username: credential.username,
      applicationPassword: credential.applicationPassword,
      ...(ca !== undefined ? { ca } : {}),
    });
}
