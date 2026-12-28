/** The small line icon in front of each left-menu item (24 × 24, drawn with the text colour, so both themes work). Decorative: the label next to it says what it is. */
const PATHS: Record<string, string> = {
  issues: 'M12 3 2.5 20h19L12 3Zm0 6.5v5m0 3v.01', // warning triangle
  performance: 'M13 2 4 14h7l-1 8 9-12h-7l1-8Z', // bolt
  feedback: 'M4 5h16v11H9l-5 4V5Zm4 4h8m-8 3h5', // speech bubble
  releases: 'M3 12V4h8l10 10-8 8L3 12Zm5-5.5v.01', // tag
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 5 5', // magnifier
  alerts: 'M6 17V11a6 6 0 1 1 12 0v6l2 2H4l2-2Zm4 4h4', // bell
  overview: 'M4 4h7v9H4V4Zm9 0h7v5h-7V4ZM4 15h7v5H4v-5Zm9-4h7v9h-7v-9Z', // dashboard
  pages: 'M6 3h9l4 4v14H6V3Zm8 0v5h5M9 13h7m-7 3h7', // document
  heatmaps: 'M4 4h4v4H4V4Zm6 0h4v4h-4V4Zm6 0h4v4h-4V4ZM4 10h4v4H4v-4Zm6 0h4v4h-4v-4Zm6 0h4v4h-4v-4ZM4 16h4v4H4v-4Zm6 0h4v4h-4v-4Z', // grid
  sessions: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm-2.5 5.5 6 3.5-6 3.5v-7Z', // play circle
  flows: 'M5 4h5v5H5V4Zm9 11h5v5h-5v-5ZM7.5 9v3.5a2 2 0 0 0 2 2H14', // branching flow
  experiments: 'M9 3h6m-5 0v6l-5.5 9.5A1.5 1.5 0 0 0 5.8 21h12.4a1.5 1.5 0 0 0 1.3-2.5L14 9V3', // flask
  layers: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5', // stacked layers
  flags: 'M5 21V4m0 1h12l-2 4 2 4H5', // flag
  content: 'M4 5h16M4 10h10M4 15h16M4 20h10', // text lines
  appconfig: 'M4 7h9m4 0h3M4 17h3m4 0h9M15 4v6M9 14v6', // sliders
  rollouts: 'M12 15 9 12a22 22 0 0 1 2-4A13 13 0 0 1 22 2c0 3-.8 7.5-6 11a22 22 0 0 1-4 2Zm-3-3H4s.5-3 2-4c1.6-1.1 5 0 5 0m1 7v5s3-.5 4-2c1.1-1.6 0-5 0-5M4.5 16.5c-1.5 1.3-2 5-2 5s3.7-.5 5-2m6.5-9.5v.01', // rocket
  catalog: 'M4 5c0-1.1 3.6-2 8-2s8 .9 8 2-3.6 2-8 2-8-.9-8-2Zm0 0v14c0 1.1 3.6 2 8 2s8-.9 8-2V5M4 12c0 1.1 3.6 2 8 2s8-.9 8-2', // database
  configuration: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm0-6 1.5 2.5 2.9-.6.9 2.8 2.7 1.2-1 2.8 1 2.8-2.7 1.2-.9 2.8-2.9-.6L12 21l-1.5-2.5-2.9.6-.9-2.8-2.7-1.2 1-2.8-1-2.8 2.7-1.2.9-2.8 2.9.6L12 3Z', // cog
};

export function NavIcon({ id }: { id: string }) {
  const d = PATHS[id];
  if (!d) return null;
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={d} />
    </svg>
  );
}
