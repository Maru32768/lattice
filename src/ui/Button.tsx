import type { ButtonHTMLAttributes, Ref } from "react";
import styles from "./Button.module.css";

export type ButtonVariant = "default" | "primary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  variant?: ButtonVariant;
  size?: ButtonSize;
  pressed?: boolean;
}

/** Shared button primitive with `type="button"` default (design-review §44 D7). */
export function Button({ ref, type, variant, size, pressed, className, ...rest }: ButtonProps) {
  const buttonType = type ?? "button";
  const buttonVariant = variant ?? "default";
  const buttonSize = size ?? "md";
  return (
    <button
      ref={ref}
      type={buttonType}
      className={className ? `${styles.button} ${className}` : styles.button}
      data-variant={buttonVariant === "default" ? undefined : buttonVariant}
      data-size={buttonSize === "md" ? undefined : buttonSize}
      aria-pressed={pressed}
      {...rest}
    />
  );
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  size?: "sm" | "md";
  pressed?: boolean;
  active?: boolean;
  current?: boolean;
}

/** Shared square icon button with required accessible label and `type="button"` default. */
export function IconButton({ ref, type, label, title, size, pressed, active, current, className, ...rest }: IconButtonProps) {
  const buttonType = type ?? "button";
  const buttonSize = size ?? "md";
  return (
    <button
      ref={ref}
      type={buttonType}
      className={className ? `${styles.iconButton} ${className}` : styles.iconButton}
      data-size={buttonSize === "md" ? undefined : buttonSize}
      data-active={active ? "true" : undefined}
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
      aria-current={current ? "page" : undefined}
      {...rest}
    />
  );
}
