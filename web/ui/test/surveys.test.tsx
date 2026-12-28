import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthProvider } from '../src/auth';
import { ReleaseNotesProvider } from '../src/components/ReleaseNotes';
import { cesRating, cesSide, cesSplit, csatRating, csatSide, csatSplit, readTab, taskName, taskRating, timeText } from '../src/lib/surveys';
import { createMockFetch } from '../src/mock/handler';
import { mockFeedbackSurveys } from '../src/mock/feedback';
import { FeedbackPage } from '../src/pages/FeedbackPage';
import { admin, renderAuthed } from './helpers';

beforeEach(() => {
  window.location.hash = '';
  sessionStorage.setItem('journey.ui.token', admin());
});

const page = (q = '') => <FeedbackPage params={new URLSearchParams(q)} />;
const tabs = () => screen.getByRole('tablist', { name: 'Feedback question' });

/** The mock API, with the answer to the surveys call replaced. */
function renderWith(q: string, surveys: () => Response) {
  const inner = createMockFetch(0);
  const f = ((input: RequestInfo | URL, init?: RequestInit) => (String(input).includes('/v1/feedback/surveys') ? Promise.resolve(surveys()) : inner(input, init))) as typeof fetch;
  return render(
    <AuthProvider fetchImpl={f}>
      <ReleaseNotesProvider>{page(q)}</ReleaseNotesProvider>
    </AuthProvider>,
  );
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('the helpers of CSAT, CES and task completion', () => {
  it('read the tab from the address: NPS unless it names another one', () => {
    expect(readTab(new URLSearchParams(''))).toBe('nps');
    expect(readTab(new URLSearchParams('tab=csat'))).toBe('csat');
    expect(readTab(new URLSearchParams('tab=ces'))).toBe('ces');
    expect(readTab(new URLSearchParams('tab=tasks'))).toBe('tasks');
    expect(readTab(new URLSearchParams('tab=bad'))).toBe('nps');
  });

  it('rate each number in words, with nothing to rate when nobody answered', () => {
    expect(csatRating(80, 10)).toEqual({ tone: 'good', text: 'Good' });
    expect(csatRating(79.9, 10)).toEqual({ tone: 'muted', text: 'Fair' });
    expect(csatRating(59.9, 10)).toEqual({ tone: 'bad', text: 'Poor' });
    expect(cesRating(5, 10)).toEqual({ tone: 'good', text: 'Easy' });
    expect(cesRating(4, 10)).toEqual({ tone: 'muted', text: 'Mixed' });
    expect(cesRating(3.9, 10)).toEqual({ tone: 'bad', text: 'Hard' });
    expect(taskRating(85, 10)).toEqual({ tone: 'good', text: 'Good' });
    expect(taskRating(70, 10)).toEqual({ tone: 'muted', text: 'Fair' });
    expect(taskRating(69.9, 10)).toEqual({ tone: 'bad', text: 'Poor' });
    expect(csatRating(0, 0)).toBeUndefined();
    expect(cesRating(0, 0)).toBeUndefined();
    expect(taskRating(0, 0)).toBeUndefined();
  });

  it('put each score on a side of its scale, and split the answers by side', () => {
    expect([1, 2, 3, 4, 5].map(csatSide)).toEqual(['bad', 'bad', 'neutral', 'good', 'good']);
    expect([1, 2, 3, 4, 5, 6, 7].map(cesSide)).toEqual(['bad', 'bad', 'bad', 'neutral', 'good', 'good', 'good']);
    const c = mockFeedbackSurveys(Date.UTC(2026, 10, 1), Date.UTC(2026, 10, 8), 'day');
    const cs = csatSplit(c.csat);
    expect(cs.satisfied + cs.neutral + cs.unsatisfied).toBe(c.csat.responses);
    const es = cesSplit(c.ces);
    expect(es.easy + es.neutral + es.hard).toBe(c.ces.responses);
  });

  it('write a task id as a name and a time as a duration', () => {
    expect(taskName('find-product')).toBe('Find product');
    expect(taskName('update_profile')).toBe('Update profile');
    expect(timeText(0)).toBe('—');
    expect(timeText(95_000)).toBe('1 min 35 s');
  });
});

describe('the mock numbers of the three questions', () => {
  const m = mockFeedbackSurveys(Date.UTC(2026, 10, 1), Date.UTC(2026, 10, 31), 'day');
  it('add up: every total is the sum of its points and of its scores', () => {
    expect(m.csat.series).toHaveLength(30);
    expect(m.csat.series.reduce((a, p) => a + p.responses, 0)).toBe(m.csat.responses);
    expect(m.csat.scores.reduce((a, n) => a + n, 0)).toBe(m.csat.responses);
    expect(m.csat.series.reduce((a, p) => a + p.satisfied, 0)).toBe(m.csat.satisfied);
    expect(m.ces.scores).toHaveLength(7);
    expect(m.ces.scores.reduce((a, n) => a + n, 0)).toBe(m.ces.responses);
    expect(m.tasks.completed + m.tasks.partial + m.tasks.failed).toBe(m.tasks.responses);
    expect(m.tasks.byTask.reduce((a, r) => a + r.responses, 0)).toBe(m.tasks.responses);
    expect(m.tasks.byTask.map((r) => r.task)).toEqual(['checkout', 'find-product', 'update-profile']);
  });
  it('is the same every time, and grows with the period', () => {
    expect(mockFeedbackSurveys(Date.UTC(2026, 10, 1), Date.UTC(2026, 10, 31), 'day')).toEqual(m);
    expect(mockFeedbackSurveys(Date.UTC(2026, 10, 24), Date.UTC(2026, 10, 31), 'day').csat.responses).toBeLessThan(m.csat.responses);
  });
  it('has a month for each bucket by month', () => {
    const y = mockFeedbackSurveys(Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 2), 'month');
    expect(y.csat.series).toHaveLength(12);
    expect(y.tasks.series[0]!.responses).toBeGreaterThan(m.tasks.series[0]!.responses);
  });
});

describe('the question tabs of the Feedback page', () => {
  it('open on NPS with the address clean, and offer CSAT, CES and Task completion', async () => {
    renderAuthed(page());
    await screen.findByRole('region', { name: 'Key numbers' });
    const t = within(tabs());
    expect(t.getAllByRole('tab').map((b) => b.textContent)).toEqual(['NPS', 'CSAT', 'CES', 'Task completion']);
    expect(t.getByRole('tab', { name: 'NPS' })).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).not.toContain('tab=');
    expect(await screen.findByRole('table', { name: 'Latest comments' })).toBeInTheDocument(); // the NPS tab keeps its comments
  });

  it('put the tab in the address, and NPS back to a clean one', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    await screen.findByRole('region', { name: 'Key numbers' });
    await user.click(within(tabs()).getByRole('tab', { name: 'CSAT' }));
    expect(window.location.hash).toContain('tab=csat');
    await user.click(within(tabs()).getByRole('tab', { name: 'Task completion' }));
    expect(window.location.hash).toContain('tab=tasks');
    await user.click(within(tabs()).getByRole('tab', { name: 'NPS' }));
    expect(window.location.hash).not.toContain('tab=');
  });

  it('CSAT: the share satisfied with its rating in words, the spread of 1 to 5, and no NPS comments', async () => {
    renderAuthed(page('tab=csat'));
    const tiles = await screen.findByRole('region', { name: 'Key numbers' });
    expect(within(tiles).getByText('CSAT')).toBeInTheDocument();
    expect(within(tiles).getByText('Satisfied (4-5)')).toBeInTheDocument();
    const value = within(within(tiles).getByText('CSAT').closest('.tile') as HTMLElement).getByText(/^\d+(\.\d)?%$/);
    expect(value).toBeInTheDocument();
    expect(within(tiles).getByText(/^(Good|Fair|Poor)$/)).toBeInTheDocument(); // the rating is a word as well as a colour
    expect(screen.getByRole('img', { name: /CSAT over time by day, with the releases marked/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Answers by score: 1: \d+, 2: \d+, 3: \d+, 4: \d+, 5: \d+$/ })).toBeInTheDocument();
    expect(screen.queryByText('Latest comments')).toBeNull();
    expect(screen.getByRole('tab', { name: 'CSAT' })).toHaveAttribute('aria-selected', 'true');
  });

  it('CES: the mean effort out of 7 with a rating, and the spread of 1 to 7', async () => {
    renderAuthed(page('tab=ces'));
    const tiles = await screen.findByRole('region', { name: 'Key numbers' });
    expect(within(tiles).getByText('Effort score')).toBeInTheDocument();
    expect(within(tiles).getByText(/^(Easy|Mixed|Hard)$/)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Effort score over time by day/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Answers by score: 1: \d+, 2: \d+, 3: \d+, 4: \d+, 5: \d+, 6: \d+, 7: \d+$/ })).toBeInTheDocument();
  });

  it('Task completion: the rate, and a By task table with the busiest task first and no buttons in its rows', async () => {
    renderAuthed(page('tab=tasks'));
    const table = await screen.findByRole('table', { name: 'By task' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('rowheader')[0]!.textContent)).toEqual(['Checkout', 'Find product', 'Update profile']);
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Task', 'Answers', 'Completed', 'Partly', 'Could not', 'Time to complete']);
    expect(within(table).queryAllByRole('button')).toHaveLength(0);
    expect(within(rows[0]!).getByText(/^\d+(\.\d)?%/)).toBeInTheDocument();
    expect(within(rows[0]!).getByText(/^(Good|Fair|Poor)$/)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Answers by outcome: Completed: \d+, Partly: \d+, Could not: \d+$/ })).toBeInTheDocument();
    const tiles = screen.getByRole('region', { name: 'Key numbers' });
    expect(within(tiles).getByText('Completion rate')).toBeInTheDocument();
    expect(within(tiles).getByText('Time to complete')).toBeInTheDocument();
  });

  it('say what to do when nobody has answered, and keep the tiles as dashes', async () => {
    const zero = {
      from: 1, to: 2, bucket: 'day',
      csat: { responses: 0, average: 0, satisfied: 0, csat: 0, scores: [0, 0, 0, 0, 0], series: [] },
      ces: { responses: 0, average: 0, easy: 0, easyRate: 0, scores: [0, 0, 0, 0, 0, 0, 0], series: [] },
      tasks: { responses: 0, completed: 0, partial: 0, failed: 0, completionRate: 0, avgMs: 0, series: [], byTask: [] },
    };
    renderWith('tab=csat', () => json(zero));
    expect(await screen.findByText(/Nobody has answered the CSAT question/)).toHaveTextContent("journey.feedback.prompt({ kind: 'csat' })");
    const tiles = screen.getByRole('region', { name: 'Key numbers' });
    expect(within(tiles).getAllByText('—').length).toBeGreaterThan(0);
    expect(screen.queryByText(/^(Good|Fair|Poor)$/)).toBeNull(); // nothing to rate
    cleanup();
    renderWith('tab=tasks', () => json(zero));
    expect(await screen.findByText(/Nobody has answered the task completion question/)).toBeInTheDocument();
    expect(await screen.findByText('No task was reported in this period.')).toBeInTheDocument();
  });

  it('say so when the numbers cannot be loaded', async () => {
    renderWith('tab=ces', () => json({ error: 'query failed' }, 500));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load these numbers\. Request failed \(500\)\. Try again/);
  });

  it('keep the release lines, the other micro apps’ releases and the period on every tab', async () => {
    renderAuthed(page('tab=csat&app=shell&rel=shell,catalog'));
    await screen.findByRole('region', { name: 'Key numbers' });
    await waitFor(() => expect(document.querySelectorAll('.pf-release.tone-1').length).toBeGreaterThan(0));
    expect(screen.getAllByText('catalog releases').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Time range: Past 30 days/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Show releases\s*2/ })).toBeInTheDocument();
    expect(screen.getByText(/Showing/)).toHaveTextContent('Showing shell only');
  });
});
