import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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

export const WALLETS_PATH = "/wallets";

/** `409 version_conflict` (ADR-009a §2.2), in plain words. */
export const CONFLICT =
  "These limits were changed elsewhere. Reload to see the current limits, then edit again.";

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
  // `reload`: the message offers to load the table again (a save refused as made from an old copy).
  const [message, setMessage] = useState<{
    alert: boolean;
    text: string;
    reload?: boolean;
  } | null>(null);
  // A new form after each save that was sent: nothing typed is left ready to be sent again.
  const [round, setRound] = useState(0);
  const latest = useRef(0);
  // Keyboard focus (WCAG 2.4.3): a save disables the form and, once sent, replaces it, so the Save
  // button loses the focus. The answer takes it, which also has it read out.
  const messageRef = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (message !== null) refocus(messageRef.current);
  }, [message]);

  const reload = useCallback(() => {
    const mine = ++latest.current;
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
  }, [api]);
  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <section aria-labelledby="wallets-title">
      <h1 id="wallets-title">Wallet limits</h1>
      <p>
        What an agent may pay with x402 from each wallet of this workspace. Amounts are in the token
        itself, not in a currency, and are not part of your cost. Limits are set by a person signed
        in to this dashboard, never by an agent or an API key. Payments are made by your own wallet:
        Levyrail holds no funds.
      </p>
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
              setMessage(null);
              if (outcome.kind === "refused") {
                setMessage({ alert: true, text: outcome.text });
                return;
              }
              // ADR-009a §2.2: nothing was written. The draft stays in the form, so the person can
              // see what they typed; a reload shows the current limits and a new form.
              if (outcome.kind === "conflict") {
                setMessage({ alert: true, text: CONFLICT, reload: true });
                return;
              }
              setRound((r) => r + 1);
              const more = state.list.more;
              // Saved or unknown: show what the server has now. An unknown save is not sent again
              // (hard rule 5).
              void reload().then((load) => {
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
          {message.reload === true && (
            <>
              {" "}
              <button
                type="button"
                onClick={() => {
                  setMessage(null);
                  setRound((r) => r + 1);
                  void reload().then((load) => {
                    if (load === "superseded") return;
                    setMessage(
                      load === "loaded"
                        ? { alert: false, text: "Reloaded: the table shows the current limits." }
                        : { alert: true, text: "The limits could not be reloaded." },
                    );
                  });
                }}
              >
                Reload
              </button>
            </>
          )}
        </p>
      )}
    </section>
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
        <table tabIndex={0} aria-labelledby="wallets-title">
          <thead>
            <tr>
              <th scope="col">Wallet</th>
              <th scope="col">Token</th>
              <th scope="col">Per payment</th>
              <th scope="col">Per day (UTC)</th>
              <th scope="col">Per month (UTC)</th>
              <th scope="col">Recipients</th>
              <th scope="col">Held today (UTC)</th>
              <th scope="col">Spent today (UTC)</th>
              <th scope="col">Held this month (UTC)</th>
              <th scope="col">Spent this month (UTC)</th>
            </tr>
          </thead>
          <tbody>
            {data.map((w) => {
              const asset = findAsset(assets, w.network, w.asset);
              const t = w.totals;
              return (
                <tr key={`${w.network} ${w.asset} ${w.wallet}`}>
                  <th scope="row">
                    <code>{w.wallet}</code>
                  </th>
                  <td>
                    {asset === undefined ? (
                      <>
                        <code>{w.asset}</code> on {w.network}
                      </>
                    ) : (
                      `${asset.symbol} on ${w.network}`
                    )}
                    {asset?.testnet === true && " (test network: not real money)"}
                  </td>
                  <td>{limit(w.max_per_payment, asset)}</td>
                  <td>{limit(w.max_per_day, asset)}</td>
                  <td>{limit(w.max_per_month, asset)}</td>
                  <td>{recipients(w.allowed_recipients)}</td>
                  <td>{tokenAmount(t.held_today, asset)}</td>
                  <td>{tokenAmount(t.spent_today, asset)}</td>
                  <td>{tokenAmount(t.held_this_month, asset)}</td>
                  <td>{tokenAmount(t.spent_this_month, asset)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {more && <p>Only the first 100 wallets are shown.</p>}
      <p>
        &quot;Held&quot; is what proposed payments reserved and that has not yet been counted as
        paid or released, including payments whose outcome is unknown, which may already have been
        paid. &quot;Spent&quot; is what the agent reported as paid or a person confirmed; Levyrail
        does not check the chain. Both count against the day and month limits, by the UTC day the
        payment was proposed. A limit of 0 means the wallet may pay nothing.
      </p>
    </>
  );
}
