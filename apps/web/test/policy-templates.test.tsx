// Policy templates, the chooser and the form (ADR-026 §2.6, AC-S1, AC-S2, AC-S9, AC-S10).
// The catalog is C3's (`@levyrail/contracts/api`, not on main yet): here a fake with the documents
// of ADR-026 §2.3, a superseded version, and a render that refuses as the ADR says. The screen
// must pass on the catalog's own document, untouched, and never clamp a value.
// No tenant data: the screen reads none (the publish of the next step takes scope from the session).
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PolicyTemplates, type RenderedTemplate } from "../src/PolicyTemplates.js";
import {
  hostsOf,
  microsOf,
  type PolicyTemplateCatalog,
  type RenderError,
  type TemplateParams,
} from "../src/policy-templates.js";

afterEach(cleanup);

const TEMPLATES = [
  { id: "ask-first.v1", current: true, title: "Ask before every action", params: [] },
  { id: "wordpress-ask-first.v1", current: true, title: "For WordPress posts", params: ["hosts"] },
  {
    id: "own-api-calls.v1",
    current: true,
    title: "For calls to your own APIs",
    params: ["hosts", "cost_cap"],
  },
  { id: "old-thing.v1", current: false, title: "An earlier version", params: [] },
] as const;

const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
function fakeRender(id: string, p: TemplateParams) {
  const errors: RenderError[] = [];
  const t = TEMPLATES.find((x) => x.id === id);
  if (t === undefined)
    return { ok: false as const, errors: [{ param: "id", reason: "missing" as const }] };
  const takes = (k: string) => (t.params as readonly string[]).includes(k);
  if (takes("hosts")) {
    const h = p.hosts ?? [];
    if (h.length === 0) errors.push({ param: "hosts", reason: "missing" });
    else if (h.length > 20) errors.push({ param: "hosts", reason: "out_of_bounds" });
    else if (h.some((x) => !HOST.test(x) || /\.[0-9]+$/.test(x)))
      errors.push({ param: "hosts", reason: "invalid_host" });
    else if (new Set(h).size !== h.length) errors.push({ param: "hosts", reason: "duplicate" });
  }
  if (takes("cost_cap")) {
    const c = p.cost_cap;
    if (c === undefined) errors.push({ param: "cost_cap", reason: "missing" });
    else if (BigInt(c.lte_micros) < 1n || BigInt(c.lte_micros) > 5_000_000n)
      errors.push({ param: "cost_cap", reason: "out_of_bounds" });
  }
  if (errors.length > 0) return { ok: false as const, errors };
  return { ok: true as const, document: { rendered: id, params: p } };
}

function setup() {
  const render_ = vi.fn(fakeRender);
  const catalog: PolicyTemplateCatalog = { templates: TEMPLATES, render: render_ };
  const reviewed: RenderedTemplate[] = [];
  render(<PolicyTemplates catalog={catalog} onReview={(r) => reviewed.push(r)} />);
  return { render: render_, reviewed };
}
const choose = (title: string) => fireEvent.click(screen.getByRole("button", { name: title }));
const reviewButton = () => screen.getByRole("button", { name: "Review the new policy" });
const hostsBox = () => screen.getByRole("textbox", { name: /Hosts, one per line/ });
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

describe("policy templates: the chooser (AC-S1, AC-S10)", () => {
  it("lists the current templates only, each with what it needs", () => {
    setup();
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual([
      "Ask before every action Needs nothing to fill in.",
      "For WordPress posts Needs hosts.",
      "For calls to your own APIs Needs hosts and a cost cap.",
    ]);
    expect(screen.queryByText("An earlier version")).toBeNull();
  });

  it.each(TEMPLATES.filter((t) => t.current).map((t) => [t.title]))(
    "%s: no claim of safety, and no claim of origin",
    (title) => {
      setup();
      const words = () => document.body.textContent.toLowerCase();
      for (const page of [words(), (choose(title), words())])
        for (const claim of ["safe", "secure", "compliant", "recommended", "best practice", "tpl-"])
          expect(page).not.toContain(claim);
    },
  );

  it("own-api-calls.v1 says its three facts before it asks for a host", () => {
    setup();
    choose("For calls to your own APIs");
    const facts = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(facts).toHaveLength(3);
    expect(facts[0]).toContain("any HTTP method");
    expect(facts[1]).toContain("any port and both http and https");
    expect(facts[2]).toContain("not a spending limit");
    const last = screen.getAllByRole("listitem")[2] as HTMLElement;
    expect(
      last.compareDocumentPosition(hostsBox()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("wordpress-ask-first.v1 says every other kind of action is denied", () => {
    setup();
    choose("For WordPress posts");
    expect(document.body.textContent).toContain("Every other kind of action is denied");
  });

  it("a choice moves keyboard focus to the form it opens (AC-S9)", () => {
    setup();
    choose("For WordPress posts");
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "For WordPress posts" }),
    );
  });
});

describe("policy templates: the form (AC-S2)", () => {
  it.each([
    ["no host", "", "Enter at least one host."],
    [
      "21 hosts",
      Array.from({ length: 21 }, (_, i) => `h${i}.example.com`).join("\n"),
      "at most 20",
    ],
    ["a wildcard", "*.example.com", "no *."],
    ["an address in digits", "127.1", "no address in digits"],
    ["a host twice", "a.example.com\na.example.com", "Enter each host once."],
  ])("%s: the catalog's refusal in words, no review", (_case, typed, words) => {
    const { reviewed } = setup();
    choose("For WordPress posts");
    type(hostsBox(), typed);
    fireEvent.click(reviewButton());
    expect(reviewed).toHaveLength(0);
    expect(document.body.textContent).toContain(words);
    expect(hostsBox().getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("alert"));
  });

  it("valid hosts: the catalog's own document goes to the review, hosts as typed", () => {
    const { reviewed, render: r } = setup();
    choose("For WordPress posts");
    type(hostsBox(), " blog-b.example.org \n\nblog-a.example.com\n");
    fireEvent.click(reviewButton());
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]?.params).toEqual({ hosts: ["blog-b.example.org", "blog-a.example.com"] });
    const answer = r.mock.results[0]?.value as { document?: unknown } | undefined;
    expect(reviewed[0]?.document).toBe(answer?.document);
    expect(answer?.document).toBeTruthy();
    expect(reviewed[0]?.template.id).toBe("wordpress-ask-first.v1");
  });

  it("ask-first.v1 needs nothing and goes straight to the review", () => {
    const { reviewed } = setup();
    choose("Ask before every action");
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(reviewButton());
    expect(reviewed[0]?.params).toEqual({});
  });

  const cost = () => within(screen.getByRole("group", { name: "Cost cap" }));
  const fillApi = (currency: string, amount: string) => {
    choose("For calls to your own APIs");
    type(hostsBox(), "api.shop-a.example.com");
    type(cost().getByRole("textbox", { name: "Currency" }), currency);
    type(cost().getByRole("textbox", { name: "At most" }), amount);
  };

  it("the cap is said in its currency, with no conversion", () => {
    setup();
    fillApi("JPY", "5");
    expect(document.body.textContent).toContain("This cap is in JPY; no conversion is made.");
  });

  it("2.5 EUR is sent as 2500000 micros, exactly", () => {
    const { reviewed } = setup();
    fillApi("EUR", "2.5");
    fireEvent.click(reviewButton());
    expect(reviewed[0]?.params).toEqual({
      hosts: ["api.shop-a.example.com"],
      cost_cap: { currency: "EUR", lte_micros: "2500000" },
    });
  });

  it("above 5: the catalog refuses with the bound, nothing is clamped", () => {
    const { reviewed, render: r } = setup();
    fillApi("EUR", "6");
    fireEvent.click(reviewButton());
    expect(reviewed).toHaveLength(0);
    expect(r.mock.calls[0]?.[1].cost_cap?.lte_micros).toBe("6000000");
    expect(document.body.textContent).toContain("at most 5 EUR");
  });

  it.each([
    ["seven decimals", "EUR", "0.0000001", "at most six decimals"],
    ["not a number", "EUR", "two", "at most six decimals"],
    ["a lower-case currency", "eur", "1", "three capital letters"],
  ])("%s: refused before the catalog is asked", (_case, currency, amount, words) => {
    const { reviewed, render: r } = setup();
    fillApi(currency, amount);
    fireEvent.click(reviewButton());
    expect(r).not.toHaveBeenCalled();
    expect(reviewed).toHaveLength(0);
    expect(document.body.textContent).toContain(words);
  });

  it("choosing another template drops the old errors", () => {
    setup();
    choose("For WordPress posts");
    fireEvent.click(reviewButton());
    expect(screen.queryByRole("alert")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Choose another template" }));
    choose("For calls to your own APIs");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("policy templates: the parsing helpers (rule 1)", () => {
  it.each([
    ["5", "5000000"],
    ["0.000001", "1"],
    ["2.50", "2500000"],
    ["0", "0"],
  ])("%s → %s micros", (typed, micros) => {
    expect(microsOf(typed)).toBe(micros);
  });
  it.each(["", "1.", ".5", "-1", "1e3", "0.0000001", "1,5"])("%s is not an amount", (typed) => {
    expect(microsOf(typed)).toBeNull();
  });
  it("hosts keep their order and case; blank lines go", () => {
    expect(hostsOf("B.example.com\n\n a.example.com ")).toEqual(["B.example.com", "a.example.com"]);
  });
});

describe("policy templates: review fixes", () => {
  it("a currency typed or pasted as EURO is refused, never cut to EUR", () => {
    const { render: r } = setup();
    choose("For calls to your own APIs");
    type(hostsBox(), "api.shop-a.example.com");
    const currency = screen.getByRole("textbox", { name: "Currency" });
    expect(currency.getAttribute("maxlength")).toBeNull();
    type(currency, "EURO");
    type(screen.getByRole("textbox", { name: "At most" }), "1");
    fireEvent.click(reviewButton());
    expect(r).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("three capital letters");
  });

  it("refused, corrected, reviewed: no reason or alert is left standing", () => {
    const { reviewed } = setup();
    choose("For WordPress posts");
    fireEvent.click(reviewButton());
    expect(screen.queryByRole("alert")).not.toBeNull();
    type(hostsBox(), "blog-a.example.com");
    fireEvent.click(reviewButton());
    expect(reviewed).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(hostsBox().getAttribute("aria-invalid")).toBeNull();
  });

  it("an edit drops that field's reason: a cap refused in EUR is not left beside JPY", () => {
    setup();
    choose("For calls to your own APIs");
    type(hostsBox(), "api.shop-a.example.com");
    type(screen.getByRole("textbox", { name: "Currency" }), "EUR");
    type(screen.getByRole("textbox", { name: "At most" }), "6");
    fireEvent.click(reviewButton());
    const amount = screen.getByRole("textbox", { name: "At most" });
    const described = amount.getAttribute("aria-describedby");
    expect(amount.getAttribute("aria-invalid")).toBe("true");
    expect(described === null ? "" : document.getElementById(described)?.textContent).toContain(
      "at most 5 EUR",
    );
    type(screen.getByRole("textbox", { name: "Currency" }), "JPY");
    expect(document.body.textContent).not.toContain("at most 5 EUR");
  });

  it.each([
    ["no reason given", { ok: false as const, errors: [] }],
    [
      "a reason for a field the template does not take",
      { ok: false as const, errors: [{ param: "hosts", reason: "unknown_key" as const }] },
    ],
  ])("a refusal with %s is still said", (_case, answer) => {
    const reviewed: RenderedTemplate[] = [];
    render(
      <PolicyTemplates
        catalog={{ templates: TEMPLATES, render: () => answer }}
        onReview={(r) => reviewed.push(r)}
      />,
    );
    choose("Ask before every action");
    fireEvent.click(reviewButton());
    expect(reviewed).toHaveLength(0);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).not.toContain("correct the fields below");
    expect(alert.textContent.length).toBeGreaterThan("Nothing can be reviewed yet: ".length);
  });

  it("back to the list: the list's heading takes the focus (AC-S9)", () => {
    setup();
    choose("For WordPress posts");
    // As a keyboard user: the pressed button has the focus, and it goes away with the form.
    const back = screen.getByRole("button", { name: "Choose another template" });
    back.focus();
    fireEvent.click(back);
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "Start from a template" }),
    );
  });

  it("20 hosts, the bound itself, reach the review", () => {
    const { reviewed } = setup();
    choose("For WordPress posts");
    type(hostsBox(), Array.from({ length: 20 }, (_, i) => `h${i}.example.com`).join("\n"));
    fireEvent.click(reviewButton());
    expect(reviewed[0]?.params.hosts).toHaveLength(20);
  });

  it.each([
    ["007.5", "7500000"],
    ["1.0000000", "1000000"],
    ["+1", null],
    ["１", null],
    ["9".repeat(40), `${"9".repeat(40)}000000`],
  ])("microsOf(%s) is %s", (typed, micros) => {
    expect(microsOf(typed)).toBe(micros);
  });
});

describe("policy templates: C9 nits at 0b3d0265", () => {
  it("no current template: said, not an empty list", () => {
    render(
      <PolicyTemplates
        catalog={{ templates: [TEMPLATES[3]], render: fakeRender }}
        onReview={() => undefined}
      />,
    );
    expect(document.body.textContent).toContain("No template is available.");
  });

  it("choosing another template starts from empty fields", () => {
    setup();
    choose("For calls to your own APIs");
    type(hostsBox(), "api.shop-a.example.com");
    type(screen.getByRole("textbox", { name: "Currency" }), "EUR");
    fireEvent.click(screen.getByRole("button", { name: "Choose another template" }));
    choose("For calls to your own APIs");
    expect((hostsBox() as HTMLTextAreaElement).value).toBe("");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Currency" }).value).toBe("");
  });

  it("two reasons for the hosts: both are said", () => {
    render(
      <PolicyTemplates
        catalog={{
          templates: TEMPLATES,
          render: () => ({
            ok: false,
            errors: [
              { param: "hosts", reason: "invalid_host" },
              { param: "hosts", reason: "duplicate" },
              { param: "hosts", reason: "duplicate" },
            ],
          }),
        }}
        onReview={() => undefined}
      />,
    );
    choose("For WordPress posts");
    fireEvent.click(reviewButton());
    const said = document.getElementById(hostsBox().getAttribute("aria-describedby") ?? "");
    expect(said?.textContent).toContain("only a–z, 0–9 and hyphens");
    expect(said?.textContent.match(/Enter each host once\./g)).toHaveLength(1);
  });
});
