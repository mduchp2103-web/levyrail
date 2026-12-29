import { useEffect, useMemo } from "react";
import { AnchorsPage } from "./Anchors.js";
import { rootsPageOn } from "./public-anchors.js";
import { App, type AppProps } from "./App.js";
import { BusyMark } from "./busy.js";
import { type ApiClient, createApiClient } from "./api.js";
import { PlanReservationPage } from "./PlanReservation.js";
import { PublicMetricsPage } from "./PublicMetrics.js";
import { PublicReceiptFrame, PublicReceiptPage } from "./PublicReceipt.js";
import {
  PUBLIC_VERIFICATION_TITLE,
  PublicVerificationFrame,
  PublicVerificationPage,
  type VerificationCheck,
  verificationCheck,
} from "./PublicVerification.js";
import { PublicFoot } from "./PublicFoot.js";
import { CONFIRM_PATH } from "./confirm-link.js";
import { ConfirmRoute } from "./ConfirmPage.js";
import { receiptSignatureCheck } from "./receipt-check.js";
import { usePath } from "./router.js";
import { turnstileCheck } from "./turnstile.js";

/**
 * The ADR-022 pages (`/numbers`, `/reserve`) and ADR-035's `/anchors` call routes that are
 * `planned` (api-spec §6.6c, ADR-035 §6.1): each is mounted only when its build flag is "1", so no
 * planned route is asked while it is off.
 */
export interface PublicPages {
  readonly publicMetrics: boolean;
  readonly planReservations: boolean;
  readonly publicAnchors?: boolean;
}
const PUBLIC_PAGES: PublicPages = {
  publicMetrics: import.meta.env.VITE_PUBLIC_METRICS === "1",
  planReservations: import.meta.env.VITE_PLAN_RESERVATIONS === "1",
  publicAnchors: rootsPageOn(),
};

/**
 * Entry of the page. `/r/<public id>` is the public receipt: it is for signed-out readers, so the
 * signed-in app is not mounted there at all and no session is asked for (dashboard-screens.md).
 */
const NOT_PUBLIC = "Not found. This receipt does not exist or is not public.";
export const PUBLIC_TITLE = "Public receipt · Levyrail";
const NUMBERS_TITLE = "Levyrail in numbers · Levyrail";
const RESERVE_TITLE = "Reserve a place · Levyrail";
const ANCHORS_TITLE = "Public roots · Levyrail";
export const CONFIRM_TITLE = "Confirm a receipt · Levyrail";

/** `notice` is shown above every screen: the development fake passes "FAKE DATA…" through it. */
export function Root({
  client,
  humanCheck,
  notice,
  publicPages = PUBLIC_PAGES,
}: AppProps & { readonly notice?: string; readonly publicPages?: PublicPages }) {
  return (
    <>
      {/* In a landmark of its own, so no content of the page is outside one (axe "region"). */}
      {notice !== undefined && (
        <aside className="dev-notice" aria-label="Development notice">
          <p role="note">{notice}</p>
        </aside>
      )}
      <Screens
        {...(client === undefined ? {} : { client })}
        {...(humanCheck === undefined ? {} : { humanCheck })}
        publicPages={publicPages}
      />
    </>
  );
}

function Screens({
  client,
  humanCheck,
  publicPages,
}: AppProps & { readonly publicPages: PublicPages }) {
  const path = usePath();
  const api = useMemo(() => client ?? createApiClient(), [client]);
  // The public page is for readers without a credential: its own requests carry no cookie.
  const anonymous = useMemo(
    () => client ?? createApiClient((url, init) => fetch(url, { ...init, credentials: "omit" })),
    [client],
  );
  // One check per mount: a fresh object would restart the page's read on every render (C7 S1).
  const vCheck = useMemo(() => verificationCheck(), []);
  const isPublic = path === "/r" || path.startsWith("/r/");
  // The public page of a verification (ADR-032 §3.6a): its route ships with the dashboard, no flag.
  const isVerification = path === "/rv" || path.startsWith("/rv/");
  const numbers = path === "/numbers" && publicPages.publicMetrics;
  const reserve = path === "/reserve" && publicPages.planReservations;
  const anchors = path === "/anchors" && publicPages.publicAnchors === true;
  // The client's link page (ADR-034 §3.2): its routes ship with the dashboard, so no flag.
  const confirm = path === CONFIRM_PATH;
  // The tab of every public page names the page (WCAG 2.4.2); the signed-in app sets its own.
  const title = isPublic
    ? PUBLIC_TITLE
    : isVerification
      ? PUBLIC_VERIFICATION_TITLE
      : numbers
        ? NUMBERS_TITLE
        : reserve
          ? RESERVE_TITLE
          : anchors
            ? ANCHORS_TITLE
            : confirm
              ? CONFIRM_TITLE
              : null;
  useEffect(() => {
    if (title !== null) document.title = title;
  }, [title]);
  if (isPublic)
    return (
      <div className="public-page">
        <PublicReceiptRoute path={path} client={anonymous} />
        <PublicFoot />
      </div>
    );
  if (isVerification)
    return (
      <div className="public-page">
        <PublicVerificationRoute path={path} client={anonymous} check={vCheck} />
        <PublicFoot />
      </div>
    );
  if (confirm) return <ConfirmRoute client={anonymous} />;
  if (numbers) return <PublicMetricsPage client={anonymous} />;
  if (anchors) return <AnchorsPage client={anonymous} />;
  if (reserve)
    return (
      <PlanReservationPage
        client={anonymous}
        humanCheck={
          humanCheck ??
          turnstileCheck(
            () => document.getElementById("human-check"),
            String(import.meta.env.VITE_TURNSTILE_SITE_KEY ?? ""),
          )
        }
      />
    );
  // The slow-page logo is for the signed-in app only: a public receipt may carry an agency's brand.
  return (
    <>
      <App client={api} {...(humanCheck === undefined ? {} : { humanCheck })} />
      <BusyMark />
    </>
  );
}

/** `/r/<id>`: exactly one segment is a public id; anything else under /r/ is the same 404. */
function PublicReceiptRoute({ path, client }: { path: string; client: ApiClient }) {
  const encoded = /^\/r\/([^/]+)$/.exec(path)?.[1];
  try {
    if (encoded !== undefined)
      return (
        <PublicReceiptPage
          client={client}
          publicId={decodeURIComponent(encoded)}
          signatureCheck={receiptSignatureCheck()}
        />
      );
  } catch {
    // A malformed escape is not an id.
  }
  return (
    <PublicReceiptFrame>
      <p role="alert">{NOT_PUBLIC}</p>
    </PublicReceiptFrame>
  );
}

/** `/rv/<id>`: as /r/, exactly one segment is a public id; anything else is the same 404. */
function PublicVerificationRoute({
  path,
  client,
  check,
}: {
  path: string;
  client: ApiClient;
  check: VerificationCheck | undefined;
}) {
  const encoded = /^\/rv\/([^/]+)$/.exec(path)?.[1];
  try {
    if (encoded !== undefined)
      return (
        <PublicVerificationPage
          client={client}
          publicId={decodeURIComponent(encoded)}
          check={check}
        />
      );
  } catch {
    // A malformed escape is not an id.
  }
  return (
    <PublicVerificationFrame>
      <p role="alert">There is no public verification at this address.</p>
    </PublicVerificationFrame>
  );
}
