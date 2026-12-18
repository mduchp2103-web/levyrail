/**
 * The contract package's catalog, render function and plain-language reading (ADR-026 §2.1,
 * ADR-025), in the shapes the templates screen takes. Imported only by the lazily loaded templates
 * page, so the rest of the dashboard does not carry the contract package.
 */
import {
  describePolicy,
  POLICY_TEMPLATES,
  PolicyDocument,
  renderPolicyTemplate,
} from "@levyrail/contracts/api";
import type { Describe } from "./policy-save.js";
import type { PolicyTemplateCatalog } from "./policy-templates.js";

export const liveCatalog: PolicyTemplateCatalog = {
  templates: POLICY_TEMPLATES.map(({ id, current, title, params }) => ({
    id,
    current,
    title,
    params,
  })),
  render: (id, params) => renderPolicyTemplate(id, params),
};

/**
 * `describePolicy` takes a parsed document. Both documents the review reads are ones the catalog
 * rendered or the server stored, so a parse failure means the page cannot read it: it says so,
 * and never describes something else in its place.
 */
export const liveDescribe: Describe = (document) => {
  if (document === null) return describePolicy(null);
  const parsed = PolicyDocument.safeParse(document);
  if (!parsed.success)
    return {
      kind: "no_policy",
      line: [{ kind: "text", value: "This document cannot be read here." }],
    };
  return describePolicy(parsed.data);
};
