import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { ApiClient } from "./api.js";
import { Root } from "./Root.js";
import "./design/tokens.css";
import "./ui/ui.css";
import "./styles.css";
import "./v3-shell.css";
import "./v3-kit.css";
import "./v3-pages.css";
import "./v3-dark.css";
import { followSystemTheme } from "./theme.js";

/**
 * In development only, VITE_LEVYRAIL_FAKE_API=1 answers every request from sample data in
 * memory. `import.meta.env.DEV` is false in a production build, so the import below is removed
 * from the bundle and the fake can never be switched on there.
 */
async function devFake(): Promise<{ client: ApiClient; notice: string } | undefined> {
  if (!import.meta.env.DEV || import.meta.env.VITE_LEVYRAIL_FAKE_API !== "1") return undefined;
  const { createFakeClient, FAKE_NOTICE } = await import("./dev/fake-client.js");
  // VITE_LEVYRAIL_FAKE_SET=gallery: the sample agency for the launch images (dev/gallery-set.ts).
  if (import.meta.env.VITE_LEVYRAIL_FAKE_SET === "gallery")
    return { client: createFakeClient(undefined, "gallery"), notice: FAKE_NOTICE };
  return { client: createFakeClient(), notice: FAKE_NOTICE };
}

followSystemTheme();

const root = document.getElementById("root");
if (root !== null)
  devFake().then(
    (fake) => {
      createRoot(root).render(
        <StrictMode>
          <Root {...(fake ?? {})} />
        </StrictMode>,
      );
    },
    (err: unknown) => {
      root.textContent = "The development fake failed to load.";
      console.error(err);
    },
  );
