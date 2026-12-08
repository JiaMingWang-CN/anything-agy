import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface CustomSelectOption {
  value: string;
  label: string;
  description?: string;
}

interface CustomSelectProps {
  id?: string;
  ariaLabel?: string;
  value: string;
  options: CustomSelectOption[];
  placeholder?: string;
  disabled?: boolean;
  icon?: ReactNode;
  variant?: 'default' | 'ghost' | 'pill';
  placement?: 'top' | 'bottom';
  align?: 'left' | 'right';
  className?: string;
  menuClassName?: string;
  onChange: (value: string) => void;
}

export function CustomSelect({
  id,
  ariaLabel,
  value,
  options,
  placeholder = '请选择',
  disabled = false,
  icon,
  variant = 'default',
  placement = 'bottom',
  align = 'left',
  className = '',
  menuClassName = '',
  onChange,
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();

  const selectedOption = options.find((opt) => opt.value === value);

  const updateMenuPosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl || typeof window === 'undefined') return;
    const rect = triggerEl.getBoundingClientRect();
    const minWidth = Math.max(180, Math.round(rect.width));
    const maxWidth = 300;
    const nextStyle: CSSProperties = {
      position: 'fixed',
      minWidth,
      maxWidth,
      zIndex: 60,
    };

    if (placement === 'top') {
      nextStyle.bottom = Math.max(8, window.innerHeight - rect.top + 6);
    } else {
      nextStyle.top = Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - 160));
    }

    if (align === 'right') {
      const rightEdge = window.innerWidth - rect.right;
      nextStyle.right = Math.max(8, Math.min(rightEdge, Math.max(8, window.innerWidth - minWidth - 8)));
    } else {
      nextStyle.left = Math.max(8, Math.min(rect.left, Math.max(8, window.innerWidth - minWidth - 8)));
    }

    setMenuStyle(nextStyle);
  }, [placement, align]);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
  }, [open, options.length, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;

    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        rootRef.current &&
        !rootRef.current.contains(target) &&
        (!menuRef.current || !menuRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    const handleReposition = () => {
      updateMenuPosition();
    };

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [open, updateMenuPosition]);

  const toggleOpen = () => {
    if (disabled) return;
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        const idx = options.findIndex((opt) => opt.value === value);
        setHighlightedIndex(idx >= 0 ? idx : 0);
      }
      return next;
    });
  };

  const selectByIndex = (idx: number) => {
    const opt = options[idx];
    if (!opt) return;
    onChange(opt.value);
    setOpen(false);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        toggleOpen();
      } else {
        setHighlightedIndex((prev) => (options.length > 0 ? (prev + 1) % options.length : 0));
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        toggleOpen();
      } else {
        setHighlightedIndex((prev) =>
          options.length > 0 ? (prev - 1 + options.length) % options.length : 0,
        );
      }
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      if (open) {
        e.preventDefault();
        selectByIndex(highlightedIndex);
      }
    }
  };

  const triggerStyle =
    variant === 'ghost'
      ? 'border border-transparent bg-transparent px-2 py-1 text-[13px] font-medium text-[#374151] hover:bg-[#F3F4F6] hover:text-[#111827] rounded-lg'
      : variant === 'pill'
        ? 'border border-[#E5E7EB] bg-[#F7F8FA] px-2.5 py-1 text-xs font-medium text-[#374151] hover:bg-[#EFF1F4] hover:text-[#111827] rounded-full'
        : 'border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-medium text-[#1F2328] shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:border-[#D1D5DB] hover:bg-[#FAFAFB] rounded-lg';

  const listboxEl = open ? (
    <div
      ref={menuRef}
      id={listboxId}
      role="listbox"
      aria-label={ariaLabel}
      style={menuStyle}
      className={`agy-popover overflow-hidden rounded-xl border border-[#E5E7EB] bg-white p-1 shadow-[0_10px_30px_rgba(15,23,42,0.12)] ${menuClassName}`}
    >
      <div className="max-h-60 overflow-y-auto">
        {options.length === 0 ? (
          <div className="px-2.5 py-2 text-xs text-[#9CA3AF]">无可用选项</div>
        ) : (
          options.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isHighlighted = idx === highlightedIndex;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                onMouseEnter={() => setHighlightedIndex(idx)}
                onClick={() => selectByIndex(idx)}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                  isSelected
                    ? 'bg-[#F3F4F6] font-medium text-[#111827]'
                    : isHighlighted
                      ? 'bg-[#F7F8FA] text-[#1F2328]'
                      : 'text-[#374151] hover:bg-[#F7F8FA]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate">{opt.label}</div>
                  {opt.description && (
                    <div className="truncate text-[10px] text-[#9CA3AF]">
                      {opt.description}
                    </div>
                  )}
                </div>
                {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-[#111827]" />}
              </button>
            );
          })
        )}
      </div>
    </div>
  ) : null;

  return (
    <div ref={rootRef} className={`relative inline-block ${className}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        disabled={disabled}
        onClick={toggleOpen}
        onKeyDown={handleKeyDown}
        className={`flex w-full items-center justify-between gap-1.5 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#111827]/15 disabled:cursor-not-allowed disabled:opacity-45 ${triggerStyle}`}
      >
        <span className="flex min-w-0 items-center gap-1.5 truncate">
          {icon && <span className="shrink-0 text-[#6B7280]">{icon}</span>}
          <span className="truncate">{selectedOption ? selectedOption.label : placeholder}</span>
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[#9CA3AF] transition-transform ${
            open ? 'rotate-180 text-[#374151]' : ''
          }`}
        />
      </button>

      {listboxEl && (typeof document !== 'undefined' ? createPortal(listboxEl, document.body) : listboxEl)}
    </div>
  );
}
