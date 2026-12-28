import type { ReactNode } from 'react';
import type { Tone } from '../lib/analytics';

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`badge tone-${tone}`}>{children}</span>;
}
