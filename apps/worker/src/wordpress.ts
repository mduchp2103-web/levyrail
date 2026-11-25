import { WordPressAdapter } from "@levyrail/cms-wordpress";
import type { CmsFactory } from "./credentials.js";

/**
 * The CMS client of one site (LEV-003d): the WordPress adapter (#77) with the site's resolved
 * credential, allowed to reach only the host of the site's own `base_url`. A development CA
 * comes from `ca` (tests) or `NODE_EXTRA_CA_CERTS` (local stack); both only in development.
 */
export function wordPressFactory(ca?: string): CmsFactory {
  return (site, credential) =>
    new WordPressAdapter({
      site,
      allowedHosts: URL.canParse(site.baseUrl) ? [new URL(site.baseUrl).hostname] : [],
      username: credential.username,
      applicationPassword: credential.applicationPassword,
      ...(ca !== undefined ? { ca } : {}),
    });
}
