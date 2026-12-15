import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, RequestTimeout } from "../src/api.js";
import { BrandingSettings } from "../src/BrandingSettings.js";
import {
  type BrandingApi,
  type BrandingForm,
  createBrandingApi,
  type ReportBranding,
  type SetReportBranding,
  formOf,
  toBranding,
} from "../src/branding.js";
import { createFakeClient } from "../src/dev/fake-client.js";
import { Report } from "../src/Report.js";
import { createReportApi, type ReportApi } from "../src/report.js";

afterEach(cleanup);

const A: ReportBranding = {
  display_name: "Agency A",
  logo_url: "https://a.example/logo.png",
  accent_color: "#112233",
  footer_text: "Prepared for our client",
  updated_at: "2026-12-08T10:00:00Z",
};
const B: ReportBranding = { ...A, display_name: "Agency B", logo_url: "https://b.example/b.png" };

/** One org's server: the org comes from the session, so each fake holds one org's row. */
function fake(
  start: ReportBranding | null,
  put?: (b: SetReportBranding) => Promise<ReportBranding>,
) {
  let row = structuredClone(start);
  const puts: SetReportBranding[] = [];
  let gets = 0;
  const api: BrandingApi = {
    getReportBranding: () => {
      gets += 1;
      return Promise.resolve(structuredClone(row));
    },
    setReportBranding: (b) => {
      puts.push(structuredClone(b));
      if (put !== undefined) return put(b);
      row = { ...b, updated_at: "2026-12-09T05:00:00Z" };
      return Promise.resolve(structuredClone(row));
    },
  };
  return {
    api,
    puts,
    gets: () => gets,
    store: (b: SetReportBranding) => {
      row = { ...b, updated_at: "2026-12-09T05:00:00Z" };
    },
  };
}
const region = () =>
  within(screen.getByRole("region", { name: "Your brand on the client version" }));
const ready = () => region().findByRole("button", { name: "Save the branding" });
const type = (label: string | RegExp, value: string) => {
  fireEvent.change(region().getByLabelText(label), { target: { value } });
};
const NAME = "Name your client sees";
const LOGO = "Logo address (https, optional)";
const FOOTER = /^Footer text/;
const save = () => {
  fireEvent.click(region().getByRole("button", { name: "Save the branding" }));
};
const form = (over: Partial<BrandingForm> = {}): BrandingForm => ({
  ...formOf(null),
  displayName: "Agency",
  ...over,
});

describe("the branding body (api-spec §4.12a)", () => {
  it("sends the whole object in the server's form", () => {
    expect(
      toBranding(
        form({
          displayName: "Café Agency",
          logoUrl: " https://EXAMPLE.com:443/logo.png ",
          useAccent: true,
          accent: "#AABBCC",
          footer: "line one\r\nline two",
        }),
      ),
    ).toEqual({
      body: {
        display_name: "Café Agency",
        logo_url: "https://example.com/logo.png",
        accent_color: "#aabbcc",
        footer_text: "line one\nline two",
      },
    });
    expect(toBranding(form({ footer: "   " }))).toEqual({
      body: { display_name: "Agency", logo_url: null, accent_color: null, footer_text: null },
    });
  });

  it.each([
    [{ displayName: "  " }, /Give the name/],
    [{ displayName: "x".repeat(81) }, /at most 80/],
    [{ displayName: "two\nlines" }, /one line/],
    [{ displayName: "a‮b" }, /one line/],
    [{ displayName: "a\u{E0041}" }, /one line/],
    [{ logoUrl: "http://example.com/logo.png" }, /https address/],
    [{ logoUrl: "javascript:alert(1)" }, /https address/],
    [{ logoUrl: "not a url" }, /https address/],
    [{ logoUrl: "https://user:pw@example.com/l.png" }, /user name, a password or a # part/],
    [{ logoUrl: "https://example.com/l.png#x" }, /user name, a password or a # part/],
    [{ logoUrl: "https://example.com/l.png#" }, /user name, a password or a # part/],
    [{ logoUrl: `https://example.com/${"a".repeat(500)}` }, /at most 500/],
    [{ useAccent: true, accent: "red" }, /#rrggbb/],
    [{ footer: "x".repeat(301) }, /at most 300/],
    [{ footer: "a\tb" }, /plain text/],
    [{ footer: "a\u0007b" }, /plain text/],
  ])("refuses %j before sending", (over, reason) => {
    const r = toBranding(form(over));
    expect("error" in r && r.error).toMatch(reason);
  });

  it("counts code points as the server does: 80 emoji are allowed", () => {
    expect(toBranding(form({ displayName: "😀".repeat(80) }))).toHaveProperty("body");
    expect(toBranding(form({ displayName: "😀".repeat(81) }))).toHaveProperty("error");
  });
});

describe("the branding settings (F3 §3)", () => {
  it("shows the org's own row and starts the form from it; another org sees its own", async () => {
    render(<BrandingSettings api={fake(A).api} />);
    await ready();
    expect(region().getByTestId("stored-branding").textContent).toContain("Agency A");
    expect(region().getByLabelText<HTMLInputElement>(NAME).value).toBe("Agency A");
    expect(screen.queryByText(/Agency B/)).toBeNull();
    cleanup();
    render(<BrandingSettings api={fake(B).api} />);
    await ready();
    expect(region().getByTestId("stored-branding").textContent).toContain("Agency B");
    expect(document.body.textContent).not.toContain("Agency A");
    expect(document.body.textContent).not.toContain("a.example");
  });

  it("before a first save it says so and the form is empty", async () => {
    render(<BrandingSettings api={fake(null).api} />);
    await ready();
    expect(region().getByText("No branding saved yet.")).toBeTruthy();
    expect(region().getByLabelText<HTMLInputElement>(NAME).value).toBe("");
  });

  it("saves with one PUT and shows what the server has after reading it again", async () => {
    const f = fake(null);
    render(<BrandingSettings api={f.api} />);
    await ready();
    type(NAME, "Agency C");
    type(LOGO, "https://c.example/logo.svg");
    type(FOOTER, "Thanks");
    save();
    await region().findByText(/^Saved\. The values shown are what the server has now\./);
    expect(f.puts).toEqual([
      {
        display_name: "Agency C",
        logo_url: "https://c.example/logo.svg",
        accent_color: null,
        footer_text: "Thanks",
      },
    ]);
    expect(f.gets()).toBe(2);
    expect(region().getByTestId("stored-branding").textContent).toContain("Agency C");
  });

  it("a logo that is not https is refused before sending, with the reason tied to the form", async () => {
    const f = fake(A);
    render(<BrandingSettings api={f.api} />);
    await ready();
    type(LOGO, "http://a.example/logo.png");
    save();
    const reason = await region().findByText(/must be an https address/);
    expect(f.puts).toEqual([]);
    expect(region().getByLabelText(LOGO).getAttribute("aria-describedby")).toBe(reason.id);
    expect(region().getByLabelText(LOGO).getAttribute("aria-invalid")).toBe("true");
    expect(region().getByLabelText(NAME).getAttribute("aria-invalid")).toBe("false");
  });

  it("the name field does not cap UTF-16 units, so 80 emoji can be typed (the check counts code points)", async () => {
    render(<BrandingSettings api={fake(A).api} />);
    await ready();
    expect(region().getByLabelText(NAME).getAttribute("maxlength")).toBeNull();
  });

  it("says the client version is still to come, not that it is served", async () => {
    render(<BrandingSettings api={fake(A).api} />);
    await ready();
    expect(region().getByText(/will carry your name/)).toBeTruthy();
  });

  it("a refusal says nothing changed and keeps the form as typed", async () => {
    const f = fake(A, () =>
      Promise.reject(new ApiProblem({ status: 400, code: "validation_failed" })),
    );
    render(<BrandingSettings api={f.api} />);
    await ready();
    type(NAME, "Agency Z");
    save();
    await region().findByText(
      /^Not saved: the server did not accept one of the values\. Nothing was changed\./,
    );
    expect(region().getByLabelText<HTMLInputElement>(NAME).value).toBe("Agency Z");
    expect(region().getByTestId("stored-branding").textContent).toContain("Agency A");
  });

  it.each([
    [new RequestTimeout("slow")],
    [new ApiProblem({ status: 503, code: "service_unavailable" })],
    [new ApiProblem({ status: 500, code: "internal" })],
  ])(
    "after %s the outcome is unknown, nothing is sent again, and the stored row is read again",
    async (err) => {
      const f = fake(A, () => Promise.reject(err));
      render(<BrandingSettings api={f.api} />);
      await ready();
      type(NAME, "Agency Z");
      save();
      await region().findByText(/^No clear answer arrived/);
      expect(f.puts).toHaveLength(1);
      expect(f.gets()).toBe(2);
      expect(screen.queryByText(/Nothing was changed/)).toBeNull();
    },
  );

  it("a save the server applied but whose answer was lost shows the stored row after the re-read", async () => {
    const f = fake(A, (b) => {
      f.store(b);
      return Promise.reject(new RequestTimeout("lost"));
    });
    render(<BrandingSettings api={f.api} />);
    await ready();
    type(NAME, "Agency Z");
    save();
    await region().findByText(/^No clear answer arrived/);
    expect(region().getByTestId("stored-branding").textContent).toContain("Agency Z");
  });

  it("a re-read that fails after a save does not claim the values shown are the server's", async () => {
    let gets = 0;
    const f = fake(A, () => Promise.reject(new RequestTimeout("lost")));
    const api: BrandingApi = {
      ...f.api,
      getReportBranding: () => {
        gets += 1;
        return gets === 1 ? f.api.getReportBranding() : Promise.reject(new TypeError("down"));
      },
    };
    render(<BrandingSettings api={api} />);
    await ready();
    save();
    await region().findByText(/could not be read again/);
    expect(region().queryByText(/what the server has now/)).toBeNull();
    expect(region().getByText(/Could not read the branding/)).toBeTruthy();
  });

  it("two submits while a save is on its way send one PUT", async () => {
    let release: () => void = () => undefined;
    const f = fake(
      A,
      (b) =>
        new Promise(
          (resolve) =>
            (release = () => {
              resolve({ ...b, updated_at: "2026-12-09T05:00:00Z" });
            }),
        ),
    );
    render(<BrandingSettings api={f.api} />);
    await ready();
    const formEl = region().getByRole("button", { name: "Save the branding" }).closest("form");
    if (formEl === null) throw new Error("no form");
    fireEvent.submit(formEl);
    fireEvent.submit(formEl);
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await region().findByText(/^Saved\./);
    expect(f.puts).toHaveLength(1);
  });

  it("an older read answered late does not replace a newer one", async () => {
    const held: ((b: ReportBranding | null) => void)[] = [];
    const slow: BrandingApi = {
      getReportBranding: () => new Promise((resolve) => held.push(resolve)),
      setReportBranding: () => Promise.reject(new Error("unused")),
    };
    const { rerender } = render(<BrandingSettings api={slow} />);
    const newer = fake(B);
    rerender(<BrandingSettings api={newer.api} />);
    await ready();
    await act(async () => {
      held[0]?.(A);
      await Promise.resolve();
    });
    expect(region().getByTestId("stored-branding").textContent).toContain("Agency B");
    expect(region().getByLabelText<HTMLInputElement>(NAME).value).toBe("Agency B");
  });

  it("a failed first read shows an error and no form; Try again reads again", async () => {
    let gets = 0;
    const f = fake(A);
    const api: BrandingApi = {
      ...f.api,
      getReportBranding: () => {
        gets += 1;
        return gets === 1 ? Promise.reject(new TypeError("down")) : f.api.getReportBranding();
      },
    };
    render(<BrandingSettings api={api} />);
    await region().findByText(/Could not read the branding/);
    expect(region().queryByRole("button", { name: "Save the branding" })).toBeNull();
    fireEvent.click(region().getByRole("button", { name: "Try again" }));
    await ready();
    expect(region().getByLabelText<HTMLInputElement>(NAME).value).toBe("Agency A");
  });

  it("the accent colour is sent only when it is ticked", async () => {
    const f = fake(null);
    render(<BrandingSettings api={f.api} />);
    await ready();
    type(NAME, "Agency C");
    expect(region().queryByLabelText("Accent colour")).toBeNull();
    fireEvent.click(region().getByLabelText("Use an accent colour"));
    type("Accent colour", "#00ff00");
    save();
    await region().findByText(/^Saved\./);
    expect(f.puts[0]?.accent_color).toBe("#00ff00");
  });
});

describe("the dev fake and the client", () => {
  it("round-trips the branding through the real client paths", async () => {
    const api = createBrandingApi(createFakeClient());
    expect(await api.getReportBranding()).toBeNull();
    const saved = await api.setReportBranding({
      display_name: "Agency D",
      logo_url: null,
      accent_color: null,
      footer_text: null,
    });
    expect(saved.display_name).toBe("Agency D");
    await waitFor(async () => {
      expect((await api.getReportBranding())?.display_name).toBe("Agency D");
    });
  });
});

describe("on the report page", () => {
  // A report that answers: the section is shown once the report's first read has an answer.
  const report: ReportApi = createReportApi(createFakeClient());
  it("the section is there with the branding API and left out without it", async () => {
    render(<Report api={report} branding={fake(A).api} />);
    await screen.findByRole("region", { name: "Your brand on the client version" });
    await ready();
    cleanup();
    render(<Report api={report} />);
    // Absent once the report has answered, when the section would have been shown.
    await waitFor(() => {
      expect(screen.queryByText("Loading the report…")).toBeNull();
    });
    expect(screen.queryByRole("region", { name: "Your brand on the client version" })).toBeNull();
  });
});

describe("before the route is served", () => {
  it("the API's own 404 says branding is not available yet, with no form and no error", async () => {
    const api: BrandingApi = {
      getReportBranding: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
      setReportBranding: () => Promise.reject(new Error("unused")),
    };
    render(<BrandingSettings api={api} />);
    await region().findByText("Branding is not available on this server yet.");
    expect(region().queryByRole("alert")).toBeNull();
    expect(region().queryByRole("button", { name: "Save the branding" })).toBeNull();
  });

  it("a 404 that is not the API's (a proxy page) can be tried again", async () => {
    const api: BrandingApi = {
      getReportBranding: () => Promise.reject(new ApiProblem({ status: 404, code: "unknown" })),
      setReportBranding: () => Promise.reject(new Error("unused")),
    };
    render(<BrandingSettings api={api} />);
    await region().findByText(/Could not read the branding/);
  });
});
