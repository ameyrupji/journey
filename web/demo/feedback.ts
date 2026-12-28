/**
 * The feedback tab on the right edge of the page. It is shown while someone is signed in; clicking it opens a panel with the NPS question
 * (0 to 10) and an optional comment. The page that owns the tab decides where an answer goes (`send`), so the demo can attribute it to the
 * micro app of the page the person is on. The comment is cleaned by the SDK before it leaves the browser (emails and long numbers are masked).
 */
export interface FeedbackTab {
  /** Show the tab while someone is signed in, hide it (and close the panel) otherwise. */
  setSignedIn(on: boolean): void;
}

const MAX = 500;

export function setupFeedbackTab(send: (score: number, comment: string) => boolean): FeedbackTab {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const root = $('feedback');
  const tab = $<HTMLButtonElement>('fb-tab');
  const panel = $('fb-panel');
  const form = $<HTMLFormElement>('fb-form');
  const thanks = $('fb-thanks');
  const comment = $<HTMLTextAreaElement>('fb-comment');
  const count = $('fb-count');
  const sendBtn = $<HTMLButtonElement>('fb-send');
  const error = $('fb-error');
  const radios = () => Array.from(form.querySelectorAll<HTMLInputElement>('input[name="fb-score"]'));
  const chosen = () => radios().find((r) => r.checked);

  const open = () => {
    form.hidden = false;
    thanks.hidden = true;
    error.hidden = true;
    root.classList.add('open');
    tab.setAttribute('aria-expanded', 'true');
    panel.setAttribute('aria-hidden', 'false');
    (radios()[0] as HTMLElement).focus({ preventScroll: true }); // the question is the first thing to answer
  };
  const close = (returnFocus = true) => {
    root.classList.remove('open');
    tab.setAttribute('aria-expanded', 'false');
    panel.setAttribute('aria-hidden', 'true');
    if (returnFocus) tab.focus({ preventScroll: true });
  };
  const reset = () => {
    form.reset();
    count.textContent = `0 / ${MAX}`;
    sendBtn.disabled = true;
  };

  tab.addEventListener('click', () => (root.classList.contains('open') ? close() : open()));
  $('fb-close').addEventListener('click', () => close());
  $('fb-cancel').addEventListener('click', () => close());
  $('fb-done').addEventListener('click', () => close());
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  form.addEventListener('change', () => {
    sendBtn.disabled = !chosen();
    error.hidden = true;
  });
  comment.addEventListener('input', () => (count.textContent = `${comment.value.length} / ${MAX}`));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const pick = chosen();
    if (!pick) return;
    if (!send(Number(pick.value), comment.value)) {
      error.textContent = 'Sorry, feedback is not available right now. Please try again in a moment.';
      error.hidden = false;
      return;
    }
    reset();
    form.hidden = true;
    thanks.hidden = false;
    $('fb-done').focus({ preventScroll: true });
  });

  return {
    setSignedIn(on) {
      root.hidden = !on;
      if (!on) {
        close(false);
        reset();
      }
    },
  };
}
