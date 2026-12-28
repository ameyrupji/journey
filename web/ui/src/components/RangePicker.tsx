import { useEffect, useRef, useState } from 'react';
import type { RangeChoice, RangeId } from '../lib/range';
import { EnvPicker } from './EnvPicker';

const PRESETS: Array<[RangeId, string]> = [['24h', 'Past 24 hours'], ['7d', 'Past 7 days'], ['30d', 'Past 30 days']];

const Clock = () => (
  <svg className="tr-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <path d="M8 4.5V8l2.3 1.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

/** Closes a panel on a click outside it or on Escape. */
export function useDismiss(open: boolean, root: React.RefObject<HTMLDivElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) close();
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open, root, close]);
}

/**
 * The one time-range control of Journey, in the same place on every page (top right of the header): a button that says the range in
 * force and opens a panel with the quick ranges on the right and an absolute range (two dates) on the left, as in Grafana. It
 * changes nothing itself: it hands the address parts to change to `onChange`, so every page keeps the choice in its address.
 */
export function RangePicker({ value, onChange, def = '7d', env = true }: { value: RangeChoice; onChange: (patch: Record<string, string>) => void; def?: RangeId; env?: boolean }) {
  const { range, from, to } = value;
  const [open, setOpen] = useState(false);
  const [f, setF] = useState(from);
  const [t, setT] = useState(to);
  const root = useRef<HTMLDivElement>(null);

  useDismiss(open, root, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    setF(from);
    setT(to);
  }, [open, from, to]);

  // The page's own default is left out of the address, every other choice is written in it.
  const pick = (id: RangeId) => {
    onChange({ range: id === def ? '' : id, from: '', to: '' });
    setOpen(false);
  };
  const reversed = !!f && !!t && t < f;
  const apply = () => {
    onChange({ range: 'custom', from: f, to: t });
    setOpen(false);
  };
  const label = range === 'custom' ? (from || to ? `${from || '…'} → ${to || 'today'}` : 'Custom range') : PRESETS.find(([id]) => id === range)![1];

  return (
    <>
      {env && <EnvPicker />}
    <div className="tr" ref={root}>
      <button type="button" className="tr-trigger" aria-haspopup="dialog" aria-expanded={open} aria-label={`Time range: ${label}`} title="Time range (UTC)" onClick={() => setOpen((o) => !o)}>
        <Clock />
        <span>{label}</span>
        <span className="tr-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="tr-panel" role="dialog" aria-label="Time range">
          <div className="tr-abs">
            <h3>Absolute time range</h3>
            <label>
              From
              <input type="date" value={f} max={t || undefined} onChange={(e) => setF(e.target.value)} />
            </label>
            <label>
              To
              <input type="date" value={t} min={f || undefined} onChange={(e) => setT(e.target.value)} />
            </label>
            {reversed && <p role="alert" className="error small">The end date is before the start date.</p>}
            <button type="button" className="primary" disabled={reversed || (!f && !t)} title={!f && !t ? 'Pick a start or an end date' : undefined} onClick={apply}>Apply time range</button>
          </div>
          <div className="tr-quick" role="group" aria-label="Quick ranges">
            <h3>Quick ranges</h3>
            {PRESETS.map(([id, text]) => (
              <button key={id} type="button" className={range === id ? 'on' : ''} aria-pressed={range === id} onClick={() => pick(id)}>{text}</button>
            ))}
          </div>
          <p className="tr-foot muted small">Times are UTC. A custom range is compared with the same number of days before it.</p>
        </div>
      )}
    </div>
    </>
  );
}

/**
 * The same control for a page whose periods are its own list (Feedback: 7 days to 12 months, by the day or the month): the same
 * button in the same place, with the quick ranges only.
 */
export function PeriodPicker({ value, options, onPick }: { value: string; options: Array<[string, string]>; onPick: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(open, root, () => setOpen(false));
  const label = options.find(([id]) => id === value)?.[1] ?? value;
  return (
    <>
      <EnvPicker />
    <div className="tr" ref={root}>
      <button type="button" className="tr-trigger" aria-haspopup="dialog" aria-expanded={open} aria-label={`Time range: ${label}`} title="Time range (UTC)" onClick={() => setOpen((o) => !o)}>
        <Clock />
        <span>{label}</span>
        <span className="tr-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="tr-panel tr-panel-narrow" role="dialog" aria-label="Time range">
          <div className="tr-quick" role="group" aria-label="Quick ranges">
            <h3>Quick ranges</h3>
            {options.map(([id, text]) => (
              <button key={id} type="button" className={value === id ? 'on' : ''} aria-pressed={value === id} onClick={() => { onPick(id); setOpen(false); }}>{text}</button>
            ))}
          </div>
          <p className="tr-foot muted small">Times are UTC.</p>
        </div>
      )}
    </div>
    </>
  );
}
