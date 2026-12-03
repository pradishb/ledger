import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Popover as P } from 'radix-ui';
import type { Index } from '../lib/ledger';

/** One choice. Options with the same `group` are listed under that heading, in order. */
export interface Opt {
  value: string;
  label: string;
  group?: string;
  /** A subcategory: drawn indented under its parent. */
  indent?: boolean;
  disabled?: boolean;
  /** Extra words that find it, such as a subcategory's parent. */
  search?: string;
}

/**
 * A dropdown with a search box, for long lists (categories, payees, accounts). It looks like the
 * app's other dropdowns; open it and type to narrow the list, use the arrow keys and Enter to pick.
 */
export function SearchSelect({ value, onChange, options, placeholder = 'Choose…', className = 'select', disabled, title, style, ariaLabel }: {
  value: string;
  onChange: (v: string) => void;
  options: Opt[];
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  title?: string;
  style?: CSSProperties;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  const current = options.find(o => o.value === value);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = useMemo(() => options.filter(o => {
    if (!words.length) return true;
    const hay = `${o.label} ${o.search ?? ''} ${o.group ?? ''}`.toLowerCase();
    return words.every(w => hay.includes(w));
  }), [options, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickable = shown.filter(o => !o.disabled);

  // Each time it opens: clear the search and start on the current value.
  useEffect(() => {
    if (!open) return;
    setQ('');
    setActive(Math.max(0, options.filter(o => !o.disabled).findIndex(o => o.value === value)));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setActive(0); }, [q]);
  useEffect(() => {
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, open, q]);

  const pick = (o: Opt) => { setOpen(false); if (o.value !== value) onChange(o.value); };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(a => Math.min(a + 1, pickable.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter') {
      // Never let Enter reach a form around the dropdown (it would save the transaction).
      e.preventDefault(); e.stopPropagation();
      if (pickable[active]) pick(pickable[active]);
    }
  };

  let lastGroup: string | undefined;
  return (
    <P.Root open={open} onOpenChange={setOpen}>
      <P.Trigger asChild disabled={disabled}>
        <button type="button" className={`${className} ss-trigger`} style={style} title={title ?? current?.label} aria-label={ariaLabel}>
          <span className={current ? '' : 'ss-ph'}>{current ? current.label : placeholder}</span>
        </button>
      </P.Trigger>
      <P.Portal>
        <P.Content className="ss-pop" align="start" sideOffset={4} collisionPadding={8}
          onOpenAutoFocus={e => { e.preventDefault(); (e.currentTarget as HTMLElement).querySelector('input')?.focus(); }}>
          <input className="input ss-search" value={q} onChange={e => setQ(e.target.value)} onKeyDown={onKey}
            placeholder="Search…" aria-label="Search" autoComplete="off" spellCheck={false} />
          <div className="ss-list" ref={list} role="listbox">
            {shown.map(o => {
              const head = o.group && o.group !== lastGroup ? <div className="ss-group" key={'g:' + o.group}>{o.group}</div> : null;
              lastGroup = o.group;
              const i = pickable.indexOf(o);
              return [head,
                <div key={o.value + ':' + (o.group ?? '')} role="option" aria-selected={o.value === value} aria-disabled={o.disabled}
                  data-active={i === active && !o.disabled} className={`ss-opt${o.indent ? ' ss-sub' : ''}${o.disabled ? ' ss-off' : ''}${o.value === value ? ' ss-cur' : ''}`}
                  onMouseMove={() => { if (!o.disabled && i !== active) setActive(i); }}
                  onClick={() => { if (!o.disabled) pick(o); }}>
                  {o.label}
                </div>];
            })}
            {!pickable.length && <div className="ss-none">No matches</div>}
          </div>
        </P.Content>
      </P.Portal>
    </P.Root>
  );
}

/** A category list for SearchSelect: each top category, then its subcategories indented. */
export function catOpts(idx: Index, type: 'exp' | 'inc', group?: string, value = (id: number) => String(id)): Opt[] {
  return idx.tops.filter(c => c.type === type).flatMap(c => [
    { value: value(c.id), label: c.name, group },
    ...idx.subsOf(c.id).map(s => ({ value: value(s.id), label: s.name, group, indent: true, search: c.name })),
  ]);
}

/** Payees, sorted by name. */
export const payeeOpts = (payees: { id: number; name: string }[]): Opt[] =>
  [...payees].sort((a, b) => a.name.localeCompare(b.name)).map(p => ({ value: String(p.id), label: p.name }));
