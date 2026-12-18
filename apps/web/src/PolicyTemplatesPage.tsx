import { useRef, useState } from "react";
import { refocus } from "./focus.js";
import type { PolicyApi } from "./policy.js";
import type { PolicyPreviewApi } from "./policy-preview.js";
import type { PolicySaveApi } from "./policy-save.js";
import { liveCatalog, liveDescribe } from "./policy-templates-live.js";
import { type RenderedTemplate, PolicyTemplates } from "./PolicyTemplates.js";
import { Link } from "./router.js";
import { TemplateReview } from "./TemplateReview.js";
import "./policy-templates.css";

/**
 * `/policy/templates` (ADR-026 §2.6): choose a template, type its parameters, then review and save
 * with `PUT /v1/policy`. The chooser stays mounted while the review is open, so "back" returns to
 * what the person typed. Loaded lazily by App: it alone carries the contract package.
 */
export default function PolicyTemplatesPage({
  api,
}: {
  api: PolicyApi & PolicySaveApi & PolicyPreviewApi;
}) {
  const [rendered, setRendered] = useState<RenderedTemplate | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <section aria-labelledby="templates-title" className="templates-page">
      <h1 id="templates-title" ref={title} tabIndex={-1}>
        Policy templates
      </h1>
      <p>
        <Link className="go" to="/policy">
          Back to the policy
        </Link>
      </p>
      <p>A new version applies to new actions only; actions already decided stay as they were.</p>
      <div hidden={rendered !== null}>
        <PolicyTemplates catalog={liveCatalog} onReview={setRendered} />
      </div>
      {rendered !== null && (
        <TemplateReview
          rendered={rendered}
          policy={api}
          save={api}
          preview={api}
          describe={liveDescribe}
          onBack={() => {
            setRendered(null);
            // The pressed button goes with the review: the page's heading takes the focus.
            refocus(title.current);
          }}
        />
      )}
    </section>
  );
}
