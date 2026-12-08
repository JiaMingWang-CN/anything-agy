export interface CustomRadioOption {
  value: string;
  label: string;
  description?: string;
}

interface CustomRadioGroupProps {
  ariaLabel?: string;
  value: string;
  options: CustomRadioOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}

export function CustomRadioGroup({
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  className = '',
}: CustomRadioGroupProps) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={`space-y-2 ${className}`}>
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onChange(opt.value)}
            className={`flex w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#111827]/15 disabled:cursor-not-allowed disabled:opacity-50 ${
              selected
                ? 'border-[#111827] bg-[#F7F8FA]'
                : 'border-[#E5E7EB] bg-white hover:border-[#D1D5DB] hover:bg-[#FAFAFB]'
            }`}
          >
            <span
              className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition ${
                selected ? 'border-[#111827]' : 'border-[#D1D5DB]'
              }`}
            >
              {selected && <span className="h-2 w-2 rounded-full bg-[#111827]" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-[#1F2328]">{opt.label}</span>
              {opt.description && (
                <span className="mt-0.5 block text-[11px] text-[#6B7280]">
                  {opt.description}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}
