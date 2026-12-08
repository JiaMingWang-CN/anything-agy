import { useId } from 'react';

interface CustomSwitchProps {
  id?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
  className?: string;
}

export function CustomSwitch({
  id,
  checked,
  onChange,
  label,
  description,
  disabled = false,
  className = '',
}: CustomSwitchProps) {
  const autoId = useId();
  const switchId = id ?? autoId;

  return (
    <div className={`flex items-center gap-2.5 ${className}`}>
      <button
        id={switchId}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#111827]/20 disabled:cursor-not-allowed disabled:opacity-45 ${
          checked
            ? 'border-[#111827] bg-[#111827]'
            : 'border-[#D1D5DB] bg-[#E5E7EB]'
        }`}
      >
        <span
          className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
            checked ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </button>
      <label
        htmlFor={switchId}
        className={`select-none ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
      >
        <span className="block text-xs text-[#374151]">{label}</span>
        {description && (
          <span className="block text-[11px] text-[#9CA3AF]">{description}</span>
        )}
      </label>
    </div>
  );
}
