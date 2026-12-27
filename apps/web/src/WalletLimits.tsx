import { WALLETS_PATH } from "./wallets-path.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { networkName } from "./network-name.js";
import { ApiProblem } from "./api.js";
import { refocus } from "./focus.js";
import { type SaveOutcome, WalletEditor } from "./WalletEditor.js";
import {
  ATOMIC,
  atomicToDecimal,
  findAsset,
  type WalletAsset,
  type WalletLimit,
  type WalletLimitList,
  type WalletsApi,
} from "./wallets.js";
import { Loading, LoadFailed } from "./PageState.js";
import { EmptyState } from "./EmptyState.js";

/** `409 version_conflict` (ADR-009a §2.2, §5.7), in plain words: nothing of this save was written. */
export const CONFLICT = "These limits were changed elsewhere and your save was not applied.";
/**
 * `409 version_conflict` on a create (`if_version: null`) while more wallets exist than are listed:
 * the wallet may be one beyond the 100 shown, which a reload would not show either, so the draft
 * stays.
 */
export const EXISTS =
  "This wallet already has limits that are not shown here; nothing was changed.";
/**
 * `409 version_conflict` on a create while the list is complete: someone else gave the wallet
 * limits after the form opened. The reloaded table shows them, as after a `CONFLICT`.
 */
export const CREATED = "This wallet was given limits elsewhere and your save was not applied.";

type State =
  | { readonly kind: "loading" | "failed" | "unavailable" }
  | { readonly kind: "ready"; readonly list: WalletLimitList };

/**
 * An atomic amount as text (hard rule 1: never a `number`): in the token's own unit when the server
 * listed the token, else in its smallest unit, said as such. Never rounded.
 */
export function tokenAmount(atomic: string, asset: WalletAsset | undefined): string {
  const shown = asset === undefined ? null : atomicToDecimal(atomic, asset.decimals);
  if (asset !== undefined && shown !== null) return `${shown} ${asset.symbol}`.trim();
  return ATOMIC.test(atomic) ? `${atomic} (smallest unit)` : "unreadable amount";
}

const limit = (atomic: string | null, asset: WalletAsset | undefined) =>
  atomic === null ? "No limit" : tokenAmount(atomic, asset);

function recipients(list: WalletLimit["allowed_recipients"]): string {
  if (list === null) return "Any";
  if (list.length === 0) return "None: no payment can be made";
  return list.join(", ");
}

/**
 * `/wallets` (api-spec §4.14, ADR-009 §2.7): what an agent may pay with x402 from each wallet of
 * this workspace, and what it has held and spent. The org comes from the session (hard rule 2);
 * amounts are atomic strings shown exactly in the token's decimals (hard rule 1).
 */
/** What became of one load of the list. */
type Load = "loaded" | "failed" | "superseded";

export function WalletLimits({ api }: { api: WalletsApi }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [message, setMessage] = useState<{ alert: boolean; text: string } | null>(null);
  // A new form after each load and each save that was sent: nothing typed is left ready to be sent
  // again. `rounds` is the current one; the answer to a save sent from an earlier form is ignored.
  const [round, setRound] = useState(0);
  const rounds = useRef(0);
  const nextRound = useCallback(() => {
    setRound(++rounds.current);
  }, []);
  const latest = useRef(0);
  // Keyboard focus (WCAG 2.4.3): a save disables the form and, once sent, replaces it, so the Save
  // button loses the focus. The answer takes it, which also has it read out.
  const messageRef = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (message !== null) refocus(messageRef.current);
  }, [message]);

  const reload = useCallback(() => {
    const mine = ++latest.current;
    nextRound();
    setState({ kind: "loading" });
    // Resolves to what became of this load: a newer one may have overtaken it.
    return api.listWalletLimits().then(
      (list): Load => {
        if (mine !== latest.current) return "superseded";
        setState({ kind: "ready", list });
        return "loaded";
      },
      (err: unknown): Load => {
        if (mine !== latest.current) return "superseded";
        // Only the API's own word means the route is not served; a 404 from anything in between
        // (a proxy, the static site) can be tried again.
        const apis404 =
          err instanceof ApiProblem &&
          err.problem.status === 404 &&
          err.problem.code === "not_found";
        setState({ kind: apis404 ? "unavailable" : "failed" });
        return "failed";
      },
    );
  }, [api, nextRound]);
  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <section aria-labelledby="wallets-title">
      <h1 id="wallets-title">Wallet limits</h1>
      {/* One sentence up front; the rest, word for word, one press away (web-v3, coordinator
          8113982825 item 2). */}
      <p className="v3-lead">What an agent may pay with x402 from each wallet of this workspace.</p>
      <details className="v3-more">
        <summary>How limits are counted</summary>
        <p>
          Amounts are in the token itself, not in a currency, and are not part of your cost. Limits
          are set by a person signed in to this dashboard, never by an agent or an API key. Payments
          are made by your own wallet: Levyrail holds no funds.
        </p>
        <p>
          &quot;Held&quot; is what proposed payments reserved and that has not yet been counted as
          paid or released, including payments whose outcome is unknown, which may already have been
          paid. &quot;Spent&quot; is what the agent reported as paid or a person confirmed; Levyrail
          does not check the chain. Both count against the day and month limits, by the UTC day the
          payment was proposed. A limit of 0 means the wallet may pay nothing.
        </p>
      </details>
      {state.kind === "loading" && <Loading />}
      {state.kind === "unavailable" && <p>Wallet limits are not available on this server yet.</p>}
      {state.kind === "failed" && (
        <LoadFailed onRetry={() => void reload()}>Could not load the wallet limits.</LoadFailed>
      )}
      {state.kind === "ready" && <WalletTable list={state.list} />}
      {state.kind === "ready" &&
        (state.list.assets === undefined || state.list.assets.length === 0 ? (
          <p>Limits cannot be set here until this server lists the tokens it accepts.</p>
        ) : (
          <WalletEditor
            key={round}
            api={api}
            wallets={state.list.data}
            assets={state.list.assets}
            more={state.list.more}
            onEdit={() => {
              // A "Saved." is about the last save, not the edit now under way.
              setMessage((m) => (m?.alert === true ? m : null));
            }}
            onDone={(outcome: SaveOutcome) => {
              // `round` is this form's (its key). An answer of any kind (saved, unknown, refused,
              // conflict) to a save sent from a form that a later load or save has replaced is
              // dropped: no message, no reload. A load that replaced the form may be of another
              // workspace (a new `api`), where that answer means nothing.
              if (round !== rounds.current) return;
              setMessage(null);
              const more = state.list.more;
              if (outcome.kind === "refused" || (outcome.kind === "exists" && more)) {
                setMessage({
                  alert: true,
                  text: outcome.kind === "exists" ? EXISTS : outcome.text,
                });
                return;
              }
              // Saved, unknown, a version conflict, or a create of a wallet given limits since the
              // form opened (the full list shows it): show what the server has now, in a new form.
              // An unknown save is not sent again (hard rule 5); a conflict wrote nothing (ADR-009a
              // §2.2, §5.7).
              const sent = reload();
              // The round of this reload: once a later load replaces it, its end says nothing here,
              // except after an unknown save. That one is always said, so the person checks the
              // wallet before saving again (hard rule 5).
              const reloaded = rounds.current;
              void sent.then((load) => {
                if (reloaded !== rounds.current && outcome.kind !== "unknown") return;
                if (outcome.kind === "conflict" || outcome.kind === "exists") {
                  const lead = outcome.kind === "conflict" ? CONFLICT : CREATED;
                  setMessage({
                    alert: true,
                    text:
                      load === "loaded"
                        ? `${lead} The table now shows the current limits.`
                        : load === "failed"
                          ? `${lead} The limits could not be reloaded: load them again before you edit.`
                          : lead,
                  });
                  return;
                }
                const unknown = "No clear answer arrived, so the limits may or may not be saved.";
                setMessage(
                  outcome.kind === "saved"
                    ? {
                        alert: false,
                        text:
                          load === "failed" ? "Saved. The table could not be refreshed." : "Saved.",
                      }
                    : {
                        alert: true,
                        text:
                          load === "loaded"
                            ? `${unknown} The table shows what the server has now: check the wallet before you save again${more ? " (a wallet beyond the 100 shown cannot be checked here)" : ""}.`
                            : load === "failed"
                              ? `${unknown} The limits could not be reloaded: load them again and check the wallet before you save again.`
                              : `${unknown} Check the wallet before you save again.`,
                      },
                );
              });
            }}
          />
        ))}
      {/* Outside the form: it is replaced while the page reloads. */}
      {message !== null && (
        <p role={message.alert ? "alert" : "status"} ref={messageRef} tabIndex={-1}>
          {message.text}
        </p>
      )}
    </section>
  );
}

/**
 * A wallet address: whole on a wider screen; on a phone (styles.css, max-width 640px) CSS draws the
 * short form (first 6 and last 4 characters) and hides the whole value for readers only, so a row
 * is one line tall. The text, the title, a copy and a screen reader keep the whole value.
 */
export function WalletAddress({ value }: { value: string }) {
  const short = value.length > 11 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
  // A tap shows the whole address: the short form alone is what a look-alike (address poisoning)
  // copies, and a title is never shown on a touch screen. The button's text is the full value.
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      className="wallet-address-toggle"
      aria-expanded={open}
      onClick={() => {
        setOpen((o) => !o);
      }}
    >
      <code className="wallet-address" title={value} data-short={short}>
        <span className="wallet-address-full">{value}</span>
      </code>
    </button>
  );
}

function WalletTable({ list }: { list: WalletLimitList }) {
  const { data, more, assets } = list;
  return (
    <>
      {assets === undefined && data.length > 0 && (
        <p>
          This server does not list the tokens it accepts, so amounts are shown in each token&apos;s
          smallest unit, and the page cannot say which tokens are on a test network.
        </p>
      )}
      {data.length === 0 ? (
        <EmptyState>
          <p>No wallet has limits yet. An x402 payment from a wallet without limits is refused.</p>
        </EmptyState>
      ) : (
        <>
          {/* Said once, for every day and month column; the table carries it to a screen reader. */}
          <p id="wallets-utc">Limits and totals count by UTC day and month.</p>
          <table
            className="lr-scroll-cue wallets-table"
            tabIndex={0}
            aria-labelledby="wallets-title"
            aria-describedby="wallets-utc"
          >
            <thead>
              <tr>
                <th scope="col">Wallet</th>
                <th scope="col">Token</th>
                <th scope="col" data-align="end">
                  Per payment
                </th>
                <th scope="col" data-align="end">
                  Per day
                </th>
                <th scope="col" data-align="end">
                  Per month
                </th>
                <th scope="col">Recipients</th>
                <th scope="col" data-align="end">
                  Held today
                </th>
                <th scope="col" data-align="end">
                  Spent today
                </th>
                <th scope="col" data-align="end">
                  Held (month)
                </th>
                <th scope="col" data-align="end">
                  Spent (month)
                </th>
              </tr>
            </thead>
            <tbody>
              {data.map((w) => {
                const asset = findAsset(assets, w.network, w.asset);
                const t = w.totals;
                return (
                  <tr key={`${w.network} ${w.asset} ${w.wallet}`}>
                    <th scope="row">
                      <WalletAddress value={w.wallet} />
                    </th>
                    <td data-label="Token">
                      {asset === undefined ? (
                        <>
                          <code>{w.asset}</code> on {networkName(w.network)}
                        </>
                      ) : (
                        `${asset.symbol} on ${networkName(w.network)}`
                      )}
                      {asset?.testnet === true && " (test network: not real money)"}
                    </td>
                    <td data-align="end" data-label="Per payment">
                      {limit(w.max_per_payment, asset)}
                    </td>
                    <td data-align="end" data-label="Per day">
                      {limit(w.max_per_day, asset)}
                    </td>
                    <td data-align="end" data-label="Per month">
                      {limit(w.max_per_month, asset)}
                    </td>
                    <td data-label="Recipients">{recipients(w.allowed_recipients)}</td>
                    <td data-align="end" data-label="Held today">
                      {tokenAmount(t.held_today, asset)}
                    </td>
                    <td data-align="end" data-label="Spent today">
                      {tokenAmount(t.spent_today, asset)}
                    </td>
                    <td data-align="end" data-label="Held (month)">
                      {tokenAmount(t.held_this_month, asset)}
                    </td>
                    <td data-align="end" data-label="Spent (month)">
                      {tokenAmount(t.spent_this_month, asset)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      {more && <p>Only the first 100 wallets are shown.</p>}
    </>
  );
}

export { WALLETS_PATH };
