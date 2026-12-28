import { cleanup, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetMockCatalog } from '../src/mock/handler';
import { AppConfigPage } from '../src/pages/AppConfigPage';
import { ContentPage } from '../src/pages/ContentPage';
import { FlagsPage } from '../src/pages/FlagsPage';
import { RolloutPage } from '../src/pages/RolloutPage';
import { EnvProvider } from '../src/lib/environments';
import { MicroAppProvider } from '../src/lib/microapp';
import { renderAuthed as render } from './helpers';

const renderAuthed = (ui: React.ReactElement) => render(<MicroAppProvider><EnvProvider>{ui}</EnvProvider></MicroAppProvider>);

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const q = (s: string) => new URLSearchParams(s);

/** The green button of a page's header is the last thing in it, so on every App Management page it is at the far right, after the environment picker. */
describe('the header of the App Management pages', () => {
  const pages: Array<[string, () => React.ReactElement, string]> = [
    ['Feature Flags', () => <FlagsPage params={q('app=checkout')} />, 'New flag'],
    ['Dynamic Content', () => <ContentPage params={q('app=shell')} />, 'New content'],
    ['App Configuration (the configurations of an app)', () => <AppConfigPage params={q('app=checkout')} />, 'New configuration'],
    ['Version Rollout', () => <RolloutPage params={q('app=checkout&env=production')} />, 'Propose a change'],
  ];
  for (const [name, page, label] of pages) {
    it(`${name}: the green "${label}" button is the last item, after the environment picker`, async () => {
      renderAuthed(page());
      const button = await screen.findByRole('link', { name: label });
      expect(button).toHaveClass('primary');
      const bar = button.closest('.hm-controls')!;
      await waitFor(() => expect(bar.querySelector('.tr-trigger[aria-label^="Environment"]')).not.toBeNull()); // the picker appears once the environments are known
      const picker = bar.querySelector('.tr-trigger[aria-label^="Environment"]')!.closest('.tr')!;
      expect(bar.lastElementChild).toBe(button); // the green button is the last thing in the header: the far right
      expect(picker.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // and the picker is before it
      cleanup();
    });
  }
});
