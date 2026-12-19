import qrcode from "qrcode-generator";

/**
 * A receipt's public page as a QR code, for the client report's "Verify online" (ADR-031, decision
 * of 18/12 item 2). The encoder is `qrcode-generator`, pinned exactly, with no runtime dependency
 * and no network call (C4, levyrail-ops #4 7844780938). Only its module matrix is used: the SVG is
 * drawn here as React elements, never from the library's HTML.
 *
 * The only input is the URL of the public receipt page, `<app origin>/r/<public_id>`. A public id
 * that is not the 22-character base64url id of api-spec §6.6, or an origin that is not a bare
 * http(s) origin, gives no URL and so no code.
 */

const PUBLIC_ID = /^[A-Za-z0-9_-]{22}$/;
/** Modules of light margin around the code, as the QR standard asks (four). */
const QUIET = 4;

/** `<origin>/r/<public_id>`, or null when either part is not what it must be. */
export function receiptPageUrl(origin: string, publicId: string): string | null {
  if (!PUBLIC_ID.test(publicId)) return null;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.origin !== origin) return null; // no path, query, user or trailing slash
  return `${origin}/r/${publicId}`;
}

/** The dark modules of the code for `text`: error correction M, the smallest version that fits. */
export function qrModules(text: string): { readonly size: number; readonly dark: boolean[][] } {
  const code = qrcode(0, "M");
  code.addData(text, "Byte");
  code.make();
  const size = code.getModuleCount();
  const dark = Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) => code.isDark(r, c)),
  );
  return { size, dark };
}

/** One path of unit squares, one per dark module, offset by the quiet zone. */
function pathOf(dark: readonly (readonly boolean[])[]): string {
  const parts: string[] = [];
  dark.forEach((row, r) => {
    row.forEach((on, c) => {
      if (on) parts.push(`M${String(c + QUIET)} ${String(r + QUIET)}h1v1h-1z`);
    });
  });
  return parts.join("");
}

/**
 * The code for one receipt's public page, or nothing when the id or origin is not valid. Its size
 * comes from CSS (`className`); the drawing scales without blurring.
 */
export function ReceiptQr({
  origin,
  publicId,
  className,
}: {
  origin: string;
  publicId: string;
  className?: string;
}) {
  const url = receiptPageUrl(origin, publicId);
  if (url === null) return null;
  const { size, dark } = qrModules(url);
  const box = size + QUIET * 2;
  return (
    <svg
      className={className}
      viewBox={`0 0 ${String(box)} ${String(box)}`}
      role="img"
      aria-label="QR code of this receipt's public page"
      data-url={url}
      shapeRendering="crispEdges"
    >
      <rect width={box} height={box} fill="#fff" />
      <path d={pathOf(dark)} fill="#000" />
    </svg>
  );
}
