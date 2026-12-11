import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionStatus } from "./levyrail-api.js";
import type { PlannedApi, StatusAdditions } from "./planned.js";
import { Link } from "./router.js";
import { SANDBOX } from "./SandboxNote.js";
import { EmptyState } from "./EmptyState.js";
import { LoadFailed, Loading } from "./PageState.js";

/** `sandbox` on the action status (ADR-014 §2.6); only `true` is a sandbox action. */
const isSandbox = (a: ActionStatus): boolean =>
  (a as ActionStatus & StatusAdditions).sandbox === true;

const STATES = [
  "PENDING",
  "AUTHORIZED",
  "DENIED",
  "REJECTED",
  "EXPIRED",
  "CANCELLED",
  "INVALIDATED",
] as const;
const PAGE = 25;

type Load = "loading" | "ready" | "failed";

/**
 * Work queue (spec LEV-005 §3.1): the actions of the signed-in user's org, pending first. Which
 * org is never chosen here: the API takes it from the session (hard rule 2). The three status
 * axes are shown separately; none is derived from another.
 */
export function ActionQueue({ api }: { api: Pick<PlannedApi, "listActions"> }) {
  const [state, setState] = useState<string>("PENDING");
  const [site, setSite] = useState("");
  const [items, setItems] = useState<readonly ActionStatus[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>("loading");
  // Only the latest request may write: an answer to an earlier filter is dropped.
  const latest = useRef(0);

  const fetchPage = useCallback(
    (authorization: string, from: string | null) => {
      const mine = ++latest.current;
      setLoad("loading");
      api
        .listActions({
          ...(authorization === "" ? {} : { authorization_status: authorization }),
          limit: PAGE,
          ...(from === null ? {} : { cursor: from }),
        })
        .then(
          (page) => {
            if (mine !== latest.current) return;
            setItems((old) => {
              if (from === null) return page.data;
              // A row can come back on a later page when the list moved in between.
              const seen = new Set(old.map((a) => a.action_id));
              return [...old, ...page.data.filter((a) => !seen.has(a.action_id))];
            });
            setCursor(page.next_cursor);
            setLoad("ready");
          },
          () => {
            if (mine === latest.current) setLoad("failed");
          },
        );
    },
    [api],
  );

  useEffect(() => {
    setItems([]);
    setCursor(null);
    setSite("");
    fetchPage(state, null);
  }, [fetchPage, state]);

  // A delegated action has no site; it is listed under "All" and never becomes a filter option.
  const sites = [...new Set(items.flatMap((a) => (a.site_id === null ? [] : [a.site_id])))].sort();
  const shown = site === "" ? items : items.filter((a) => a.site_id === site);
  // Loaded and nothing to show: the empty state only, never a header-only table above it.
  const empty = load === "ready" && shown.length === 0;

  return (
    <section>
      <h1 id="approvals-title">Approvals</h1>
      <label>
        State
        <select
          value={state}
          onChange={(e) => {
            setState(e.target.value);
          }}
        >
          <option value="">All</option>
          {STATES.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      <label>
        Site (among the actions loaded)
        <select
          className="site-filter"
          value={site}
          onChange={(e) => {
            setSite(e.target.value);
          }}
        >
          <option value="">All</option>
          {sites.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      {shown.some(isSandbox) && (
        <p>
          Rows marked {SANDBOX} were proposed with a sandbox key. Open one to see what that means.
        </p>
      )}
      {!empty && (
        <table tabIndex={0} aria-labelledby="approvals-title">
          <thead>
            <tr>
              <th>Action</th>
              <th>Site</th>
              <th>Post</th>
              <th>Authorization</th>
              <th>Execution</th>
              <th>Verification</th>
              <th>Offer ends</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((a) => (
              <tr key={a.action_id}>
                <td>
                  <Link className="go" to={`/actions/${encodeURIComponent(a.action_id)}`}>
                    {a.type}
                  </Link>
                  {isSandbox(a) && ` · ${SANDBOX}`}
                </td>
                <td>{a.site_id ?? "none"}</td>
                <td>{a.post_id ?? "none"}</td>
                <td>{a.status.authorization}</td>
                <td>{a.status.execution}</td>
                <td>{a.status.verification}</td>
                <td>{a.expires_at}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {load === "loading" && <Loading />}
      {load === "failed" && (
        <LoadFailed
          onRetry={() => {
            fetchPage(state, items.length === 0 ? null : cursor);
          }}
        >
          Could not load the actions.
        </LoadFailed>
      )}
      {empty && (
        <EmptyState>
          <p>
            {cursor === null ? "No actions." : "No matching actions among those loaded so far."}
          </p>
          {cursor === null && (state === "" || state === "PENDING") && items.length === 0 && (
            // Nothing waiting (or nothing at all) points to the way in. The page opens on PENDING,
            // so an empty list does not say the workspace is new, and the API does not say whether
            // the account is: a question and a link, never a redirect.
            <p>
              New here? <Link to="/start">Get started</Link>: create an agent key and propose a
              first action.
            </p>
          )}
        </EmptyState>
      )}
      {load === "ready" && cursor !== null && (
        <button
          type="button"
          onClick={() => {
            fetchPage(state, cursor);
          }}
        >
          Load more
        </button>
      )}
    </section>
  );
}
