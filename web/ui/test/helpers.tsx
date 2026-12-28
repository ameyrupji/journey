import { render, screen, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { AuthProvider } from '../src/auth';
import { ReleaseNotesProvider } from '../src/components/ReleaseNotes';
import { makeDevToken, type Claims } from '../src/lib/jwt';
import { createMockFetch } from '../src/mock/handler';

export const exp = () => Math.floor(Date.now() / 1000) + 3600;
export const admin = () => makeDevToken({ sub: 'a', preferred_username: 'admin', journey_admin: true, exp: exp() });
export const claimsOnly = () => makeDevToken({ sub: 'c', preferred_username: 'claims.analyst', journey_apps: ['claims'], exp: exp() });
export const viewer = () => makeDevToken({ sub: 'v', preferred_username: 'viewer', journey_apps: [], exp: exp() });
export const tokenWith = (c: Claims) => makeDevToken({ exp: exp(), ...c });

export function renderAuthed(ui: ReactElement, token: string | undefined = admin()) {
  if (token) sessionStorage.setItem('journey.ui.token', token);
  return render(<AuthProvider fetchImpl={createMockFetch(0)}><ReleaseNotesProvider>{ui}</ReleaseNotesProvider></AuthProvider>);
}

/** Opens the "⋯" menu of a row and chooses one of its actions. */
export async function chooseAction(user: UserEvent, row: string, action: string) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
  await user.click(await screen.findByRole('menuitem', { name: action }));
}

/** The time range button ("Time range: Past 7 days"); opened, it shows the quick ranges and the absolute range. */
export const rangeButton = () => screen.findByRole('button', { name: /^Time range:/ });
export async function openRange(user: UserEvent) {
  await user.click(await rangeButton());
  return screen.findByRole('dialog', { name: 'Time range' });
}
/** Opens the time range and picks one of its quick ranges ("Past 24 hours"). */
export async function pickRange(user: UserEvent, name: string) {
  const panel = await openRange(user);
  await user.click(within(panel).getByRole('button', { name }));
}
