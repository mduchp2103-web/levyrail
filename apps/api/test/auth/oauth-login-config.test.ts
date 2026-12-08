// ADR-011 §2.7: a login provider is on only when both of its variables are set; a pair that is half
// set stops the start-up (the check sits in `loadAuthConfig`); an error names the variables and
// never a value. Google and GitHub only: the connector providers (Notion, Shopify) have no route yet.
import { describe, expect, it } from "vitest";
import { AuthConfigError, loadAuthConfig } from "../../src/auth/config.js";

const URL_ = "postgres://runtime:pw-canary-77@127.0.0.1:1/none";
const deployed = {
  LEVYRAIL_ENV: "production",
  DATABASE_URL: URL_,
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "1",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const google = {
  LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID: "1234567890-abc.apps.googleusercontent.com",
  LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET: "GOCSPX-canary-secret-0123456789",
};
const github = {
  LEVYRAIL_OAUTH_GITHUB_CLIENT_ID: "Iv1.0123456789abcdef",
  LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET: "gh-canary-secret-0123456789abcdef0123456789",
};
const load = (extra: Record<string, string>) =>
  loadAuthConfig({ ...deployed, ...extra }, "production", URL_);

describe("login providers (ADR-011 §2.7)", () => {
  it("none set: no provider, so no button and a start that answers 404", () => {
    expect(load({}).oauth).toBeNull();
  });

  it("a complete pair turns its provider on, with the id and the secret as given", () => {
    expect(load(google).oauth).toEqual({
      providers: {
        google: {
          clientId: google.LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID,
          clientSecret: google.LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET,
        },
      },
    });
    expect(Object.keys(load({ ...google, ...github }).oauth?.providers ?? {}).sort()).toEqual([
      "github",
      "google",
    ]);
  });

  it("both variables empty or blank (a Blueprint prompt left empty) is off, not an error", () => {
    expect(
      load({
        LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID: "",
        LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET: "  ",
        ...github,
      }).oauth,
    ).toEqual({
      providers: {
        github: {
          clientId: github.LEVYRAIL_OAUTH_GITHUB_CLIENT_ID,
          clientSecret: github.LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET,
        },
      },
    });
  });

  it("each provider is independent: one on, the other absent", () => {
    expect(Object.keys(load(github).oauth?.providers ?? {})).toEqual(["github"]);
  });

  it.each([
    [
      "Google id without its secret",
      { LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID: google.LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID },
      /LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET/,
    ],
    [
      "Google secret without its id",
      { LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET: google.LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET },
      /LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID/,
    ],
    [
      "GitHub id without its secret",
      { LEVYRAIL_OAUTH_GITHUB_CLIENT_ID: github.LEVYRAIL_OAUTH_GITHUB_CLIENT_ID },
      /LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET/,
    ],
    [
      "GitHub secret without its id",
      { LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET: github.LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET },
      /LEVYRAIL_OAUTH_GITHUB_CLIENT_ID/,
    ],
    [
      "a blank id",
      { ...google, LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID: "   " },
      /LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID/,
    ],
    [
      "an empty secret",
      { ...github, LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET: "" },
      /LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET/,
    ],
    [
      "an id with a space inside",
      { ...google, LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID: "abc def ghi jkl" },
      /LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID/,
    ],
    [
      "a secret with a line break",
      { ...github, LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET: "gh-canary-secret-0123456789\nabc" },
      /LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET/,
    ],
  ])("%s stops the start-up, naming the variable and never a value", (_n, extra, name) => {
    let message = "";
    try {
      load(extra);
    } catch (e) {
      expect(e).toBeInstanceOf(AuthConfigError);
      message = (e as Error).message;
    }
    expect(message).toMatch(name);
    expect(message).not.toMatch(/canary|googleusercontent|Iv1\./);
  });

  it("a secret equal to its own client id is refused (one was pasted into both)", () => {
    expect(() =>
      load({
        LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID: "same-value-0123456789",
        LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET: "same-value-0123456789",
      }),
    ).toThrow(/LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET/);
  });

  it("Notion and Shopify variables are not read here (their routes do not exist yet)", () => {
    expect(
      load({
        LEVYRAIL_OAUTH_NOTION_CLIENT_ID: "notion-id-0123456789",
        LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: "shopify-id-0123456789",
      }).oauth,
    ).toBeNull();
  });
});
