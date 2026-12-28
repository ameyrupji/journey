import { createMockFetch } from './handler';

export { MOCK_BASE } from './fixtures';

/** Route fetches to the fixture backend. Used when VITE_MOCK=1. */
export function installMockApi(): void {
  window.fetch = createMockFetch(150, window.fetch.bind(window));
}
