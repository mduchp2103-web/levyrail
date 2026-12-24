import { type SyntheticEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { networkName } from "./network-name.js";
import { isDefiniteRefusal } from "./api.js";
import {
  ADDRESS,
  atomicToDecimal,
  decimalToAtomic,
  findAsset,
  type SetWalletLimit,
  type WalletAsset,
  type WalletLimit,
  type WalletsApi,
} from "./wallets.js";

/** What the form holds: amounts as typed (decimals of the token), recipients as typed. */
export interface WalletForm {
  /** `network asset` of the closed list. */
  token: string;
  wallet: string;
  perPayment: string;
  perDay: string;
  perMonth: string;
  recipients: "any" | "only";
  recipientList: string;
  /** The person ticked "No limit of any kind" (no amount limit and any recipient). */
  confirmOpen?: boolean;
}

const NEW = "";
const keyOf = (w: { network: string; asset: string; wallet: string }) =>
  `${w.network} ${w.asset.toLowerCase()} ${w.wallet.toLowerCase()}`;
const tokenOf = (a: { network: string; asset: string }) => `${a.network} ${a.asset.toLowerCase()}`;

function formOf(
  w: WalletLimit | undefined,
  assets: readonly WalletAsset[],
  wallets: readonly WalletLimit[] = [],
): WalletForm {
  // A new wallet starts on the token the workspace's wallets already use, not on the first of
  // the list, which is a real-money network (walk 5, finding 7); with no wallet yet, the first.
  const asset =
    w === undefined
      ? (wallets.map((x) => findAsset(assets, x.network, x.asset)).find((a) => a !== undefined) ??
        assets[0])
      : findAsset(assets, w.network, w.asset);
  const shown = (atomic: string | null) =>
    atomic === null || asset === undefined ? "" : (atomicToDecimal(atomic, asset.decimals) ?? "");
  return {
    token: asset === undefined ? "" : tokenOf(asset),
    wallet: w?.wallet ?? "",
    perPayment: shown(w?.max_per_payment ?? null),
    perDay: shown(w?.max_per_day ?? null),
    perMonth: shown(w?.max_per_month ?? null),
    recipients: w?.allowed_recipients == null ? "any" : "only",
    recipientList: w?.allowed_recipients?.join("\n") ?? "",
  };
}

/** What a refusal means, in plain words; the code is kept for anything else. */
function refusalText(code: string): string {
  if (code === "validation_failed")
    return "Not saved: the server did not accept these limits (a token or an address it does not take, or a recipient listed twice). Nothing was changed.";
  if (code === "session_changed")
    return "Not saved: another session is signed in on this browser now. Reload the page. Nothing was changed.";
  if (code === "rate_limited")
    return "Not saved: too many requests in a short time. Wait a moment and save again. Nothing was changed.";
  return `Not saved (${code}). Nothing was changed.`;
}

/** The form field a reason is about, so only that field is marked and focused. */
export type WalletField = keyof WalletForm;

/**
 * The whole PUT body from the form, or the first reason it cannot be sent. Amounts become atomic
 * strings exactly (hard rule 1); an empty amount is "no limit". The server checks everything again.
 */
export function checkForm(
  form: WalletForm,
  assets: readonly WalletAsset[],
  /** The `version` of the row this form was loaded from, or null for a new wallet (ADR-009a). */
  ifVersion: number | null = null,
): { body: SetWalletLimit } | { error: string; field: WalletField } {
  const asset = assets.find((a) => tokenOf(a) === form.token);
  if (asset === undefined) return { field: "token", error: "Choose a token." };
  const wallet = form.wallet.trim();
  if (!ADDRESS.test(wallet))
    return {
      field: "wallet",
      error: "The wallet must be an address: 0x and 40 hexadecimal digits.",
    };
  const amounts: (string | null)[] = [];
  for (const [label, text, field] of [
    ["per payment", form.perPayment, "perPayment"],
    ["per day", form.perDay, "perDay"],
    ["per month", form.perMonth, "perMonth"],
  ] as const) {
    if (text.trim() === "") {
      amounts.push(null);
      continue;
    }
    if (text.includes(","))
      return { field, error: `Use a point for decimals, such as 1.5 (the limit ${label}).` };
    const atomic = decimalToAtomic(text, asset.decimals);
    if (atomic === null)
      return {
        field,
        error: `The limit ${label} must be an amount of ${asset.symbol} with at most ${String(asset.decimals)} decimals, or empty for no limit.`,
      };
    amounts.push(atomic);
  }
  let allowed: string[] | null = null;
  if (form.recipients === "only") {
    allowed = form.recipientList.split(/[\s,]+/).filter((a) => a !== "");
    const bad = allowed.find((a) => !ADDRESS.test(a));
    if (bad !== undefined)
      return {
        field: "recipientList",
        error: `This recipient is not an address: ${bad.length > 60 ? `${bad.slice(0, 60)}…` : bad}`,
      };
    const lower = allowed.map((a) => a.toLowerCase());
    if (new Set(lower).size !== lower.length)
      return {
        field: "recipientList",
        error: "A recipient is listed twice (addresses are compared without case).",
      };
    if (allowed.length > 100) return { field: "recipientList", error: "At most 100 recipients." };
  }
  // Default deny: a wallet open to any amount and anyone is saved only when the person says so.
  if (amounts.every((a) => a === null) && allowed === null && form.confirmOpen !== true)
    return {
      field: "confirmOpen",
      error:
        "This wallet would have no limit of any kind: tick “No limit of any kind” to save it that way.",
    };
  return {
    body: {
      network: asset.network,
      asset: asset.asset,
      wallet,
      max_per_payment: amounts[0] ?? null,
      max_per_day: amounts[1] ?? null,
      max_per_month: amounts[2] ?? null,
      allowed_recipients: allowed,
      if_version: ifVersion,
    },
  };
}

export type SaveOutcome =
  | { kind: "saved" }
  | { kind: "refused"; text: string }
  /** `409 version_conflict` on a replace (ADR-009a §2.2): another save came first; nothing written. */
  | { kind: "conflict" }
  /** `409 version_conflict` on a create (`if_version: null`): the wallet has a row not listed here. */
  | { kind: "exists" }
  | { kind: "unknown" };

/** `checkForm` without the field: the whole PUT body, or the first reason it cannot be sent. */
export function toRequest(
  form: WalletForm,
  assets: readonly WalletAsset[],
  ifVersion: number | null = null,
): { body: SetWalletLimit } | { error: string } {
  const checked = checkForm(form, assets, ifVersion);
  return "error" in checked ? { error: checked.error } : checked;
}

/**
 * Set a wallet's limits (api-spec §4.14 PUT, the whole object). A save whose answer is lost is not
 * sent again (hard rule 5): the page reloads what the server has and says the outcome is unknown.
 */
export function WalletEditor({
  api,
  wallets,
  assets,
  more,
  onEdit,
  onDone,
}: {
  api: WalletsApi;
  wallets: readonly WalletLimit[];
  assets: readonly WalletAsset[];
  /** More wallets exist than are listed: a "new" one may already have limits. */
  more: boolean;
  /** Called when the person starts changing the form. */
  onEdit: () => void;
  /** Called once per save that was sent, whatever its outcome; the page reloads on it. */
  onDone: (outcome: SaveOutcome) => void;
}) {
  // Only a wallet whose token is on the list and whose every limit reads back exactly can be
  // edited here: a limit the form could not show would be sent back as "no limit" (rule 2).
  const editable = wallets.filter((w) => {
    const asset = findAsset(assets, w.network, w.asset);
    return (
      asset !== undefined &&
      [w.max_per_payment, w.max_per_day, w.max_per_month].every(
        (a) => a === null || atomicToDecimal(a, asset.decimals) !== null,
      )
    );
  });
  const unreadable = wallets.filter(
    (w) => findAsset(assets, w.network, w.asset) !== undefined && !editable.includes(w),
  ).length;
  const [choice, setChoice] = useState(NEW);
  const [form, setForm] = useState<WalletForm>(() => formOf(undefined, assets, wallets));
  const [error, setError] = useState<{ text: string; field: WalletField } | null>(null);
  const errorId = useId();
  const fields = useRef<Partial<Record<WalletField, HTMLElement | null>>>({});
  /** Marks only the field the reason is about, ties it to the reason and lets it take focus. */
  const fault = (field: WalletField) => ({
    ref: (el: HTMLElement | null) => {
      fields.current[field] = el;
    },
    "aria-invalid": error?.field === field,
    "aria-describedby": error?.field === field ? errorId : undefined,
  });
  const refuse = (text: string, field: WalletField) => {
    setError({ text, field });
  };
  // Focus once the field carries aria-invalid and its reason, so it is announced with them.
  useLayoutEffect(() => {
    if (error !== null) fields.current[error.field]?.focus();
  }, [error]);
  const [busy, setBusy] = useState(false);
  // The PUT is sent at most once per press, whatever the DOM lets through (hard rule 5).
  const sending = useRef(false);
  const asset = assets.find((a) => tokenOf(a) === form.token);
  const set = (change: Partial<WalletForm>) => {
    // A tick for "no limit of any kind" holds only for the state it confirmed.
    const reopens = ["perPayment", "perDay", "perMonth", "recipients"].some((k) => k in change);
    setForm((f) => ({ ...f, ...(reopens ? { confirmOpen: false } : {}), ...change }));
    setError(null);
    onEdit();
  };

  async function save(e: SyntheticEvent) {
    e.preventDefault();
    if (sending.current) return;
    onEdit();
    // The save names the version it was made from: null creates the row only (ADR-009a §2.2). A
    // chosen wallet whose row is not loaded is never sent as a create. Defensive: not reachable
    // today, since the list changes only by a load, and every load starts a new form.
    const loaded = editable.find((w) => keyOf(w) === choice);
    if (choice !== NEW && loaded === undefined) {
      refuse("Reload the page: this wallet's limits are not loaded.", "wallet");
      return;
    }
    const request = checkForm(form, assets, loaded?.version ?? null);
    if ("error" in request) {
      refuse(request.error, request.field);
      return;
    }
    if (choice === NEW && wallets.some((w) => keyOf(w) === keyOf(request.body))) {
      refuse(
        "This wallet already has limits for this token: choose it above to change them.",
        "wallet",
      );
      return;
    }
    sending.current = true;
    setBusy(true);
    let outcome: SaveOutcome;
    try {
      await api.setWalletLimit(request.body);
      outcome = { kind: "saved" };
    } catch (err) {
      outcome = !isDefiniteRefusal(err)
        ? { kind: "unknown" }
        : err.problem.status === 409 && err.problem.code === "version_conflict"
          ? { kind: request.body.if_version === null ? "exists" : "conflict" }
          : { kind: "refused", text: refusalText(err.problem.code) };
    }
    sending.current = false;
    setBusy(false);
    onDone(outcome);
  }

  const fixed = choice !== NEW;
  return (
    <form noValidate onSubmit={(e) => void save(e)}>
      <fieldset disabled={busy}>
        <legend>Set a wallet&apos;s limits</legend>
        {unreadable > 0 && (
          <p>
            {unreadable === 1 ? "One wallet has" : `${String(unreadable)} wallets have`} limits that
            cannot be read exactly, so they cannot be changed here.
          </p>
        )}
        <label>
          Wallet{" "}
          <select
            value={choice}
            onChange={(e) => {
              const key = e.target.value;
              setChoice(key);
              setForm(
                formOf(
                  editable.find((w) => keyOf(w) === key),
                  assets,
                  wallets,
                ),
              );
              setError(null);
              onEdit();
            }}
          >
            <option value={NEW}>A wallet with no limits yet</option>
            {editable.map((w) => {
              const a = findAsset(assets, w.network, w.asset);
              return (
                <option key={keyOf(w)} value={keyOf(w)}>
                  {`${w.wallet} (${a?.symbol ?? w.asset} on ${networkName(w.network)})`}
                </option>
              );
            })}
          </select>
        </label>
        <br />
        <label>
          Token{" "}
          <select
            {...fault("token")}
            value={form.token}
            disabled={fixed}
            onChange={(e) => {
              set({ token: e.target.value });
            }}
          >
            {assets.map((a) => (
              <option key={tokenOf(a)} value={tokenOf(a)}>
                {`${a.symbol} on ${networkName(a.network)}${a.testnet ? " (test network: not real money)" : ""}`}
              </option>
            ))}
          </select>
        </label>
        <br />
        <label>
          Wallet address{" "}
          <input
            {...fault("wallet")}
            value={form.wallet}
            readOnly={fixed}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              set({ wallet: e.target.value });
            }}
          />
        </label>
        {(
          [
            ["perPayment", "Per payment"],
            ["perDay", "Per day (UTC)"],
            ["perMonth", "Per month (UTC)"],
          ] as const
        ).map(([field, label]) => (
          <label key={field} style={{ display: "block" }}>
            {`${label}${asset === undefined ? "" : `, in ${asset.symbol}`}`}{" "}
            <input
              {...fault(field)}
              inputMode="decimal"
              value={form[field]}
              onChange={(e) => {
                set({ [field]: e.target.value });
              }}
            />
          </label>
        ))}
        <p>
          Leave an amount empty for no limit of that kind. A limit of 0 stops the wallet. A payment
          still waiting is checked again when it is approved and when its token is requested: one
          that no longer fits (a limit of 0, a lower limit per payment, a recipient taken off the
          list) is stopped then. A payment whose token was already issued cannot be recalled.
        </p>
        <fieldset>
          <legend>Who may be paid</legend>
          <label className="tap-row">
            <input
              type="radio"
              name="recipients"
              checked={form.recipients === "any"}
              onChange={() => {
                set({ recipients: "any" });
              }}
            />{" "}
            Any recipient
          </label>{" "}
          <label className="tap-row">
            <input
              type="radio"
              name="recipients"
              checked={form.recipients === "only"}
              onChange={() => {
                set({ recipients: "only" });
              }}
            />{" "}
            Only these addresses
          </label>
          {form.recipients === "only" && (
            <label>
              Addresses, one per line (at most 100; an empty list allows no one){" "}
              <textarea
                {...fault("recipientList")}
                rows={4}
                spellCheck={false}
                value={form.recipientList}
                onChange={(e) => {
                  set({ recipientList: e.target.value });
                }}
              />
            </label>
          )}
        </fieldset>
        {form.perPayment.trim() === "" &&
          form.perDay.trim() === "" &&
          form.perMonth.trim() === "" &&
          form.recipients === "any" && (
            <label className="tap-row">
              <input
                {...fault("confirmOpen")}
                type="checkbox"
                checked={form.confirmOpen === true}
                onChange={(e) => {
                  set({ confirmOpen: e.target.checked });
                }}
              />{" "}
              No limit of any kind
            </label>
          )}
        {choice === NEW && more && (
          <p>
            More wallets have limits than the 100 shown above, so a wallet not shown above may
            already have limits. If it has, this save is refused and nothing is changed.
          </p>
        )}
        {/* ADR-009a §2.4: a save names the version it was made from. */}
        <p>
          Saving replaces all of this wallet&apos;s limits. If someone else saved since this form
          opened, your save is refused and the current limits are reloaded.
        </p>
        {error !== null && (
          <p role="alert" id={errorId}>
            {error.text}
          </p>
        )}
        <button type="submit">Save these limits</button>
      </fieldset>
    </form>
  );
}
