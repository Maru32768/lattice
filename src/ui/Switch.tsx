/** Toggle switch primitive backed by a native checkbox with `role="switch"`. */
export function Switch({
  id,
  checked,
  disabled,
  ariaLabel,
  onChange,
}: {
  id?: string;
  checked: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onChange: (on: boolean) => void;
}) {
  return (
    <input
      id={id}
      type="checkbox"
      role="switch"
      className="tg"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}
