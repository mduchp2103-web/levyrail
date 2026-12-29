import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../design/tokens.css";
import "../ui/ui.css";
import "../styles.css";
import "../v3-kit.css";
import "../v3-dark.css";
import { followSystemTheme } from "../theme.js";
import { OwnerPage } from "./OwnerPage.js";

// The owner's page (owner.html): its own entry, so the dashboard's bundle never names it.
followSystemTheme();
const root = document.getElementById("root");
if (root !== null)
  createRoot(root).render(
    <StrictMode>
      <OwnerPage />
    </StrictMode>,
  );
