/**
 * Light or dark, as the system asks (web-v3). The dark tokens are declared on `.lr-dark`
 * (design/tokens.css); this puts that class on <html> while the system prefers dark, and follows
 * a change. From script, not an inline one: the CSP allows no inline script.
 */
export const DARK = "(prefers-color-scheme: dark)";

export function followSystemTheme(doc: Document = document): () => void {
  const view = doc.defaultView;
  if (view === null || typeof view.matchMedia !== "function") return () => undefined;
  const m = view.matchMedia(DARK);
  const apply = () => {
    doc.documentElement.classList.toggle("lr-dark", m.matches);
  };
  apply();
  m.addEventListener("change", apply);
  return () => {
    m.removeEventListener("change", apply);
  };
}
