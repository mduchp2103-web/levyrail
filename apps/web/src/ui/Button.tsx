import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  /** "sm" is 36px from 641px up; on a phone every button stays a 44px target. */
  size?: "md" | "sm";
  /** Busy: the label stays in place (no width change), a spinner covers it, the button is inert. */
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
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      className={`${buttonClass(variant, size)}${className === undefined ? "" : ` ${className}`}`}
      disabled={disabled === true || loading}
      aria-busy={loading || undefined}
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
