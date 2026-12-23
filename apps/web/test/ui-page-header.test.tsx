// IA v2 page header and resource header (brief 7857064738 points 3 and 4): one h1, a one-line
// description, the primary action at the right, a breadcrumb whose last crumb is the page, and a
// resource's name, state chips, ID with copy, creation and last action.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Button } from "../src/ui/Button.js";
import { PageHeader, ResourceHeader } from "../src/ui/PageHeader.js";

afterEach(cleanup);

describe("PageHeader", () => {
  it("one h1, the description, and the action at the right", () => {
    render(
      <PageHeader
        title="Policies"
        description="What your agents may do, and what needs a person."
        actions={<Button variant="primary">New rule</Button>}
      />,
    );
    expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual([
      "Policies",
    ]);
    expect(screen.getByText("What your agents may do, and what needs a person.")).toBeTruthy();
    const header = screen.getByRole("banner");
    expect(within(header).getByRole("button", { name: "New rule" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  });

  it("a breadcrumb: links up to the page, which is the current crumb and not a link", () => {
    const went: string[] = [];
    render(
      <PageHeader
        title="writer-bot"
        breadcrumb={[
          { label: "Workspace A", href: "/overview" },
          { label: "Agents", href: "/agents" },
          { label: "writer-bot" },
        ]}
        onNavigate={(href, e) => {
          e.preventDefault();
          went.push(href);
        }}
      />,
    );
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(crumbs)
        .getAllByRole("link")
        .map((a) => a.getAttribute("href")),
    ).toEqual(["/overview", "/agents"]);
    expect(within(crumbs).getByText("writer-bot").getAttribute("aria-current")).toBe("page");
    expect(crumbs.querySelectorAll("svg").length).toBe(2); // a chevron between crumbs
    fireEvent.click(within(crumbs).getByRole("link", { name: "Agents" }));
    expect(went).toEqual(["/agents"]);
    // A modified click (new tab) is the browser's.
    fireEvent.click(within(crumbs).getByRole("link", { name: "Workspace A" }), { ctrlKey: true });
    expect(went).toEqual(["/agents"]);
  });
});

describe("ResourceHeader", () => {
  const ID = "00000000-0000-4000-8000-0000000000a1";
  it("name with its chips in words, the ID, creation and last action", () => {
    render(
      <ResourceHeader
        name="writer-bot"
        chips={[
          { label: "Active", tone: "success" },
          { label: "Sandbox", tone: "neutral" },
        ]}
        id={ID}
        createdAt="2026-12-01T09:00:00Z"
        lastActionAt={null}
      />,
    );
    const h1 = screen.getByRole("heading", { level: 1 });
    expect(h1.textContent).toBe("writer-botActiveSandbox");
    expect(screen.getByText(ID).tagName).toBe("CODE");
    expect(screen.getByText("No action yet")).toBeTruthy();
    expect(screen.getByText("Created").nextElementSibling?.querySelector("time")).toBeTruthy();
  });

  it("Copy ID copies, says so, and says when it could not", async () => {
    const copied: string[] = [];
    render(
      <ResourceHeader
        name="x"
        id={ID}
        createdAt="2026-12-01T09:00:00Z"
        lastActionAt="2026-12-02T09:00:00Z"
        copy={(t) => {
          copied.push(t);
          return Promise.resolve();
        }}
      />,
    );
    const button = screen.getByRole("button", { name: "Copy ID" });
    expect(button.getAttribute("title")).toBe("Copy ID");
    fireEvent.click(button);
    expect(await screen.findByText("Copied.")).toBeTruthy();
    expect(copied).toEqual([ID]);
    cleanup();
    render(
      <ResourceHeader
        name="x"
        id={ID}
        createdAt="2026-12-01T09:00:00Z"
        lastActionAt={null}
        copy={() => {
          throw new Error("no clipboard");
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy ID" }));
    expect(await screen.findByText("Could not copy.")).toBeTruthy();
  });
});

describe("its CSS", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "ui", "header.css"),
    "utf8",
  );
  it("a fact's label never shrinks, so its colon stays on its line next to a long ID", () => {
    expect(css).toMatch(/\.lr-resource-facts dt \{[^}]*flex: none;/);
  });
  it("puts the actions under the title on a phone", () => {
    expect(css).toMatch(
      /@media \(max-width: 640px\) \{\s*\.lr-page-header-row \{\s*flex-direction: column;/,
    );
  });
});
