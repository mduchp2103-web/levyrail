import type { MouseEvent } from "react";
import { go, Link } from "./router.js";
import { buttonClass } from "./ui/Button.js";
import { Icon, type IconName } from "./ui/Icon.js";
import { CONNECTORS_PATH } from "./connectors.js";
import { BUDGETS_PATH, GENERAL_PATH } from "./routes.js";

const DOCS = "https://levyrail.com/docs-quickstart";
const INSTALL = "/install";

/** What a new workspace can do, each with the page that does it (IA v2 point 8). */
const CASES: readonly { icon: IconName; title: string; line: string; to: string; go: string }[] = [
  // The path that needs no plan comes first (maintainer 8135868321; C9's words 8137037674).
  {
    icon: "verified",
    title: "Check what your agent wrote",
    line: "Connect Notion or a Shopify store. After your agent writes there, it calls verify; Levyrail reads the source and gives a receipt.",
    to: CONNECTORS_PATH,
    go: "Connect a source",
  },
  {
    icon: "approvals",
    title: "Approve before it runs",
    line: "Your agent proposes an action; a person approves that exact version; your agent reports what happened, and the receipt records it.",
    to: "/start",
    go: "Propose a first action",
  },
  {
    icon: "budget",
    title: "Cap what your agents spend",
    line: "Each period has a budget; once it is used up, new proposals are refused.",
    to: BUDGETS_PATH,
    go: "See the budget",
  },
  {
    icon: "power",
    title: "Pause every agent at once",
    line: "One switch refuses every new action until you turn it back off.",
    to: GENERAL_PATH,
    go: "See the kill switch",
  },
];

/**
 * The use cases under an empty Approvals queue of a new workspace (Render Webhooks pattern): four
 * cards, one primary button and the docs. Shown beside the empty state, never inside it: that box
 * keeps its one drawing and its one sentence.
 */
export function FirstRunCases() {
  // A link styled as the one primary button: an lr-btn (44px), opened in this tab like Link.
  const open = (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    go(INSTALL);
  };
  return (
    <section className="first-run-cases" aria-labelledby="first-run-cases-title">
      <h2 id="first-run-cases-title" className="lr-visually-hidden">
        What Levyrail does for your agents
      </h2>
      <ul className="first-run-cards">
        {CASES.map((c) => (
          <li key={c.title} className="first-run-card">
            <h3 className="first-run-card-title">
              <Icon name={c.icon} />
              {c.title}
            </h3>
            <p>{c.line}</p>
            <Link className="go" to={c.to}>
              {c.go}
            </Link>
          </li>
        ))}
      </ul>
      <p className="first-run-actions">
        <a className={buttonClass("primary")} href={INSTALL} onClick={open}>
          <Icon name="play" />
          Connect an agent
        </a>
        <a className="go" href={DOCS} target="_blank" rel="noopener noreferrer">
          <Icon name="book-open" />
          Read the docs
          <span className="lr-visually-hidden"> (opens in a new tab)</span>
        </a>
      </p>
    </section>
  );
}
