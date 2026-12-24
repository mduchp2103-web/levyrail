import { useCallback, useEffect, useState } from "react";
import type { ApiClient } from "./api.js";
import { LoadFailed, Loading } from "./PageState.js";
import {
  type AnchorDay,
  chainWords,
  explorerUrl,
  publicAnchors,
  timestampWords,
} from "./public-anchors.js";
import { absoluteUtc } from "./ui/Time.js";
import "./anchors.css";

/** ADR-035 §6.2, the fixed line above the table (C9 S1, 7988613327), verbatim. */
export const ANCHORS_LINE =
  "Each root covers the signatures added to that day's batch; one made just before midnight UTC can be in the next day's root. A receipt's own page shows which root holds it.";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly days: readonly AnchorDay[] };

/**
 * `/anchors` (ADR-035 §6.2): the public roots, one row per UTC day, newest first. For signed-out
 * readers: it asks only `GET /public/anchors`, with no credential, and shows nothing a tenant owns.
 * Every state has fixed words, so nothing is shown blank; completeness is never claimed.
 */
export function AnchorsPage({
  client,
  copy = (text) => navigator.clipboard.writeText(text),
}: {
  client: ApiClient;
  /** The clipboard, for the root's Copy button; tests pass their own. */
  copy?: (text: string) => Promise<void>;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const load = useCallback(() => {
    let current = true;
    setState({ kind: "loading" });
    publicAnchors(client).then(
      (days) => {
        if (current) setState({ kind: "ready", days });
      },
      () => {
        if (current) setState({ kind: "failed" });
      },
    );
    return () => {
      current = false;
    };
  }, [client]);
  useEffect(load, [load]);
  // A receipt links to `/anchors#<period>`: the rows come after the load, so the browser cannot
  // scroll to the row by itself.
  useEffect(() => {
    if (state.kind !== "ready") return;
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (id === "") return;
    const row = document.getElementById(id);
    if (row instanceof HTMLTableRowElement) row.scrollIntoView({ block: "center" });
  }, [state]);

  return (
    <main className="anchors-page">
      <h1>Public roots</h1>
      <p>{ANCHORS_LINE}</p>
      {state.kind === "loading" && <Loading />}
      {state.kind === "failed" && (
        <LoadFailed onRetry={() => void load()}>Could not load the roots.</LoadFailed>
      )}
      {state.kind === "ready" && state.days.length === 0 && <p>No root has been made yet.</p>}
      {state.kind === "ready" && state.days.length > 0 && (
        <table tabIndex={0} aria-label="Roots by day">
          <thead>
            <tr>
              <th scope="col">Day (UTC)</th>
              <th scope="col">Root</th>
              <th scope="col">Size</th>
              <th scope="col">On chain</th>
              <th scope="col">Timestamp</th>
            </tr>
          </thead>
          <tbody>
            {state.days.map((d) => (
              <Row key={d.period} day={d} copy={copy} />
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}

function Row({ day, copy }: { day: AnchorDay; copy: (text: string) => Promise<void> }) {
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  const file = (suffix: "root" | "tst") => `/public/anchors/${day.period}.${suffix}`;
  return (
    <tr id={day.period}>
      <th scope="row">{day.period}</th>
      <td>
        <code title={day.root}>{day.root.slice(0, 12)}…</code>{" "}
        <button
          type="button"
          aria-label={`Copy the root of ${day.period}`}
          onClick={() => {
            copy(day.root).then(
              () => {
                setCopied("yes");
              },
              () => {
                setCopied("failed");
              },
            );
          }}
        >
          Copy
        </button>
        <span role="status">
          {copied === "yes" ? " Copied." : copied === "failed" ? " Could not copy." : ""}
        </span>
      </td>
      <td>Up to {day.treeSize.toLocaleString("en-GB")}</td>
      <td>
        <ul>
          {day.chains.map((c) => {
            const url = explorerUrl(c);
            return (
              <li key={c.chain}>
                {chainWords(c)}
                {url !== null && (
                  <>
                    {" "}
                    <a href={url} rel="noreferrer noopener" target="_blank">
                      View on Basescan
                    </a>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      </td>
      <td>
        {timestampWords(day.timestamp, absoluteUtc)}{" "}
        <a href={file("root")} download>
          .root
        </a>
        {day.timestamp.status === "stamped" && (
          <>
            {" "}
            <a href={file("tst")} download>
              .tst
            </a>
          </>
        )}
      </td>
    </tr>
  );
}
