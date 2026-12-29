import notionLogo from "./assets/notion-logo.png";

/**
 * A connect card's mark (web-v3, coordinator 8113982825 item 4): the logo we hold for the service
 * (Notion, from the landing's own asset), else its first letter on a quiet tile; no logo of a
 * third party is drawn that the project does not already hold. Decorative: the card's heading names
 * the service.
 */
export function ServiceMark({ service }: { service: "notion" | "woocommerce" | "mailchimp" }) {
  return (
    <span className={`service-mark service-mark--${service}`} aria-hidden="true">
      {service === "notion" ? (
        <img src={notionLogo} alt="" width={28} height={28} />
      ) : (
        // Drawn by CSS from the attribute, so the heading's text stays the service's name alone.
        <span data-letter={service === "woocommerce" ? "W" : "M"} />
      )}
    </span>
  );
}
