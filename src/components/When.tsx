import { useEffect, useRef, useState } from 'react';
import { fdate, ftime, localWhen, relWhen } from '../lib/dates';
import { Popover, PopoverAnchor, PopoverContent } from './ui/popover';

/** Closes the one that's open: tapping another date doesn't reach the popover as a tap outside. */
let closeOther: (() => void) | null = null;

/** A transaction's GMT date and time. Hovering, or tapping on a touch screen, shows how long ago it was and your local time. */
export function When({ date, time, today }: { date: string; time: string | null; today: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const touch = useRef(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    closeOther?.();
    closeOther = close;
    return () => { if (closeOther === close) closeOther = null; };
  }, [open]);
  return (
    <>
      {/* The empty title keeps the row's own "Click to edit" from showing over this. */}
      <span ref={ref} title="" className="cursor-help"
        onPointerEnter={e => { if (e.pointerType === 'mouse') setOpen(true); }}
        onPointerLeave={e => { if (e.pointerType === 'mouse') setOpen(false); }}
        onPointerDown={e => { touch.current = e.pointerType !== 'mouse'; }}
        // A tap shows this instead of opening the row; a mouse click still opens it.
        onClick={e => { if (touch.current) { e.stopPropagation(); setOpen(o => !o); } else setOpen(false); }}>
        {fdate(date, today)}{time && <span className="text-muted-foreground"> · {ftime(time)}</span>}
      </span>
      {/* Mounted only while open, so a long list doesn't carry a popover per row. */}
      {open && (
        <Popover open onOpenChange={setOpen}>
          <PopoverAnchor virtualRef={ref as React.RefObject<HTMLSpanElement>} />
          <PopoverContent side="top" align="start" className="pointer-events-none w-auto px-2.5 py-1.5 text-xs"
            onOpenAutoFocus={e => e.preventDefault()} onCloseAutoFocus={e => e.preventDefault()}
            // The tap on the date itself toggles it; don't let it count as a tap outside too.
            onInteractOutside={e => { if (ref.current?.contains(e.target as Node)) e.preventDefault(); }}>
            <div className="font-medium">{relWhen(date, time)}</div>
            <div className="text-muted-foreground">{time ? `${localWhen(date, time)} your time` : 'No time recorded'}</div>
          </PopoverContent>
        </Popover>
      )}
    </>
  );
}
