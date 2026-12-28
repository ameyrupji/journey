import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { ExperimentsPage } from '../src/pages/ExperimentsPage';
import { FeedbackPage } from '../src/pages/FeedbackPage';
import { FlagsPage } from '../src/pages/FlagsPage';
import { ContentPage } from '../src/pages/ContentPage';
import { LayersPage } from '../src/pages/LayersPage';
import { AppConfigPage } from '../src/pages/AppConfigPage';
import { RolloutPage } from '../src/pages/RolloutPage';
import { CatalogPage } from '../src/pages/CatalogPage';
import { IssuesPage } from '../src/pages/IssuesPage';
import { PagesPage } from '../src/pages/PagesPage';
import { PerformancePage } from '../src/pages/PerformancePage';
import { ReleasesPage } from '../src/pages/ReleasesPage';
import { SessionsPage } from '../src/pages/SessionsPage';
import { resetMockCatalog } from '../src/mock/handler';
import { admin, renderAuthed } from './helpers';

/**
 * The design guard: rules from `.claude/skills/design-laws/SKILL.md` that a test can check, so they cannot slip back in unnoticed.
 *
 * Rule: **a row or a card carries at most two action buttons.** More than that is a wall of buttons next to each other (Edit, History, Delete, Compare,
 * Activate …): put the actions in a "⋯" menu (`RowMenu`) instead. What is not counted: switches, tabs, toggles of a state (`aria-pressed`), sort headers, the
 * "⋯" button itself, a question being asked ("Delete it" / "Keep" is in an `alertdialog`), and a group of related choices (`role="group"`, `.seg`).
 */
const MAX = 2;
const ACTION = 'button:not([role="switch"]):not([role="tab"]):not([role="menuitem"]):not([aria-pressed]):not([aria-expanded]):not(.th-sort):not(.row-menu-btn):not(.link-btn):not(.cfg-toggle), a.btn';

/** Every row (table row, list item, card) of the page with more than `MAX` action buttons of its own. */
export function wallsOfButtons(root: ParentNode = document.body): string[] {
  const found: string[] = [];
  root.querySelectorAll('tbody tr, li, article').forEach((row) => {
    const own = [...row.querySelectorAll<HTMLElement>(ACTION)].filter((el) => el.closest('tr, li, article') === row && !el.closest('[role="alertdialog"], [role="group"], [role="dialog"], form, .seg'));
    if (own.length > MAX) found.push(`${(row.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 50)} → ${own.map((c) => (c.textContent ?? '').trim()).join(' | ')}`);
  });
  return found;
}

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const q = (s = '') => new URLSearchParams(s);
// each page as an admin, with the rows it shows (the selector says when they are there)
const PAGES: Array<[string, () => React.ReactElement, string]> = [
  ['Feature flags', () => <FlagsPage params={q('app=checkout')} />, 'tbody tr'],
  ['Dynamic content', () => <ContentPage params={q('app=shell')} />, '.content-row'],
  ['Layers', () => <LayersPage params={q('app=checkout')} />, 'article'],
  ['Experiments', () => <ExperimentsPage params={q()} />, '.iss-row'],
  ['App configuration: the versions', () => <AppConfigPage params={q('app=catalog&tab=versions')} />, 'tbody tr'],
  ['App configuration: the configurations of an app', () => <AppConfigPage params={q('app=checkout')} />, 'table.cfg-targets tbody tr'],
  ['Version rollout: the rules', () => <RolloutPage params={q('app=catalog&env=production')} />, 'table[aria-label="Named users"] tbody tr'],
  ['Version rollout: the versions', () => <RolloutPage params={q('app=catalog&env=production&tab=versions')} />, 'table[aria-label="Versions of the rules"] tbody tr'],
  ['API catalog', () => <CatalogPage params={q()} />, 'tbody tr'],
  ['Issues', () => <IssuesPage params={q()} />, '.iss-row'],
  ['Releases', () => <ReleasesPage params={q()} />, 'tbody tr'],
  ['Sessions', () => <SessionsPage params={q()} />, 'tbody tr'],
  ['Pages', () => <PagesPage params={q()} />, 'tbody tr'],
  ['Performance', () => <PerformancePage params={q()} />, 'tbody tr'],
  ['Feedback', () => <FeedbackPage params={q()} />, 'table[aria-label="Latest comments"] tbody tr'],
];

describe('design guard: no wall of buttons in a row or a card', () => {
  it.each(PAGES)('%s', async (_name, element, rows) => {
    renderAuthed(element(), admin());
    await waitFor(() => expect(document.querySelector(rows)).not.toBeNull(), { timeout: 4000 });
    expect(wallsOfButtons(), 'put the actions of a row in a "⋯" menu (RowMenu), not side by side').toEqual([]);
    cleanup();
  });

  it('knows a wall when it sees one, and what is allowed', () => {
    const host = document.createElement('div');
    host.innerHTML = `
      <table><tbody>
        <tr><td>wall</td><td><button>Edit</button><button>History</button><button>Delete</button></td></tr>
        <tr><td>two is fine</td><td><button>Edit</button><button>Delete</button></td></tr>
        <tr><td>a switch, a toggle and a menu are not counted</td><td><input type="checkbox" role="switch"><button aria-pressed="true">5%</button><button class="row-menu-btn">⋯</button><button>Edit</button></td></tr>
        <tr><td>a question and a group</td><td><span role="alertdialog"><button>Delete it</button><button>Keep</button><button>Maybe</button></span><div role="group"><button>a</button><button>b</button><button>c</button></div></td></tr>
        <tr><td>links that look like buttons count</td><td><a class="btn" href="#a">One</a><a class="btn" href="#b">Two</a><a class="btn" href="#c">Three</a></td></tr>
      </tbody></table>`;
    document.body.append(host);
    const found = wallsOfButtons(host);
    host.remove();
    expect(found).toHaveLength(2);
    expect(found[0]).toContain('→ Edit | History | Delete');
    expect(found[1]).toContain('→ One | Two | Three');
  });
});

describe('design guard: the source', () => {
  /** A table cell that holds more than two plain buttons in the source is a wall of buttons, whatever the data. */
  it('has no table cell with more than two action buttons side by side', () => {
    const dir = join(__dirname, '..', 'src');
    const files = ['pages', 'components'].flatMap((d) => readdirSync(join(dir, d)).filter((f) => f.endsWith('.tsx')).map((f) => join(dir, d, f)));
    const offenders: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)) {
        const cell = m[1]!
          .replace(/<span role="alertdialog"[\s\S]*?<\/span>/g, '') // a question being asked is not a button row
          .replace(/<RowMenu[\s\S]*?\/>/g, '');
        const buttons = (cell.match(/<button\b(?![^>]*(?:aria-pressed|role="switch"|role="tab"|th-sort))/g) ?? []).length + (cell.match(/<a className="btn/g) ?? []).length;
        if (buttons > MAX) offenders.push(`${file.split('/src/')[1]}: ${buttons} buttons in a cell near "${cell.replace(/\s+/g, ' ').trim().slice(0, 70)}"`);
      }
    }
    expect(offenders, 'use RowMenu for the actions of a row').toEqual([]);
  });
});
