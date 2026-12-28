import { ReleaseMarkers } from './ReleaseNotes';
import { markerIndex, monthLabel } from '../lib/feedback';
import { bucketLabel, bucketTitle, labelEvery, linePoints } from '../lib/overview';
import { overlayLift, type OverlayApp } from '../lib/overlay';

/** What every chart of the Feedback page shares: the plot, the labels under it, and the release lines over it. */
export const label = (at: number, bucket: 'day' | 'month') => (bucket === 'month' ? monthLabel(at) : bucketLabel(at, 'day'));
export const title = (at: number, bucket: 'day' | 'month') => (bucket === 'month' ? monthLabel(at) : bucketTitle(at, 'day'));
export const W = 640;
export const H0 = 270;
const box0 = { left: 46, top: 30, width: W - 46 - 14, height: H0 - 30 - 32 };
/** The plot, with room above it for the version labels of the other micro apps added. */
export const geo = (lift: number) => ({ H: H0 + lift, box: { ...box0, top: box0.top + lift } });

export type Mark = { release: string; firstSeen: number };

export function Markers({ series, overlay, marks }: { series: Array<{ at: number }>; overlay: OverlayApp[]; marks: Mark[] }) {
  const { box } = geo(overlayLift(overlay.length));
  const n = series.length;
  const xOf = (at: number) => box.left + (n < 2 ? box.width / 2 : (box.width * markerIndex(at, series)) / (n - 1));
  return (
    <ReleaseMarkers
      items={marks.map((r) => ({ release: r.release, firstSeen: r.firstSeen, x: xOf(r.firstSeen) }))}
      extra={overlay.map((o) => ({ app: o.app, tone: o.tone, items: o.releases.map((r) => ({ release: r.release, firstSeen: r.firstSeen, x: xOf(r.firstSeen) })) }))}
      top={box.top - 6}
      bottom={box.top + box.height}
      labelY={box.top - 12}
      rightFrom={box.left + box.width * 0.8}
    />
  );
}

export function Axis({ points, bucket, lift }: { points: Array<{ at: number }>; bucket: 'day' | 'month'; lift: number }) {
  const { box, H } = geo(lift);
  const xs = linePoints(points.map(() => 0), box, 1).map((p) => p.x);
  const every = labelEvery(points.length, bucket === 'month' ? 8 : 7);
  return <>{points.map((p, i) => (i % every === 0 ? <text key={p.at} className="wk-tick" x={xs[i]} y={H - 10} textAnchor="middle">{label(p.at, bucket)}</text> : null))}</>;
}
