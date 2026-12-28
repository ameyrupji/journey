import { navItemFor } from '../lib/nav';

/** A menu item that is not built yet: says what it will hold, and where to go meanwhile. */
export function ComingSoonPage({ id }: { id: string }) {
  const item = navItemFor(id);
  return (
    <div>
      <h1>{item?.label ?? 'Coming soon'}</h1>
      <p className="notice" role="status">Coming soon.</p>
      <p>{item?.blurb}</p>
      <p>
        <a href="#/">Overview</a> · <a href="#/sessions">Sessions</a>
      </p>
    </div>
  );
}
