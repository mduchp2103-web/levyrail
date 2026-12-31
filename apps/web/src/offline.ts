import { useSyncExternalStore } from "react";

/** Whether the browser says it is offline, kept current by its `online` and `offline` events. */
function onConnection(change: () => void): () => void {
  window.addEventListener("online", change);
  window.addEventListener("offline", change);
  return () => {
    window.removeEventListener("online", change);
    window.removeEventListener("offline", change);
  };
}
const isOffline = () => !navigator.onLine;
const neverOffline = () => false;

/** True while the browser is offline (R6-12h): a failed read and the top bar say so. */
export function useOffline(): boolean {
  return useSyncExternalStore(onConnection, isOffline, neverOffline);
}
