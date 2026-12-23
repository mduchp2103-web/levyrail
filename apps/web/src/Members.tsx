import { useEffect, useRef, useState } from "react";
import { PageHeader } from "./ui/PageHeader.js";
import { isDefiniteRefusal } from "./api.js";
import { EmptyState } from "./EmptyState.js";
import { refocus } from "./focus.js";
import { isMemberRole, MEMBER_ROLES, type Member, type MemberRole } from "./members.js";
import type { MembersApi } from "./members.js";
import { LoadFailed, Loading } from "./PageState.js";
import { Badge } from "./ui/Badge.js";
import { buttonClass } from "./ui/Button.js";
import { Card } from "./ui/Card.js";
import { type Column, Table } from "./ui/Table.js";
import "./members.css";

export type { MembersApi } from "./members.js";

/** What each role may do, in one line (ADR-017 §2.2–2.5). Each role may also do the ones above. */
const ROLE_LINES: Record<MemberRole, string> = {
  viewer: "Sees everything in this organization; changes nothing except their own key and chat.",
  approver: "Also approves, rejects and cancels actions.",
  admin:
    "Also publishes policy, uses the kill switch, resolves unknown outcomes, connects sites and chat, sets limits and settings, and manages agent keys.",
  owner:
    "Also changes roles and does everything not listed above; adding a client also needs the account holder.",
};
const UNCLEAR = "No clear answer arrived; reload to see the current role.";
const GONE = "This member is no longer in the organization.";

/** Everything shown, tied to the API (the session) it came from: a new session starts afresh. */
interface View {
  readonly api: MembersApi;
  readonly load: "loading" | "ready" | "failed";
  readonly members: readonly Member[];
  readonly drafts: Readonly<Record<string, MemberRole>>; // a role chosen, not yet saved
  readonly notes: Readonly<Record<string, string>>; // the last answer, per row
  readonly busy: string | null; // the member whose change is in flight
  readonly confirming: string | null; // the owner's own row, asked before lowering it
  readonly notice: string; // about a row that has gone
}
const fresh = (api: MembersApi): View => ({
  api,
  load: "loading",
  members: [],
  drafts: {},
  notes: {},
  busy: null,
  confirming: null,
  notice: "",
});
/** A role as a person reads it ("Admin"); the API word stays the option's value. */
const labelOf = (r: MemberRole) => r.charAt(0).toUpperCase() + r.slice(1);
const nameOf = (m: Member) => `${m.display_name ?? "(no name)"}${m.you ? " (you)" : ""}`;
const without = <T,>(r: Readonly<Record<string, T>>, key: string) =>
  Object.fromEntries(Object.entries(r).filter(([k]) => k !== key));

/**
 * The members of the session's org (ADR-017). Only an owner, known from their own row, may change
 * a role; for everyone else the roles are text. A change whose answer is unclear is never called
 * a success or a failure (hard rule 5): the person reloads to see the role held.
 */
export function Members({ api }: { api: MembersApi }) {
  const [view, setView] = useState(() => fresh(api));
  // Another session (org): nothing of the old one is shown, not even for one frame.
  const v = view.api === api ? view : fresh(api);
  if (view.api !== api) setView(v);
  // Every update checks that the answer still belongs to the session shown.
  const update = (f: (s: View) => View) => {
    setView((s) => (s.api === api ? f(s) : s));
  };
  const title = useRef<HTMLHeadingElement>(null);
  const noticeEl = useRef<HTMLParagraphElement>(null);
  const els = useRef(new Map<string, HTMLElement>()); // `${kind}:${user_id}` → element
  const focusNext = useRef<{ id: string; on: "button" | "confirm" } | null>(null);
  const mark = (key: string) => (el: HTMLElement | null) => {
    if (el === null) els.current.delete(key);
    else els.current.set(key, el);
  };

  const reload = (initial: boolean) => {
    if (initial) update((s) => ({ ...s, load: "loading" }));
    return api.listMembers().then(
      (members) => {
        update((s) => ({ ...s, load: "ready", members, drafts: {} }));
      },
      () => {
        update((s) => ({ ...s, load: "failed" }));
      },
    );
  };
  useEffect(() => {
    void reload(true); // one read per session (api)
  }, [api]);

  // After a change has settled: the row's button, else its status, else the page's notice.
  useEffect(() => {
    const next = focusNext.current;
    if (next === null || v.busy !== null) return;
    focusNext.current = null;
    const el =
      els.current.get(`${next.on}:${next.id}`) ??
      els.current.get(`button:${next.id}`) ??
      els.current.get(`status:${next.id}`) ??
      noticeEl.current ??
      title.current;
    if (next.on === "confirm") el?.focus();
    else refocus(el);
  });

  const me = v.members.find((m) => m.you);
  const owner = me?.role === "owner";

  async function save(m: Member, role: MemberRole) {
    update((s) => ({
      ...s,
      busy: m.user_id,
      confirming: null,
      notes: without(s.notes, m.user_id),
    }));
    let note: string;
    let again = false;
    let saved: Member | null = null;
    try {
      saved = await api.setMemberRole(m.user_id, role);
      note = `Saved: ${saved.role}.`;
    } catch (err) {
      const code = isDefiniteRefusal(err) ? err.problem.code : null;
      const status = isDefiniteRefusal(err) ? err.problem.status : 0;
      again = status === 404 || code === "insufficient_role";
      note =
        code === null
          ? UNCLEAR
          : code === "last_owner"
            ? "An organization needs at least one owner. Nothing was changed."
            : code === "insufficient_role"
              ? "Only an owner can change roles."
              : status === 404
                ? GONE
                : `The role was not changed (${code}).`;
    }
    // After a 404 or a 403 the list is read again, so the page shows what holds now.
    const list = again ? await api.listMembers().catch(() => null) : undefined;
    focusNext.current = { id: m.user_id, on: "button" };
    update((s) => ({
      ...s,
      busy: null,
      drafts: without(s.drafts, m.user_id),
      notes: { ...s.notes, [m.user_id]: note },
      notice: note === GONE ? GONE : "",
      load: list === null ? "failed" : s.load,
      // The row is the server's answer; who is `you` stays as the list said.
      members:
        list ??
        (saved === null
          ? s.members
          : s.members.map((x) => (x.user_id === m.user_id ? { ...saved, you: x.you } : x))),
    }));
  }

  function ask(m: Member) {
    const role = v.drafts[m.user_id] ?? m.role;
    // Lowering one's own owner role is asked first; the server still refuses the last owner.
    if (m.you && m.role === "owner" && role !== "owner") {
      focusNext.current = { id: m.user_id, on: "confirm" };
      update((s) => ({ ...s, confirming: m.user_id }));
    } else void save(m, role);
  }

  const asking = v.members.find((m) => m.user_id === v.confirming);
  const roleCell = (m: Member) => {
    const name = nameOf(m);
    const id = m.user_id;
    const note = v.confirming === id ? "You will lose owner rights." : v.notes[id];
    return (
      <>
        {owner ? (
          <div className="member-change">
            <select
              aria-label={`Role for ${name}`}
              value={v.drafts[id] ?? m.role}
              disabled={v.busy !== null || v.confirming !== null}
              onChange={(e) => {
                const role = e.target.value;
                if (isMemberRole(role))
                  update((s) => ({ ...s, drafts: { ...s.drafts, [id]: role } }));
              }}
            >
              {MEMBER_ROLES.map((r) => (
                <option key={r} value={r}>
                  {labelOf(r)}
                </option>
              ))}
            </select>{" "}
            <button
              type="button"
              className={buttonClass("secondary")}
              ref={mark(`button:${id}`)}
              aria-label={`Change role for ${name}`}
              disabled={v.busy !== null || v.confirming !== null}
              onClick={() => {
                ask(m);
              }}
            >
              Change role
            </button>
          </div>
        ) : (
          // Shown as the guide names it ("Viewer"); the text stays the API word (members.css).
          <span className="member-role">
            <Badge>{m.role}</Badge>
          </span>
        )}
        {/* Always here, so the answer is announced; empty, it takes no room (members.css). */}
        <p
          className="member-status member-hint"
          role="status"
          ref={mark(`status:${id}`)}
          tabIndex={-1}
        >
          {note ?? ""}
        </p>
        {asking?.user_id === id && (
          <div className="member-confirm">
            <p className="member-hint">You can lower your role only while another owner remains.</p>
            <div className="member-confirm-actions">
              <button
                type="button"
                className={buttonClass("danger")}
                ref={mark(`confirm:${id}`)}
                onClick={() => void save(m, v.drafts[id] ?? m.role)}
              >
                Confirm: lower my role
              </button>
              <button
                type="button"
                className={buttonClass("secondary")}
                onClick={() => {
                  focusNext.current = { id, on: "button" };
                  update((s) => ({ ...s, confirming: null, drafts: without(s.drafts, id) }));
                }}
              >
                Keep owner
              </button>
            </div>
          </div>
        )}
      </>
    );
  };
  const columns: readonly Column<Member>[] = [
    { key: "member", header: "Member", cell: nameOf },
    { key: "role", header: "Role", cell: roleCell },
  ];
  return (
    <section className="members-page">
      <PageHeader title="Members" titleId="members-title" titleRef={title} />
      <p>Inviting people comes later; for now this lists who is in this organization.</p>
      <p role="status" ref={noticeEl} tabIndex={-1}>
        {v.notice}
      </p>
      {v.load === "loading" && <Loading />}
      {v.load === "failed" && (
        <LoadFailed onRetry={() => void reload(true)}>Could not load the members.</LoadFailed>
      )}
      {v.load === "ready" && v.members.length === 1 && (
        <EmptyState>
          <p>You are the only member of this organization.</p>
        </EmptyState>
      )}
      {v.load === "ready" && (
        // On a phone each row is a block, each value under its column's name.
        <Table
          caption="Members of this organization"
          captionHidden
          stack
          columns={columns}
          rows={v.members}
          rowKey={(m) => m.user_id}
        />
      )}
      <Card title="What each role may do">
        <dl className="member-roles">
          {MEMBER_ROLES.map((r) => (
            <div key={r}>
              <dt>{labelOf(r)}</dt>
              <dd>{ROLE_LINES[r]}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </section>
  );
}
