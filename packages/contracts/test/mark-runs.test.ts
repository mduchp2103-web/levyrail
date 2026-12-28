// ADR-001 §7: a text with more than 64 combining marks in a row is refused before anything
// normalises it, and `normalizeText` leaves it as it is. Every other text is as it was.
import { describe, expect, it } from "vitest";
import {
  CancelActionRequest,
  cmsContentHash,
  cmsPublishSnapshot,
  marksInLimit,
  normalizeText,
  ProposeActionRequest,
  tooManyMarks,
} from "../src/index.js";

/** One letter, then `n` marks in the order that normalising has to change. */
const marks = (n: number) => `a${"\u0300\u0316".repeat(n / 2)}${n % 2 === 0 ? "" : "\u0300"}`;
const quick = <T>(f: () => T): T => {
  const from = performance.now();
  const got = f();
  expect(performance.now() - from).toBeLessThan(1_000); // some 12 s before, a few ms now
  return got;
};

describe("a run of combining marks", () => {
  it("of 64 is taken, of 65 is not, wherever it stands", () => {
    expect(tooManyMarks(marks(64))).toBe(false);
    expect(tooManyMarks(marks(65))).toBe(true);
    expect(tooManyMarks(`${"x".repeat(1_000)}${marks(65)}x`)).toBe(true);
    expect(tooManyMarks("\u0300".repeat(65))).toBe(true);
    expect(tooManyMarks(marks(64).repeat(1_000))).toBe(false); // each letter starts again
  });

  it.each([
    ["marks outside the basic plane", "\u{1E8D0}"],
    ["enclosing marks", "\u20dd"],
    ["halfwidth sound marks, which NFKC turns into marks", "\uff9e"],
  ])("counts %s", (_name, mark) => {
    expect(tooManyMarks(`a${mark.repeat(64)}`)).toBe(false);
    expect(tooManyMarks(`a${mark.repeat(65)}`)).toBe(true);
  });

  it("that NFC makes longer than 64 may not come in, so a stored text always passes again", () => {
    const grows = `a${"\u0344".repeat(40)}`; // one mark, two in NFC
    expect(tooManyMarks(grows)).toBe(false);
    expect(marksInLimit(grows)).toBe(false);
    const most = `a${"\u0344".repeat(32)}`;
    expect(marksInLimit(most)).toBe(true);
    expect(marksInLimit(normalizeText(most))).toBe(true);
  });

  it.each([
    ["Vietnamese", "Tiếng Việt có dấu: những đường ống, quyển sách"],
    ["Hebrew with points", "בְּרֵאשִׁית בָּרָא אֱלֹהִים"],
    ["Arabic with vowels", "بِسْمِ ٱللَّٰهِ ٱلرَّحْمَٰنِ"],
    ["Thai", "ที่นี่ผู้ใหญ่บ้านกำลังนั่งอยู่"],
    ["Hindi", "हिन्दी में लिखा हुआ पाठ"],
    ["Tibetan", "བསྒྲུབས་ རྫོགས་"],
  ])("does not touch %s", (_name, text) => {
    for (const s of [text, text.normalize("NFD")]) {
      expect(marksInLimit(s)).toBe(true);
      expect(normalizeText(s)).toBe(text.normalize("NFC"));
    }
  });

  it("normalizeText keeps such a text as it is, but for its line ends, and quickly", () => {
    const long = marks(250_000);
    expect(quick(() => normalizeText(`${long}\r\nb`)) === `${long}\nb`).toBe(true);
    expect(quick(() => cmsContentHash("T", long))).not.toBe(cmsContentHash("T", marks(64)));
  });
});

it("the hash of an ordinary snapshot is what it was", () => {
  const { hash } = cmsPublishSnapshot({
    org_id: "0195f3a0-0000-7000-8000-00000000000a",
    agent_id: "0195f3a0-0000-7000-8000-0000000000c1",
    site_id: "0195f3a0-0000-7000-8000-0000000000a1",
    post_id: "42",
    draft_version: "2027-01-01T00:00:00",
    title: "Tie\u0302\u0301ng Vie\u0323\u0302t",
    content: `Cafe\u0301\r\n${marks(64)}`,
    expires_at: "2027-01-02T00:00:00.000Z",
  });
  expect(hash).toBe("4ab65e09fa29e7838d583525f1d2f2d5e7c077c74896fb55c2245213a8999204");
});

describe("a request that brings one is refused, and quickly", () => {
  const body = {
    workflow_id: "0195f3a0-0000-7000-8000-0000000000d1",
    title: "T",
    content: "C",
    expires_at: "2027-01-02T00:00:00.000Z",
  };
  it.each(["title", "content"])("as the %s of a proposal", (field) => {
    expect(ProposeActionRequest.safeParse({ ...body, [field]: marks(64) }).success).toBe(true);
    const got = quick(() => ProposeActionRequest.safeParse({ ...body, [field]: marks(250_000) }));
    expect(got.error?.issues.map((i) => [i.path, i.message])).toEqual([
      [[field], "must hold at most 64 combining marks in a row"],
    ]);
  });

  it("as a reason", () => {
    expect(CancelActionRequest.safeParse({ reason: marks(64) }).success).toBe(true);
    expect(CancelActionRequest.safeParse({ reason: marks(65) }).success).toBe(false);
    expect(CancelActionRequest.safeParse({ reason: `a${"\u0344".repeat(40)}` }).success).toBe(
      false,
    );
  });
});
