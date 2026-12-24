import { useId, useLayoutEffect, useRef, useState } from "react";
import { refocus } from "./focus.js";
import {
  errorWords,
  hostsOf,
  isCurrency,
  MAX_HOSTS,
  microsOf,
  type PolicyTemplateCatalog,
  type PolicyTemplateInfo,
  TEMPLATE_FACTS,
  type TemplateParams,
} from "./policy-templates.js";

/** What the review step (ADR-026 AC-S3) receives: the catalog's own document, never a copy. */
export interface RenderedTemplate {
  readonly template: PolicyTemplateInfo;
  readonly params: TemplateParams;
  readonly document: unknown;
}

const NEEDS: Record<string, string> = { hosts: "hosts", cost_cap: "a cost cap" };
const needs = (t: PolicyTemplateInfo) =>
  t.params.length === 0
    ? "Needs nothing to fill in."
    : `Needs ${t.params.map((p) => NEEDS[p] ?? p).join(" and ")}.`;

type Errors = Partial<Record<"hosts" | "cost_cap" | "currency" | "amount" | "other", string>>;

/**
 * Choose a policy template and fill in its parameters (ADR-026 §2.6, AC-S1, AC-S2, AC-S10). The
 * review step is reached only with a document the catalog rendered without an error; no value is
 * clamped or corrected here. It says nothing about safety, and nothing about where a rule comes
 * from.
 */
export function PolicyTemplates({
  catalog,
  onReview,
}: {
  catalog: PolicyTemplateCatalog;
  onReview: (rendered: RenderedTemplate) => void;
}) {
  const id = useId();
  const [chosen, setChosen] = useState<PolicyTemplateInfo | null>(null);
  const [hosts, setHosts] = useState("");
  const [currency, setCurrency] = useState("");
  const [amount, setAmount] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const formHeading = useRef<HTMLHeadingElement>(null);
  const chooserHeading = useRef<HTMLHeadingElement>(null);
  const wasChosen = useRef(false);
  const errorSummary = useRef<HTMLParagraphElement>(null);
  const [focusErrors, setFocusErrors] = useState(0);
  // Keyboard focus (AC-S9): a choice moves to the form it opens, a refused review to its reasons.
  // Back to the list: the pressed button is gone, so the list's heading takes the focus (not on
  // the first render, where nothing was chosen yet).
  useLayoutEffect(() => {
    if (chosen !== null) refocus(formHeading.current);
    else if (wasChosen.current) refocus(chooserHeading.current);
    wasChosen.current = chosen !== null;
  }, [chosen]);
  useLayoutEffect(() => {
    // The button pressed is still there, so focus is moved, not only restored: the reasons first.
    if (focusErrors > 0) errorSummary.current?.focus();
  }, [focusErrors]);

  const current = catalog.templates.filter((t) => t.current);

  if (chosen === null)
    return (
      <section aria-labelledby={`${id}-choose`}>
        <h2 id={`${id}-choose`} ref={chooserHeading} tabIndex={-1}>
          Start from a template
        </h2>
        <p>
          A template writes a whole new policy version. You see all of it, and what it replaces,
          before anything is saved.
        </p>
        {current.length === 0 && <p>No template is available.</p>}
        <ul className="template-list">
          {current.map((t) => (
            // One bordered row a template; the button covers the row, so all of it is the target.
            <li key={t.id} className="template-choice">
              <button
                type="button"
                className="template-choice-button tap-link"
                aria-describedby={`${id}-needs-${t.id}`}
                onClick={() => {
                  setErrors({});
                  setChosen(t);
                }}
              >
                {t.title}
              </button>
              <span className="template-choice-needs" id={`${id}-needs-${t.id}`}>
                {" "}
                {needs(t)}
              </span>
            </li>
          ))}
        </ul>
      </section>
    );

  const takes = (p: "hosts" | "cost_cap") => chosen.params.includes(p);
  const review = () => {
    const found: Errors = {};
    const params: { hosts?: string[]; cost_cap?: { currency: string; lte_micros: string } } = {};
    if (takes("hosts")) params.hosts = hostsOf(hosts);
    if (takes("cost_cap")) {
      const c = currency.trim();
      const micros = microsOf(amount);
      if (!isCurrency(c))
        found.currency = "Enter a currency code of three capital letters, such as EUR.";
      if (micros === null)
        found.amount = "Enter an amount such as 2.50, with at most six decimals.";
      if (found.currency === undefined && micros !== null)
        params.cost_cap = { currency: c, lte_micros: micros };
    }
    if (found.currency === undefined && found.amount === undefined) {
      const result = catalog.render(chosen.id, params);
      if (result.ok) {
        setErrors({});
        onReview({ template: chosen, params, document: result.document });
        return;
      }
      for (const e of result.errors) {
        // An error for a field this form does not show is said in the summary, never dropped.
        const key =
          (e.param === "hosts" || e.param === "cost_cap") && takes(e.param) ? e.param : "other";
        // Each distinct reason of a field is said, not only the first.
        const words = errorWords(e, currency.trim());
        const before = found[key];
        if (before === undefined) found[key] = words;
        else if (!before.includes(words)) found[key] = `${before} ${words}`;
      }
      // A refusal that names nothing still says it refused: no silent dead button.
      if (Object.keys(found).length === 0) found.other = "The template could not be filled in.";
    }
    setErrors(found);
    setFocusErrors((n) => n + 1);
  };

  /** A change to a field drops its own reason, which may no longer be true. */
  const edited = (...keys: (keyof Errors)[]) => {
    setErrors((e) =>
      Object.fromEntries(Object.entries(e).filter(([k]) => !keys.includes(k as keyof Errors))),
    );
  };
  const fault = (key: keyof Errors) =>
    errors[key] === undefined
      ? {}
      : { "aria-invalid": true as const, "aria-describedby": `${id}-${key}` };
  const reason = (key: keyof Errors) =>
    errors[key] !== undefined && (
      <p className="field-error" id={`${id}-${key}`}>
        {errors[key]}
      </p>
    );
  const anyError = Object.keys(errors).length > 0;
  const facts = TEMPLATE_FACTS[chosen.id] ?? [];
  const costCurrency = isCurrency(currency.trim()) ? currency.trim() : "the currency you type";

  return (
    <section aria-labelledby={`${id}-form`}>
      <h2 id={`${id}-form`} ref={formHeading} tabIndex={-1}>
        {chosen.title}
      </h2>
      {facts.length > 0 && (
        <ul>
          {facts.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      )}
      <form
        className="template-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          review();
        }}
      >
        {anyError && (
          <p role="alert" ref={errorSummary} tabIndex={-1}>
            Nothing can be reviewed yet
            {errors.other !== undefined ? `: ${errors.other}` : ": correct the fields below."}
          </p>
        )}
        {takes("hosts") && (
          <>
            <label>
              Hosts, one per line (1 to {MAX_HOSTS})
              <textarea
                rows={4}
                value={hosts}
                onChange={(e) => {
                  setHosts(e.target.value);
                  edited("hosts", "other");
                }}
                autoCapitalize="none"
                spellCheck={false}
                {...fault("hosts")}
              />
            </label>
            {reason("hosts")}
          </>
        )}
        {takes("cost_cap") && (
          <fieldset>
            <legend>Cost cap</legend>
            <label>
              Currency
              <input
                value={currency}
                onChange={(e) => {
                  setCurrency(e.target.value);
                  edited("currency", "cost_cap", "other");
                }}
                autoCapitalize="characters"
                {...fault("currency")}
              />
            </label>
            {reason("currency")}
            <label>
              At most
              <input
                inputMode="decimal"
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value);
                  edited("amount", "cost_cap", "other");
                }}
                {...fault("amount")}
                {...(errors.amount === undefined && errors.cost_cap !== undefined
                  ? { "aria-invalid": true as const, "aria-describedby": `${id}-cost_cap` }
                  : {})}
              />
            </label>
            {reason("amount")}
            {reason("cost_cap")}
            <p>This cap is in {costCurrency}; no conversion is made.</p>
          </fieldset>
        )}
        <button type="submit">Review the new policy</button>
        <button
          type="button"
          onClick={() => {
            setErrors({});
            // What was typed for one template is not carried into another unnoticed.
            setHosts("");
            setCurrency("");
            setAmount("");
            setChosen(null);
          }}
        >
          Choose another template
        </button>
      </form>
    </section>
  );
}
