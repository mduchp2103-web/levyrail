import { useMemo } from "react";
import { App, type AppProps } from "./App.js";
import { createApiClient } from "./api.js";
import { PublicReceiptPage } from "./PublicReceipt.js";
import { usePath } from "./router.js";

/**
 * Entry of the page. `/r/<public id>` is the public receipt: it is for signed-out readers, so the
 * signed-in app is not mounted there at all and no session is asked for (dashboard-screens.md).
 */
export function Root({ client, humanCheck }: AppProps) {
  const path = usePath();
  const api = useMemo(() => client ?? createApiClient(), [client]);
  const encoded = /^\/r\/([^/]+)$/.exec(path)?.[1];
  if (encoded !== undefined) {
    try {
      return <PublicReceiptPage client={api} publicId={decodeURIComponent(encoded)} />;
    } catch {
      return <p role="alert">Not found. This receipt does not exist or is not public.</p>;
    }
  }
  return <App client={api} {...(humanCheck === undefined ? {} : { humanCheck })} />;
}
