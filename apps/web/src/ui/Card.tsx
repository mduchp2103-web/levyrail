import { type ReactNode, useId } from "react";

export interface CardProps {
  title?: ReactNode;
  /** A page keeps one h1; a card on a page is an h2, a card inside a section an h3. */
  headingLevel?: 2 | 3;
  description?: ReactNode;
  /** Controls at the top right of the card (a button, a link). */
  actions?: ReactNode;
  footer?: ReactNode;
  /** "flush": no inner padding, for a table or a list that runs edge to edge. */
  padding?: "normal" | "flush";
  children?: ReactNode;
}

/** A surface for one subject: a heading, its controls, the content, an optional footer. */
export function Card({
  title,
  headingLevel = 2,
  description,
  actions,
  footer,
  padding = "normal",
  children,
}: CardProps) {
  const id = useId();
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const head = title !== undefined || actions !== undefined;
  return (
    <section
      className={`lr-card${padding === "flush" ? " lr-card--flush" : ""}`}
      aria-labelledby={title === undefined ? undefined : id}
    >
      {head && (
        <div className="lr-card-head">
          <div>
            {title !== undefined && (
              <Heading id={id} className="lr-card-title">
                {title}
              </Heading>
            )}
            {description !== undefined && <p className="lr-card-desc">{description}</p>}
          </div>
          {actions !== undefined && <div className="lr-card-actions">{actions}</div>}
        </div>
      )}
      <div className="lr-card-body">{children}</div>
      {footer !== undefined && <div className="lr-card-foot">{footer}</div>}
    </section>
  );
}
