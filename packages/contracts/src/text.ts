/**
 * Text as it is hashed and compared (ADR-001 §7): Unicode NFC, line endings LF. The same function
 * is used for the approval snapshot and for the CMS read-back, so both sides compare equal.
 *
 * This module imports nothing: the public schemas (`api/common.ts`) use it, and the dashboard loads
 * those in the browser, where `node:crypto` (pulled in by `jcs.ts`) does not exist (W9-1).
 */
export const normalizeText = (s: string): string => s.normalize("NFC").replace(/\r\n?/g, "\n");
