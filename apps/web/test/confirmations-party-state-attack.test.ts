import { describe, expect, it } from "vitest";
import { partyState, type ConfirmationList } from "../src/confirmations.js";

/**
 * Attack file for `partyState` (ADR-034 §3.3, #2220; DRAFT for January): the card must show, per
 * party, what the list's `state` says and what `data` backs; a row the list does not back, a
 * withdrawal by the other party, a row of another kind, or a list in any order must never make
 * a party look confirmed when it is not, or the client look withdrawn by the agency. Random lists
 * are compared with a plain oracle, in every order of both arrays.
 */
type Row = ConfirmationList["data"][number];
type St = ConfirmationList["state"][number];
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (n: number, as: "agency" | "client", withdraws: number | null = null): Row =>
  ({
    id: uid(n),
    receipt_kind: "action",
    receipt_id: uid(900),
    receipt_version: 1,
    as,
    channel: as === "agency" ? "session" : "email_link",
    withdraws: withdraws === null ? null : uid(withdraws),
    confirmed_at: `2026-12-2${n % 10}T10:00:00.000Z`,
    signature_status: "signed",
    signatures: [],
    anchors: [],
  }) as unknown as Row;
const st = (n: number, as: "agency" | "client", status: "active" | "withdrawn"): St =>
  ({ confirmation_id: uid(n), as, status }) as unknown as St;
const list = (data: Row[], state: St[]): ConfirmationList =>
  ({ data, state }) as unknown as ConfirmationList;

describe("partyState", () => {
  it("an active confirmation is the party's, and the other party has none", () => {
    const l = list([row(1, "agency")], [st(1, "agency", "active")]);
    expect(partyState(l, "agency").active?.id).toBe(uid(1));
    expect(partyState(l, "client").active).toBeNull();
  });

  it("a state entry that names a row the data does not hold is ignored, never invented", () => {
    const l = list([], [st(1, "agency", "active"), st(2, "client", "withdrawn")]);
    expect(partyState(l, "agency")).toEqual({ active: null, lastWithdrawn: null });
    expect(partyState(l, "client")).toEqual({ active: null, lastWithdrawn: null });
  });

  it("a state entry of one party on a row of the other is ignored", () => {
    const l = list([row(1, "client")], [st(1, "agency", "active")]);
    expect(partyState(l, "agency").active).toBeNull();
    expect(partyState(l, "client").active).toBeNull();
  });

  it("a withdrawal row is never itself shown as an active confirmation", () => {
    const l = list(
      [row(1, "agency"), row(2, "agency", 1)],
      [st(2, "agency", "active"), st(1, "agency", "withdrawn")],
    );
    expect(partyState(l, "agency").active).toBeNull();
    expect(partyState(l, "agency").lastWithdrawn?.confirmed.id).toBe(uid(1));
    expect(partyState(l, "agency").lastWithdrawn?.withdrawn.id).toBe(uid(2));
  });

  it("confirmed, withdrawn, confirmed again: the new one is active whatever the order of the lists", () => {
    const data = [row(1, "agency"), row(2, "agency", 1), row(3, "agency")];
    const state = [st(1, "agency", "withdrawn"), st(3, "agency", "active")];
    for (const d of permutations(data))
      for (const s of permutations(state)) {
        const p = partyState(list(d, s), "agency");
        expect(p.active?.id).toBe(uid(3));
        expect(p.lastWithdrawn?.confirmed.id).toBe(uid(1));
      }
  });

  it("the client's confirmation withdrawn by the agency's row is not shown as the client's own history", () => {
    // ADR-034 §3.3: the agency cannot withdraw the client's statement; a list that says so is not believed
    const l = list([row(1, "client"), row(2, "agency", 1)], [st(1, "client", "withdrawn")]);
    expect(partyState(l, "client").lastWithdrawn).toBeNull();
  });
});

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs.slice()];
  return xs.flatMap((x, i) =>
    permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((r) => [x, ...r]),
  );
}

describe("random lists against a plain oracle", () => {
  it("1,500 consistent lists, each in a shuffled order, give the oracle's answer for both parties", () => {
    let seed = 20261225;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let round = 0; round < 1500; round++) {
      // each party: a sequence of confirm / withdraw steps; the last confirm is active unless withdrawn
      const data: Row[] = [];
      const state: St[] = [];
      const oracle: Record<
        "agency" | "client",
        { active: number | null; lastWithdrawn: [number, number] | null }
      > = {
        agency: { active: null, lastWithdrawn: null },
        client: { active: null, lastWithdrawn: null },
      };
      let n = 0;
      for (const as of ["agency", "client"] as const) {
        const steps = Math.floor(rand() * 5);
        let open: number | null = null;
        for (let k = 0; k < steps; k++) {
          if (open === null || rand() < 0.5) {
            if (open !== null) continue;
            n += 1;
            data.push(row(n, as));
            open = n;
          } else {
            n += 1;
            data.push(row(n, as, open));
            state.push(st(open, as, "withdrawn"));
            oracle[as].lastWithdrawn = [open, n];
            open = null;
          }
        }
        if (open !== null) {
          state.push(st(open, as, "active"));
          oracle[as].active = open;
        }
      }
      const shuffle = <T>(xs: T[]) =>
        xs
          .map((x) => [rand(), x] as const)
          .sort((a, b) => a[0] - b[0])
          .map((p) => p[1]);
      const l = list(shuffle(data), shuffle(state));
      for (const as of ["agency", "client"] as const) {
        const p = partyState(l, as);
        expect(p.active === null ? null : p.active.id, `round ${round} ${as}`).toBe(
          oracle[as].active === null ? null : uid(oracle[as].active),
        );
        // the history line shows a withdrawn confirmation and its withdrawal; with several, one of them, never one that is not
        if (p.lastWithdrawn !== null) {
          const pairs = data
            .filter((r) => r.withdraws !== null && r.as === as)
            .map((r) => [r.withdraws, r.id]);
          expect(
            pairs.some(
              ([c, w]) => c === p.lastWithdrawn?.confirmed.id && w === p.lastWithdrawn.withdrawn.id,
            ),
            `round ${round} ${as}`,
          ).toBe(true);
        } else {
          expect(oracle[as].lastWithdrawn, `round ${round} ${as}`).toBeNull();
        }
      }
    }
  });
});
