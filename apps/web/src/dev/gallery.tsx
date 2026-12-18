import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "../ui/ui.css";
import "../styles.css";
import "./gallery.css";
import { Badge, StatusBadge } from "../ui/Badge.js";
import { Button, buttonClass } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { Checklist } from "../ui/Checklist.js";
import { EmptyState } from "../ui/EmptyState.js";
import { Skeleton } from "../ui/Skeleton.js";
import { Sparkline } from "../ui/Sparkline.js";
import { StatCard } from "../ui/StatCard.js";
import { Table } from "../ui/Table.js";
import { Tabs } from "../ui/Tabs.js";
import { Timeline } from "../ui/Timeline.js";
import { Time } from "../ui/Time.js";
import { Sheet } from "../ui/Sheet.js";
import { ToastProvider, useToast } from "../ui/Toast.js";

/**
 * Development only (apps/web/gallery.html, served by `vite`, not part of the build): every core
 * component in each state, for the 390px and 1280px screenshots of a UI PR and C12's review.
 * styles.css is loaded too, so the page shows the components winning over its global rules.
 */
interface Row {
  id: string;
  action: string;
  state: string;
  cost: string;
  at: string;
}
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const ROWS: Row[] = [
  { id: "a1", action: "cms.publish_post", state: "VERIFIED", cost: "0.004210 USD", at: ago(0) },
  { id: "a2", action: "cms.update_post", state: "PENDING", cost: "pending", at: ago(12) },
  { id: "a3", action: "teams.send_message", state: "UNKNOWN", cost: "0.001900 USD", at: ago(190) },
  { id: "a4", action: "discord.post", state: "FAILED", cost: "0.000000 USD", at: ago(60 * 30) },
];
const COLUMNS = [
  { key: "action", header: "Action", cell: (r: Row) => <code>{r.action}</code> },
  { key: "state", header: "Verification", cell: (r: Row) => <StatusBadge status={r.state} /> },
  { key: "cost", header: "Cost", align: "end" as const, cell: (r: Row) => r.cost },
  { key: "at", header: "When", align: "end" as const, cell: (r: Row) => <Time at={r.at} /> },
];
const STATES = [
  "VERIFIED",
  "AUTHORIZED",
  "SUCCEEDED",
  "QUEUED",
  "PENDING",
  "UNKNOWN",
  "FAILED",
  "DENIED",
  "NOT_CHECKED",
  "INVALIDATED",
];

const STEPS_AGO = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function TimelineDemo() {
  return (
    <div className="gallery-grid">
      <Card title="Steps">
        <Timeline
          label="Steps of this action"
          steps={[
            {
              id: "proposed",
              label: "Proposed",
              state: "done",
              at: STEPS_AGO(42),
              detail: "by content-agent",
            },
            {
              id: "policy",
              label: "Policy",
              state: "done",
              at: STEPS_AGO(42),
              detail: "Ask a person (rule tpl-wp-ask)",
            },
            {
              id: "approved",
              label: "Approved",
              state: "done",
              at: STEPS_AGO(30),
              detail: "by a reviewer, on snapshot 5f3c…a91e",
            },
            {
              id: "executed",
              label: "Executed",
              state: "done",
              at: STEPS_AGO(29),
              detail: "The site answered 201",
            },
            {
              id: "read",
              label: "Read back",
              state: "done",
              at: STEPS_AGO(28),
              detail: "The post is live with the approved text",
              evidence: <a href="#evidence">Evidence: page body, 14 KB</a>,
            },
            { id: "signed", label: "Signed", state: "current", detail: "Waiting for the signer" },
            { id: "anchored", label: "Anchored", state: "pending" },
          ]}
        />
      </Card>
      <Card title="Steps, when it went wrong">
        <Timeline
          label="Steps of another action"
          steps={[
            { id: "proposed", label: "Proposed", state: "done", at: STEPS_AGO(190) },
            { id: "policy", label: "Policy", state: "done", at: STEPS_AGO(190), detail: "Allow" },
            {
              id: "executed",
              label: "Executed",
              state: "unknown",
              at: STEPS_AGO(189),
              detail: "No answer in time; not sent again",
            },
            {
              id: "read",
              label: "Read back",
              state: "failed",
              at: STEPS_AGO(180),
              detail: "The read could not find the post",
            },
          ]}
        />
      </Card>
    </div>
  );
}

function TabsDemo() {
  const [tab, setTab] = useState("all");
  const rows = tab === "all" ? ROWS : ROWS.filter((r) => r.state.toLowerCase() === tab);
  return (
    <Card title="Activity" padding="flush">
      <Tabs
        label="Activity"
        tabs={[
          { id: "all", label: "All" },
          { id: "pending", label: "Waiting", count: 1 },
          { id: "verified", label: "Verified" },
          { id: "failed", label: "Failed", count: 1 },
        ]}
        selected={tab}
        onSelect={setTab}
      >
        <Table
          caption="Activity"
          captionHidden
          columns={COLUMNS}
          rows={rows}
          rowKey={(r) => r.id}
          stack
        />
      </Tabs>
    </Card>
  );
}

function SheetDemo() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        onClick={() => {
          setOpen(true);
        }}
      >
        Open sheet
      </Button>
      <Sheet
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        title="Edit spending limit"
        description="Applies to new actions of this agent."
        footer={
          <>
            <Button
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setOpen(false);
              }}
            >
              Save
            </Button>
          </>
        }
      >
        <p>Per action: 0.50 USD. Per day: 20.00 USD.</p>
      </Sheet>
    </>
  );
}

function Toasts() {
  const show = useToast();
  return (
    <div className="gallery-row">
      <Button
        onClick={() => {
          show({
            tone: "success",
            title: "Key revoked",
            description: "Agents using it stop at their next call.",
          });
        }}
      >
        Success toast
      </Button>
      <Button
        onClick={() => {
          show({ tone: "info", title: "Sandbox", description: "Nothing here is charged." });
        }}
      >
        Info toast
      </Button>
      <Button
        onClick={() => {
          show({ tone: "danger", title: "Could not save the policy", description: "Try again." });
        }}
      >
        Danger toast
      </Button>
      <SheetDemo />
    </div>
  );
}

function Panel({ dark }: { dark: boolean }) {
  return (
    <div className={dark ? "lr-dark gallery-panel" : "gallery-panel"}>
      <h2>{dark ? "Dark surface (.lr-dark)" : "Light"}</h2>
      <div className="gallery-row">
        <Button variant="primary">Approve</Button>
        <Button>Reject</Button>
        <Button variant="ghost">Details</Button>
        <Button variant="danger">Revoke key</Button>
        <Button variant="primary" loading>
          Approve
        </Button>
        <Button disabled>Disabled</Button>
        <Button size="sm">Small</Button>
        <a className={buttonClass("secondary")} href="#gallery">
          A link as a button
        </a>
      </div>
      <div className="gallery-row">
        {STATES.map((s) => (
          <StatusBadge key={s} status={s} />
        ))}
        <Badge tone="info">Sandbox</Badge>
      </div>
      <div className="gallery-stats">
        <StatCard
          label="Actions"
          value="128"
          hint="last 7 days"
          trend={
            <Sparkline
              values={[9n, 14n, 12n, 20n, 18n, 25n, 30n]}
              label="Actions, last 7 days: 9 to 30"
            />
          }
        />
        <StatCard
          label="Verified"
          value="94%"
          hint="checked at the source"
          trend={
            <Sparkline
              values={[90n, 92n, 91n, 95n, 93n, 94n, 94n]}
              label="Verified, last 7 days: 90% to 94%"
            />
          }
        />
        <StatCard label="Waiting for you" value="3" hint="oldest 2 hours ago" />
        <StatCard label="Spent" value={null} hint="of 50.00 USD budget" />
        <StatCard label="Loading" value={undefined} />
      </div>
      <div className="gallery-grid">
        <Checklist
          title="Set up"
          steps={[
            { id: "key", label: "Create an API key", done: true },
            {
              id: "site",
              label: "Connect a WordPress site",
              done: false,
              action: (
                <a className={buttonClass("primary", "sm")} href="#connect">
                  Connect
                </a>
              ),
            },
            { id: "policy", label: "Choose who approves", done: false },
            { id: "action", label: "Send a first action", done: false },
          ]}
        />
        <Card title="Recent receipts">
          <EmptyState
            art="receipt"
            message="No receipts yet. The first appears when an agent's action has ended and been checked."
            action={<Button>Connect an agent</Button>}
          />
        </Card>
      </div>
      <div className="gallery-grid">
        <Card
          title="Actions today"
          description="Across all clients"
          actions={<Button size="sm">View all</Button>}
        >
          <p className="gallery-figure">128</p>
        </Card>
        <Card title="Loading" footer="Updated just now">
          <Skeleton shape="title" width="1/2" />
          <Skeleton />
          <Skeleton width="3/4" />
        </Card>
      </div>
      <TimelineDemo />
      <TabsDemo />
      <Card title="Recent actions" padding="flush">
        <Table
          caption="Recent actions"
          captionHidden
          columns={COLUMNS}
          rows={ROWS}
          rowKey={(r) => r.id}
        />
      </Card>
      <Card title="Reading again (busy, rows kept)" padding="flush">
        <Table
          caption="Reading again"
          captionHidden
          columns={COLUMNS}
          rows={ROWS}
          rowKey={(r) => r.id}
          busy
        />
      </Card>
      <Card title="Stacked on a phone" padding="flush">
        <Table
          caption="Stacked on a phone"
          captionHidden
          columns={COLUMNS}
          rows={ROWS}
          rowKey={(r) => r.id}
          stack
        />
      </Card>
      <Card title="Loading table" padding="flush">
        <Table
          caption="Loading table"
          captionHidden
          columns={COLUMNS}
          rows={undefined}
          rowKey={(r) => r.id}
        />
      </Card>
    </div>
  );
}

const root = document.getElementById("root");
if (import.meta.env.DEV && root !== null)
  createRoot(root).render(
    <StrictMode>
      <ToastProvider>
        <main id="gallery" className="gallery">
          <h1>Components</h1>
          <Toasts />
          <Panel dark={false} />
          <Panel dark />
        </main>
      </ToastProvider>
    </StrictMode>,
  );
