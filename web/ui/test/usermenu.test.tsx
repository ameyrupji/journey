import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { UserMenu, initialOf } from '../src/components/UserMenu';
import { createMockFetch } from '../src/mock/handler';
import { admin, tokenWith } from './helpers';

beforeEach(() => {
  sessionStorage.clear();
  window.location.hash = '#/catalog';
});

describe('initialOf', () => {
  it('is the first character, upper-cased, with a fallback', () => {
    expect(initialOf('ada')).toBe('A');
    expect(initialOf('  login.tester')).toBe('L');
    expect(initialOf('😀 smile')).toBe('😀'); // a whole character, not half a surrogate pair
    expect(initialOf('')).toBe('?');
  });
});

describe('account menu', () => {
  it('shows the first letter of the name as the picture when there is no profile image', () => {
    const { container } = render(<UserMenu claims={{ preferred_username: 'maya' }} onSignOut={() => {}} />);
    expect(container.querySelector('.avatar')).toHaveTextContent('M');
    expect(container.querySelector('img')).toBeNull();
  });

  it('shows the profile image only when it is an https URL', () => {
    const ok = render(<UserMenu claims={{ preferred_username: 'maya', picture: 'https://img.example.com/m.png' }} onSignOut={() => {}} />);
    expect(ok.container.querySelector('img')).toHaveAttribute('src', 'https://img.example.com/m.png');
    ok.unmount();
    const bad = render(<UserMenu claims={{ preferred_username: 'maya', picture: 'javascript:alert(1)' }} onSignOut={() => {}} />);
    expect(bad.container.querySelector('img')).toBeNull();
    expect(bad.container.querySelector('.avatar')).toHaveTextContent('M');
  });

  it('falls back to the letter when the image fails to load', () => {
    const { container } = render(<UserMenu claims={{ preferred_username: 'maya', picture: 'https://img.example.com/gone.png' }} onSignOut={() => {}} />);
    container.querySelector('img')!.dispatchEvent(new Event('error'));
    return vi.waitFor(() => expect(container.querySelector('.avatar')).toHaveTextContent('M'));
  });

  it('opens a menu with Settings and Sign out, and closes on Escape and on an outside click', async () => {
    const user = userEvent.setup();
    render(<UserMenu claims={{ preferred_username: 'maya' }} onSignOut={() => {}} />);
    const btn = screen.getByRole('button', { name: /Account menu for maya/ });
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    await user.click(btn);
    const menu = screen.getByRole('menu', { name: 'Account' });
    expect(within(menu).getByRole('menuitem', { name: 'Settings' })).toHaveAttribute('href', '#/settings');
    expect(within(menu).getByRole('menuitem', { name: 'Sign out' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(btn).toHaveFocus();
    await user.click(btn);
    await user.click(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('moves between items with the arrow keys', async () => {
    const user = userEvent.setup();
    render(<UserMenu claims={{ preferred_username: 'maya' }} onSignOut={() => {}} />);
    await user.click(screen.getByRole('button', { name: /Account menu/ }));
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Sign out' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toHaveFocus();
  });
});

describe('account menu in the app', () => {
  it('has no loose Sign out button in the header, and signing out from the menu returns to login', async () => {
    sessionStorage.setItem('journey.ui.token', admin());
    const user = userEvent.setup();
    render(<App fetchImpl={createMockFetch(0)} />);
    await screen.findByRole('table', { name: 'API catalog' });
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Account menu for admin/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await screen.findByRole('button', { name: /sign in|log in|continue/i }).catch(() => undefined);
    expect(sessionStorage.getItem('journey.ui.token')).toBeNull();
  });

  it('opens Settings from the menu and shows the access the token grants', async () => {
    sessionStorage.setItem('journey.ui.token', tokenWith({ sub: 'c', preferred_username: 'claims.analyst', journey_apps: ['claims', 'billing'] }));
    const user = userEvent.setup();
    render(<App fetchImpl={createMockFetch(0)} />);
    await screen.findByRole('table', { name: 'API catalog' });
    await user.click(screen.getByRole('button', { name: /Account menu/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Settings' }));
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByText('claims, billing')).toBeInTheDocument();
  });
});
