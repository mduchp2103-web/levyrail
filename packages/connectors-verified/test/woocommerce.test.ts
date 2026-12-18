// docs/connectors/woocommerce.md §1 and §4: the store's name, the `Date` header and the time of an
// object on a self-hosted store.
import { describe, expect, it } from "vitest";
import { correctedTime, isWooStore, parseHttpDate } from "../src/index.js";

describe("isWooStore", () => {
  it("accepts a lower-case host name of at least two labels", () => {
    for (const ok of ["shop.example.com", "a.co", "xn--bcher-kva.example", "my-shop.example.org"])
      expect(isWooStore(ok), ok).toBe(true);
    expect(isWooStore(`${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.com`)).toBe(true);
  });

  it("refuses a scheme, port, path, user info, IP literal, upper case, a non-ASCII name or a long one", () => {
    for (const bad of [
      "",
      "localhost",
      "https://shop.example.com",
      "shop.example.com:8443",
      "shop.example.com/",
      "shop.example.com/wp-json",
      "user@shop.example.com",
      "Shop.example.com",
      "bücher.example",
      "10.0.0.1",
      "0x7f.0.0.1",
      "0x7f.0x1",
      "0xa.0xb",
      "1.2.3.0x",
      "127.1",
      "[::1]",
      "shop..example.com",
      ".example.com",
      "example.com.",
      "-shop.example.com",
      "shop-.example.com",
      "shop example.com",
      `${"a".repeat(64)}.com`,
      `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(30)}.com`,
    ])
      expect(isWooStore(bad), bad).toBe(false);
  });
});

describe("parseHttpDate", () => {
  it("reads an IMF-fixdate to the millisecond", () => {
    expect(parseHttpDate("Sat, 05 Dec 2026 10:00:30 GMT")).toBe(Date.parse("2026-12-05T10:00:30Z"));
  });
  it("reads nothing else", () => {
    for (const bad of [
      null,
      undefined,
      5,
      "",
      "2026-12-05T10:00:30Z",
      "Sat, 05 Dec 2026 10:00:30 +0100",
      "Sat, 05 Dec 2026 10:00:30",
      "Sun, 05 Dec 2026 10:00:30 GMT", // the wrong weekday
      "Sat, 31 Feb 2026 10:00:30 GMT",
      "Sat, 05 Foo 2026 10:00:30 GMT",
      "Saturday, 05-Dec-26 10:00:30 GMT",
      "Sat, 05 Dec 2026 25:00:30 GMT",
    ])
      expect(parseHttpDate(bad), String(bad)).toBeNaN();
  });
});

describe("correctedTime (spec §4: time on a self-hosted store)", () => {
  const T = Date.parse("2026-12-05T10:00:00Z");
  const fetched = "2026-12-05T10:00:30.000Z";
  const date = (iso: string) => new Date(iso).toUTCString();
  // The request was sent and its answer arrived in the same instant, unless a test says otherwise.
  const at = (
    created: string,
    header: string | null = date(fetched),
    sent = fetched,
    arrived = fetched,
  ) => correctedTime(created, header, sent, arrived, T);

  it("a refund more than 2 seconds after the token passes; 2 seconds exactly does not", () => {
    expect(at("2026-12-05T10:00:03")).toEqual({ kind: "after" });
    expect(at("2026-12-05T10:00:02")).toEqual({ kind: "unknown", error: "same_second_as_token" });
  });

  it("within 2 seconds either side of the token the clocks cannot tell which came first", () => {
    for (const created of ["2026-12-05T09:59:58", "2026-12-05T10:00:00", "2026-12-05T10:00:01"])
      expect(at(created), created).toEqual({ kind: "unknown", error: "same_second_as_token" });
  });

  it("more than 2 seconds before the token is older", () => {
    expect(at("2026-12-05T09:59:57")).toEqual({ kind: "older" });
    expect(at("2026-12-05T09:00:00")).toEqual({ kind: "older" });
  });

  it("a store whose clock runs 3 seconds ahead cannot pass a refund made before the token", () => {
    // The refund is 1 second before the token on the store's own clock, and the store is 3 s fast:
    // on Levyrail's clock it is 4 seconds before, so it is older, not a pass.
    const ahead = date("2026-12-05T10:00:33.000Z");
    expect(at("2026-12-05T09:59:59", ahead)).toEqual({ kind: "older" });
    // Without the correction the same stamp would have been read as 'within the window'.
    expect(at("2026-12-05T09:59:59")).toEqual({ kind: "unknown", error: "same_second_as_token" });
  });

  it("a store whose clock runs 3 seconds behind: a refund made after the token still passes", () => {
    const behind = date("2026-12-05T10:00:27.000Z");
    expect(at("2026-12-05T10:00:27", behind)).toEqual({ kind: "after" });
  });

  it("a slow read cannot make an older refund pass: the offset is read from when the request was sent", () => {
    // The store's clock is exact and writes `Date` the moment the request arrives (10:00:00 on
    // Levyrail's clock); the answer takes 5 seconds to come back. A refund of 09:59:58 is 2 seconds
    // before the token. Read from the arrival the store would look 5 s slow and the refund would be
    // 3 s after the token: a pass. Read from the send it is what it is: inside the window.
    const sent = "2026-12-05T10:00:00.000Z";
    const arrived = "2026-12-05T10:00:05.000Z";
    expect(at("2026-12-05T09:59:58", date(sent), sent, arrived)).toEqual({
      kind: "unknown",
      error: "same_second_as_token",
    });
    // Provably older even with the 5 s of latency added back (09:59:50 + 5 s is before 09:59:58).
    expect(at("2026-12-05T09:59:50", date(sent), sent, arrived)).toEqual({ kind: "older" });
    // Seen from the arrival the same answer would have passed (the old, wrong rule).
    expect(at("2026-12-05T09:59:58", date(sent), arrived, arrived)).toEqual({ kind: "after" });
  });

  it("a slow read cannot make a genuine refund a mismatch: older needs the whole latency interval older", () => {
    // The store wrote `Date` 4 s after the send (the answer was slow), and the refund was made 1 s
    // AFTER the token (10:00:01 on the store's exact clock). Corrected from the send it reads
    // 09:59:57, which alone is older than the window; with the latency added back (4 s) it is
    // 10:00:01, inside the window: unknown, never `older`.
    const sent = "2026-12-05T10:00:00.000Z";
    const arrived = "2026-12-05T10:00:04.000Z";
    expect(at("2026-12-05T10:00:01", date(arrived), sent, arrived)).toEqual({
      kind: "unknown",
      error: "same_second_as_token",
    });
    // The same stamp from a fast read is a real mismatch only when it is older than the window.
    expect(at("2026-12-05T09:59:57", date(sent), sent, sent)).toEqual({ kind: "older" });
  });

  it("a read slower than the skew bound is clock_skew, never a pass", () => {
    const sent = "2026-12-05T10:00:00.000Z";
    expect(
      at("2026-12-05T10:00:20", date("2026-12-05T10:00:06.000Z"), sent, "2026-12-05T10:00:07.000Z"),
    ).toEqual({ kind: "unknown", error: "clock_skew" });
  });

  it("the Date header 5 seconds off is accepted, 6 or a missing or unreadable one is clock_skew", () => {
    expect(at("2026-12-05T10:00:35", date("2026-12-05T10:00:35.000Z")).kind).toBe("after");
    for (const header of [
      date("2026-12-05T10:00:36.000Z"),
      date("2026-12-05T10:00:24.000Z"),
      null,
      "yesterday",
      "2026-12-05T10:00:30Z",
    ])
      expect(at("2026-12-05T10:00:20", header), String(header)).toEqual({
        kind: "unknown",
        error: "clock_skew",
      });
  });

  it("a corrected time later than the read plus 2 seconds is clock_skew", () => {
    expect(at("2026-12-05T10:00:33")).toEqual({ kind: "unknown", error: "clock_skew" });
    expect(at("2026-12-05T10:00:32")).toEqual({ kind: "after" });
  });

  it("a stamp with an offset, none, a date only or another shape is malformed, never a pass", () => {
    for (const bad of [
      "2026-12-05T10:00:30Z",
      "2026-12-05T10:00:30+00:00",
      "2026-12-05T10:00:30.000",
      "2026-12-05 10:00:30",
      "2026-12-05",
      "",
      "2026-02-30T10:00:30",
    ])
      expect(at(bad), bad).toEqual({ kind: "unknown", error: "malformed" });
    for (const [sent, arrived] of [
      ["not a time", fetched],
      [fetched, "not a time"],
    ] as const)
      expect(at("2026-12-05T10:00:30", date(fetched), sent, arrived)).toEqual({
        kind: "unknown",
        error: "malformed",
      });
  });
});
