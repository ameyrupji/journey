import { useId } from 'react';
import { WORDMARK } from '../lib/wordmark';

const total = WORDMARK.strokes.reduce((n, s) => n + s.len, 0);
const LIFT = 0.06; // seconds the pen is off the paper between strokes

/**
 * "Journey" in the Journey font, written by hand: each pen stroke of the word (WORDMARK.strokes, from tools/wordmark) is drawn in turn, at one
 * steady speed with a short lift between strokes, and the ink appears only where the pen has been (the strokes are a thick line used as an
 * SVG mask over the letters' outline). `duration` is the seconds the whole word takes, `delay` the wait before the pen touches down.
 * `when="signed-in"` writes it only right after sign-in (html.just-signed-in) and shows it finished otherwise. Reduced motion: finished at once.
 */
export function Wordmark({ duration = 2, delay = 0.15, when = 'mount', className = '' }: { duration?: number; delay?: number; when?: 'mount' | 'signed-in'; className?: string }) {
  const id = useId().replace(/:/g, '');
  const pen = (duration - LIFT * (WORDMARK.strokes.length - 1)) / total; // seconds per unit of line
  let at = delay;
  return (
    <svg className={`wordmark ${when === 'signed-in' ? 'wm-after-login' : ''} ${className}`.trim()} viewBox={WORDMARK.viewBox} role="img" aria-label="Journey" data-testid="wordmark">
      <defs>
        <mask id={id} maskUnits="userSpaceOnUse" x="-100" y="-900" width="3100" height="1500">
          {WORDMARK.strokes.map((s, i) => {
            const t = s.len * pen;
            const style = { '--wm-d': `${at.toFixed(3)}s`, '--wm-t': `${t.toFixed(3)}s` } as React.CSSProperties;
            at += t + LIFT;
            return <path key={i} className="wm-stroke" d={s.d} pathLength={1} fill="none" stroke="#fff" strokeWidth={s.w} strokeLinecap="round" strokeLinejoin="round" style={style} />;
          })}
        </mask>
      </defs>
      <path d={WORDMARK.outline} fill="currentColor" mask={`url(#${id})`} />
    </svg>
  );
}
