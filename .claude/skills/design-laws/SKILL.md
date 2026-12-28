---
name: design-laws
description: >
  Checks a UI change (a new page, a changed page, a component, a form, copy or CSS in web/ui) against 20 laws of design: aesthetic-usability,
  proximity, Von Restorff, Zeigarnik, Tesler, Prägnanz, serial position, progressive disclosure, common region, goal-gradient, similarity,
  recognition over recall, Pareto, Occam's razor, Parkinson, uniform connectedness, paradox of the active user, cognitive load, default
  effect and peak-end. Use it BEFORE calling any web/ui change done, when asked to "check the design laws", "design review", "is this page
  good", or for /design-laws. Writes the result as a table and fixes the gaps it finds.
---

# Design laws check for Journey

Run this on **every change to `web/ui`** (page, component, form, copy, CSS, route), before saying it is done. It is a checklist with
evidence, not a mood. A law that does not apply is marked `n/a` with a reason; a law that is not met is a **gap** and is fixed, or written
into `docs/design-audit.md` with the reason it was left.

## How to run it

1. **Name the screens touched.** A page, its empty state, its loading state, its error state, its read-only (not an admin) view, and the
   narrow-screen view if the layout changed. Open them in the real UI (`integration/stack.sh`, then a screenshot with puppeteer), not only in
   code.
2. **Walk the 20 laws below.** For each: `ok`, `gap`, or `n/a`, and one line of evidence (the element, the text, the number). "Looks fine" is not
   evidence.
3. **Run the guard:** `cd web/ui && npx vitest run test/design-guard.test.tsx`. It fails on a wall of row buttons (more than two action buttons in a row, list item or card, or more than two in a table cell in the source). A new list page is added to its `PAGES` list. Fix the page, never the guard.
4. **Fix the gaps in the same change.** Smallest fix: a default, a word, a grouping, one fewer element. Do not add a feature to satisfy a law.
5. **Report** in this table (short), then list the gaps you left and why:

   | # | Law | Result | Evidence |
   |---|-----|--------|----------|
   | 1 | Aesthetic-usability effect | ok | … |

5. If a law is met in the same way on every page, say that once and point at the shared component instead of repeating it.

When two laws pull apart (Pareto says show only the vital few, Recognition over recall says show every option), say which won and why. The user's
goal on that screen decides.

## The 20 laws, and what each one means in Journey

### Look and feel

1. **Aesthetic-usability effect.** People judge a good-looking interface as easier to use. *Check:* only colours from the tokens in `styles.css` (light and
   dark both look right); one type scale; aligned edges and even spacing; nothing clipped, overlapping or misaligned (`h1` is not echoed by a second
   heading of the same words); icons and badges all from the same set. Screenshot it in both themes. Dev-server CSS can be stale: restart Vite before trusting a screenshot of a CSS change.
2. **Law of proximity.** Things close together are seen as related. *Check:* a label sits next to its field and a unit next to its number; the space
   between groups is clearly larger than the space inside a group; a button acts on what is directly above or beside it; a filter sits with the list it filters.
   **Gaps between blocks:** stacked cards and panels are 16px apart, always. `.panel` has `margin: 16px 0`, but `.card-panel` has **no margin**, so a `card-panel`
   placed next to another card touches it (the AI insights card sat flush against the chart). Give every new `card-panel` a `margin-top: 16px` (or put it in a
   `.panel`), and in the screenshot look at every pair of neighbouring boxes for a visible gap; a missing gap is a gap in this law, not a nit.
3. **Von Restorff effect.** The one thing that differs is remembered. *Check:* exactly **one** primary (`primary`) action per screen; danger is
   used only for destructive actions; a coloured badge or red number appears only when something needs attention (so it still stands out); not three
   things in the accent colour.
4. **Zeigarnik effect.** Unfinished tasks stay in mind. *Check:* an unfinished state is visible, not hidden: a draft says Draft, a version that is not active
   says so, a form says what is missing ("Give the layer a name") and the save button says why it is disabled; "Loading…" and "Saving…" are shown; a long
   process shows what is done and what is left.
5. **Tesler's law (conservation of complexity).** Every system has complexity that cannot be removed, only moved. *Check:* the complexity is taken by the
   system, not handed to the person: derive instead of ask (the key from the name, the id from the title, the release from the session), validate for them,
   remember their last choice (micro app, filters), and never ask for what Journey already knows.
6. **Law of Prägnanz (simplicity).** People read a figure in the simplest way they can. *Check:* a chart is one clear shape (a line, bars), not a
   decorated one; no chart junk; a table has few columns, each one needed; icons are plain; the layout is a grid with a few clear blocks, not many
   boxes of different sizes.

### Order and grouping

7. **Serial position effect.** The first and last items are remembered best. *Check:* the most important item is first or last: the main numbers
   (tiles) at the top, the primary action at the end of a form, the most used menu items at the top of their group, the most recent item first in a list;
   nothing important in the middle of a long list.
8. **Progressive disclosure.** Show only what is needed now; reveal the rest on request. *Check:* long lists come a page at a time ("Load more"), advanced
   options and long explanations are behind a click (a drop-down, an expander, a drawer), details open on a row's own page, the first view has no more than
   it needs. A paragraph of help is two lines, not ten.
9. **Law of common region.** Things inside one boundary are seen as a group. *Check:* related controls share a panel (`panel`, `card-panel`, `filters-bar`); a
   panel has one purpose; unrelated things are not in the same box; a boundary is not drawn around something that needs none.
10. **Goal-gradient effect.** Effort rises as the goal gets closer. *Check:* a multi-step task shows how far along it is (step, count, "3 of 5"), the next step
    is obvious, the last step is the shortest, and "Load more" says how many are shown ("Showing 20 sessions") so the end is in sight.
11. **Law of similarity.** Things that look alike are seen as alike. *Check:* the same thing looks the same on every page: the page header (`catalog-head`: title, one
    short line, actions on the right), tabs, badges (the same colour for the same meaning), tables, empty states, "Only admins can…" notices, the same word for the
    same thing (Micro app, Flag, Release). A different look means a different thing.

### Thinking and remembering

12. **Recognition over recall.** Let people recognise, not remember. *Check:* every choice is visible or in a labelled list, not typed from memory; filters in use are shown
    (a chip, the button text "Errors + Rage clicks"); the current micro app, period and page are always on screen; a code or id is shown with its name; icons have text;
    placeholders show an example, not the only label.
13. **Pareto principle (80/20).** A few causes give most of the effect. *Check:* the first screen answers the question most people came with (the vital few numbers, the worst issue,
    the slowest page); the common task takes the fewest clicks; the rare options are out of the way; the data is sorted so the biggest or worst comes first.
14. **Occam's razor.** The simplest explanation or design that works. *Check:* no element, word, column, option or setting that nobody needs; no second way to do the same
    thing; no explaining sentence that repeats the heading; if a control can be removed without losing a task, remove it.
15. **Parkinson's law.** Work expands to fill the time given. *Check:* a task is as short as it can be: few fields, sensible limits (a period, a page size, a time-out), no
    free-form box where a choice would do, no open-ended step; a list is paged, a query has a cap, a form has no optional fields "just in case".
16. **Uniform connectedness.** Things joined by a visible link are seen as related. *Check:* related things are connected by a link or a line the person can follow: a release marker links to its
    page, a flag links to its experiment and back, a session links to its replay, a list row links to its detail, a "← back" link returns where the person came from and the menu keeps the parent marked.

### Behaviour

17. **Paradox of the active user.** People start using a tool at once and do not read the manual. *Check:* nothing needs reading before it can be used: labels and
    one-line hints beside the field, a sensible empty state that says what to do next ("Create one with New flag"), errors that say how to fix them, no tutorial wall; the
    obvious thing to click is the right thing.
18. **Cognitive load.** The mind holds little at once. *Check:* at most about seven items in a group (menu, tabs, options, columns that matter); one decision per screen
    or per step; plain words, short sentences, no jargon without a one-line explanation (p75, NPS, LCP get a title text); numbers are formatted (1.2 s, 12%, 1,234); colour is never the only signal.
19. **Default effect.** People keep the default. *Check:* every control has the best default for the common case (period 30 days, the first micro app, Past 24 hours, a flag created off, a draft not active,
    consent not pre-ticked for risky things); a default never causes harm (destructive and privacy-reducing options are opt-in); the default is visible.
20. **Peak-end rule.** People remember the peak and the end of an experience. *Check:* the end of a task says it worked and what happens next ("Saved as version 5. It is a draft: browsers do not
    get it until it is made active."), lands the person somewhere useful (back on the list, on the new item), and the worst moments (an error, a refusal, an empty result) are handled kindly: they say what happened and what to do.

## Journey conventions that already apply the laws (reuse them, do not reinvent)

- **Spacing between blocks:** 16px between stacked boxes. `.panel` brings it, `.card-panel` does not: add `margin-top: 16px` to a card that follows another box.
- **Page header:** `catalog-head` = `h1`, one or two short lines, the main control(s) on the right. Back link above a page of one item (`← Feature flags`).
- **Row actions** (Edit, History, Delete, Compare, Activate …) are in a "⋯" menu (`RowMenu`), never a row of buttons: at most two buttons in any row, list item or card; delete is last, red, and asks first. A page's own actions (New …, End experiment) stay as buttons. `test/design-guard.test.tsx` enforces it.
- **One primary action** per page (`primary`); the others are plain or `ghost`. Destructive actions ask first (`cfg-confirm`, `alertdialog`).
- **Read-only users** see the page and a lock note (`🔒 Only admins can…`), never a broken or missing control without a word.
- **Lists:** paged with a keyset cursor and "Load more"; filters in one drop-down with check boxes (AND); counts beside tabs; newest or worst first.
- **Create** has its own page (`#/flags/new` …); changing an existing item is in place. After saving, return to the list with a note.
- **Time:** one range picker (`RangePicker`), default past 30 days, UTC; charts mark releases the same way (`ReleaseMarkers`).
- **Scope:** the micro app picked in the left menu applies to Issues, Performance, Feedback, Releases, Experiments, Flags, Content, Layers, App configuration and says so under the title.
- **Colours and badges:** `tone-good`, `tone-bad`, `tone-warn`, `tone-muted`; never a new colour for a new page.
- **Words:** Micro app, Flag, Experiment, Layer, Release, Session, Issue, Feedback (NPS). Use the same word everywhere.

## Output

End with one line: `Design laws: N ok, N gap (fixed N), N n/a.` If any gap was left, name it and say why. Update `docs/design-audit.md` when a page is added or its result changes.
