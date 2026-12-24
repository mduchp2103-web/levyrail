import { useCallback, useEffect, useState } from "react";
import type { ChainEntry } from "./anchor-lines.js";
import type { ApiClient } from "./api.js";
import { LoadFailed, Loading } from "./PageState.js";
import {
  type AnchorDay,
  chainName,
  chainWords,
  explorerUrl,
  publicAnchors,
  timestampWords,
} from "./public-anchors.js";
import { Button } from "./ui/Button.js";
import { Icon } from "./ui/Icon.js";
import { type Column, Table } from "./ui/Table.js";
import { absoluteUtc } from "./ui/Time.js";
import "./anchors.css";

/**
 * What a root is, for a stranger who arrives from a receipt (C9's nit, C12 8018278543), in C13's
 * words checked against ADR-023 §2 and ADR-035 §6 (8019101711): it claims only the daily root.
 */
export const ANCHORS_WHAT =
  "Once a day, Levyrail combines the fingerprints of the receipts it signed since the last root into one fingerprint, the root, and publishes it here.";

/** ADR-035 §6.2, the fixed line above the table (C9 S1, 7988613327), verbatim. */
export const ANCHORS_LINE =
  "Each root covers the signatures added to that day's batch; one made just before midnight UTC can be in the next day's root. A receipt's own page shows which root holds it.";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly days: readonly AnchorDay[] };

/** A day as `/anchors#<period>` names it: a period needs no decoding, so nothing else is read. */
const DAY_HASH = /^#([0-9]{4}-[0-9]{2}-[0-9]{2})$/;

/**
 * `/anchors` (ADR-035 §6.2): the public roots, one row per UTC day, newest first. For signed-out
 * readers: it asks only `GET /public/anchors`, with no credential, and shows nothing a tenant owns.
 * Every state has fixed words, so nothing is shown blank; completeness is never claimed. On a phone
 * each day stacks as a card, so the chain and the timestamp are never off-screen.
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
  // scroll to the day by itself. Any other fragment is ignored.
  useEffect(() => {
    if (state.kind !== "ready") return;
    const id = DAY_HASH.exec(window.location.hash)?.[1];
    if (id === undefined) return;
    document.getElementById(id)?.scrollIntoView({ block: "center" });
  }, [state]);

  // The day a receipt linked to is marked: `:target` cannot match rows that came after the load.
  const linked = DAY_HASH.exec(window.location.hash)?.[1];
  const columns: readonly Column<AnchorDay>[] = [
    {
      key: "day",
      header: "Day (UTC)",
      cell: (d) => (
        <strong
          id={d.period}
          className="anchors-nowrap"
          aria-current={d.period === linked ? "true" : undefined}
        >
          {d.period}
        </strong>
      ),
    },
    { key: "root", header: "Root", cell: (d) => <RootCell day={d} copy={copy} /> },
    {
      key: "size",
      header: "Size",
      cell: (d) => (
        <span className="anchors-nowrap">Up to {d.treeSize.toLocaleString("en-GB")}</span>
      ),
    },
    { key: "chain", header: "On chain", cell: (d) => <Chains chains={d.chains} /> },
    { key: "timestamp", header: "Timestamp", cell: (d) => <TimestampCell day={d} /> },
  ];

  return (
    <main className="anchors-page">
      <h1>Public roots</h1>
      <p className="anchors-intro">{ANCHORS_WHAT}</p>
      <p className="anchors-intro">{ANCHORS_LINE}</p>
      {state.kind === "loading" && <Loading />}
      {state.kind === "failed" && (
        <LoadFailed onRetry={() => void load()}>Could not load the roots.</LoadFailed>
      )}
      {state.kind === "ready" && state.days.length === 0 && <p>No root has been made yet.</p>}
      {state.kind === "ready" && state.days.length > 0 && (
        <Table
          caption="Roots by day"
          captionHidden
          columns={columns}
          rows={state.days}
          rowKey={(d) => d.period}
          stack
        />
      )}
    </main>
  );
}

function RootCell({ day, copy }: { day: AnchorDay; copy: (text: string) => Promise<void> }) {
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  return (
    <div className="anchors-root">
      <code title={day.root} className="anchors-nowrap">
        {day.root.slice(0, 12)}…
      </code>
      <Button
        icon={<Icon name="copy" />}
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
      </Button>
      <span role="status">
        {copied === "yes" ? "Copied." : copied === "failed" ? "Could not copy." : ""}
      </span>
    </div>
  );
}

/** ADR-023 §4.3's words; the date of an anchored chain never breaks at its hyphens. */
function ChainLine({ chain }: { chain: ChainEntry }) {
  const url = explorerUrl(chain);
  const date = chain.blockTime?.slice(0, 10);
  return (
    <>
      {chain.status === "anchored" && date !== undefined ? (
        <>
          Anchored on {chainName(chain.chain)} on{" "}
          <time dateTime={date} className="anchors-nowrap">
            {date}
          </time>{" "}
          (UTC)
        </>
      ) : (
        chainWords(chain)
      )}
      {url !== null && (
        <>
          {" "}
          <a className="anchors-scan" href={url} rel="noreferrer noopener" target="_blank">
            View on Basescan
          </a>
        </>
      )}
    </>
  );
}

/** One chain is one line; a list only when there are several. */
function Chains({ chains }: { chains: readonly ChainEntry[] }) {
  const [only] = chains;
  if (chains.length === 1 && only !== undefined) return <ChainLine chain={only} />;
  return (
    <ul className="anchors-chains">
      {chains.map((c) => (
        <li key={c.chain}>
          <ChainLine chain={c} />
        </li>
      ))}
    </ul>
  );
}

function TimestampCell({ day }: { day: AnchorDay }) {
  const file = (suffix: "root" | "tst") => `/public/anchors/${day.period}.${suffix}`;
  return (
    <div className="anchors-stamp">
      <span>{timestampWords(day.timestamp, absoluteUtc)}</span>
      <span className="anchors-files">
        <a href={file("root")} download>
          .root
        </a>
        {day.timestamp.status === "stamped" && (
          <a href={file("tst")} download>
            .tst
          </a>
        )}
      </span>
    </div>
  );
}
