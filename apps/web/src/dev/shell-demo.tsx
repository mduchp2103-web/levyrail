import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "../ui/ui.css";
import "../styles.css";
import { StatusBadge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { Icon } from "../ui/Icon.js";
import { Sheet } from "../ui/Sheet.js";
import { type NavSection, Sidebar } from "../ui/Sidebar.js";
import { Table } from "../ui/Table.js";
import { TopBar } from "../ui/TopBar.js";
import { AccountMenu } from "../ui/AccountMenu.js";
import { WorkspaceSwitcher } from "../ui/WorkspaceSwitcher.js";

/**
 * Development only (apps/web/shell.html, served by `vite`, not part of the build): the shell
 * components put together, for C12's screenshots and C5's wiring. Sample data, no requests.
 * The sections are those of the dashboard redesign spec v1 (ops #4 7823375886).
 */
const SECTIONS: NavSection[] = [
  {
    id: "main",
    items: [
      { href: "/overview", label: "Overview", icon: <Icon name="overview" /> },
      {
        href: "/",
        label: "Activity",
        icon: <Icon name="activity" />,
        current: true,
        count: { n: 3, label: "waiting" },
      },
      { href: "/agents", label: "Agents", icon: <Icon name="agents" /> },
      { href: "/connections", label: "Connections", icon: <Icon name="connections" /> },
      { href: "/clients", label: "Clients", icon: <Icon name="clients" /> },
      { href: "/report", label: "Reports", icon: <Icon name="reports" /> },
      { href: "/settings", label: "Settings", icon: <Icon name="settings" /> },
    ],
  },
];
const SPACES = [
  { id: "a", name: "Sample workspace", detail: "Sandbox" },
  { id: "b", name: "Second client", detail: "Live" },
];
interface Row {
  id: string;
  action: string;
  state: string;
  cost: string;
}
const ROWS: Row[] = [
  { id: "1", action: "cms.publish_post", state: "PENDING", cost: "pending" },
  { id: "2", action: "cms.update_post", state: "PENDING", cost: "pending" },
];

function Demo() {
  const [menu, setMenu] = useState(false);
  const [kill, setKill] = useState(false);
  const [space, setSpace] = useState("a");
  const nav = (inDrawer: boolean) => (
    <Sidebar
      id={inDrawer ? "sections-drawer" : "sections"}
      brand={
        <a href="/" className="lr-brand">
          <span className="lr-brand-mark" aria-hidden="true" />
          <span className="lr-brand-name">Levyrail</span>
        </a>
      }
      workspace={<WorkspaceSwitcher workspaces={SPACES} currentId={space} onSelect={setSpace} />}
      sections={SECTIONS}
      onNavigate={(_href, e) => {
        e.preventDefault();
        setMenu(false);
      }}
    />
  );
  return (
    <div className="lr-app">
      <aside className="lr-app-side">{nav(false)}</aside>
      <div className="lr-app-main">
        <TopBar
          menu={{
            open: menu,
            onToggle: () => {
              setMenu((m) => !m);
            },
            controls: "sections-drawer",
          }}
          title="Waiting"
          breadcrumb={[{ href: "/", label: "Activity" }]}
          environment={{ label: "Sandbox", tone: "info" }}
          killSwitch={{
            onPress: () => {
              setKill(true);
            },
          }}
          account={
            <AccountMenu
              name="Sample person"
              detail="person@example.test"
              links={[
                { href: "/settings", label: "Settings" },
                { href: "/keys", label: "API keys" },
              ]}
              onSignOut={() => undefined}
            />
          }
        />
        <Sheet
          open={kill}
          onClose={() => {
            setKill(false);
          }}
          title="Turn the kill switch on?"
          description="Every agent in this workspace stops. Actions already sent are not undone."
          footer={
            <>
              <Button
                variant="danger"
                onClick={() => {
                  setKill(false);
                }}
              >
                Turn it on
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setKill(false);
                }}
              >
                Cancel
              </Button>
            </>
          }
        />
        <Sheet
          open={menu}
          onClose={() => {
            setMenu(false);
          }}
          title="Menu"
          side="start"
        >
          {nav(true)}
        </Sheet>
        <main className="lr-app-content">
          <h1>Approvals</h1>
          <Card title="Waiting for a decision" padding="flush">
            <Table
              caption="Waiting for a decision"
              captionHidden
              columns={[
                { key: "a", header: "Action", cell: (r: Row) => <code>{r.action}</code> },
                {
                  key: "s",
                  header: "Authorization",
                  cell: (r: Row) => <StatusBadge status={r.state} />,
                },
                { key: "c", header: "Cost", align: "end", cell: (r: Row) => r.cost },
              ]}
              rows={ROWS}
              rowKey={(r) => r.id}
              stack
            />
          </Card>
        </main>
      </div>
    </div>
  );
}

const root = document.getElementById("root");
if (import.meta.env.DEV && root !== null)
  createRoot(root).render(
    <StrictMode>
      <Demo />
    </StrictMode>,
  );
