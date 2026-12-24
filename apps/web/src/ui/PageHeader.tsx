import { type MouseEvent, type ReactNode, type Ref, useEffect, useState } from "react";
import { Badge, type Tone } from "./Badge.js";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";
import { Time } from "./Time.js";
import "./header.css";

export interface Crumb {
  label: string;
  /** Left out on the last crumb, the page itself. */
  href?: string;
}

export interface PageHeaderProps {
  /** The page's one h1. */
  title: ReactNode;
  /** One line under the title: what the page is for. */
  description?: ReactNode;
  /** The page's primary action (and at most one or two more), at the right. */
  actions?: ReactNode;
  /** Org › Agents › name. The last crumb is the page and is not a link. */
  breadcrumb?: readonly Crumb[];
  /**
   * A crumb's plain left click, for an app router. It must call `e.preventDefault()` itself, or
   * the browser loads the page as well. Without it the links load the page.
   */
  onNavigate?: (href: string, e: MouseEvent<HTMLAnchorElement>) => void;
  /** The h1's `id`, for a region's `aria-labelledby`. Left out: the h1 has no `id`. */
  titleId?: string;
  /**
   * The h1, for a page that moves focus to its title after a change; the h1 then also gets
   * `tabIndex={-1}`. Left out: the h1 is not focusable, as before.
   */
  titleRef?: Ref<HTMLHeadingElement>;
}

/**
 * The header of every page (IA v2, brief 7857064738 point 3): an optional breadcrumb, the title,
 * a one-line description and the primary action at the right. On a phone the action goes under
 * the title. Its height does not depend on anything read, so it never moves the page.
 */
export function PageHeader({
  title,
  description,
  actions,
  breadcrumb,
  onNavigate,
  titleId,
  titleRef,
}: PageHeaderProps) {
  return (
    <header className="lr-page-header">
      {breadcrumb !== undefined && breadcrumb.length > 0 && (
        <nav aria-label="Breadcrumb" className="lr-breadcrumb">
          <ol>
            {breadcrumb.map((c, i) => {
              const last = i === breadcrumb.length - 1;
              return (
                <li key={`${String(i)}:${c.label}`}>
                  {i > 0 && <Icon name="chevron-right" />}
                  {c.href !== undefined && !last ? (
                    <a
                      href={c.href}
                      onClick={(e) => {
                        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
                          return;
                        onNavigate?.(c.href ?? "", e);
                      }}
                    >
                      {c.label}
                    </a>
                  ) : (
                    <span {...(last ? { "aria-current": "page" as const } : {})}>{c.label}</span>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
      )}
      <div className="lr-page-header-row">
        <div className="lr-page-header-text">
          <h1
            {...(titleId !== undefined ? { id: titleId } : {})}
            {...(titleRef !== undefined ? { ref: titleRef, tabIndex: -1 } : {})}
          >
            {title}
          </h1>
          {description !== undefined && <p className="lr-page-header-desc">{description}</p>}
        </div>
        {actions !== undefined && <div className="lr-page-header-actions">{actions}</div>}
      </div>
    </header>
  );
}

export interface ResourceChip {
  label: string;
  tone: Tone;
}

export interface ResourceHeaderProps {
  name: ReactNode;
  /** Active/Paused, Live/Sandbox: each a word, never a colour alone. */
  chips?: readonly ResourceChip[];
  /** Shown in monospace with a copy button. */
  id: string;
  /** RFC 3339. */
  createdAt: string;
  /** RFC 3339, or null when nothing was done yet ("No action yet"). */
  lastActionAt: string | null;
  actions?: ReactNode;
  /** The clipboard; tests pass their own. */
  copy?: (text: string) => Promise<void>;
}

const clipboard = (text: string) => navigator.clipboard.writeText(text);

/**
 * The header of one resource, an agent or a client (IA v2 brief point 4): the name, its state
 * chips, the ID with copy, when it was created and its last action.
 */
export function ResourceHeader({
  name,
  chips = [],
  id,
  createdAt,
  lastActionAt,
  actions,
  copy = clipboard,
}: ResourceHeaderProps) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  // The line fades after a while, so a later copy is announced again.
  useEffect(() => {
    if (copied === null) return;
    const t = window.setTimeout(() => {
      setCopied(null);
    }, 3000);
    return () => {
      window.clearTimeout(t);
    };
  }, [copied]);
  const copyId = () => {
    // Cleared first: a second "Copied." is a change a screen reader announces.
    setCopied(null);
    // A clipboard that throws before it returns a promise (no Clipboard API) is a failure too.
    let done: Promise<void>;
    try {
      done = copy(id);
    } catch {
      done = Promise.reject(new Error("no clipboard"));
    }
    done.then(
      () => {
        setCopied("yes");
      },
      () => {
        setCopied("no");
      },
    );
  };
  return (
    <header className="lr-page-header lr-resource-header">
      <div className="lr-page-header-row">
        <div className="lr-page-header-text">
          {/* The chips beside the h1, not in it: a heading list reads the name alone. */}
          <div className="lr-resource-title">
            <h1>{name}</h1>
            {chips.map((c) => (
              <Badge key={c.label} tone={c.tone}>
                {c.label}
              </Badge>
            ))}
          </div>
          <dl className="lr-resource-facts">
            <div>
              <dt>ID</dt>
              <dd>
                <code>{id}</code>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Icon name="copy" />}
                  aria-label="Copy ID"
                  title="Copy ID"
                  onClick={copyId}
                />
                <span role="status" className="lr-resource-copied">
                  {copied === "yes" ? "Copied." : copied === "no" ? "Could not copy." : ""}
                </span>
              </dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>
                <Time at={createdAt} />
              </dd>
            </div>
            <div>
              <dt>Last action</dt>
              <dd>{lastActionAt === null ? "No action yet" : <Time at={lastActionAt} />}</dd>
            </div>
          </dl>
        </div>
        {actions !== undefined && <div className="lr-page-header-actions">{actions}</div>}
      </div>
    </header>
  );
}
