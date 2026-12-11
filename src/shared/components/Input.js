"use client";

import { useId, useRef } from "react";
import { cn } from "@/shared/utils/cn";

export default function Input({
  label,
  type = "text",
  placeholder,
  value,
  onChange,
  error,
  hint,
  icon,
  disabled = false,
  required = false,
  className,
  inputClassName,
  ...props
}) {
  const generatedId = useId();
  const inputRef = useRef(null);
  const { id: providedId, ...inputProps } = props;
  const inputId = providedId || generatedId;
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const describedBy = [
    error ? errorId : null,
    hint && !error ? hintId : null,
    inputProps["aria-describedby"],
  ].filter(Boolean).join(" ") || undefined;
  const canClear =
    !disabled &&
    !inputProps.readOnly &&
    typeof onChange === "function" &&
    value !== undefined &&
    value !== null &&
    String(value).length > 0;

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {label && (
        <label htmlFor={inputId} className="text-sm font-medium text-text-main">
          {label}
          {required && <span className="text-red-500 ml-1">*</span>}
        </label>
      )}
      <div className="relative">
        {icon && (
          <div className="absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none text-text-muted">
            <span className="material-symbols-outlined text-[20px]">{icon}</span>
          </div>
        )}
        <input
          {...inputProps}
          ref={inputRef}
          id={inputId}
          type={type}
          placeholder={placeholder}
          value={value}
          onChange={onChange}
          disabled={disabled}
          required={required}
          aria-required={required || undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          aria-errormessage={error ? errorId : undefined}
          className={cn(
            "w-full py-2.5 px-3.5 text-sm text-text-main rounded-[14px] lg-inset",
            "placeholder-text-muted/70",
            "focus:outline-none focus:ring-2 focus:ring-brand-500/25 focus:border-brand-500/40 focus:bg-white/55 dark:focus:bg-white/8",
            "transition-all duration-200 ease-out disabled:opacity-50 disabled:cursor-not-allowed",
            // iOS zoom fix
            "text-[16px] sm:text-sm",
            icon && "pl-10",
            canClear && "pr-10",
            error && "ring-1 ring-red-500 focus:ring-2 focus:ring-red-500/40 border-red-500/40",
            inputClassName
          )}
        />
        {canClear && (
          <button
            type="button"
            tabIndex={-1}
            aria-label="Clear"
            onClick={() => {
              onChange({ target: { value: "" } });
              inputRef.current?.focus();
            }}
            className="absolute inset-y-0 right-0 flex items-center pr-3 text-text-muted transition-colors hover:text-text-main"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
          </button>
        )}
      </div>
      {error && (
        <p id={errorId} role="alert" className="text-xs text-red-500 flex items-center gap-1">
          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">error</span>
          {error}
        </p>
      )}
      {hint && !error && (
        <p id={hintId} className="text-xs text-text-muted">{hint}</p>
      )}
    </div>
  );
}
