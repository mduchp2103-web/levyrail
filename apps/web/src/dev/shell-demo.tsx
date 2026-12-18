import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "../ui/ui.css";
import "../styles.css";
import { StatusBadge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { Sheet } from "../ui/Sheet.js";
import { type NavSection, Sidebar } from "../ui/Sidebar.js";
import { Table } from "../ui/Table.js";
import { TopBar } from "../ui/TopBar.js";

/**
 * Development only (apps/web/shell.html, served by `vite`, not part of the build): the shell
 * components put together, for C12's screenshots and C5's wiring. Sample data, no requests.
 * The sections are the dashboard's own (App.tsx), so the picture matches the real navigation.
 */
const SECTIONS: NavSection[] = [
  { id: "overview", label: "Overview", items: [{ href: "/start", label: "Get started" }] },
  { id: "activity", label: "Activity", items: [{ href: "/", label: "Approvals", current: true }] },
  {
    id: "agents",
    label: "Agents",
    items: [
      { href: "/policy", label: "Policy" },
      { href: "/budget", label: "Budget" },
      { href: "/wallets", label: "Wallets" },
    ],
  },
  {
    id: "connections",
    label: "Connections",
    items: [{ href: "/notifications", label: "Notifications" }],
  },
  { id: "reports", label: "Reports", items: [{ href: "/report", label: "Report" }] },
  { id: "settings", label: "Settings", items: [{ href: "/keys", label: "API keys" }] },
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
  const nav = (inDrawer: boolean) => (
    <Sidebar
      id={inDrawer ? "sections-drawer" : "sections"}
      brand="Levyrail"
      sections={SECTIONS}
      pinned={{ href: "/usage", label: "Usage and kill switch" }}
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
          title="Approvals"
          actions={<Button size="sm">Sign out</Button>}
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
