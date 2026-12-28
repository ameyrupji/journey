import { useEffect, type ReactNode } from 'react';

/** A panel that slides in from the right over its (relatively positioned) parent. Escape and the close button dismiss it. */
export function Drawer({ label, title, onClose, children }: { label: string; title: ReactNode; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <aside className="envelope-drawer" aria-label={label}>
      <div className="drawer-head">
        <h3>{title}</h3>
        <button type="button" className="ghost drawer-close" onClick={onClose} aria-label={`Close ${label.toLowerCase()}`}>✕</button>
      </div>
      {children}
    </aside>
  );
}
