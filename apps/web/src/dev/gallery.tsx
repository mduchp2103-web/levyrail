import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "../ui/ui.css";
import "../styles.css";
import "./gallery.css";
import { Badge, StatusBadge } from "../ui/Badge.js";
import { Button, buttonClass } from "../ui/Button.js";

/**
 * Development only (apps/web/gallery.html, served by `vite`, not part of the build): every core
 * component in each state, for the 390px and 1280px screenshots of a UI PR and C12's review.
 * styles.css is loaded too, so the page shows the components winning over its global rules.
 */
const STATES = [
  "VERIFIED",
  "AUTHORIZED",
  "SUCCEEDED",
  "QUEUED",
  "PENDING",
  "UNKNOWN",
  "FAILED",
  "DENIED",
  "NOT_CHECKED",
  "INVALIDATED",
];

function Panel({ dark }: { dark: boolean }) {
  return (
    <div className={dark ? "lr-dark gallery-panel" : "gallery-panel"}>
      <h2>{dark ? "Dark surface (.lr-dark)" : "Light"}</h2>
      <div className="gallery-row">
        <Button variant="primary">Approve</Button>
        <Button>Reject</Button>
        <Button variant="ghost">Details</Button>
        <Button variant="danger">Revoke key</Button>
        <Button variant="primary" loading>
          Approve
        </Button>
        <Button disabled>Disabled</Button>
        <Button size="sm">Small</Button>
        <a className={buttonClass("secondary")} href="#gallery">
          A link as a button
        </a>
      </div>
      <div className="gallery-row">
        {STATES.map((s) => (
          <StatusBadge key={s} status={s} />
        ))}
        <Badge tone="info">Sandbox</Badge>
      </div>
    </div>
  );
}

const root = document.getElementById("root");
if (import.meta.env.DEV && root !== null)
  createRoot(root).render(
    <StrictMode>
      <main id="gallery" className="gallery">
        <h1>Components</h1>
        <Panel dark={false} />
        <Panel dark />
      </main>
    </StrictMode>,
  );
