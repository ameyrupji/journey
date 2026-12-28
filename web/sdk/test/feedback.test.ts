import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cesEvent, cleanComment, createFeedback, csatEvent, isCesScore, isCsatScore, isScore, isTaskOutcome, npsEvent, shouldAsk, taskEvent } from '../src/feedback';

describe('an NPS answer', () => {
  it('is a whole score from 0 to 10 and nothing else', () => {
    for (const ok of [0, 5, 10]) expect(isScore(ok)).toBe(true);
    for (const bad of [-1, 11, 7.5, NaN, '9', null, undefined]) expect(isScore(bad)).toBe(false);
    expect(npsEvent(11)).toBeUndefined();
    expect(npsEvent(9)).toEqual({ type: 'ui', name: 'feedback.nps', attrs: { score: 9 } });
  });
  it('masks emails and long numbers in the comment, trims it and cuts it to 500 characters', () => {
    expect(cleanComment('  mail a.b@x.org or call 555 123 4567, member 123456, room 12  ')).toBe('mail [email] or call [number], member [number], room 12');
    expect(Array.from(cleanComment('é'.repeat(700)))).toHaveLength(500);
    expect(npsEvent(3, { comment: '   ' })?.attrs).toEqual({ score: 3 });
    expect(npsEvent(3, { comment: 'slow' })?.attrs).toEqual({ score: 3, comment: 'slow' });
  });
  it('is sent through track, and a bad score sends nothing', () => {
    const send = vi.fn();
    const f = createFeedback(send, 'k');
    expect(f.nps(10, { comment: 'great' })).toBe(true);
    expect(f.nps(12)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ name: 'feedback.nps', attrs: { score: 10, comment: 'great' } });
  });
});

describe('when to ask', () => {
  const DAY = 24 * 3600 * 1000;
  it('not within 90 days of an answer or 14 days of closing it', () => {
    expect(shouldAsk({}, 1e12, 90, 14)).toBe(true);
    expect(shouldAsk({ answeredAt: 1e12 - 89 * DAY }, 1e12, 90, 14)).toBe(false);
    expect(shouldAsk({ answeredAt: 1e12 - 91 * DAY }, 1e12, 90, 14)).toBe(true);
    expect(shouldAsk({ dismissedAt: 1e12 - 13 * DAY }, 1e12, 90, 14)).toBe(false);
    expect(shouldAsk({ dismissedAt: 1e12 - 15 * DAY }, 1e12, 90, 14)).toBe(true);
  });
});

describe('the survey', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => document.querySelectorAll('[data-journey-nps]').forEach((e) => e.remove()));
  const card = () => document.querySelector<HTMLElement>('[data-journey-nps]');
  const click = (el: Element | null | undefined) => (el as HTMLElement).click();

  it('shows 0 to 10, asks for a comment, records the answer and is not shown again', () => {
    const send = vi.fn();
    const answered = vi.fn();
    const f = createFeedback(send, 'k');
    f.prompt({ onAnswer: answered });
    expect(card()?.getAttribute('role')).toBe('dialog');
    expect(card()!.querySelectorAll('button[data-score]')).toHaveLength(11);
    click(card()!.querySelector('[aria-label="Score 9"]'));
    const box = card()!.querySelector('textarea') as HTMLTextAreaElement;
    box.value = 'Easy to use <b>x</b>';
    click([...card()!.querySelectorAll('button')].find((b) => b.textContent === 'Send'));
    expect(send.mock.calls[0]![0]).toMatchObject({ name: 'feedback.nps', attrs: { score: 9, comment: 'Easy to use <b>x</b>' } });
    expect(answered).toHaveBeenCalledWith(9);
    expect(card()!.textContent).toContain('Thank you');
    expect(card()!.querySelector('b')).toBeNull(); // text, never HTML
    card()?.remove();
    expect(f.prompt()).toBeUndefined();
  });
  it('records the score at once when it asks for no comment', () => {
    const send = vi.fn();
    createFeedback(send, 'k').prompt({ comment: false });
    click(card()!.querySelector('[aria-label="Score 2"]'));
    expect(send.mock.calls[0]![0].attrs).toEqual({ score: 2 });
  });
  it('closing it without an answer records nothing and snoozes it', () => {
    const send = vi.fn();
    const f = createFeedback(send, 'k');
    f.prompt();
    click(card()!.querySelector('[aria-label="Close"]'));
    expect(card()).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(f.prompt()).toBeUndefined();
    expect(f.prompt({ force: true })).toBeDefined();
  });
  it('is remembered for each app key separately', () => {
    createFeedback(vi.fn(), 'a').prompt({ comment: false });
    click(card()!.querySelector('[aria-label="Score 5"]'));
    card()?.remove();
    expect(createFeedback(vi.fn(), 'a').prompt()).toBeUndefined();
    expect(createFeedback(vi.fn(), 'b').prompt()).toBeDefined();
  });
});

describe('a CSAT answer', () => {
  it('is a whole score from 1 to 5, with an optional subject id and a cleaned comment', () => {
    expect(isCsatScore(1) && isCsatScore(5)).toBe(true);
    for (const bad of [0, 6, 3.5, NaN, '4', null, undefined]) expect(isCsatScore(bad)).toBe(false);
    expect(csatEvent(4)).toEqual({ type: 'ui', name: 'feedback.csat', attrs: { score: 4 } });
    expect(csatEvent(5, { subject: 'checkout', comment: 'call 555 123 4567' })?.attrs).toEqual({ score: 5, subject: 'checkout', comment: 'call [number]' });
    expect(csatEvent(0)).toBeUndefined();
    expect(csatEvent(4, { subject: 'Not An Id' })).toBeUndefined();
  });
});

describe('a CES answer', () => {
  it('is a whole score from 1 to 7, with an optional task id', () => {
    expect(isCesScore(7)).toBe(true);
    for (const bad of [0, 8, 2.5, '3']) expect(isCesScore(bad)).toBe(false);
    expect(cesEvent(6, { task: 'checkout' })).toEqual({ type: 'ui', name: 'feedback.ces', attrs: { score: 6, task: 'checkout' } });
    expect(cesEvent(8)).toBeUndefined();
    expect(cesEvent(3, { task: '-bad' })).toBeUndefined();
  });
});

describe('a task outcome', () => {
  it('needs a task id and one of completed, partial or failed', () => {
    expect(taskEvent('checkout', 'completed')).toEqual({ type: 'ui', name: 'feedback.task', attrs: { task: 'checkout', outcome: 'completed' } });
    expect(taskEvent('checkout', 'abandoned' as never)).toBeUndefined();
    expect(taskEvent('', 'failed')).toBeUndefined();
    expect(taskEvent('a'.repeat(65), 'failed')).toBeUndefined();
    expect(isTaskOutcome('partial')).toBe(true);
  });
  it('keeps a duration from 0 to an hour, rounded, and refuses any other', () => {
    expect(taskEvent('checkout', 'completed', { durationMs: 1234.6 })?.attrs).toEqual({ task: 'checkout', outcome: 'completed', durationMs: 1235 });
    expect(taskEvent('checkout', 'completed', { durationMs: 0 })?.attrs).toMatchObject({ durationMs: 0 });
    for (const bad of [-1, 3_600_001, NaN, Infinity]) expect(taskEvent('checkout', 'completed', { durationMs: bad })).toBeUndefined();
  });
});

describe('the other feedback calls are sent through track, and a bad value sends nothing', () => {
  it('csat, ces and task', () => {
    const send = vi.fn();
    const f = createFeedback(send, 'k');
    expect(f.csat(5, { subject: 'checkout' })).toBe(true);
    expect(f.csat(6)).toBe(false);
    expect(f.ces(7)).toBe(true);
    expect(f.ces(0)).toBe(false);
    expect(f.task('checkout', 'partial', { durationMs: 900 })).toBe(true);
    expect(f.task('checkout', 'nope' as never)).toBe(false);
    expect(send.mock.calls.map((c) => c[0].name)).toEqual(['feedback.csat', 'feedback.ces', 'feedback.task']);
  });
});

describe('the CSAT, CES and task surveys', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => document.querySelectorAll('[data-journey-csat],[data-journey-ces],[data-journey-task],[data-journey-nps]').forEach((e) => e.remove()));
  const click = (el: Element | null | undefined) => (el as HTMLElement).click();

  it('csat shows 1 to 5 with a hint on each, asks for a comment and records subject, score and comment', () => {
    const send = vi.fn();
    const answered = vi.fn();
    createFeedback(send, 'k').prompt({ kind: 'csat', subject: 'checkout', onAnswer: answered });
    const card = document.querySelector<HTMLElement>('[data-journey-csat]')!;
    expect(card.getAttribute('role')).toBe('dialog');
    expect(card.textContent).toContain('How satisfied were you');
    const buttons = card.querySelectorAll<HTMLButtonElement>('button[data-score]');
    expect([...buttons].map((b) => b.dataset.score)).toEqual(['1', '2', '3', '4', '5']);
    expect(buttons[4]!.title).toBe('Very satisfied');
    expect(buttons[4]!.getAttribute('aria-label')).toBe('Score 5');
    click(buttons[3]);
    (card.querySelector('textarea') as HTMLTextAreaElement).value = 'fast <i>x</i>';
    click([...card.querySelectorAll('button')].find((b) => b.textContent === 'Send'));
    expect(send.mock.calls[0]![0]).toMatchObject({ name: 'feedback.csat', attrs: { score: 4, subject: 'checkout', comment: 'fast <i>x</i>' } });
    expect(answered).toHaveBeenCalledWith(4);
    expect(card.querySelector('i')).toBeNull();
  });

  it('ces shows 1 to 7, strongly disagree to strongly agree', () => {
    const send = vi.fn();
    createFeedback(send, 'k').prompt({ kind: 'ces', task: 'checkout', comment: false });
    const card = document.querySelector<HTMLElement>('[data-journey-ces]')!;
    expect(card.querySelectorAll('button[data-score]')).toHaveLength(7);
    expect(card.textContent).toContain('Strongly disagree');
    expect(card.textContent).toContain('Strongly agree');
    click(card.querySelector('[aria-label="Score 6"]'));
    expect(send.mock.calls[0]![0]).toMatchObject({ name: 'feedback.ces', attrs: { score: 6, task: 'checkout' } });
  });

  it('task needs a task id, shows Yes, Partly and No and records the outcome at once', () => {
    const send = vi.fn();
    const out = vi.fn();
    const f = createFeedback(send, 'k');
    expect(f.prompt({ kind: 'task' })).toBeUndefined(); // which task?
    f.prompt({ kind: 'task', task: 'checkout', onOutcome: out });
    const card = document.querySelector<HTMLElement>('[data-journey-task]')!;
    expect([...card.querySelectorAll('button[data-score]')].map((b) => b.textContent)).toEqual(['Yes', 'Partly', 'No']);
    click([...card.querySelectorAll('button')].find((b) => b.textContent === 'Partly'));
    expect(send.mock.calls[0]![0]).toMatchObject({ name: 'feedback.task', attrs: { task: 'checkout', outcome: 'partial' } });
    expect(out).toHaveBeenCalledWith('partial');
  });

  it('is remembered for each kind, and a task survey for each task, apart from the NPS one', () => {
    const f = createFeedback(vi.fn(), 'k');
    f.prompt({ kind: 'csat', comment: false });
    click(document.querySelector('[data-journey-csat] [aria-label="Score 3"]'));
    document.querySelector('[data-journey-csat]')?.remove();
    expect(f.prompt({ kind: 'csat' })).toBeUndefined(); // answered
    expect(f.prompt()).toBeDefined(); // NPS is another question
    document.querySelector('[data-journey-nps]')?.remove();
    f.prompt({ kind: 'task', task: 'checkout' });
    click(document.querySelector('[data-journey-task] [aria-label="Yes, I did it"]'));
    document.querySelector('[data-journey-task]')?.remove();
    expect(f.prompt({ kind: 'task', task: 'checkout' })).toBeUndefined();
    expect(f.prompt({ kind: 'task', task: 'find-product' })).toBeDefined();
  });

  it('closing a survey records nothing and snoozes that kind', () => {
    const send = vi.fn();
    const f = createFeedback(send, 'k');
    f.prompt({ kind: 'ces' });
    click(document.querySelector('[data-journey-ces] [aria-label="Close"]'));
    expect(send).not.toHaveBeenCalled();
    expect(f.prompt({ kind: 'ces' })).toBeUndefined();
  });
});
