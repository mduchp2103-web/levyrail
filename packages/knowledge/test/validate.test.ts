import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type Issue,
  QUESTION_COUNT,
  formatValidation,
  knowledgePaths,
  loadCatalog,
  loadQuestions,
  onDomain,
  onOfficial,
  validateKnowledge,
  validateProfile,
} from "../src/index.js";

// Fixtures use fictional jurisdictions (XX, YY) and domains (gov.example): format tests, not law.
const fx = (p: string) => fileURLToPath(new URL(`./fixtures/${p}`, import.meta.url));
const REPO_KNOWLEDGE = fileURLToPath(new URL("../../../knowledge", import.meta.url));
const QUESTIONS = join(REPO_KNOWLEDGE, "questions.yaml");

const catalogIssues = (dir: string) => loadCatalog(fx(`catalog/${dir}`), fx("domains.yaml")).issues;
const messages = (issues: readonly Issue[], field?: string) =>
  issues
    .filter((i) => field === undefined || i.field === field)
    .map((i) => i.message)
    .join("\n");

describe("source catalog", () => {
  it("accepts a valid catalog", () => {
    const { catalog, issues } = loadCatalog(fx("catalog/valid"), fx("domains.yaml"));
    expect(issues).toEqual([]);
    expect([...catalog.sources.keys()]).toEqual(["xx-act", "xx-guide", "xx-blog"]);
    expect(catalog.sources.get("xx-blog")).toMatchObject({ tier: 4, jurisdiction: "XX" });
  });

  it("rejects a duplicate id across files", () => {
    expect(messages(catalogIssues("dup"), "sources.0.id")).toMatch(/duplicate source id "xx-act"/);
  });

  it("rejects a non-https url", () => {
    expect(messages(catalogIssues("http"), "sources.0.url")).toMatch(/https/);
  });

  it("rejects a tier 1-2 source outside the official domains", () => {
    expect(messages(catalogIssues("offdomain"), "sources.0.url")).toMatch(
      /must be on an official XX domain \(gov\.example\), got laws\.gov\.example\.evil\.com/,
    );
  });

  it("rejects a jurisdiction without a tier 2 source", () => {
    expect(messages(catalogIssues("missing-tier"), "sources")).toMatch(
      /at least one tier 2 source/,
    );
  });

  it("accepts a missing tier when it is declared with a reason, and reports it", () => {
    const { catalog, issues } = loadCatalog(fx("catalog/declared-gap"), fx("domains.yaml"));
    expect(issues).toEqual([]);
    expect(catalog.gaps).toEqual([
      { jurisdiction: "XX", tier: 2, reason: "Fictional tax authority site is JavaScript-only" },
    ]);
    const result = validateKnowledge({
      ...knowledgePaths(REPO_KNOWLEDGE),
      sourcesDir: fx("catalog/declared-gap"),
      domainsFile: fx("domains.yaml"),
    });
    expect(formatValidation(result)).toMatch(/⚠ 1 missing tier\(s\)[\s\S]*XX tier 2: Fictional/);
  });

  it("rejects a missing_tiers entry for a tier that is present", () => {
    expect(messages(catalogIssues("stale-gap"), "missing_tiers")).toMatch(
      /declared missing but XX has a tier 2 source/,
    );
  });

  it("matches domains by suffix, not substring", () => {
    expect(onDomain("www.podatki.gov.pl", "gov.pl")).toBe(true);
    expect(onDomain("gov.pl", "gov.pl")).toBe(true);
    expect(onDomain("evilgov.pl", "gov.pl")).toBe(false);
    expect(onDomain("gov.pl.evil.com", "gov.pl")).toBe(false);
  });
});

describe("official entries with a path (founder, 7 Dec 2026, www.gov.cy/mof/ only)", () => {
  const entry = "www.gov.cy/mof/";
  const url = (u: string) => new URL(u);

  it("a path entry opens that path on that host and nothing else", () => {
    expect(onOfficial(url("https://www.gov.cy/mof/"), entry)).toBe(true);
    expect(onOfficial(url("https://www.gov.cy/mof"), entry)).toBe(true);
    expect(onOfficial(url("https://www.gov.cy/mof/en/vat?x=1#y"), entry)).toBe(true);
    expect(onOfficial(url("https://www.gov.cy/"), entry)).toBe(false);
    expect(onOfficial(url("https://www.gov.cy/health/"), entry)).toBe(false);
    // A longer first segment, a look-alike host and a subdomain are not the entry.
    expect(onOfficial(url("https://www.gov.cy/mofx/page"), entry)).toBe(false);
    expect(onOfficial(url("https://www.gov.cy.evil.com/mof/"), entry)).toBe(false);
    expect(onOfficial(url("https://sub.www.gov.cy/mof/"), entry)).toBe(false);
    expect(onOfficial(url("https://gov.cy/mof/"), entry)).toBe(false);
  });

  it("a dot segment or an encoded one cannot climb out of the path", () => {
    expect(onOfficial(url("https://www.gov.cy/mof/../health/"), entry)).toBe(false);
    expect(onOfficial(url("https://www.gov.cy/mof/%2e%2e/health/"), entry)).toBe(false);
    expect(onOfficial(url("https://www.gov.cy/other/../mof/x"), entry)).toBe(true);
  });

  it("an encoded slash, backslash or dot in the path is refused: a server may decode it before it resolves the path", () => {
    for (const u of [
      "https://www.gov.cy/mof/..%2fhealth",
      "https://www.gov.cy/mof/%2e%2e%2fhealth",
      "https://www.gov.cy/mof/%2E%2E/health",
      "https://www.gov.cy/mof/a%5c..%5chealth",
    ])
      expect(onOfficial(url(u), entry), u).toBe(false);
  });

  it("only the default port, no userinfo trick, no trailing-dot host", () => {
    expect(onOfficial(url("https://www.gov.cy:8443/mof/x"), entry)).toBe(false);
    expect(onOfficial(url("https://www.gov.cy@evil.com/mof/x"), entry)).toBe(false);
    expect(onOfficial(url("https://www.gov.cy./mof/x"), entry)).toBe(false);
    expect(onOfficial(url("https://WWW.GOV.CY/mof/x"), entry)).toBe(true);
  });

  it("a plain entry still opens the whole domain and its subdomains, any path", () => {
    expect(onOfficial(url("https://www.podatki.gov.pl/a/b"), "gov.pl")).toBe(true);
    expect(onOfficial(url("https://evilgov.pl/"), "gov.pl")).toBe(false);
  });

  it("loadCatalog applies it: a tier 1-2 source on the host but outside the path is refused", () => {
    const { issues } = loadCatalog(fx("catalog/path-entry"), fx("path-domains.yaml"));
    expect(issues.map((i) => i.field)).toEqual(["sources.1.url"]);
    expect(messages(issues)).toMatch(/must be on an official XX domain \(gov\.example\/docs\/\)/);
  });
});

describe("the shape of an official entry", () => {
  const write = (entry: string) => {
    const dir = mkdtempSync(join(tmpdir(), "official-"));
    const file = join(dir, "domains.yaml");
    writeFileSync(file, `XX: ["${entry}"]\n`);
    return loadCatalog(fx("catalog/valid"), file).issues.filter((i) => i.field.startsWith("XX"));
  };
  it.each(["gov.pl", "www.gov.cy/mof/", "www.gov.cy/mof", "gov.example/a/b-c_d.e/"])(
    "accepts %s",
    (entry) => {
      expect(write(entry)).toEqual([]);
    },
  );
  it.each([
    "https://www.gov.cy/mof/",
    "www.gov.cy/../mof/",
    "www.gov.cy/mof/./x",
    "www.gov.cy//mof/",
    "www.gov.cy/mof?x=1",
    "gov.pl/",
    "www.gov.cy/Mof/",
    "/mof/",
  ])("refuses %s", (entry) => {
    expect(write(entry)).not.toEqual([]);
  });
});

describe("questions", () => {
  it("has exactly Q01..Q42 with no duplicates", () => {
    const { questions, issues } = loadQuestions(QUESTIONS);
    expect(issues).toEqual([]);
    expect(questions).toHaveLength(QUESTION_COUNT);
    expect(questions.map((q) => q.id)).toEqual(
      Array.from({ length: 42 }, (_, i) => `Q${String(i + 1).padStart(2, "0")}`),
    );
    expect(new Set(questions.map((q) => q.id)).size).toBe(42);
    expect(questions[1]).toMatchObject({ topic: "rates", text: "What is the standard rate?" });
  });
});

describe("profiles", () => {
  const { catalog } = loadCatalog(fx("catalog/valid"), fx("domains.yaml"));
  const { questions } = loadQuestions(QUESTIONS);
  const check = (file: string) => validateProfile(fx(file), catalog, questions).issues;
  const bad = (name: string, version: string) => check(`profiles-bad/${name}/XX/${version}.yaml`);

  it("accepts a complete active profile and a partial draft", () => {
    expect(check("profiles/XX/2026-12-01.1.yaml")).toEqual([]);
    expect(check("profiles/XX/2026-12-01.2.yaml")).toEqual([]);
  });

  it.each([
    ["no-citation", "2026-12-01.3", "answers.0.citations", /at least one citation/],
    [
      "unknown-source",
      "2026-12-01.4",
      "answers.0.citations.0.source",
      /unknown source "nowhere-act"/,
    ],
    ["long-quote", "2026-12-01.5", "answers.0.citations.0.quote", /at most 300 characters/],
    ["tier4-only", "2026-12-01.6", "answers.6.citations", /tier 4 \(secondary\) sources only/],
    ["missing-question", "2026-12-01.7", "answers", /missing Q42/],
    ["single-extraction", "2026-12-01.8", "answers.2.extracted_by", /two independent/],
    ["numeric-decimal", "2026-12-01.9", "answers.0.value", /quoted strings/],
  ])("%s → %s", (name, version, field, pattern) => {
    expect(messages(bad(name, version), field)).toMatch(pattern);
  });
});

describe("knowledge:validate", () => {
  it("passes on the repository's catalog (PL, EU and every other jurisdiction)", () => {
    const result = validateKnowledge(knowledgePaths(REPO_KNOWLEDGE));
    expect(formatValidation(result)).toMatch(/^✓ knowledge valid/);
    const files = readdirSync(join(REPO_KNOWLEDGE, "sources")).filter((f) => f.endsWith(".yaml"));
    expect(result).toMatchObject({ issues: [], jurisdictions: files.length, questions: 42 });
    const { catalog } = loadCatalog(
      join(REPO_KNOWLEDGE, "sources"),
      join(REPO_KNOWLEDGE, "official-domains.yaml"),
    );
    const jurisdictions = files.map((f) => f.replace(/\.yaml$/, ""));
    expect(jurisdictions).toEqual(expect.arrayContaining(["PL", "EU"]));
    for (const jur of jurisdictions) {
      const tiers = [...catalog.sources.values()]
        .filter((s) => s.jurisdiction === jur)
        .map((s) => s.tier);
      const declared = catalog.gaps.filter((g) => g.jurisdiction === jur).map((g) => g.tier);
      // Each of tier 1 and 2 is either present or explicitly declared missing.
      for (const tier of [1, 2] as const) {
        expect(tiers.includes(tier) || declared.includes(tier), `${jur} tier ${String(tier)}`).toBe(
          true,
        );
      }
    }
    // PL and EU (the first jurisdictions to be learnt) must have both tiers, no gaps.
    expect(catalog.gaps.filter((g) => g.jurisdiction === "PL" || g.jurisdiction === "EU")).toEqual(
      [],
    );
  });

  it("reports problems with file and field", () => {
    const result = validateKnowledge({
      ...knowledgePaths(REPO_KNOWLEDGE),
      sourcesDir: fx("catalog/http"),
      domainsFile: fx("domains.yaml"),
    });
    expect(formatValidation(result)).toMatch(/^✗ 1 problem\(s\)[\s\S]*sources\.0\.url/);
  });
});
