import type { InputHTMLAttributes, ReactNode, Ref, SelectHTMLAttributes } from "react";
import styles from "./Field.module.css";

/** Labeled form field container with optional hint and error text. */
export function Field({
  label,
  htmlFor,
  hint,
  error,
  className,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={className ? `${styles.field} ${className}` : styles.field}>
      {htmlFor ? (
        <label className={styles.label} htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <span className={styles.label}>{label}</span>
      )}
      {children}
      {hint && <span className={styles.hint}>{hint}</span>}
      {error && (
        <span className={styles.error} role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  ref?: Ref<HTMLInputElement>;
  size?: "sm" | "md";
  mono?: boolean;
}

export function Input({ ref, size, mono, className, ...rest }: InputProps) {
  const inputSize = size ?? "md";
  return (
    <input
      ref={ref}
      className={className ? `${styles.input} ${className}` : styles.input}
      data-size={inputSize === "md" ? undefined : inputSize}
      data-mono={mono ? "true" : undefined}
      {...rest}
    />
  );
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  ref?: Ref<HTMLSelectElement>;
}

export function Select({ ref, className, ...rest }: SelectProps) {
  return <select ref={ref} className={className ? `${styles.select} ${className}` : styles.select} {...rest} />;
}
