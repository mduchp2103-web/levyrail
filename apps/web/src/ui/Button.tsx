import type { ButtonHTMLAttributes, MouseEvent, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  /** "sm" is 36px from 641px up; on a phone every button stays a 44px target. */
  size?: "md" | "sm";
  /**
   * Busy: the label stays in place (no width change), a spinner covers it, and a press does
   * nothing. It stays focusable (aria-disabled, not disabled), so keyboard focus is not lost; the
   * screen's own status line says what is happening.
   */
  loading?: boolean;
  /** An icon before the label, decoration only. */
  icon?: ReactNode;
}

/** The class list of a button, for an <a> that must look like one (a way on, not an action). */
export function buttonClass(
  variant: ButtonVariant = "secondary",
  size: "md" | "sm" = "md",
): string {
  return `lr-btn lr-btn--${variant}${size === "sm" ? " lr-btn--sm" : ""}`;
}

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  icon,
  type = "button",
  className,
  disabled,
  onClick,
  children,
  ...rest
}: ButtonProps) {
  const press = (e: MouseEvent<HTMLButtonElement>) => {
    if (loading) {
      e.preventDefault(); // also stops a submit button from submitting its form
      return;
    }
    onClick?.(e);
  };
  return (
    <button
      {...rest}
      type={type}
      className={`${buttonClass(variant, size)}${className === undefined ? "" : ` ${className}`}`}
      disabled={disabled}
      aria-disabled={loading || undefined}
      aria-busy={loading || undefined}
      onClick={press}
    >
      {icon !== undefined && (
        <span className="lr-btn-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="lr-btn-label">{children}</span>
      {loading && <span className="lr-btn-spinner" aria-hidden="true" />}
    </button>
  );
}
